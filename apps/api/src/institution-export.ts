// Institution export (T-123, ADR 0075 D2, ADR 0080). Platform Admin only; contains personal data; never public.
//
//   POST /institutions/:id/export                        202 {exportId, status: QUEUED, queued}
//   GET  /institutions/:id/export/:exportId              {status: QUEUED|READY|FAILED|EXPIRED, ...}
//   POST /institutions/:id/export/:exportId/download     {url, fileName, expiresInSeconds} (short-lived signed URL)
//   POST /internal/export/start | /internal/export/page  service-authenticated (shared secret + peer CIDR), used by the worker
//
// The request writes the audit entry `institution.export_requested {exportId}` in the institution's chain (same transaction)
// and only then enqueues the worker job (ids only). The worker reads the data through the two internal routes, which answer
// only for an export id that has that audit entry, inside the institution's tenant scope (RLS plus an explicit
// app_institution_id() filter). The ZIP and a `status.json` go to the private bucket under exports/<institution>/<export>/;
// there is no table, so no migration. Downloads are audited too (`institution.export_downloaded`).
//
// Rows leave through explicit column lists. Never selected here: encrypted_private_key, verification_token,
// holder_token_hash, password hashes, session/invite/reset tokens, ip hashes, verification logs. DRAFT credentials and DRILL
// snapshots are never exported. Never logged: names, emails, URLs, keys; ids, counts and fixed codes only.
import { randomUUID } from 'node:crypto';
import type { FastifyBaseLogger, FastifyInstance, FastifyRequest } from 'fastify';
import type { PoolClient } from 'pg';
import { appendAudit } from './audit.js';
import type { AuthSession } from './auth.js';
import { isUuid, type Db, type PlatformSession, type TenantSession } from './db.js';
import { AppError, NotFoundError, RateLimitedError } from './errors.js';
import { internalAuthenticator } from './import-internal.js';
import type { InstitutionExportQueue } from './notifications.js';
import { PgRateLimiter } from './rate-limit.js';
import type { ObjectStorage } from './storage.js';

/** Same layout as the worker's exportStorageKeys (apps/worker/src/institution-export-job.ts). */
const exportKeys = (institutionId: string, exportId: string) => {
  const prefix = `exports/${institutionId}/${exportId}/`;
  return { zip: `${prefix}export.zip`, status: `${prefix}status.json` };
};

export const EXPORT_DOWNLOAD_URL_SECONDS = 300;
export const DEFAULT_EXPORT_LIMIT = { max: 5, windowSeconds: 3600 };
export const EXPORT_PAGE_MAX = 500;
const STATUS_MAX_BYTES = 64 * 1024;

export const EXPORT_SECTIONS = ['holders', 'credentials', 'credentialEvents', 'auditLog', 'auditHeads', 'credentialTypes', 'keys'] as const;
export type ExportSection = (typeof EXPORT_SECTIONS)[number];

const iso = (d: Date | null): string | null => (d ? d.toISOString() : null);

interface SectionDef {
  /** `$1` = cursor (null for the first page), `$2` = limit. Always filtered by app_institution_id(). */
  sql: string;
  cursor: (row: Record<string, unknown>) => string;
  map: (row: Record<string, unknown>, ctx: { slug: string }) => Record<string, unknown>;
}

