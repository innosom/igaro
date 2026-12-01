// Design asset uploads, stage 1 (T-075, ADR 0052 (d)): POST/GET/DELETE /institution/design-assets. The API checks the
// magic bytes and header size, stores the source privately (quarantine), inserts a PROCESSING row and enqueues
// `design.asset.process`. Processing (sanitising, rasterising, QR scan, luminance grid) is the worker's job (T-076): the
// API never decodes pixels and never serves an original. Responses never carry a storage key.
import { randomUUID } from 'node:crypto';
import multipart from '@fastify/multipart';
import { CANVASES, type Canvas } from '@igaro/card-design';
import type { FastifyBaseLogger, FastifyInstance, FastifyRequest } from 'fastify';
import type { PoolClient } from 'pg';
import { appendAudit } from './audit.js';
import {
  BrandingLimiter,
  CURSOR_TS_SQL,
  badRequest,
  makeCursor,
  parseCursor,
  parseLimit,
  strictQuery,
  tenantScope,
  uuidOr404,
} from './branding-common.js';
import type { Db, TenantSession } from './db.js';
import {
  MAX_SVG_BYTES,
  rasterSize,
  sizeIsAllowed,
  sizeIsValid,
  sniffDesignFile,
  svgIsPlausible,
  type DesignFileType,
} from './design-file.js';
import { AppError, NotFoundError } from './errors.js';
import { assertInstitutionActive } from './institution-guard.js';
import type { DesignAssetQueue } from './notifications.js';
import { StorageError, type ObjectStorage } from './storage.js';

export const DEFAULT_DESIGN_ASSET_MAX_BYTES = 10 * 1024 * 1024;
export const MAX_ASSETS_KEPT = 100;
export const MAX_ASSETS_PROCESSING = 5;
export const ASSET_URL_SECONDS = 300;
const PURPOSES = ['LOGO', 'LOGO_DARK', 'BACKGROUND'] as const;
type Purpose = (typeof PURPOSES)[number];
const STATUSES = ['PROCESSING', 'READY', 'REJECTED'] as const;

const UNSUPPORTED_MESSAGE = 'This file type is not supported. Export your design as PDF or PNG and upload that file.';

interface Row {
  id: string;
  purpose: Purpose;
  canvas: Canvas | null;
  source_type: DesignFileType;
  status: 'PROCESSING' | 'READY' | 'REJECTED';
  rejection_code: string | null;
  original_filename: string | null;
  width_px: number | null;
  height_px: number | null;
  sha256: string | null;
  output_key: string | null;
  created_at: Date;
  processed_at: Date | null;
  created_cursor: string;
}

// output_key is selected for the signed URL and the in-use check only; toView never copies it.
const COLS = `id, purpose, canvas, source_type, status, rejection_code, original_filename, width_px, height_px, sha256,
  output_key, created_at, processed_at, ${CURSOR_TS_SQL('created_at')} AS created_cursor`;

export interface AssetView {
  id: string;
  purpose: Purpose;
  canvas: Canvas | null;
  sourceType: DesignFileType;
  status: 'PROCESSING' | 'READY' | 'REJECTED';
  rejectionCode: string | null;
  originalFilename: string | null;
  widthPx: number | null;
  heightPx: number | null;
  sha256: string | null;
  createdAt: string;
  processedAt: string | null;
  url?: string;
}

const toView = (r: Row): AssetView => ({
  id: r.id,
  purpose: r.purpose,
  canvas: r.canvas,
  sourceType: r.source_type,
  status: r.status,
  rejectionCode: r.rejection_code,
  originalFilename: r.original_filename,
  widthPx: r.width_px,
  heightPx: r.height_px,
  sha256: r.sha256,
  createdAt: r.created_at.toISOString(),
  processedAt: r.processed_at ? r.processed_at.toISOString() : null,
});

export const sourceKey = (institutionId: string, assetId: string): string =>
  `institutions/${institutionId}/design-assets/${assetId}/source`;

/** Display-only name: last path segment, no control or format characters, at most 200 characters. */
export function sanitiseFilename(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const base = raw.split(/[\\/]/).pop() ?? '';
  const clean = [...base.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, '').trim()].slice(0, 200).join('');
  return clean.length > 0 ? clean : null;
}

export class DesignAssetRepository {
  constructor(
    private readonly db: Db,
    private readonly session: TenantSession,
    private readonly ipHash: string | null = null,
  ) {}

  private audit(c: PoolClient, action: string, assetId: string, metadata: Record<string, unknown>) {
    return appendAudit(c, {
      institutionId: this.session.institutionId,
      actorId: this.session.userId,
      action,
      targetType: 'design_asset',
      targetId: assetId,
      metadata,
      ip: this.ipHash,
    });
  }

