// Card designs (T-075, ADR 0052 (b)(c)): versioned templates per slot (institution, kind[, credential type]).
// Institution Admin only. The institution is the session's; every query runs in Db.withTenant (RLS) and also filters on
// app_institution_id(). A foreign, unknown or malformed id is the same 404. A design only changes pixels: nothing here
// reads or writes credentials, tokens or signed payloads.
import { randomUUID } from 'node:crypto';
import {
  BUILT_INS,
  DEFAULT_BUILT_IN,
  KINDS,
  cloneTemplate,
  collectAssetIds,
  getBuiltIn,
  publishIssues,
  templateSha256,
  validateTemplate,
  type Issue,
  type Kind,
  type Template,
} from '@igaro/card-design';
import type { FastifyBaseLogger, FastifyInstance, FastifyRequest } from 'fastify';
import type { PoolClient } from 'pg';
import { appendAudit } from './audit.js';
import {
  BrandingLimiter,
  CURSOR_TS_SQL,
  MAX_PENDING_PREVIEWS,
  badRequest,
  enqueueRerenderAfterCommit,
  invalidTemplate,
  loadAssetInfos,
  loadTheme,
  makeCursor,
  parseCursor,
  parseLimit,
  strictBody,
  strictQuery,
  tenantScope,
  uuidOr404,
} from './branding-common.js';
import { isUuid, type Db, type TenantSession } from './db.js';
import { AppError, NotFoundError, RateLimitedError } from './errors.js';
import { assertInstitutionActive } from './institution-guard.js';
import type { CardPreviewQueue, CardRerenderQueue } from './notifications.js';
import type { ObjectStorage } from './storage.js';

export const PREVIEW_URL_SECONDS = 60;

interface Row {
  id: string;
  kind: Kind;
  credential_type_id: string | null;
  version: number;
  status: 'DRAFT' | 'PUBLISHED' | 'ARCHIVED';
  revision: number;
  template: Template;
  template_sha256: string;
  created_by: string | null;
  created_at: Date;
  updated_at: Date;
  published_by: string | null;
  published_at: Date | null;
  archived_at: Date | null;
  created_cursor: string;
}

const COLS = `id, kind, credential_type_id, version, status, revision, template, template_sha256, created_by, created_at,
  updated_at, published_by, published_at, archived_at, ${CURSOR_TS_SQL('created_at')} AS created_cursor`;

export interface DesignView {
  id: string;
  kind: Kind;
  credentialTypeId: string | null;
  version: number;
  status: 'DRAFT' | 'PUBLISHED' | 'ARCHIVED';
  revision: number;
  template?: Template;
  templateSha256: string;
  createdBy: string | null;
  createdAt: string;
  updatedAt: string;
  publishedBy: string | null;
  publishedAt: string | null;
  archivedAt: string | null;
  warnings?: Issue[];
}

const iso = (d: Date | null): string | null => (d ? d.toISOString() : null);

const toView = (r: Row, o: { template: boolean; warnings?: Issue[] }): DesignView => ({
  id: r.id,
  kind: r.kind,
  credentialTypeId: r.credential_type_id,
  version: r.version,
  status: r.status,
  revision: r.revision,
  ...(o.template ? { template: r.template } : {}),
  templateSha256: r.template_sha256,
  createdBy: r.created_by,
  createdAt: r.created_at.toISOString(),
  updatedAt: r.updated_at.toISOString(),
  publishedBy: r.published_by,
  publishedAt: iso(r.published_at),
  archivedAt: iso(r.archived_at),
  ...(o.warnings ? { warnings: o.warnings } : {}),
});

const parseKind = (v: unknown): Kind => {
  if (typeof v !== 'string' || !(KINDS as readonly string[]).includes(v)) throw badRequest('INVALID_KIND', 'Invalid kind');
  return v as Kind;
};
/** Absent or null = the kind-wide slot. A malformed id is the same 404 as an unknown or foreign one. */
const parseTypeId = (v: unknown): string | null => (v === undefined || v === null ? null : uuidOr404(v).toLowerCase());
const parseRevision = (v: unknown): number => {
  if (typeof v !== 'number' || !Number.isInteger(v) || v < 1 || v > 2_000_000_000) throw badRequest('INVALID_REVISION', 'Invalid expectedRevision');
  return v;
};

