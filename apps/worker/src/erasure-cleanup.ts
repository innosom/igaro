// erasure.cleanup (T-109, ADR 0069 D8): after a holder is erased, delete every object under the holder's and the
// credentials' storage prefixes (photo, card PNG/PDF), and re-run that cleanup daily for holders erased in the last
// 30 days (covers a lost enqueue or a crash between commit and enqueue).
//
// Safety: the job only says WHICH holder; the database decides what may be deleted. Nothing is deleted unless the
// holder row of that institution says erased_at IS NOT NULL, and the credential prefixes come from the holder's erased
// credentials in the database (never from the job's list alone), so a forged or stale job cannot remove a live
// holder's files. Logs carry ids and counts only: never a name, email, external id, token or object key.
import type { Pool, PoolClient } from 'pg';
import type { Logger } from 'pino';
import type { WorkerObjectStorage } from './card-storage.js';
import { inTenantScope } from './card-render.js';
import { deleteImportSourcesOfHolder } from './import-source-cleanup.js';
import {
  credentialStoragePrefix,
  holderStoragePrefix,
  parseErasureCleanupJobData,
  type ErasureCleanupJob,
} from './erasure-cleanup-job.js';

export interface ErasureCleanupDeps {
  pool: Pool;
  storage: WorkerObjectStorage;
  logger: Logger;
  /** Tests connect as the owner and switch with SET LOCAL ROLE. Production connects as igaro_worker. */
  assumeRole?: string;
}

export type ErasureCleanupOutcome = 'cleaned' | 'skipped_not_erased';

/** Generic on purpose: stored by pg-boss as the job output, and must not echo keys. */
export class ErasureCleanupIncompleteError extends Error {
  constructor() {
    super('erasure cleanup left objects behind');
    this.name = 'ErasureCleanupIncompleteError';
  }
}

const SWEEP_DAYS = 30;

/** Delete everything under one prefix, then list again: anything still there (or newly written) fails the job. */
async function deletePrefix(storage: WorkerObjectStorage, prefix: string): Promise<number> {
  let deleted = 0;
  for (let round = 0; round < 3; round += 1) {
    const keys = await storage.list(prefix);
    if (keys.length === 0) return deleted;
    for (const key of keys) {
      // Defence in depth: a storage that ignores the prefix must never make us delete outside it.
      if (!key.startsWith(prefix)) continue;
      await storage.delete(key);
      deleted += 1;
    }
  }
  if ((await storage.list(prefix)).length > 0) throw new ErasureCleanupIncompleteError();
  return deleted;
}

/** Remove every stored object of one erased holder. Idempotent: a second run finds nothing. */
export async function cleanupErasedHolder(deps: ErasureCleanupDeps, institutionId: string, holderId: string): Promise<ErasureCleanupOutcome> {
  const credentialIds = await inTenantScope(deps, institutionId, async (c) => {
    const h = await c.query<{ erased_at: Date | null }>(
      `SELECT erased_at FROM credential_holders WHERE id = $1 AND institution_id = $2`,
      [holderId, institutionId],
    );
    if (!h.rows[0] || h.rows[0].erased_at === null) return null;
    const r = await c.query<{ id: string }>(
      `SELECT id FROM credentials WHERE holder_id = $1 AND institution_id = $2 AND erased_at IS NOT NULL ORDER BY id`,
      [holderId, institutionId],
    );
    return r.rows.map((x) => x.id);
  });
  if (credentialIds === null) {
    deps.logger.warn({ institutionId, holderId }, 'erasure cleanup skipped: holder is not erased');
    return 'skipped_not_erased';
  }
  let objects = await deletePrefix(deps.storage, holderStoragePrefix(institutionId, holderId));
  for (const id of credentialIds) objects += await deletePrefix(deps.storage, credentialStoragePrefix(institutionId, id));
  // The uploaded CSV/ZIP of every import batch that contained this holder (T-111, ADR 0069 amendment 8).
  objects += await deleteImportSourcesOfHolder(deps, institutionId, holderId);
  deps.logger.info({ institutionId, holderId, credentials: credentialIds.length, objects }, 'erasure cleanup done');
  return 'cleaned';
}

export async function runErasureCleanup(deps: ErasureCleanupDeps, data: unknown): Promise<ErasureCleanupOutcome> {
  const job: ErasureCleanupJob = parseErasureCleanupJobData(data);
  return cleanupErasedHolder(deps, job.institutionId, job.holderId);
}

async function platformScope<T>(deps: ErasureCleanupDeps, fn: (c: PoolClient) => Promise<T>): Promise<T> {
  const c = await deps.pool.connect();
  try {
    await c.query('BEGIN');
    if (deps.assumeRole) {
      if (!/^[a-z_][a-z0-9_]*$/.test(deps.assumeRole)) throw new Error('invalid role name');
      await c.query(`SET LOCAL ROLE ${deps.assumeRole}`);
    }
    await c.query(`SELECT set_config('app.is_platform_admin', 'true', true)`);
    const out = await fn(c);
    await c.query('COMMIT');
    return out;
  } catch (e) {
    await c.query('ROLLBACK').catch(() => undefined);
    throw e;
  } finally {
    c.release();
  }
}

export interface ErasureSweepSummary {
  holders: number;
  failures: number;
}

/**
 * Daily sweep: re-run the cleanup for every holder erased in the last 30 days, institution by institution (each in its
 * own RLS scope). A failure for one holder does not stop the others; the summary reports how many failed.
 */
export async function sweepErasedHolders(deps: ErasureCleanupDeps, now: () => Date = () => new Date()): Promise<ErasureSweepSummary> {
  const since = new Date(now().getTime() - SWEEP_DAYS * 24 * 3600 * 1000);
  const institutions = await platformScope(deps, async (c) => (await c.query<{ id: string }>('SELECT id FROM institutions ORDER BY id')).rows.map((r) => r.id));
  const summary: ErasureSweepSummary = { holders: 0, failures: 0 };
  for (const institutionId of institutions) {
    const holders = await inTenantScope(deps, institutionId, async (c) =>
      (
        await c.query<{ id: string }>(
          `SELECT id FROM credential_holders WHERE institution_id = $1 AND erased_at IS NOT NULL AND erased_at >= $2 ORDER BY id`,
          [institutionId, since],
        )
      ).rows.map((r) => r.id),
    );
    for (const holderId of holders) {
      summary.holders += 1;
      try {
        await cleanupErasedHolder(deps, institutionId, holderId);
      } catch {
        summary.failures += 1;
        deps.logger.warn({ institutionId, holderId }, 'erasure sweep failed for holder');
      }
    }
  }
  return summary;
}