  private async assertQuota(c: PoolClient): Promise<void> {
    const r = await c.query<{ kept: number; pending: number }>(
      `SELECT count(*)::int AS kept, (count(*) FILTER (WHERE status = 'PROCESSING'))::int AS pending
         FROM design_assets WHERE institution_id = app_institution_id()`,
    );
    const { kept, pending } = r.rows[0]!;
    if (kept >= MAX_ASSETS_KEPT) throw new AppError(409, 'TOO_MANY_ASSETS', 'Delete some uploaded files first');
    if (pending >= MAX_ASSETS_PROCESSING) throw new AppError(409, 'TOO_MANY_PENDING', 'Wait for the current uploads to finish');
  }

  /** Early check before the body is read: suspended institution and quotas. insert() re-checks under a lock. */
  async preflight(): Promise<void> {
    await this.db.withTenant(this.session, async (c) => {
      await assertInstitutionActive(c);
      await this.assertQuota(c);
    });
  }

  async insert(a: {
    id: string;
    purpose: Purpose;
    canvas: Canvas | null;
    sourceType: DesignFileType;
    filename: string | null;
  }): Promise<AssetView> {
    return this.db.withTenant(this.session, async (c) => {
      await assertInstitutionActive(c);
      await c.query(`SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`, [`igaro.design-assets:${this.session.institutionId}`]);
      await this.assertQuota(c);
      const r = await c.query<Row>(
        `INSERT INTO design_assets (id, institution_id, purpose, canvas, source_type, status, original_filename, created_by)
         VALUES ($1, app_institution_id(), $2::design_asset_purpose, $3::design_canvas, $4::design_source_type, 'PROCESSING', $5, $6)
         RETURNING ${COLS}`,
        [a.id, a.purpose, a.canvas, a.sourceType, a.filename, this.session.userId],
      );
      // The file name is display-only: never in audit metadata (ADR 0052 B26).
      await this.audit(c, 'design_asset.uploaded', a.id, { assetId: a.id, purpose: a.purpose, sourceType: a.sourceType, canvas: a.canvas });
      return toView(r.rows[0]!);
    });
  }

  /** The job could not be queued: remove the row again (the API role may delete) and record it. */
  async removeAfterQueueFailure(id: string): Promise<void> {
    await this.db.withTenant(this.session, async (c) => {
      const d = await c.query(`DELETE FROM design_assets WHERE id = $1 AND institution_id = app_institution_id() AND status = 'PROCESSING'`, [id]);
      if (d.rowCount) await this.audit(c, 'design_asset.deleted', id, { assetId: id });
    });
  }

  async list(q: { purpose?: string; status?: string; limit: number; cursor?: { createdAt: string; id: string } }) {
    const where = ['institution_id = app_institution_id()'];
    const params: unknown[] = [];
    const p = (v: unknown) => {
      params.push(v);
      return `$${params.length}`;
    };
    if (q.purpose) where.push(`purpose = ${p(q.purpose)}::design_asset_purpose`);
    if (q.status) where.push(`status = ${p(q.status)}::design_asset_status`);
    if (q.cursor) where.push(`(created_at, id) < (${p(q.cursor.createdAt)}::timestamp AT TIME ZONE 'UTC', ${p(q.cursor.id)}::uuid)`);
    return this.db.withTenant(this.session, async (c) => {
      const r = await c.query<Row>(
        `SELECT ${COLS} FROM design_assets WHERE ${where.join(' AND ')} ORDER BY created_at DESC, id DESC LIMIT ${q.limit + 1}`,
        params,
      );
      const page = r.rows.slice(0, q.limit);
      const last = page[page.length - 1];
      return { items: page.map(toView), nextCursor: r.rows.length > q.limit && last ? makeCursor(last.created_cursor, last.id) : null };
    });
  }

  /** The view plus the output key (for the signed URL only; the caller must not return the key). */
  async get(id: string): Promise<{ view: AssetView; outputKey: string | null }> {
    return this.db.withTenant(this.session, async (c) => {
      const r = await c.query<Row>(`SELECT ${COLS} FROM design_assets WHERE id = $1 AND institution_id = app_institution_id()`, [id]);
      if (!r.rows[0]) throw new NotFoundError();
      return { view: toView(r.rows[0]), outputKey: r.rows[0].output_key };
    });
  }

