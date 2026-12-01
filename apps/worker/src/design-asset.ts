// design.asset.process (T-076, ADR 0052 (d), threat model rows 17-23).
//
// Reads one quarantined upload (institutions/<id>/design-assets/<assetId>/source) inside one tenant's RLS scope, re-checks
// its magic bytes, turns it into a fresh PNG in locked-down headless Chrome, and sets the row READY (output key, size,
// sha256 of the output, luminance grid for backgrounds) or REJECTED with a FIXED rejection code. The source is deleted in
// every terminal outcome and the original is never served. Parser error text is never stored, returned or logged.
//
// Idempotent: the output key is derived from the asset id, the row leaves PROCESSING only once (UPDATE ... WHERE status =
// 'PROCESSING'), and a retry of a finished asset only deletes a leftover source. The worker never signs or touches keys.
import { createHash } from 'node:crypto';
import type { Pool } from 'pg';
import type { Logger } from 'pino';
import { inTenantScope } from './card-render.js';
import { StorageError, type WorkerObjectStorage } from './card-storage.js';
import {
  DESIGN_ASSET_QUEUE,
  designAssetOutputKey,
  designAssetSourceKey,
  parseDesignAssetJobData,
  type DesignAssetJob,
} from './design-asset-job.js';
import {
  containsDecodableQr,
  decodePng,
  detectSourceType,
  firstFrameOnly,
  luminanceGrid,
  rasterHeader,
  type LuminanceGrid,
  type RasterType,
  type SourceType,
} from './design-asset-image.js';
import {
  CANVAS_OUTPUT,
  DesignAssetReject,
  type Canvas,
  type DesignAssetRenderer,
  type Purpose,
  type RejectionCode,
  type RenderInput,
} from './design-asset-render.js';
import { sanitiseSvg } from './design-asset-svg.js';

export const DESIGN_ASSET_MAX_BYTES = 10 * 1024 * 1024;
const RASTER_MAX_SIDE = 6000;
const RASTER_MAX_PIXELS = 36_000_000;
const PDF_MAX_BYTES = 10 * 1024 * 1024;

export interface DesignAssetDeps {
  pool: Pool;
  storage: WorkerObjectStorage;
  renderer: DesignAssetRenderer;
  logger: Logger;
  /** Tests connect as the owner and switch with SET LOCAL ROLE. Production connects as igaro_worker. */
  assumeRole?: string;
}

export type DesignAssetOutcome = 'ready' | 'rejected' | 'skipped_missing' | 'skipped_done';

interface AssetRow {
  purpose: Purpose;
  canvas: Canvas | null;
  source_type: SourceType;
  status: 'PROCESSING' | 'READY' | 'REJECTED';
}

/** The rejection code for "the bytes are not what the row says", by the type the API recorded. */
const invalidFor = (t: SourceType): RejectionCode => (t === 'SVG' ? 'SVG_INVALID' : t === 'PDF' ? 'PDF_INVALID' : 'IMAGE_INVALID');