const slotLockKey = (inst: string, kind: Kind, typeId: string | null): string =>
  `igaro.design-slot:${inst}:${kind}:${typeId ?? '*'}`;

export class CardDesignRepository {
  constructor(
    private readonly db: Db,
    private readonly session: TenantSession,
    private readonly ipHash: string | null = null,
  ) {}

  private audit(c: PoolClient, action: string, targetId: string, metadata: Record<string, unknown>) {
    return appendAudit(c, {
      institutionId: this.session.institutionId,
      actorId: this.session.userId,
      action,
      targetType: 'card_design',
      targetId,
      metadata,
      ip: this.ipHash,
    });
  }

  private lockSlot(c: PoolClient, kind: Kind, typeId: string | null) {
    return c.query(`SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`, [slotLockKey(this.session.institutionId, kind, typeId)]);
  }

  /** The type's kind and attribute keys; 404 if it is not this institution's. */
  private async loadType(c: PoolClient, typeId: string): Promise<{ kind: Kind; keys: string[] }> {
    const r = await c.query<{ kind: Kind; attribute_schema: unknown }>(
      `SELECT kind, attribute_schema FROM credential_types WHERE id = $1 AND institution_id = app_institution_id()`,
      [typeId],
    );
    const t = r.rows[0];
    if (!t) throw new NotFoundError();
    const keys = (Array.isArray(t.attribute_schema) ? (t.attribute_schema as { key?: unknown }[]) : [])
      .map((a) => a.key)
      .filter((k): k is string => typeof k === 'string');
    return { kind: t.kind, keys };
  }

  /** Save validation. A referenced asset that is not this institution's is a 404; everything else is 400 INVALID_TEMPLATE. */
  private async validate(
    c: PoolClient,
    input: unknown,
    kind: Kind,
    attributeKeys: string[] | null,
    opts: { scrubMissingAssets?: boolean } = {},
  ): Promise<{ template: Template; warnings: Issue[] }> {
    const ids = collectAssetIds(input);
    const assets = await loadAssetInfos(c, ids);
    if (ids.some((id) => !assets.has(id))) {
      if (!opts.scrubMissingAssets) throw new NotFoundError();
      for (const side of ['front', 'back'] as const) {
        const s = (input as Template)[side];
        if (s && typeof s.backgroundAssetId === 'string' && !assets.has(s.backgroundAssetId.toLowerCase())) s.backgroundAssetId = null;
      }
    }
    const res = validateTemplate(input, { kind, assets, attributeKeys });
    if (!res.template) throw invalidTemplate(res.issues);
    const theme = await loadTheme(c, true);
    if (!theme) throw new NotFoundError();
    return { template: res.template, warnings: publishIssues(res.template, { kind, theme, assets }) };
  }

  async list(q: { kind?: Kind; typeId?: string | null | undefined; status?: string; limit: number; cursor?: { createdAt: string; id: string } }) {
    const where = ['institution_id = app_institution_id()'];
    const params: unknown[] = [];
    const p = (v: unknown) => {
      params.push(v);
      return `$${params.length}`;
    };
    if (q.kind) where.push(`kind = ${p(q.kind)}::credential_kind`);
    if (q.typeId !== undefined) where.push(q.typeId === null ? 'credential_type_id IS NULL' : `credential_type_id = ${p(q.typeId)}::uuid`);
    if (q.status) where.push(`status = ${p(q.status)}::card_design_status`);
    if (q.cursor) where.push(`(created_at, id) < (${p(q.cursor.createdAt)}::timestamp AT TIME ZONE 'UTC', ${p(q.cursor.id)}::uuid)`);
    return this.db.withTenant(this.session, async (c) => {
      const r = await c.query<Row>(
        `SELECT ${COLS} FROM card_designs WHERE ${where.join(' AND ')} ORDER BY created_at DESC, id DESC LIMIT ${q.limit + 1}`,
        params,
      );
      const page = r.rows.slice(0, q.limit);
      const last = page[page.length - 1];
      return {
        items: page.map((x) => toView(x, { template: false })),
        nextCursor: r.rows.length > q.limit && last ? makeCursor(last.created_cursor, last.id) : null,
      };
    });
  }