const SECTIONS: Record<ExportSection, SectionDef> = {
  holders: {
    sql: `SELECT h.id, h.full_name, h.external_id, h.email, g.name AS group_name, h.photo_key, h.photo_sha256, h.archived_at, h.erased_at
            FROM credential_holders h
            LEFT JOIN holder_groups g ON g.id = h.group_id AND g.institution_id = h.institution_id
           WHERE h.institution_id = app_institution_id() AND ($1::uuid IS NULL OR h.id > $1::uuid)
           ORDER BY h.id LIMIT $2`,
    cursor: (r) => String(r.id),
    map: (r) => ({
      id: r.id,
      fullName: r.full_name,
      externalId: r.external_id,
      email: r.email,
      group: r.group_name,
      photoKey: r.photo_key, // internal: the worker uses it to fetch the photo and strips it from the file
      photoSha256: r.photo_sha256,
      archivedAt: iso(r.archived_at as Date | null),
      erasedAt: iso(r.erased_at as Date | null),
    }),
  },
  credentials: {
    sql: `SELECT c.id, c.credential_number, t.code AS type_code, c.status::text AS status,
                 COALESCE((SELECT max(e.created_at) FROM credential_events e
                            WHERE e.credential_id = c.id AND e.institution_id = c.institution_id
                              AND e.type IN ('ISSUED', 'SUSPENDED', 'REINSTATED', 'REVOKED', 'REISSUED')), c.issued_at) AS status_since,
                 c.issued_at, c.expires_at, s.credential_number AS superseded_by_number,
                 c.payload, c.data_hash, c.signature, c.issuer_kid, c.erased_at
            FROM credentials c
            JOIN credential_types t ON t.id = c.type_id AND t.institution_id = c.institution_id
            LEFT JOIN credentials s ON s.id = c.superseded_by AND s.institution_id = c.institution_id
           WHERE c.institution_id = app_institution_id() AND c.status <> 'DRAFT' AND ($1::uuid IS NULL OR c.id > $1::uuid)
           ORDER BY c.id LIMIT $2`,
    cursor: (r) => String(r.id),
    map: (r, ctx) => ({
      id: r.id,
      credentialNumber: r.credential_number,
      typeCode: r.type_code,
      status: r.status,
      statusSince: iso(r.status_since as Date | null),
      issuedAt: iso(r.issued_at as Date | null),
      expiresAt: iso(r.expires_at as Date | null),
      supersededBy: r.superseded_by_number,
      // Exactly the credential.json shape the holder downloads (GET /holder/:holderToken/credential.json, ADR 0091), so a line can be fed to the verify CLI.
      credentialJson: {
        payload: r.payload,
        dataHash: r.data_hash,
        signature: r.signature,
        kid: r.issuer_kid,
        publicKeysUrl: `/i/${ctx.slug}/keys.json`,
        erased: r.erased_at !== null,
      },
    }),
  },
  credentialEvents: {
    sql: `SELECT e.id, c.credential_number, e.type::text AS type, e.payload, e.created_at, e.seq::text AS seq_text
            FROM credential_events e
            JOIN credentials c ON c.id = e.credential_id AND c.institution_id = e.institution_id
           WHERE e.institution_id = app_institution_id() AND ($1::bigint IS NULL OR e.seq > $1::bigint)
           ORDER BY e.seq LIMIT $2`,
    cursor: (r) => String(r.seq_text),
    map: (r) => ({ id: r.id, credentialNumber: r.credential_number, type: r.type, payload: r.payload, createdAt: iso(r.created_at as Date) }),
  },
  auditLog: {
    // No `ip`: hashed IPs are left out of the export (D2). Time is the exact millisecond string the entry hash commits to.
    sql: `SELECT a.seq::text AS seq_text, a.actor_id, a.action, a.target_type, a.target_id, a.metadata,
                 to_char(a.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS created_text, a.prev_hash, a.entry_hash
            FROM audit_logs a
           WHERE a.institution_id = app_institution_id() AND ($1::bigint IS NULL OR a.seq > $1::bigint)
           ORDER BY a.seq LIMIT $2`,
    cursor: (r) => String(r.seq_text),
    map: (r) => ({
      seq: r.seq_text,
      actorId: r.actor_id,
      action: r.action,
      targetType: r.target_type,
      targetId: r.target_id,
      metadata: r.metadata,
      createdAt: r.created_text,
      prevHash: r.prev_hash,
      entryHash: r.entry_hash,
    }),
  },
  auditHeads: {
    sql: `SELECT h.day::text AS day_text, h.head_hash, h.signature, h.signer_kid, t.state AS ots_state, t.ots_proof
            FROM audit_head_hashes h
            LEFT JOIN LATERAL (SELECT x.state, x.ots_proof FROM audit_head_timestamps x WHERE x.head_id = h.id
                                ORDER BY (x.state = 'COMPLETE') DESC, x.created_at DESC LIMIT 1) t ON true
           WHERE h.institution_id = app_institution_id() AND ($1::date IS NULL OR h.day > $1::date)
           ORDER BY h.day LIMIT $2`,
    cursor: (r) => String(r.day_text),
    map: (r) => ({
      day: r.day_text,
      headHash: r.head_hash,
      signature: r.signature,
      signerKid: r.signer_kid,
      otsState: r.ots_state ?? null,
      otsProofBase64: r.ots_proof ? (r.ots_proof as Buffer).toString('base64') : null,
    }),
  },
  credentialTypes: {
    sql: `SELECT t.id, t.code, t.name, t.kind::text AS kind, t.attribute_schema, t.validity_days, t.created_at
            FROM credential_types t
           WHERE t.institution_id = app_institution_id() AND ($1::uuid IS NULL OR t.id > $1::uuid)
           ORDER BY t.id LIMIT $2`,
    cursor: (r) => String(r.id),
    map: (r) => ({
      id: r.id,
      code: r.code,
      name: r.name,
      kind: r.kind,
      attributeSchema: r.attribute_schema,
      validityDays: r.validity_days,
      createdAt: iso(r.created_at as Date),
    }),
  },
  keys: {
    // Public columns only: the encrypted private key is never selected.
    sql: `SELECT k.kid, k.algorithm, k.public_key, k.status::text AS status, k.created_at, k.retired_at
            FROM institution_keys k
           WHERE k.institution_id = app_institution_id() AND ($1::text IS NULL OR k.kid > $1::text)
           ORDER BY k.kid LIMIT $2`,
    cursor: (r) => String(r.kid),
    map: (r) => ({
      kid: r.kid,
      alg: 'Ed25519',
      publicKey: r.public_key,
      status: r.status,
      createdAt: iso(r.created_at as Date),
      retiredAt: iso(r.retired_at as Date | null),
    }),
  },
};

