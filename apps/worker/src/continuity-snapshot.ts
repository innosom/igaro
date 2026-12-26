// continuity.snapshot (T-122, ADR 0075 D4 to D8, ADR 0078, ADR 0079): the final status snapshot of one institution.
//
// Reads ONLY the allow-listed sources of D8 in one REPEATABLE READ, READ ONLY transaction scoped by app.institution_id:
//   institutions(id, slug, name, status), continuity_public_keys, continuity_credential_rows, and the highest audit entry's
//   (seq, entry_hash). Every query names its columns; there is no SELECT * in this file and audit `metadata` is never read.
// Then: core builder (validates, sorts) -> canonical bytes -> SHA-256 -> Ed25519 signature with the PLATFORM head key (never an
// institution key: the worker holds none) -> OpenTimestamps submit -> three objects in private storage -> one row in the
// append-only continuity_snapshots. A FINAL row can only be written by the igaro_continuity login (ADR 0078 M1) and there is
// at most one per institution, ever (partial unique index).
//
// Idempotent: the snapshotId comes from the job, so a retry after the row exists does nothing. Logs carry ids, counts and
// snapshotSha256 only: never the key, the signature, the proof or any file content.
import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import type { Logger } from 'pino';
import {
  buildStatusSnapshot,
  signStatusSnapshot,
  snapshotSignatureBytes,
  snapshotSha256,
  statusSnapshotBytes,
  statusSnapshotFileNames,
  toSnapshotInstant,
  type StatusSnapshotCredentialInput,
  type StatusSnapshotKeyInput,
} from '@igaro/core';
import type { HeadSigner } from './audit-head.js';
import type { WorkerObjectStorage } from './card-storage.js';
import {
  ContinuitySnapshotRefusedError,
  continuityStoragePrefix,
  parseContinuitySnapshotJobData,
} from './continuity-snapshot-job.js';
import type { Timestamper } from './ots.js';

export const FINAL_SNAPSHOT_ROLE = 'igaro_continuity';

export interface ContinuitySnapshotDeps {
  /**
   * Pool for the continuity login (CONTINUITY_DATABASE_URL). Without that login only DRILL snapshots can be written: the
   * database policy refuses a FINAL row from any other role and this job checks first.
   */
  pool: Pool;
  signer: HeadSigner;
  timestamper: Timestamper;
  storage: WorkerObjectStorage;
  logger: Logger;
  /** Tests connect as the owner and switch with SET LOCAL ROLE. Production connects as the login itself. */
  assumeRole?: string;
}

export interface ContinuitySnapshotResult {
  outcome: 'created' | 'already';
  snapshotId: string;
  credentialCount: number;
  snapshotSha256: string;
}