  async get(id: string): Promise<DesignView> {
    return this.db.withTenant(this.session, async (c) => {
      const r = await c.query<Row>(`SELECT ${COLS} FROM card_designs WHERE id = $1 AND institution_id = app_institution_id()`, [id]);
      const row = r.rows[0];
      if (!row) throw new NotFoundError();
      return toView(row, { template: true, warnings: await this.warningsFor(c, row) });
    });
  }

  /** Publish-rule findings, shown while the admin works on a DRAFT. Published and archived designs have none. */
  private async warningsFor(c: PoolClient, row: Row): Promise<Issue[]> {
    if (row.status !== 'DRAFT') return [];
    const theme = await loadTheme(c);
    if (!theme) return [];
    const assets = await loadAssetInfos(c, collectAssetIds(row.template));
    return publishIssues(row.template, { kind: row.kind, theme, assets });
  }

  /** The design a credential of this scope renders with now: type design, else kind design, else the built-in default. */
  async effective(kind: Kind, typeId: string | null) {
    return this.db.withTenant(this.session, async (c) => {
      if (typeId) {
        const t = await this.loadType(c, typeId);
        if (t.kind !== kind) throw badRequest('KIND_MISMATCH', 'The credential type has another kind');
      }
      const find = async (tid: string | null) =>
        (
          await c.query<Row>(
            `SELECT ${COLS} FROM card_designs WHERE institution_id = app_institution_id() AND kind = $1::credential_kind
               AND status = 'PUBLISHED' AND credential_type_id ${tid ? '= $2::uuid' : 'IS NULL'}`,
            tid ? [kind, tid] : [kind],
          )
        ).rows[0];
      const own = typeId ? await find(typeId) : undefined;
      if (own) return { source: 'TYPE' as const, design: toView(own, { template: false }), template: own.template };
      const wide = await find(null);
      if (wide) return { source: 'KIND' as const, design: toView(wide, { template: false }), template: wide.template };
      const id = DEFAULT_BUILT_IN[kind];
      return { source: 'BUILT_IN' as const, builtInId: id, template: getBuiltIn(id)!.template };
    });
  }

  async create(input: {
    kind: Kind;
    typeId: string | null;
    from: { builtIn: string } | { designId: string } | { template: unknown };
  }): Promise<DesignView> {
    return this.db.withTenant(this.session, async (c) => {
      const attributeKeys = input.typeId ? await this.loadTypeChecked(c, input.typeId, input.kind) : null;
      await this.lockSlot(c, input.kind, input.typeId);

      let source: unknown;
      let fromLabel: string;
      let scrub = false;
      if ('builtIn' in input.from) {
        const b = getBuiltIn(input.from.builtIn);
        if (!b) throw badRequest('UNKNOWN_BUILT_IN', 'Unknown built-in layout');
        if (b.kind !== input.kind) throw badRequest('KIND_MISMATCH', 'The layout has another kind');
        source = cloneTemplate(b.template);
        fromLabel = `builtIn:${b.id}`;
      } else if ('designId' in input.from) {
        const r = await c.query<{ kind: Kind; template: Template }>(
          `SELECT kind, template FROM card_designs WHERE id = $1 AND institution_id = app_institution_id()`,
          [input.from.designId],
        );
        if (!r.rows[0]) throw new NotFoundError();
        if (r.rows[0].kind !== input.kind) throw badRequest('KIND_MISMATCH', 'The design has another kind');
        source = r.rows[0].template;
        fromLabel = `design:${input.from.designId}`;
        scrub = true; // an old version may point at a background that was deleted since
      } else {
        source = input.from.template;
        fromLabel = 'template';
      }

      const draft = await c.query<{ id: string }>(
        `SELECT id FROM card_designs WHERE institution_id = app_institution_id() AND kind = $1::credential_kind AND status = 'DRAFT'
            AND credential_type_id IS NOT DISTINCT FROM $2::uuid`,
        [input.kind, input.typeId],
      );
      if (draft.rows[0]) throw new AppError(409, 'DRAFT_EXISTS', 'This slot already has a draft', { draftId: draft.rows[0].id });

      const { template, warnings } = await this.validate(c, source, input.kind, attributeKeys, { scrubMissingAssets: scrub });
      const v = await c.query<{ v: number }>(
        `SELECT COALESCE(max(version), 0) + 1 AS v FROM card_designs WHERE institution_id = app_institution_id()
            AND kind = $1::credential_kind AND credential_type_id IS NOT DISTINCT FROM $2::uuid`,
        [input.kind, input.typeId],
      );
      const id = randomUUID();
      const sha = templateSha256(template);
      const ins = await c.query<Row>(
        `INSERT INTO card_designs (id, institution_id, kind, credential_type_id, version, status, revision, template, template_sha256, created_by)
         VALUES ($1, app_institution_id(), $2::credential_kind, $3, $4, 'DRAFT', 1, $5::jsonb, $6, $7) RETURNING ${COLS}`,
        [id, input.kind, input.typeId, v.rows[0]!.v, JSON.stringify(template), sha, this.session.userId],
      );
      await this.audit(c, 'card_design.created', id, {
        designId: id,
        kind: input.kind,
        credentialTypeId: input.typeId,
        version: v.rows[0]!.v,
        from: fromLabel,
      });
      return toView(ins.rows[0]!, { template: true, warnings });
    });
  }