  /** Delete the row unless something uses it. Returns the object keys to remove after commit. */
  async remove(id: string): Promise<string[]> {
    return this.db.withTenant(this.session, async (c) => {
      const r = await c.query<Row>(`SELECT ${COLS} FROM design_assets WHERE id = $1 AND institution_id = app_institution_id()`, [id]); // no FOR UPDATE: the API role has no UPDATE grant
      const row = r.rows[0];
      if (!row) throw new NotFoundError();
      const inTheme = row.output_key
        ? await c.query(`SELECT 1 FROM institutions WHERE id = app_institution_id() AND (logo_key = $1 OR logo_dark_key = $1)`, [row.output_key])
        : { rowCount: 0 };
      const inDesign = await c.query(
        `SELECT 1 FROM card_designs WHERE institution_id = app_institution_id() AND status IN ('DRAFT', 'PUBLISHED')
            AND (lower(template->'front'->>'backgroundAssetId') = $1 OR lower(template->'back'->>'backgroundAssetId') = $1) LIMIT 1`,
        [id.toLowerCase()],
      );
      if (inTheme.rowCount || inDesign.rowCount) throw new AppError(409, 'ASSET_IN_USE', 'The file is in use by the theme or a design');
      await c.query(`DELETE FROM design_assets WHERE id = $1 AND institution_id = app_institution_id()`, [id]);
      await this.audit(c, 'design_asset.deleted', id, { assetId: id });
      return [sourceKey(this.session.institutionId, id), ...(row.output_key ? [row.output_key] : [])];
    });
  }
}

export interface AssetRoutesOptions {
  db: Db;
  storage: ObjectStorage | undefined;
  queue: DesignAssetQueue | undefined;
  limiter: BrandingLimiter;
  maxBytes: number;
  log: FastifyBaseLogger;
  hashIp?: (ip: string | undefined) => string | undefined;
}

async function readUpload(req: FastifyRequest): Promise<{ bytes: Buffer; filename: string | null }> {
  if (!req.isMultipart()) throw new AppError(415, 'UNSUPPORTED_MEDIA_TYPE', 'Expected multipart/form-data');
  try {
    const part = await req.file();
    if (!part || part.fieldname !== 'file') throw badRequest('BAD_REQUEST', 'Expected one file field named "file"');
    const bytes = await part.toBuffer();
    if (part.file.truncated) throw new AppError(413, 'PAYLOAD_TOO_LARGE', 'The file is too large');
    return { bytes, filename: sanitiseFilename(part.filename) };
  } catch (e) {
    if (e instanceof AppError) throw e;
    if ((e as { code?: string }).code === 'FST_REQ_FILE_TOO_LARGE') throw new AppError(413, 'PAYLOAD_TOO_LARGE', 'The file is too large');
    throw badRequest('BAD_REQUEST', 'Invalid upload');
  }
}

