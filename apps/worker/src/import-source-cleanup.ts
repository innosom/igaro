// Import source cleanup (T-111, ADR 0069 amendment 8). The uploaded CSV/ZIP of a bulk import holds holder data, so:
//  - the batch job deletes them when it finishes (import-batch.ts); this module is the backstop and also clears
//    `import_batches.source_key`;
//  - a daily sweep deletes the sources of every finished batch and of any batch older than 7 days;
//  - holder erasure deletes the sources of every batch that contained one of the holder's credentials.
// Logs carry ids and counts only: never a key, file name or holder data.
import type { Pool, PoolClient } from 'pg';
import type { Logger } from 'pino';
import type { WorkerObjectStorage } from './card-storage.js';
import { inTenantScope } from './card-render.js';

export const IMPORT_SOURCE_MAX_AGE_DAYS = 7;

export interface ImportSourceDeps {
  pool: Pool;
  storage: WorkerObjectStorage;
  logger: Logger;
  assumeRole?: string;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const importBatchPrefix = (institutionId: string, batchId: string): string => {
  if (!UUID.test(institutionId) || !UUID.test(batchId)) throw new Error('invalid import batch id');
  return `institutions/${institutionId}/imports/${batchId}/`;
};

/** Delete every object of one batch, check nothing is left, then clear source_key. Idempotent. */
export async function deleteImportSources(deps: ImportSourceDeps, institutionId: string, batchId: string): Promise<number> {
  const prefix = importBatchPrefix(institutionId, batchId);
  let deleted = 0;
  for (let round = 0; round < 3; round += 1) {
    const keys = await deps.storage.list(prefix);
    if (keys.length === 0) break;
    for (const key of keys) {
      if (!key.startsWith(prefix)) continue; // never delete outside the batch prefix
      await deps.storage.delete(key);
      deleted += 1;
    }
  }
  if ((await deps.storage.list(prefix)).length > 0) throw new Error('import source cleanup left objects behind');
  await inTenantScope(deps, institutionId, (c: PoolClient) =>
    c.query(`UPDATE import_batches SET source_key = NULL WHERE id = $1 AND institution_id = $2 AND source_key IS NOT NULL`, [batchId, institutionId]),
  );
  return deleted;
}

/** Batches (of this institution) that imported one of the holder's credentials. The database decides, not the job. */
export async function batchesOfHolder(deps: ImportSourceDeps, institutionId: string, holderId: string): Promise<string[]> {
  return inTenantScope(deps, institutionId, async (c) =>
    (
      await c.query<{ batch_id: string }>(
        `SELECT DISTINCT r.batch_id FROM import_rows r JOIN credentials cr ON cr.id = r.credential_id AND cr.institution_id = r.institution_id
          WHERE cr.holder_id = $1 AND r.institution_id = $2 ORDER BY r.batch_id`,
        [holderId, institutionId],
      )
    ).rows.map((x) => x.batch_id),
  );
}

export async function deleteImportSourcesOfHolder(deps: ImportSourceDeps, institutionId: string, holderId: string): Promise<number> {
  let n = 0;
  for (const batchId of await batchesOfHolder(deps, institutionId, holderId)) n += await deleteImportSources(deps, institutionId, batchId);
  return n;
}

export interface ImportSourceSweepSummary {
  batches: number;
  failures: number;
}

/** Daily: finished batches (COMPLETED/FAILED) with a source_key, and any batch older than 7 days with one. */
export async function sweepImportSources(deps: ImportSourceDeps, now: () => Date = () => new Date()): Promise<ImportSourceSweepSummary> {
  const cutoff = new Date(now().getTime() - IMPORT_SOURCE_MAX_AGE_DAYS * 24 * 3600 * 1000);
  const c = await deps.pool.connect();
  let institutions: string[];
  try {
    await c.query('BEGIN');
    if (deps.assumeRole) {
      if (!/^[a-z_][a-z0-9_]*$/.test(deps.assumeRole)) throw new Error('invalid role name');
      await c.query(`SET LOCAL ROLE ${deps.assumeRole}`);
    }
    await c.query(`SELECT set_config('app.is_platform_admin', 'true', true)`); // list tenants only; reads below are per tenant
    institutions = (await c.query<{ id: string }>('SELECT id FROM institutions ORDER BY id')).rows.map((r) => r.id);
    await c.query('COMMIT');
  } catch (e) {
    await c.query('ROLLBACK').catch(() => undefined);
    throw e;
  } finally {
    c.release();
  }
  const summary: ImportSourceSweepSummary = { batches: 0, failures: 0 };
  for (const institutionId of institutions) {
    const batches = await inTenantScope(deps, institutionId, async (cl) =>
      (
        await cl.query<{ id: string }>(
          `SELECT id FROM import_batches
            WHERE institution_id = $1 AND source_key IS NOT NULL AND (status IN ('COMPLETED','FAILED') OR created_at < $2) ORDER BY id`,
          [institutionId, cutoff],
        )
      ).rows.map((r) => r.id),
    );
    for (const batchId of batches) {
      summary.batches += 1;
      try {
        await deleteImportSources(deps, institutionId, batchId);
      } catch {
        summary.failures += 1;
        deps.logger.warn({ institutionId, batchId }, 'import source sweep failed for batch');
      }
    }
  }
  deps.logger.info({ ...summary }, 'import source sweep done');
  return summary;
}