  private async loadTypeChecked(c: PoolClient, typeId: string, kind: Kind): Promise<string[]> {
    const t = await this.loadType(c, typeId);
    if (t.kind !== kind) throw badRequest('KIND_MISMATCH', 'The credential type has another kind');
    return t.keys;
  }

  /** Lock and return a design row, or 404. */
  private async lockRow(c: PoolClient, id: string): Promise<Row> {
    const r = await c.query<Row>(`SELECT ${COLS} FROM card_designs WHERE id = $1 AND institution_id = app_institution_id() FOR UPDATE`, [id]);
    if (!r.rows[0]) throw new NotFoundError();
    return r.rows[0];
  }

  async update(id: string, templateInput: unknown, expectedRevision: number): Promise<DesignView> {
    return this.db.withTenant(this.session, async (c) => {
      const row = await this.lockRow(c, id);
      if (row.status !== 'DRAFT') throw new AppError(409, 'DESIGN_NOT_DRAFT', 'Only a draft can be edited');
      if (row.revision !== expectedRevision) throw new AppError(409, 'REVISION_CONFLICT', 'The draft was changed elsewhere');
      const keys = row.credential_type_id ? (await this.loadType(c, row.credential_type_id)).keys : null;
      const { template, warnings } = await this.validate(c, templateInput, row.kind, keys);
      const sha = templateSha256(template);
      const u = await c.query<Row>(
        `UPDATE card_designs SET template = $2::jsonb, template_sha256 = $3, revision = revision + 1, updated_at = now()
          WHERE id = $1 AND institution_id = app_institution_id() RETURNING ${COLS}`,
        [id, JSON.stringify(template), sha],
      );
      await this.audit(c, 'card_design.updated', id, { designId: id, revision: u.rows[0]!.revision, templateSha256: sha });
      return toView(u.rows[0]!, { template: true, warnings });
    });
  }

  async discard(id: string): Promise<void> {
    await this.db.withTenant(this.session, async (c) => {
      const row = await this.lockRow(c, id);
      if (row.status !== 'DRAFT') throw new AppError(409, 'DESIGN_NOT_DRAFT', 'Only a draft can be discarded');
      await c.query(`DELETE FROM card_designs WHERE id = $1 AND institution_id = app_institution_id()`, [id]);
      await this.audit(c, 'card_design.discarded', id, { designId: id });
    });
  }

