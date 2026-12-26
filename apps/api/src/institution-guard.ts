// Shared guard for ADR 0012 decision 4: admins of a SUSPENDED institution may read but not issue,
// rotate keys or upload files. Same error as issuance. Call inside the tenant transaction.
//
// T-123 (ADR 0075 Q1, ADR 0080): an institution that has LEFT iGARO (it has its one FINAL continuity snapshot, ADR 0075 D8)
// is frozen: no issuing, key changes, uploads or status changes. `/v/:token` keeps answering with the frozen final status.
import type { PoolClient } from 'pg';
import { AppError, NotFoundError } from './errors.js';

/** The institution's FINAL continuity snapshot row, or null while it is still on iGARO. Call inside the tenant transaction. */
export async function finalSnapshotOf(
  c: PoolClient,
  institutionId?: string,
): Promise<{ asOf: Date; snapshotSha256: string; reason: string } | null> {
  const r = await c.query<{ as_of: Date; snapshot_sha256: string; reason: string }>(
    institutionId === undefined
      ? `SELECT as_of, snapshot_sha256, reason FROM continuity_snapshots WHERE institution_id = app_institution_id() AND final`
      : `SELECT as_of, snapshot_sha256, reason FROM continuity_snapshots WHERE institution_id = $1 AND final`,
    institutionId === undefined ? [] : [institutionId],
  );
  const row = r.rows[0];
  return row ? { asOf: row.as_of, snapshotSha256: row.snapshot_sha256, reason: row.reason } : null;
}

export const institutionLeft = (): AppError => new AppError(409, 'INSTITUTION_LEFT', 'This institution has left iGARO and is read-only');

/**
 * T-137 (ADR 0088): the per-institution exit lock, taken SHARED by every write the FINAL status list contains and held to
 * commit. The worker takes the same lock EXCLUSIVE just before it inserts the FINAL row, so a write that is past this point
 * finishes first (and the list is re-checked against it), and one that starts later waits and then sees the FINAL row.
 * Key text must match apps/worker/src/continuity-snapshot.ts.
 * LOCK ORDER (ADR 0088 decision 2, T-140): the shared exit lock is taken FIRST in the transaction, BEFORE any row lock on
 * `institutions` (FOR UPDATE) and before the credential-number and audit-chain locks. Reason: the worker's FINAL insert holds the
 * exit lock EXCLUSIVE, and the foreign-key check of continuity_snapshots -> institutions then needs FOR KEY SHARE on the
 * institution row, which conflicts with FOR UPDATE. A writer that held FOR UPDATE and then asked for the exit lock would deadlock.
 *
 * T-139: a Platform Admin session has no `app_institution_id()`, so a platform write passes the institution it changes
 * explicitly. The explicit id is normalised to the canonical lower-case uuid text (as `uuid::text` gives), so the key is the
 * same whatever case the id arrived in. Without an id the tenant's own id is used (tenant sessions).
 */
export const exitLockKey = (institutionId: string): string => `igaro.exit:${institutionId.toLowerCase()}`;

export async function lockExitShared(c: PoolClient, institutionId?: string): Promise<void> {
  if (institutionId === undefined) {
    await c.query(`SELECT pg_advisory_xact_lock_shared(hashtextextended('igaro.exit:' || app_institution_id()::text, 0))`);
  } else {
    await c.query(`SELECT pg_advisory_xact_lock_shared(hashtextextended($1, 0))`, [exitLockKey(institutionId)]);
  }
}

/** Refuse a write for an institution that has left. Takes the shared exit lock first and keeps it to commit. */
export async function assertInstitutionNotLeft(c: PoolClient): Promise<void> {
  await lockExitShared(c);
  if (await finalSnapshotOf(c)) throw institutionLeft();
}

export async function assertInstitutionActive(c: PoolClient): Promise<void> {
  const r = await c.query<{ status: string }>(`SELECT status FROM institutions WHERE id = app_institution_id()`);
  if (!r.rows[0]) throw new NotFoundError();
  if (r.rows[0].status !== 'ACTIVE') {
    throw new AppError(409, 'INSTITUTION_SUSPENDED', 'This institution cannot issue credentials');
  }
  await assertInstitutionNotLeft(c);
}