const CURSOR_RE: Record<ExportSection, RegExp> = {
  holders: /^[0-9a-f-]{36}$/i,
  credentials: /^[0-9a-f-]{36}$/i,
  credentialEvents: /^\d{1,18}$/,
  auditLog: /^\d{1,18}$/,
  auditHeads: /^\d{4}-\d{2}-\d{2}$/,
  credentialTypes: /^[0-9a-f-]{36}$/i,
  keys: /^[A-Za-z0-9._-]{1,64}$/,
};

export interface ExportStatusView {
  exportId: string;
  status: 'QUEUED' | 'READY' | 'FAILED' | 'EXPIRED';
  fileName?: string;
  bytes?: number;
  sha256?: string;
  counts?: Record<string, number>;
  generatedAt?: string;
  expiresAt?: string;
  code?: string;
}

export interface InstitutionExportOptions {
  queue?: InstitutionExportQueue | undefined;
  storage?: ObjectStorage | undefined;
  log: FastifyBaseLogger;
  hashIp?: (ip: string | undefined) => string | undefined;
  limit?: { max: number; windowSeconds: number };
  now?: () => Date;
}

const platformScope = (req: FastifyRequest): PlatformSession => {
  const s: AuthSession | null = req.session;
  if (!s || s.kind !== 'platform') throw new AppError(403, 'FORBIDDEN', 'Insufficient role');
  return { kind: 'platform', userId: s.userId };
};

export class InstitutionExportService {
  private readonly limiter: PgRateLimiter;

  constructor(
    private readonly db: Db,
    private readonly o: InstitutionExportOptions,
  ) {
    const l = o.limit ?? DEFAULT_EXPORT_LIMIT;
    // Fail closed: an export hands over personal data, so an unreachable counter store refuses.
    this.limiter = new PgRateLimiter({ db, family: 'institution-export', max: l.max, windowSeconds: l.windowSeconds, onError: 'closed' });
  }

  private async assertInstitution(c: PoolClient, id: string): Promise<void> {
    const r = await c.query(`SELECT 1 FROM institutions WHERE id = $1`, [id]);
    if (!r.rowCount) throw new NotFoundError();
  }

  private async assertRequested(c: PoolClient, institutionId: string, exportId: string): Promise<void> {
    const r = await c.query(
      `SELECT 1 FROM audit_logs WHERE institution_id = $1 AND action = 'institution.export_requested' AND target_id = $2 LIMIT 1`,
      [institutionId, exportId],
    );
    if (!r.rowCount) throw new NotFoundError();
  }