// `/Encrypt` with any letter possibly written as a #xx name escape.
const ENCRYPT_NAME = /\/(?:E|#45)(?:n|#6[eE])(?:c|#63)(?:r|#72)(?:y|#79)(?:p|#70)(?:t|#74)(?![A-Za-z0-9])/;

export interface Processed {
  png: Buffer;
  width: number;
  height: number;
  grid: LuminanceGrid | null;
}

/** Everything that decides the outcome, as one pure-ish step. Throws DesignAssetReject with a fixed code. */
export async function processUpload(
  renderer: DesignAssetRenderer,
  row: Pick<AssetRow, 'purpose' | 'canvas' | 'source_type'>,
  bytes: Buffer,
): Promise<Processed> {
  const detected = detectSourceType(bytes);
  if (detected === null || detected !== row.source_type) throw new DesignAssetReject(invalidFor(row.source_type));
  if (row.purpose === 'BACKGROUND' && row.canvas === null) throw new DesignAssetReject(invalidFor(row.source_type));

  let input: RenderInput;
  if (detected === 'PDF') {
    if (row.purpose !== 'BACKGROUND') throw new DesignAssetReject('PDF_INVALID');
    if (bytes.length > PDF_MAX_BYTES) throw new DesignAssetReject('IMAGE_TOO_LARGE');
    if (ENCRYPT_NAME.test(bytes.toString('latin1'))) throw new DesignAssetReject('PDF_ENCRYPTED');
    input = { kind: 'pdf', bytes, canvas: row.canvas! };
  } else if (detected === 'SVG') {
    const r = sanitiseSvg(bytes);
    if (!r.ok) throw new DesignAssetReject(r.code);
    input = { kind: 'svg', svg: r.svg, width: r.width, height: r.height, purpose: row.purpose, canvas: row.canvas };
  } else {
    const type: RasterType = detected;
    const header0 = rasterHeader(bytes, type);
    if (!header0) throw new DesignAssetReject('IMAGE_INVALID');
    if (header0.width < 1 || header0.height < 1) throw new DesignAssetReject('IMAGE_INVALID');
    if (header0.width > RASTER_MAX_SIDE || header0.height > RASTER_MAX_SIDE || header0.width * header0.height > RASTER_MAX_PIXELS) {
      throw new DesignAssetReject('IMAGE_TOO_LARGE');
    }
    // Animated images keep the first frame (APNG and animated WebP are rewritten as stills before Chrome sees them).
    const still = firstFrameOnly(bytes, type);
    const header = still === bytes ? header0 : (rasterHeader(still, type) ?? header0);
    const mime = type === 'PNG' ? 'image/png' : type === 'JPEG' ? 'image/jpeg' : 'image/webp';
    input = { kind: 'raster', mime, bytes: still, header, purpose: row.purpose, canvas: row.canvas };
  }

  const out = await renderer.render(input);
  // Our own output must be a decodable PNG of the size the renderer reported.
  let decoded;
  try {
    decoded = decodePng(out.png);
  } catch {
    throw new DesignAssetReject(invalidFor(row.source_type));
  }
  if (decoded.width !== out.width || decoded.height !== out.height) throw new DesignAssetReject(invalidFor(row.source_type));

  let grid: LuminanceGrid | null = null;
  if (row.purpose === 'BACKGROUND') {
    // The only QR on a card is iGARO's: a background with a decodable QR is refused.
    if (containsDecodableQr(decoded)) throw new DesignAssetReject('ASSET_CONTAINS_QR');
    const c = CANVAS_OUTPUT[row.canvas!];
    grid = luminanceGrid(decoded, c.trimWmm, c.trimHmm, c.bleedMm, c.cellMm);
  }
  return { png: out.png, width: out.width, height: out.height, grid };
}

async function readSource(deps: DesignAssetDeps, key: string): Promise<{ bytes: Buffer | null; tooLarge: boolean }> {
  try {
    return { bytes: await deps.storage.get(key, DESIGN_ASSET_MAX_BYTES), tooLarge: false };
  } catch (e) {
    if (e instanceof StorageError && e.message === 'object too large') return { bytes: null, tooLarge: true };
    throw e;
  }
}

export async function runDesignAssetProcess(deps: DesignAssetDeps, data: unknown): Promise<DesignAssetOutcome> {
  const job = parseDesignAssetJobData(data);
  const { logger } = deps;
  const srcKey = designAssetSourceKey(job.institutionId, job.assetId);

  const row = await inTenantScope(deps, job.institutionId, async (c) => {
    const r = await c.query<AssetRow>(
      `SELECT purpose, canvas, source_type, status FROM design_assets WHERE id = $1 AND institution_id = $2`,
      [job.assetId, job.institutionId],
    );
    return r.rows[0];
  });
  if (!row) {
    // Deleted (or never inserted, or another tenant's id): nothing to process and nothing of ours to delete. The API removes the
    // quarantine object when it deletes a row.
    logger.info({ institutionId: job.institutionId, assetId: job.assetId }, 'design asset gone, skipped');
    return 'skipped_missing';
  }
  if (row.status !== 'PROCESSING') {
    await deps.storage.delete(srcKey); // a retry after the row was finished: only the leftover source
    logger.info({ institutionId: job.institutionId, assetId: job.assetId, status: row.status }, 'design asset already processed');
    return 'skipped_done';
  }

  let result: { processed: Processed } | { code: RejectionCode };
  const src = await readSource(deps, srcKey);
  if (src.tooLarge) result = { code: 'IMAGE_TOO_LARGE' };
  else if (!src.bytes) result = { code: invalidFor(row.source_type) };
  else {
    try {
      result = { processed: await processUpload(deps.renderer, row, src.bytes) };
    } catch (e) {
      if (!(e instanceof DesignAssetReject)) throw e; // infrastructure failure: retry, the source stays
      result = { code: e.code };
    }
  }

  if ('code' in result) {
    await markRejected(deps, job, result.code);
    await deps.storage.delete(srcKey);
    logger.info({ institutionId: job.institutionId, assetId: job.assetId, outcome: 'rejected', rejectionCode: result.code }, 'design asset rejected');
    return 'rejected';
  }

  const { processed } = result;
  const outputKey = designAssetOutputKey(job.institutionId, job.assetId, row.purpose);
  await deps.storage.put(outputKey, processed.png, 'image/png');
  const sha = createHash('sha256').update(processed.png).digest('hex');
  const updated = await inTenantScope(deps, job.institutionId, async (c) => {
    const r = await c.query(
      `UPDATE design_assets
          SET status = 'READY', rejection_code = NULL, width_px = $3, height_px = $4, sha256 = $5, output_key = $6,
              luminance_grid = $7::jsonb, processed_at = now()
        WHERE id = $1 AND institution_id = $2 AND status = 'PROCESSING'`,
      [job.assetId, job.institutionId, processed.width, processed.height, sha, outputKey, processed.grid ? JSON.stringify(processed.grid) : null],
    );
    return r.rowCount ?? 0;
  });
  if (updated === 0) {
    // The admin deleted the asset (or another attempt finished it) while we worked: do not leave an orphan output.
    // Only a READY row (finished by another attempt, same key) keeps the object; a deleted or REJECTED row must not.
    const stillThere = await rowStatus(deps, job);
    if (stillThere !== 'READY') await deps.storage.delete(outputKey);
  }
  await deps.storage.delete(srcKey);
  logger.info(
    { institutionId: job.institutionId, assetId: job.assetId, outcome: 'ready', purpose: row.purpose, width: processed.width, height: processed.height },
    'design asset processed',
  );
  return 'ready';
}

async function rowStatus(deps: DesignAssetDeps, job: DesignAssetJob): Promise<string | null> {
  return inTenantScope(deps, job.institutionId, async (c) => {
    const r = await c.query<{ status: string }>(`SELECT status FROM design_assets WHERE id = $1 AND institution_id = $2`, [job.assetId, job.institutionId]);
    return r.rows[0]?.status ?? null;
  });
}

async function markRejected(deps: DesignAssetDeps, job: DesignAssetJob, code: RejectionCode): Promise<void> {
  await inTenantScope(deps, job.institutionId, async (c) => {
    await c.query(
      `UPDATE design_assets
          SET status = 'REJECTED', rejection_code = $3, processed_at = now()
        WHERE id = $1 AND institution_id = $2 AND status = 'PROCESSING'`,
      [job.assetId, job.institutionId, code],
    );
  });
}

/**
 * Last attempt failed for an infrastructure reason (Chrome would not start, storage down, ...): end the asset instead of
 * leaving it PROCESSING forever (at most 5 may be PROCESSING). The fixed code is the one for the recorded type; the source is
 * removed. The admin can upload again.
 */
export async function failDesignAsset(deps: DesignAssetDeps, data: unknown): Promise<void> {
  const job = parseDesignAssetJobData(data);
  const row = await inTenantScope(deps, job.institutionId, async (c) => {
    const r = await c.query<AssetRow>(`SELECT purpose, canvas, source_type, status FROM design_assets WHERE id = $1 AND institution_id = $2`, [job.assetId, job.institutionId]);
    return r.rows[0];
  });
  if (!row) return; // no matching row in this tenant: delete nothing
  if (row.status === 'PROCESSING') {
    await markRejected(deps, job, row.source_type === 'PDF' ? 'PDF_TOO_COMPLEX' : invalidFor(row.source_type));
  }
  await deps.storage.delete(designAssetSourceKey(job.institutionId, job.assetId));
}

/**
 * Sweep for jobs that ended without our handler running its last-attempt branch (pg-boss expired them, the process died):
 * every design.asset.process job that FAILED in the last day gets failDesignAsset. It only touches rows still PROCESSING.
 * Reads the pg-boss job table (the worker role owns that schema), so no extra grant on design_assets is needed.
 */
export async function sweepFailedDesignAssets(deps: DesignAssetDeps, pgbossSchema: string, limit = 50): Promise<number> {
  if (!/^[a-z_][a-z0-9_]{0,62}$/.test(pgbossSchema)) throw new Error('invalid pg-boss schema name');
  const r = await deps.pool.query<{ data: unknown }>(
    `SELECT data FROM "${pgbossSchema}".job
      WHERE name = $1 AND state = 'failed' AND completed_on > now() - interval '1 day'
      ORDER BY completed_on DESC LIMIT $2`,
    [DESIGN_ASSET_QUEUE, limit],
  );
  let n = 0;
  for (const row of r.rows) {
    try {
      await failDesignAsset(deps, row.data);
      n += 1;
    } catch {
      // a malformed payload or a transient error: the next sweep tries again
    }
  }
  return n;
}