export function registerDesignAssets(app: FastifyInstance, o: AssetRoutesOptions): void {
  const ia = { preHandler: app.requireRole('INSTITUTION_ADMIN') };
  const repo = (req: FastifyRequest) => new DesignAssetRepository(o.db, tenantScope(req), o.hashIp?.(req.ip) ?? null);
  const nostore = (reply: { header: (k: string, v: string) => unknown }) => void reply.header('Cache-Control', 'no-store');
  const P = '/institution/design-assets';

  // Multipart is registered only in this encapsulated scope, so no other branding route accepts uploads.
  void app.register(async (sub) => {
    await sub.register(multipart, { limits: { fileSize: o.maxBytes, files: 1, fields: 0, parts: 2, headerPairs: 20 } });

    sub.post(P, ia, async (req, reply) => {
      nostore(reply);
      const scope = tenantScope(req);
      const q = strictQuery(req.query, ['purpose', 'canvas']);
      if (typeof q.purpose !== 'string' || !(PURPOSES as readonly string[]).includes(q.purpose)) {
        throw badRequest('INVALID_PURPOSE', 'purpose must be LOGO, LOGO_DARK or BACKGROUND');
      }
      const purpose = q.purpose as Purpose;
      let canvas: Canvas | null = null;
      if (purpose === 'BACKGROUND') {
        if (q.canvas === undefined) throw badRequest('CANVAS_REQUIRED', 'canvas is required for a background');
        if (typeof q.canvas !== 'string' || !(CANVASES as string[]).includes(q.canvas)) throw badRequest('INVALID_CANVAS', 'Invalid canvas');
        canvas = q.canvas as Canvas;
      } else if (q.canvas !== undefined) throw badRequest('INVALID_CANVAS', 'canvas only applies to a background');

      if (!o.storage) throw new AppError(503, 'STORAGE_UNAVAILABLE', 'File storage is not available');
      await o.limiter.consume('uploads', scope.institutionId);
      await repo(req).preflight(); // suspended institution and quotas, before the body is read

      const { bytes, filename } = await readUpload(req);
      if (bytes.length === 0) throw badRequest('BAD_REQUEST', 'Empty file');
      const type = sniffDesignFile(bytes);
      if (!type || (type === 'PDF' && purpose !== 'BACKGROUND')) throw new AppError(415, 'UNSUPPORTED_DESIGN_FILE', UNSUPPORTED_MESSAGE);
      if (type === 'SVG') {
        if (bytes.length > MAX_SVG_BYTES) throw new AppError(413, 'PAYLOAD_TOO_LARGE', 'The SVG file is too large');
        if (!svgIsPlausible(bytes)) throw badRequest('INVALID_IMAGE', 'The file is damaged');
      } else if (type !== 'PDF') {
        const size = rasterSize(bytes, type);
        if (!size || !sizeIsValid(size)) throw badRequest('INVALID_IMAGE', 'The file is damaged');
        if (!sizeIsAllowed(size)) throw badRequest('IMAGE_TOO_LARGE', 'The image is larger than 6000 x 6000 pixels or 36 megapixels');
      }

      const id = randomUUID();
      const key = sourceKey(scope.institutionId, id);
      try {
        // The content type is fixed on purpose: the client's is never trusted and the original is never served.
        await o.storage.put(key, bytes, 'application/octet-stream');
      } catch (e) {
        if (!(e instanceof StorageError)) throw e;
        o.log.error({ event: 'design_asset.store_failed', institutionId: scope.institutionId }, 'design asset store failed');
        throw new AppError(503, 'STORAGE_UNAVAILABLE', 'File storage is not available');
      }
      let view: AssetView;
      try {
        view = await repo(req).insert({ id, purpose, canvas, sourceType: type, filename });
      } catch (e) {
        await o.storage.delete(key).catch(() => undefined);
        throw e;
      }
      try {
        await o.queue?.enqueue({ institutionId: scope.institutionId, assetId: id });
      } catch (err) {
        o.log.error({ event: 'design_asset.enqueue_failed', institutionId: scope.institutionId, assetId: id, errorClass: err instanceof Error ? err.name : 'UnknownError' }, 'design asset job could not be queued');
        await repo(req).removeAfterQueueFailure(id).catch(() => undefined);
        await o.storage.delete(key).catch(() => undefined);
        throw new AppError(503, 'QUEUE_UNAVAILABLE', 'The file could not be queued for processing');
      }
      o.log.info({ event: 'design_asset.uploaded', actorId: scope.userId, institutionId: scope.institutionId, assetId: id }, 'design asset uploaded');
      return reply.status(202).send(view);
    });
  });

  app.get(P, ia, async (req, reply) => {
    nostore(reply);
    const q = strictQuery(req.query, ['purpose', 'status', 'limit', 'cursor']);
    const f: Parameters<DesignAssetRepository['list']>[0] = { limit: parseLimit(q.limit) };
    if (q.purpose !== undefined) {
      if (typeof q.purpose !== 'string' || !(PURPOSES as readonly string[]).includes(q.purpose)) throw badRequest('INVALID_PURPOSE', 'Invalid purpose');
      f.purpose = q.purpose;
    }
    if (q.status !== undefined) {
      if (typeof q.status !== 'string' || !(STATUSES as readonly string[]).includes(q.status)) throw badRequest('INVALID_STATUS', 'Invalid status');
      f.status = q.status;
    }
    const cursor = parseCursor(q.cursor);
    if (cursor) f.cursor = cursor;
    return repo(req).list(f);
  });

  app.get<{ Params: { id: string } }>(`${P}/:id`, ia, async (req, reply) => {
    nostore(reply);
    const { view, outputKey } = await repo(req).get(uuidOr404(req.params.id));
    if (view.status === 'READY' && outputKey && o.storage) {
      try {
        return { ...view, url: await o.storage.signedGetUrl(outputKey, ASSET_URL_SECONDS) };
      } catch {
        return view; // a signing failure must not hide the asset
      }
    }
    return view;
  });

  app.delete<{ Params: { id: string } }>(`${P}/:id`, ia, async (req, reply) => {
    nostore(reply);
    const scope = tenantScope(req);
    const id = uuidOr404(req.params.id);
    const keys = await repo(req).remove(id);
    for (const k of keys) {
      await o.storage?.delete(k).catch(() => {
        o.log.warn({ event: 'design_asset.cleanup_failed', institutionId: scope.institutionId, assetId: id }, 'design asset object not deleted');
      });
    }
    o.log.info({ event: 'design_asset.deleted', actorId: scope.userId, institutionId: scope.institutionId, assetId: id }, 'design asset deleted');
    return reply.status(204).send();
  });
}