  async request(scope: PlatformSession, institutionId: string, ip?: string): Promise<{ exportId: string; status: 'QUEUED'; queued: boolean }> {
    if (!isUuid(institutionId)) throw new NotFoundError();
    if (!this.o.queue || !this.o.storage) throw new AppError(503, 'EXPORT_UNAVAILABLE', 'Exports are not available right now');
    const wait = await this.limiter.consume(institutionId);
    if (wait > 0) throw new RateLimitedError(wait);
    const exportId = randomUUID();
    await this.db.withTenant(scope, async (c) => {
      await this.assertInstitution(c, institutionId);
      await appendAudit(c, {
        institutionId,
        actorId: scope.userId,
        action: 'institution.export_requested',
        targetType: 'institution_export',
        targetId: exportId,
        metadata: { exportId },
        ip: this.o.hashIp?.(ip),
      });
    });
    // After commit. A refused enqueue does not undo the request; the Platform Admin simply asks again.
    let queued = true;
    try {
      await this.o.queue.enqueue({ institutionId, exportId });
    } catch {
      queued = false;
      this.o.log.error({ event: 'institution.export_enqueue_failed', institutionId, exportId }, 'export enqueue failed');
    }
    return { exportId, status: 'QUEUED', queued };
  }

  private async readStatus(institutionId: string, exportId: string): Promise<ExportStatusView> {
    const storage = this.o.storage;
    if (!storage) throw new AppError(503, 'EXPORT_UNAVAILABLE', 'Exports are not available right now');
    let raw: Buffer | null;
    try {
      raw = await storage.get(exportKeys(institutionId, exportId).status, STATUS_MAX_BYTES);
    } catch {
      throw new AppError(503, 'EXPORT_UNAVAILABLE', 'Exports are not available right now');
    }
    if (!raw) return { exportId, status: 'QUEUED' };
    let f: Record<string, unknown>;
    try {
      f = JSON.parse(raw.toString('utf8')) as Record<string, unknown>;
    } catch {
      return { exportId, status: 'FAILED', code: 'EXPORT_FAILED' };
    }
    const expires = typeof f.expiresAt === 'string' ? Date.parse(f.expiresAt) : Number.NaN;
    if (!Number.isFinite(expires) || expires <= (this.o.now?.() ?? new Date()).getTime()) return { exportId, status: 'EXPIRED' };
    const base = {
      exportId,
      generatedAt: String(f.generatedAt),
      expiresAt: String(f.expiresAt),
    };
    if (f.state === 'READY' && typeof f.fileName === 'string' && typeof f.bytes === 'number' && typeof f.sha256 === 'string') {
      return {
        ...base,
        status: 'READY',
        fileName: f.fileName,
        bytes: f.bytes,
        sha256: f.sha256,
        ...(typeof f.counts === 'object' && f.counts !== null ? { counts: f.counts as Record<string, number> } : {}),
      };
    }
    return { ...base, status: 'FAILED', code: typeof f.code === 'string' ? f.code : 'EXPORT_FAILED' };
  }

  async status(scope: PlatformSession, institutionId: string, exportId: string): Promise<ExportStatusView> {
    if (!isUuid(institutionId) || !isUuid(exportId)) throw new NotFoundError();
    await this.db.withTenant(scope, async (c) => {
      await this.assertInstitution(c, institutionId);
      await this.assertRequested(c, institutionId, exportId);
    });
    return this.readStatus(institutionId, exportId);
  }

  async download(scope: PlatformSession, institutionId: string, exportId: string, ip?: string): Promise<{ url: string; fileName: string; expiresInSeconds: number }> {
    if (!isUuid(institutionId) || !isUuid(exportId)) throw new NotFoundError();
    await this.db.withTenant(scope, async (c) => {
      await this.assertInstitution(c, institutionId);
      await this.assertRequested(c, institutionId, exportId);
    });
    const st = await this.readStatus(institutionId, exportId);
    if (st.status !== 'READY' || !st.fileName) throw new NotFoundError();
    let url: string;
    try {
      url = await this.o.storage!.signedGetUrl(exportKeys(institutionId, exportId).zip, EXPORT_DOWNLOAD_URL_SECONDS);
    } catch {
      throw new AppError(503, 'EXPORT_UNAVAILABLE', 'Exports are not available right now');
    }
    // The download is audited (it hands over personal data). The URL is a bearer credential: never logged or audited.
    await this.db.withTenant(scope, async (c) => {
      await appendAudit(c, {
        institutionId,
        actorId: scope.userId,
        action: 'institution.export_downloaded',
        targetType: 'institution_export',
        targetId: exportId,
        metadata: { exportId },
        ip: this.o.hashIp?.(ip),
      });
    });
    return { url, fileName: st.fileName, expiresInSeconds: EXPORT_DOWNLOAD_URL_SECONDS };
  }