  async publish(id: string, expectedRevision: number) {
    return this.db.withTenant(this.session, async (c) => {
      await assertInstitutionActive(c);
      const peek = await c.query<{ kind: Kind; credential_type_id: string | null }>(
        `SELECT kind, credential_type_id FROM card_designs WHERE id = $1 AND institution_id = app_institution_id()`,
        [id],
      );
      if (!peek.rows[0]) throw new NotFoundError();
      await this.lockSlot(c, peek.rows[0].kind, peek.rows[0].credential_type_id);
      const row = await this.lockRow(c, id);
      if (row.status !== 'DRAFT') throw new AppError(409, 'DESIGN_NOT_DRAFT', 'Only a draft can be published');
      if (row.revision !== expectedRevision) throw new AppError(409, 'REVISION_CONFLICT', 'The draft was changed elsewhere');

      const keys = row.credential_type_id ? (await this.loadType(c, row.credential_type_id)).keys : null;
      // Re-validate now: an asset may have been deleted or rejected since the draft was saved.
      const { template, warnings } = await this.validate(c, row.template, row.kind, keys);
      if (warnings.length > 0) {
        throw new AppError(409, 'DESIGN_NOT_PUBLISHABLE', 'The design does not meet the publish rules', { details: warnings.slice(0, 100) });
      }

      const prev = await c.query<{ id: string }>(
        `UPDATE card_designs SET status = 'ARCHIVED', archived_at = now(), updated_at = now()
          WHERE institution_id = app_institution_id() AND kind = $1::credential_kind AND status = 'PUBLISHED'
            AND credential_type_id IS NOT DISTINCT FROM $2::uuid RETURNING id`,
        [row.kind, row.credential_type_id],
      );
      const archivedDesignId = prev.rows[0]?.id ?? null;
      const u = await c.query<Row>(
        `UPDATE card_designs SET status = 'PUBLISHED', published_by = $2, published_at = now(), updated_at = now()
          WHERE id = $1 AND institution_id = app_institution_id() RETURNING ${COLS}`,
        [id, this.session.userId],
      );
      await this.audit(c, 'card_design.published', id, {
        designId: id,
        version: row.version,
        templateSha256: templateSha256(template),
        archivedDesignId,
      });
      return { design: toView(u.rows[0]!, { template: true, warnings: [] }), archivedDesignId, kind: row.kind, typeId: row.credential_type_id };
    });
  }

  async revert(kind: Kind, typeId: string | null) {
    return this.db.withTenant(this.session, async (c) => {
      await assertInstitutionActive(c);
      if (typeId) await this.loadTypeChecked(c, typeId, kind);
      await this.lockSlot(c, kind, typeId);
      const prev = await c.query<{ id: string }>(
        `UPDATE card_designs SET status = 'ARCHIVED', archived_at = now(), updated_at = now()
          WHERE institution_id = app_institution_id() AND kind = $1::credential_kind AND status = 'PUBLISHED'
            AND credential_type_id IS NOT DISTINCT FROM $2::uuid RETURNING id`,
        [kind, typeId],
      );
      const archivedDesignId = prev.rows[0]?.id ?? null;
      if (archivedDesignId) {
        await this.audit(c, 'card_design.reverted', archivedDesignId, { kind, credentialTypeId: typeId, archivedDesignId });
      }
      return { reverted: archivedDesignId !== null, archivedDesignId };
    });
  }

  // --- previews --------------------------------------------------------------------------------------------------