async function scoped<T>(
  deps: ContinuitySnapshotDeps,
  institutionId: string,
  mode: 'read' | 'write',
  fn: (c: PoolClient) => Promise<T>,
): Promise<T> {
  const c = await deps.pool.connect();
  try {
    await c.query(mode === 'read' ? 'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY' : 'BEGIN');
    if (deps.assumeRole) {
      if (!/^[a-z_][a-z0-9_]*$/.test(deps.assumeRole)) throw new Error('invalid role name');
      await c.query(`SET LOCAL ROLE ${deps.assumeRole}`);
    }
    await c.query(`SELECT set_config('app.institution_id', $1, true)`, [institutionId]);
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

interface InstitutionRow { id: string; slug: string; name: string; status: string }
interface KeyRow { kid: string; algorithm: string; public_key: string; status: string; created_at: Date; retired_at: Date | null }
interface CredentialRow {
  credential_number: string;
  data_hash: string;
  issuer_key_id: string;
  status: string;
  status_since: Date;
  expires_at: Date | null;
  superseded_by_number: string | null;
  erased: boolean;
}

export async function runContinuitySnapshot(deps: ContinuitySnapshotDeps, data: unknown): Promise<ContinuitySnapshotResult> {
  const job = parseContinuitySnapshotJobData(data);
  const { logger } = deps;
  const isFinal = job.reason !== 'DRILL';

  // 1. Refuse early, before reading anything: no proof possible for a final list, or no login that may write one.
  if (isFinal && !deps.timestamper.enabled) throw new ContinuitySnapshotRefusedError('TIMESTAMPING_DISABLED');

  const pre = await scoped(deps, job.institutionId, 'read', async (c) => {
    const who = await c.query<{ role: string }>('SELECT current_user::text AS role');
    const same = await c.query<{ sha: string; credential_count: number }>(
      'SELECT snapshot_sha256 AS sha, credential_count FROM continuity_snapshots WHERE id = $1',
      [job.snapshotId],
    );
    const finals = await c.query('SELECT 1 FROM continuity_snapshots WHERE institution_id = $1 AND final', [job.institutionId]);
    return { role: who.rows[0]?.role, same: same.rows[0], hasFinal: (finals.rowCount ?? 0) > 0 };
  });
  if (pre.same) {
    logger.info({ institutionId: job.institutionId, snapshotId: job.snapshotId }, 'continuity snapshot already exists');
    return { outcome: 'already', snapshotId: job.snapshotId, credentialCount: pre.same.credential_count, snapshotSha256: pre.same.sha };
  }
  if (isFinal) {
    if (pre.role !== FINAL_SNAPSHOT_ROLE) throw new ContinuitySnapshotRefusedError('NOT_FINAL_ROLE');
    if (pre.hasFinal) throw new ContinuitySnapshotRefusedError('FINAL_EXISTS');
  }

  // T-137 (ADR 0088): a FINAL list is made in up to MAX_FINAL_ATTEMPTS rounds. Each round reads, signs, timestamps and uploads
  // WITHOUT any lock; the insert then takes the exit lock EXCLUSIVE, re-reads the same sources and inserts only if nothing
  // changed since the read. If something changed the round's own files are dropped and a new round starts.
  for (let attempt = 1; ; attempt += 1) {
    const r = await attemptOnce(deps, job, isFinal);
    if (r !== 'changed') return r;
    if (attempt >= MAX_FINAL_ATTEMPTS) throw new ContinuitySnapshotRefusedError('FINAL_CHANGED');
    deps.logger.warn({ institutionId: job.institutionId, snapshotId: job.snapshotId, attempt }, 'continuity snapshot: data changed while the final list was made, starting again');
  }
}

export const MAX_FINAL_ATTEMPTS = 4;

class SourcesChanged extends Error {}

/** Text of the per-institution exit lock key (ADR 0088). Must equal `exitLockKey` in apps/api/src/institution-guard.ts (a test compares them). */
export const exitLockKey = (institutionId: string): string => `igaro.exit:${institutionId.toLowerCase()}`;

async function readSources(c: PoolClient, institutionId: string) {
  const asOf = (await c.query<{ as_of: Date }>(`SELECT date_trunc('second', now()) AS as_of`)).rows[0]?.as_of;
  const inst = await c.query<InstitutionRow>('SELECT id, slug, name, status::text AS status FROM institutions WHERE id = $1', [institutionId]);
  const keys = await c.query<KeyRow>('SELECT kid, algorithm, public_key, status, created_at, retired_at FROM continuity_public_keys');
  const creds = await c.query<CredentialRow>(
    `SELECT credential_number, data_hash, issuer_key_id, status, status_since, expires_at, superseded_by_number, erased
       FROM continuity_credential_rows`,
  );
  const head = await c.query<{ seq: string; entry_hash: string }>(
    'SELECT seq::text AS seq, entry_hash FROM audit_logs WHERE institution_id = $1 ORDER BY seq DESC LIMIT 1',
    [institutionId],
  );
  return { asOf, inst: inst.rows[0], keys: keys.rows, creds: creds.rows, head: head.rows[0] };
}
type Sources = Awaited<ReturnType<typeof readSources>>;

/** Everything the list is built from except asOf: two reads with the same fingerprint give the same list. */
function sourcesFingerprint(r: Sources): string {
  const by = <T>(rows: T[], k: (x: T) => string) => [...rows].sort((x, y) => (k(x) < k(y) ? -1 : k(x) > k(y) ? 1 : 0));
  return snapshotSha256(
    Buffer.from(
      JSON.stringify({ inst: r.inst ?? null, head: r.head ?? null, keys: by(r.keys, (k) => k.kid), creds: by(r.creds, (x) => x.credential_number) }),
      'utf8',
    ),
  );
}

async function attemptOnce(
  deps: ContinuitySnapshotDeps,
  job: ReturnType<typeof parseContinuitySnapshotJobData>,
  isFinal: boolean,
): Promise<ContinuitySnapshotResult | 'changed'> {
  const { logger } = deps;
  // 2. One consistent read (D8). asOf is the transaction start time truncated to the second.
  const read = await scoped(deps, job.institutionId, 'read', (c) => readSources(c, job.institutionId));
  if (!read.inst || !read.asOf) throw new ContinuitySnapshotRefusedError('NO_SUCH_INSTITUTION');
  if (read.inst.status !== 'ACTIVE' && read.inst.status !== 'SUSPENDED') throw new ContinuitySnapshotRefusedError('UNSUPPORTED');
  const asOfDate: Date = read.asOf;
  const readFingerprint = isFinal ? sourcesFingerprint(read) : '';

  // 3. Build (allow-list, validated), canonical bytes, hash.
  const body = buildStatusSnapshot({
    snapshotId: job.snapshotId,
    reason: job.reason,
    asOf: read.asOf,
    institution: { id: read.inst.id, slug: read.inst.slug, name: read.inst.name, status: read.inst.status },
    auditChainHead: read.head ? { seq: read.head.seq, entryHash: read.head.entry_hash } : null,
    keys: read.keys.map(
      (k): StatusSnapshotKeyInput => ({
        kid: k.kid,
        alg: k.algorithm as 'Ed25519',
        publicKey: k.public_key,
        status: k.status as StatusSnapshotKeyInput['status'],
        createdAt: k.created_at,
        retiredAt: k.retired_at,
      }),
    ),
    credentials: read.creds.map(
      (r): StatusSnapshotCredentialInput => ({
        credentialNumber: r.credential_number,
        dataHash: r.data_hash,
        issuerKeyId: r.issuer_key_id,
        status: r.status as StatusSnapshotCredentialInput['status'],
        statusSince: r.status_since,
        expiresAt: r.expires_at,
        supersededBy: r.superseded_by_number,
        erased: r.erased,
      }),
    ),
  });
  const bytes = statusSnapshotBytes(body);
  const sha = snapshotSha256(bytes);

  // 4. Sign with the platform head key (dropped at the end of this block, never cached), then timestamp the digest.
  let signature: Buffer;
  {
    let key: ReturnType<HeadSigner['load']> | undefined = deps.signer.load();
    try {
      signature = snapshotSignatureBytes(signStatusSnapshot(bytes, key, deps.signer.kid));
    } finally {
      key = undefined;
    }
  }
  const proof = deps.timestamper.enabled ? await deps.timestamper.submit(Buffer.from(sha, 'hex')) : null;

  // 5. Files (D7), then the register row. The row comes last: it is the commitment that the files are complete.
  const names = statusSnapshotFileNames(body.institution.slug, body.asOf);
  const prefix = continuityStoragePrefix(job.institutionId, job.snapshotId, sha);
  const keys = [prefix + names.snapshot, prefix + names.signature, ...(proof ? [prefix + names.ots] : [])];
  await deps.storage.put(keys[0] as string, bytes, 'application/json');
  await deps.storage.put(keys[1] as string, signature, 'application/json');
  if (proof) await deps.storage.put(keys[2] as string, proof, 'application/octet-stream');

  try {
    await scoped(deps, job.institutionId, 'write', async (c) => {
      if (isFinal) {
        // T-137: wait for writes already past their shared exit-lock check, block new ones, then compare. Held to commit;
        // nothing slow runs while it is held (files and proof already exist). Key text matches apps/api institution-guard.ts.
        await c.query(`SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`, [exitLockKey(job.institutionId)]);
        const again = await readSources(c, job.institutionId);
        if (sourcesFingerprint(again) !== readFingerprint) throw new SourcesChanged();
      }
      return c.query(
        `INSERT INTO continuity_snapshots
           (id, institution_id, reason, final, as_of, snapshot_sha256, signer_kid, credential_count, storage_prefix)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
        [
          job.snapshotId,
          job.institutionId,
          job.reason,
          isFinal,
          toSnapshotInstant(asOfDate),
          sha,
          deps.signer.kid,
          body.credentialCount,
          prefix,
        ],
      );
    });
  } catch (err) {
    const e = err as { code?: string; constraint?: string };
    // A refused or failed insert must not leave a stray file set behind. The prefix contains our own SHA-256, so these keys
    // can never be the files another attempt's row points at (security review M1).
    const dropOwnFiles = () => Promise.all(keys.map((k) => deps.storage.delete(k).catch(() => undefined)));
    if (e.code === '23505' && e.constraint !== 'continuity_snapshots_one_final_key') {
      // Same snapshotId inserted by a concurrent attempt. Report the ROW's hash and count, not ours.
      const won = await scoped(deps, job.institutionId, 'read', (c) =>
        c.query<{ sha: string; credential_count: number }>(
          'SELECT snapshot_sha256 AS sha, credential_count FROM continuity_snapshots WHERE id = $1',
          [job.snapshotId],
        ),
      );
      const w = won.rows[0];
      if (!w) {
        await dropOwnFiles();
        throw err;
      }
      // Equal hash = equal prefix = the winner's very files: keep them (re-review L-a). Only a different hash is ours alone.
      if (w.sha !== sha) await dropOwnFiles();
      return { outcome: 'already', snapshotId: job.snapshotId, credentialCount: w.credential_count, snapshotSha256: w.sha };
    }
    await dropOwnFiles();
    if (err instanceof SourcesChanged) return 'changed';
    if (e.code === '23505') throw new ContinuitySnapshotRefusedError('FINAL_EXISTS');
    throw err;
  }
  logger.info(
    { institutionId: job.institutionId, snapshotId: job.snapshotId, reason: job.reason, credentialCount: body.credentialCount, snapshotSha256: sha },
    'continuity snapshot created',
  );
  return { outcome: 'created', snapshotId: job.snapshotId, credentialCount: body.credentialCount, snapshotSha256: sha };
}

/**
 * Startup self-check (security review H1): the API role can insert into the pg-boss job table, so `pnpm db:pgboss` installs a
 * trigger that refuses continuity.snapshot jobs from anyone but the worker login or the owner. In `external` mode (production)
 * the job is not registered without it.
 */
export async function assertContinuityEnqueueGuard(pool: { query(text: string, values?: unknown[]): Promise<{ rowCount: number | null }> }, schema: string): Promise<void> {
  // Catalog reads only: the igaro_continuity login has no USAGE on the pgboss schema, so nothing here may resolve a name in it
  // (to_regclass would fail). The function body must be the current one (it names dead_letter), so an older guard is refused.
  const r = await pool.query(
    `SELECT 1 FROM pg_trigger t
       JOIN pg_class c ON c.oid = t.tgrelid
       JOIN pg_namespace n ON n.oid = c.relnamespace
       JOIN pg_proc p ON p.oid = t.tgfoid
      WHERE n.nspname = $1 AND c.relname = 'job' AND t.tgname = 'igaro_guard_continuity_enqueue_trg'
        AND NOT t.tgisinternal AND t.tgenabled = 'O' AND p.prosrc LIKE '%NEW.dead_letter%'`,
    [schema],
  );
  if (r.rowCount === 0) {
    throw new Error('continuity.snapshot startup check failed: the enqueue guard trigger is missing on the pg-boss job table (run pnpm db:pgboss)');
  }
}

/** A fresh snapshot id for the ops command. */
export const newSnapshotId = (): string => randomUUID();