  // ---- internal (worker) side -------------------------------------------------------------------------------------

  async internalStart(scope: TenantSession, exportId: string): Promise<Record<string, unknown>> {
    return this.db.withTenant(scope, async (c) => {
      await c.query(`SELECT set_config('statement_timeout', $1, true)`, [String(INTERNAL_EXPORT_STATEMENT_MS)]);
      await this.assertRequested(c, scope.institutionId, exportId);
      const inst = (
        await c.query<{ id: string; slug: string; name: string }>(
          `SELECT id, slug, name FROM institutions WHERE id = app_institution_id()`,
        )
      ).rows[0];
      if (!inst) throw new NotFoundError();
      // Only the FINAL snapshot (one per institution, ever). A DRILL is never selected here.
      const snap = (
        await c.query<{ storage_prefix: string; snapshot_sha256: string; as_of: Date }>(
          `SELECT storage_prefix, snapshot_sha256, as_of FROM continuity_snapshots WHERE institution_id = app_institution_id() AND final`,
        )
      ).rows[0];
      return {
        institution: { id: inst.id, slug: inst.slug, name: inst.name },
        finalSnapshot: snap ? { prefix: snap.storage_prefix, snapshotSha256: snap.snapshot_sha256, asOf: snap.as_of.toISOString() } : null,
      };
    });
  }

  async internalPage(scope: TenantSession, exportId: string, section: ExportSection, after: string | null, limit: number): Promise<{ rows: Record<string, unknown>[]; next: string | null }> {
    const def = SECTIONS[section];
    return this.db.withTenant(scope, async (c) => {
      await c.query(`SELECT set_config('statement_timeout', $1, true)`, [String(INTERNAL_EXPORT_STATEMENT_MS)]);
      await this.assertRequested(c, scope.institutionId, exportId);
      const slug = (await c.query<{ slug: string }>(`SELECT slug FROM institutions WHERE id = app_institution_id()`)).rows[0]?.slug;
      if (!slug) throw new NotFoundError();
      const r = await c.query<Record<string, unknown>>(def.sql, [after, limit + 1]);
      const more = r.rows.length > limit;
      const rows = more ? r.rows.slice(0, limit) : r.rows;
      const last = rows[rows.length - 1];
      return { rows: rows.map((x) => def.map(x, { slug })), next: more && last ? def.cursor(last) : null };
    });
  }
}

const bad = (code: string, message: string) => new AppError(400, code, message);

/** Ids are stored and keyed in lower case (randomUUID, storage keys, audit target ids); isUuid accepts any case. */
const lower = (v: string): string => (typeof v === 'string' ? v.toLowerCase() : v);

/** Server-side statement limit and a wall-clock limit for the worker's routes (ADR 0081). */
export const INTERNAL_EXPORT_STATEMENT_MS = 20_000;
export const INTERNAL_EXPORT_ROUTE_MS = 30_000;
export async function withRouteTimeout<T>(ms: number, work: Promise<T>): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const limit = new Promise<never>((_, rej) => {
    timer = setTimeout(() => rej(new AppError(503, 'EXPORT_TIMEOUT', 'Export read timed out')), ms);
  });
  try {
    return await Promise.race([work, limit]);
  } finally {
    clearTimeout(timer);
  }
}

function bodyObject(body: unknown, allowed: string[]): Record<string, unknown> {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw bad('BAD_REQUEST', 'Invalid request');
  const b = body as Record<string, unknown>;
  if (Object.keys(b).some((k) => !allowed.includes(k))) throw bad('UNKNOWN_PROPERTY', 'Unknown property');
  return b;
}