  /** Validate and store the template for the worker's preview render. Real holder data is never involved. */
  async createPreview(kind: Kind, typeId: string | null, templateInput: unknown): Promise<{ previewId: string }> {
    return this.db.withTenant(this.session, async (c) => {
      const keys = typeId ? await this.loadTypeChecked(c, typeId, kind) : null;
      const { template, warnings } = await this.validate(c, templateInput, kind, keys);
      await c.query(`SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`, [`igaro.preview:${this.session.institutionId}`]);
      const pending = await c.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM card_design_previews
          WHERE institution_id = app_institution_id() AND status = 'PENDING' AND expires_at > now()`,
      );
      if (pending.rows[0]!.n >= MAX_PENDING_PREVIEWS) throw new RateLimitedError(10);
      const id = randomUUID();
      await c.query(
        `INSERT INTO card_design_previews (id, institution_id, kind, credential_type_id, template, warnings, created_by)
         VALUES ($1, app_institution_id(), $2::credential_kind, $3, $4::jsonb, $5::jsonb, $6)`,
        [id, kind, typeId, JSON.stringify(template), JSON.stringify(warnings), this.session.userId],
      );
      return { previewId: id }; // previews are not audited (no state change that matters, ADR 0052 R4)
    });
  }

  async markPreviewFailed(previewId: string): Promise<void> {
    await this.db.withTenant(this.session, async (c) => {
      await c.query(
        `UPDATE card_design_previews SET status = 'FAILED' WHERE id = $1 AND institution_id = app_institution_id() AND status = 'PENDING'`,
        [previewId],
      );
    });
  }

  async getPreview(previewId: string) {
    return this.db.withTenant(this.session, async (c) => {
      const r = await c.query<{ status: 'PENDING' | 'READY' | 'FAILED'; warnings: Issue[]; has_back: boolean }>(
        `SELECT status, warnings, (template->'back') IS NOT NULL AND jsonb_typeof(template->'back') = 'object' AS has_back
           FROM card_design_previews WHERE id = $1 AND institution_id = app_institution_id() AND expires_at > now()`,
        [previewId],
      );
      if (!r.rows[0]) throw new NotFoundError();
      return { status: r.rows[0].status, warnings: r.rows[0].warnings, hasBack: r.rows[0].has_back };
    });
  }
}

export interface DesignRoutesOptions {
  db: Db;
  storage: ObjectStorage | undefined;
  limiter: BrandingLimiter;
  rerender: CardRerenderQueue | undefined;
  previewQueue: CardPreviewQueue | undefined;
  log: FastifyBaseLogger;
  hashIp?: (ip: string | undefined) => string | undefined;
}

export function registerCardDesigns(app: FastifyInstance, o: DesignRoutesOptions): void {
  const ia = { preHandler: app.requireRole('INSTITUTION_ADMIN') };
  const repo = (req: FastifyRequest) => new CardDesignRepository(o.db, tenantScope(req), o.hashIp?.(req.ip) ?? null);
  const nostore = (reply: { header: (k: string, v: string) => unknown }) => void reply.header('Cache-Control', 'no-store');
  type P = { Params: { id: string } };
  const P = '/institution/card-designs';

  app.get(`${P}/built-ins`, ia, async (_req, reply) => {
    nostore(reply);
    return {
      items: BUILT_INS.map((b) => ({ id: b.id, kind: b.kind, canvas: b.canvas, name: b.name, template: b.template })),
    };
  });

  app.get(P, ia, async (req, reply) => {
    nostore(reply);
    const q = strictQuery(req.query, ['kind', 'credentialTypeId', 'status', 'limit', 'cursor']);
    const f: Parameters<CardDesignRepository['list']>[0] = { limit: parseLimit(q.limit) };
    if (q.kind !== undefined) f.kind = parseKind(q.kind);
    if (q.credentialTypeId !== undefined) {
      if (!isUuid(q.credentialTypeId)) throw badRequest('INVALID_CREDENTIAL_TYPE_ID', 'Invalid credentialTypeId');
      f.typeId = q.credentialTypeId.toLowerCase();
    }
    if (q.status !== undefined) {
      if (typeof q.status !== 'string' || !['DRAFT', 'PUBLISHED', 'ARCHIVED'].includes(q.status)) throw badRequest('INVALID_STATUS', 'Invalid status');
      f.status = q.status;
    }
    const cursor = parseCursor(q.cursor);
    if (cursor) f.cursor = cursor;
    return repo(req).list(f);
  });

  app.get(`${P}/effective`, ia, async (req, reply) => {
    nostore(reply);
    const q = strictQuery(req.query, ['kind', 'credentialTypeId']);
    return repo(req).effective(parseKind(q.kind), parseTypeId(q.credentialTypeId));
  });

  app.get<{ Params: { previewId: string } }>(`${P}/previews/:previewId`, ia, async (req, reply) => {
    nostore(reply);
    const scope = tenantScope(req);
    const previewId = uuidOr404(req.params.previewId);
    const p = await repo(req).getPreview(previewId);
    const out: { status: string; warnings: Issue[]; front?: string; back?: string } = { status: p.status, warnings: p.warnings };
    if (p.status === 'READY' && o.storage) {
      const base = `institutions/${scope.institutionId}/design-previews/${previewId}`;
      out.front = await o.storage.signedGetUrl(`${base}.png`, PREVIEW_URL_SECONDS);
      if (p.hasBack) out.back = await o.storage.signedGetUrl(`${base}-back.png`, PREVIEW_URL_SECONDS);
    }
    return out;
  });

  app.post(`${P}/preview`, ia, async (req, reply) => {
    nostore(reply);
    const scope = tenantScope(req);
    const b = strictBody(req.body, ['kind', 'credentialTypeId', 'template']);
    const kind = parseKind(b.kind);
    const typeId = parseTypeId(b.credentialTypeId);
    if (!('template' in b)) throw badRequest('BAD_REQUEST', 'Invalid request');
    await o.limiter.consume('previews', scope.institutionId);
    const r = repo(req);
    const { previewId } = await r.createPreview(kind, typeId, b.template);
    // The template stays in the tenant-scoped row; the job carries ids only. Watermark and sample data are the worker's.
    try {
      await o.previewQueue?.enqueue({ institutionId: scope.institutionId, previewId });
    } catch (err) {
      o.log.error({ event: 'card.preview_enqueue_failed', institutionId: scope.institutionId, errorClass: err instanceof Error ? err.name : 'UnknownError' }, 'preview could not be queued');
      await r.markPreviewFailed(previewId).catch(() => undefined);
      throw new AppError(503, 'QUEUE_UNAVAILABLE', 'The preview could not be queued');
    }
    return reply.status(202).send({ previewId });
  });

  app.post(`${P}/revert`, ia, async (req, reply) => {
    nostore(reply);
    const scope = tenantScope(req);
    const b = strictBody(req.body, ['kind', 'credentialTypeId']);
    const kind = parseKind(b.kind);
    const typeId = parseTypeId(b.credentialTypeId);
    await o.limiter.consume('writes', scope.institutionId);
    const out = await repo(req).revert(kind, typeId);
    let rerenderQueued = false;
    if (out.reverted) {
      o.log.info({ event: 'card_design.reverted', actorId: scope.userId, institutionId: scope.institutionId }, 'card design reverted');
      rerenderQueued = await enqueueRerenderAfterCommit(o.rerender, o.log, { institutionId: scope.institutionId, kind, credentialTypeId: typeId });
    }
    return { reverted: out.reverted, archivedDesignId: out.archivedDesignId, rerenderQueued };
  });

  app.post(P, ia, async (req, reply) => {
    nostore(reply);
    const b = strictBody(req.body, ['kind', 'credentialTypeId', 'from']);
    const kind = parseKind(b.kind);
    const typeId = parseTypeId(b.credentialTypeId);
    const f = strictBody(b.from, ['builtIn', 'designId', 'template']);
    const keys = Object.keys(f);
    if (keys.length !== 1) throw badRequest('BAD_REQUEST', 'Give exactly one of builtIn, designId or template');
    let from: Parameters<CardDesignRepository['create']>[0]['from'];
    if (keys[0] === 'builtIn') {
      if (typeof f.builtIn !== 'string') throw badRequest('UNKNOWN_BUILT_IN', 'Unknown built-in layout');
      from = { builtIn: f.builtIn };
    } else if (keys[0] === 'designId') from = { designId: uuidOr404(f.designId).toLowerCase() };
    else from = { template: f.template };
    const scope = tenantScope(req);
    const out = await repo(req).create({ kind, typeId, from });
    o.log.info({ event: 'card_design.created', actorId: scope.userId, institutionId: scope.institutionId, designId: out.id }, 'card design draft created');
    return reply.status(201).send(out);
  });

  app.get<P>(`${P}/:id`, ia, async (req, reply) => {
    nostore(reply);
    return repo(req).get(uuidOr404(req.params.id));
  });

  app.put<P>(`${P}/:id`, ia, async (req, reply) => {
    nostore(reply);
    const id = uuidOr404(req.params.id);
    const b = strictBody(req.body, ['template', 'expectedRevision']);
    if (!('template' in b)) throw badRequest('BAD_REQUEST', 'Invalid request');
    const scope = tenantScope(req);
    const out = await repo(req).update(id, b.template, parseRevision(b.expectedRevision));
    o.log.info({ event: 'card_design.updated', actorId: scope.userId, institutionId: scope.institutionId, designId: id }, 'card design draft saved');
    return out;
  });

  app.delete<P>(`${P}/:id`, ia, async (req, reply) => {
    nostore(reply);
    const id = uuidOr404(req.params.id);
    await repo(req).discard(id);
    return reply.status(204).send();
  });

  app.post<P>(`${P}/:id/publish`, ia, async (req, reply) => {
    nostore(reply);
    const id = uuidOr404(req.params.id);
    const scope = tenantScope(req);
    const b = strictBody(req.body, ['expectedRevision']);
    const rev = parseRevision(b.expectedRevision);
    await o.limiter.consume('writes', scope.institutionId);
    const out = await repo(req).publish(id, rev);
    o.log.info({ event: 'card_design.published', actorId: scope.userId, institutionId: scope.institutionId, designId: id }, 'card design published');
    const rerenderQueued = await enqueueRerenderAfterCommit(o.rerender, o.log, {
      institutionId: scope.institutionId,
      kind: out.kind,
      credentialTypeId: out.typeId,
    });
    return { design: out.design, archivedDesignId: out.archivedDesignId, rerenderQueued };
  });
}