export function registerInstitutionExport(app: FastifyInstance, svc: InstitutionExportService, log: FastifyBaseLogger): void {
  const pa = { preHandler: app.requireRole('PLATFORM_ADMIN') };
  const noStore = (reply: { header: (k: string, v: string) => unknown }) => void reply.header('Cache-Control', 'no-store');

  app.post('/institutions/:id/export', pa, async (req, reply) => {
    noStore(reply);
    if (req.body !== undefined && req.body !== null && Object.keys(bodyObject(req.body, [])).length > 0) throw bad('BAD_REQUEST', 'Invalid request');
    const scope = platformScope(req);
    const id = lower((req.params as { id: string }).id);
    const out = await svc.request(scope, id, req.ip);
    log.info({ event: 'institution.export_requested', actorId: scope.userId, institutionId: id, exportId: out.exportId, queued: out.queued }, 'institution export requested');
    return reply.status(202).send(out);
  });

  app.get('/institutions/:id/export/:exportId', pa, async (req, reply) => {
    noStore(reply);
    const p = req.params as { id: string; exportId: string };
    return svc.status(platformScope(req), lower(p.id), lower(p.exportId));
  });

  // POST, not GET (ADR 0081): it writes the audit entry, and a GET with a side effect can be fired by a prefetch or a link.
  // A plain GET on this path is 404 (no route) and writes nothing.
  app.post('/institutions/:id/export/:exportId/download', pa, async (req, reply) => {
    noStore(reply);
    void reply.header('Referrer-Policy', 'no-referrer');
    if (req.body !== undefined && req.body !== null && Object.keys(bodyObject(req.body, [])).length > 0) throw bad('BAD_REQUEST', 'Invalid request');
    const scope = platformScope(req);
    const p = req.params as { id: string; exportId: string };
    const id = lower(p.id);
    const exportId = lower(p.exportId);
    const out = await svc.download(scope, id, exportId, req.ip);
    log.info({ event: 'institution.export_downloaded', actorId: scope.userId, institutionId: id, exportId }, 'institution export download link issued');
    return out;
  });
}

export interface InternalExportOptions {
  token: string;
  allowedCidrs?: string[] | undefined;
}

/** Worker-only routes. Same private-listener rules as the internal import routes (ADR 0035). */
export function registerInternalExport(app: FastifyInstance, svc: InstitutionExportService, o: InternalExportOptions): void {
  const authenticate = internalAuthenticator(o.token, o.allowedCidrs);
  const scopeOf = (b: Record<string, unknown>): { scope: TenantSession; exportId: string } => {
    if (!isUuid(b.institutionId) || !isUuid(b.exportId)) throw new NotFoundError();
    return {
      scope: { kind: 'tenant', userId: '00000000-0000-4000-8000-000000000000', institutionId: lower(b.institutionId) },
      exportId: lower(b.exportId),
    };
  };
  void app.register(async (sub) => {
    sub.addHook('onRequest', authenticate);

    sub.post('/internal/export/start', async (req, reply) => {
      void reply.header('Cache-Control', 'no-store');
      const { scope, exportId } = scopeOf(bodyObject(req.body, ['institutionId', 'exportId']));
      return withRouteTimeout(INTERNAL_EXPORT_ROUTE_MS, svc.internalStart(scope, exportId));
    });

    sub.post('/internal/export/page', async (req, reply) => {
      void reply.header('Cache-Control', 'no-store');
      const b = bodyObject(req.body, ['institutionId', 'exportId', 'section', 'after', 'limit']);
      const { scope, exportId } = scopeOf(b);
      const section = b.section;
      if (typeof section !== 'string' || !(EXPORT_SECTIONS as readonly string[]).includes(section)) throw bad('INVALID_SECTION', 'Invalid section');
      const sec = section as ExportSection;
      let after: string | null = null;
      if (b.after !== null && b.after !== undefined) {
        if (typeof b.after !== 'string' || !CURSOR_RE[sec].test(b.after)) throw bad('INVALID_CURSOR', 'Invalid cursor');
        after = b.after;
      }
      let limit = EXPORT_PAGE_MAX;
      if (b.limit !== undefined) {
        if (typeof b.limit !== 'number' || !Number.isInteger(b.limit) || b.limit < 1 || b.limit > EXPORT_PAGE_MAX) throw bad('INVALID_LIMIT', 'Invalid limit');
        limit = b.limit;
      }
      return withRouteTimeout(INTERNAL_EXPORT_ROUTE_MS, svc.internalPage(scope, exportId, sec, after, limit));
    });
  });
}
