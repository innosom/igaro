// Ops command behind `continuity-snapshot` (T-122, ADR 0075 D8): enqueue one continuity.snapshot job per institution.
// It never reads or prints snapshot contents; it prints slugs, outcomes and job ids. No HTTP endpoint exists for this.
//
//   continuity-snapshot --institution <slug> --reason INSTITUTION_EXIT|DRILL
//   continuity-snapshot --all --reason PLATFORM_SHUTDOWN          (stack must still be up)
//
// Same rules as deploy/continuity-snapshot.sh: --all is for PLATFORM_SHUTDOWN only and PLATFORM_SHUTDOWN is taken with --all.
// An institution that already has its one FINAL snapshot is skipped under --all and refused when named.
import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { SNAPSHOT_REASONS, type SnapshotReason } from '@igaro/core';
import { DEFAULT_WAIT_SECONDS, MAX_WAIT_SECONDS } from './continuity-snapshot-wait.js';
import { enqueueContinuitySnapshot, type ContinuitySnapshotSender } from './continuity-snapshot-job.js';

export class UsageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'UsageError';
  }
}

export interface EnqueueArgs {
  institution?: string;
  all: boolean;
  reason: SnapshotReason;
  /** T-135: follow every job to its end and report per institution. */
  wait: boolean;
  /** Time limit for --wait, in seconds (default 300, at most 3600). */
  waitSeconds: number;
}

const SLUG = /^[a-z0-9](?:[a-z0-9-]{1,38}[a-z0-9])$/;

export const USAGE = `Usage: continuity-snapshot (--institution <slug> | --all) --reason INSTITUTION_EXIT|PLATFORM_SHUTDOWN|DRILL [--wait [--wait-seconds N]]
  --wait follows each job and reports created (with the SHA-256), refused (with the code), failed or still running; the exit code is 0 only when every list was created or correctly skipped.
  --all is for PLATFORM_SHUTDOWN only; PLATFORM_SHUTDOWN is taken with --all. DRILL is not published.`;

export function parseEnqueueArgs(argv: readonly string[]): EnqueueArgs {
  let institution: string | undefined;
  let all = false;
  let reason: string | undefined;
  let wait = false;
  let waitSeconds = DEFAULT_WAIT_SECONDS;
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--all') all = true;
    else if (a === '--wait') wait = true;
    else if (a === '--wait-seconds') {
      const v = argv[i + 1];
      if (v === undefined || !/^[0-9]{1,4}$/.test(v)) throw new UsageError('--wait-seconds needs a whole number of seconds');
      i += 1;
      waitSeconds = Number(v);
      if (waitSeconds < 1 || waitSeconds > MAX_WAIT_SECONDS) throw new UsageError(`--wait-seconds must be between 1 and ${MAX_WAIT_SECONDS}`);
    }
    else if (a === '--institution' || a === '--reason') {
      const v = argv[i + 1];
      if (v === undefined || v.startsWith('--')) throw new UsageError(`${a} needs a value`);
      i += 1;
      if (a === '--institution') institution = v;
      else reason = v;
    } else throw new UsageError(`unknown option: ${String(a).slice(0, 40)}`);
  }
  if (reason === undefined) throw new UsageError('--reason is required');
  if (!(SNAPSHOT_REASONS as readonly string[]).includes(reason)) throw new UsageError('--reason must be INSTITUTION_EXIT, PLATFORM_SHUTDOWN or DRILL');
  if (all && institution !== undefined) throw new UsageError('use either --all or --institution, not both');
  if (!all && institution === undefined) throw new UsageError('give --institution <slug> or --all');
  if (institution !== undefined && !SLUG.test(institution)) throw new UsageError('--institution must be a slug (lowercase letters, digits, hyphens)');
  if (all && reason !== 'PLATFORM_SHUTDOWN') throw new UsageError('--all is for PLATFORM_SHUTDOWN only');
  if (!all && reason === 'PLATFORM_SHUTDOWN') throw new UsageError('PLATFORM_SHUTDOWN is taken with --all, while every institution is still on the stack');
  if (!wait && waitSeconds !== DEFAULT_WAIT_SECONDS) throw new UsageError('--wait-seconds only works with --wait');
  return { ...(institution !== undefined ? { institution } : {}), all, reason: reason as SnapshotReason, wait, waitSeconds };
}

export interface EnqueueDeps {
  /** Pool whose login is igaro_worker (or the owner with assumeRole in tests): it lists institutions and reads the register. */
  pool: Pool;
  sender: ContinuitySnapshotSender;
  assumeRole?: string;
}

export interface EnqueueResult {
  slug: string;
  institutionId: string;
  outcome: 'enqueued' | 'skipped_final_exists' | 'refused_final_exists' | 'already_queued' | 'not_found';
  snapshotId?: string;
  jobId?: string;
}

async function platformRead<T>(deps: EnqueueDeps, fn: (c: PoolClient) => Promise<T>): Promise<T> {
  const c = await deps.pool.connect();
  try {
    await c.query('BEGIN READ ONLY');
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

export async function enqueueSnapshots(deps: EnqueueDeps, args: EnqueueArgs): Promise<EnqueueResult[]> {
  const targets = await platformRead(deps, async (c) => {
    const r = args.all
      ? await c.query<{ id: string; slug: string }>('SELECT id, slug FROM institutions ORDER BY slug')
      : await c.query<{ id: string; slug: string }>('SELECT id, slug FROM institutions WHERE slug = $1', [args.institution]);
    const out: { id: string; slug: string; hasFinal: boolean }[] = [];
    for (const row of r.rows) {
      const f = await c.query('SELECT 1 FROM continuity_snapshots WHERE institution_id = $1 AND final', [row.id]);
      out.push({ ...row, hasFinal: (f.rowCount ?? 0) > 0 });
    }
    return out;
  });
  if (!args.all && targets.length === 0) {
    return [{ slug: args.institution as string, institutionId: '', outcome: 'not_found' }];
  }
  const results: EnqueueResult[] = [];
  for (const t of targets) {
    if (args.reason !== 'DRILL' && t.hasFinal) {
      results.push({ slug: t.slug, institutionId: t.id, outcome: args.all ? 'skipped_final_exists' : 'refused_final_exists' });
      continue;
    }
    const snapshotId = randomUUID();
    const jobId = await enqueueContinuitySnapshot(deps.sender, {
      institutionId: t.id,
      reason: args.reason,
      snapshotId,
    });
    results.push(
      jobId === null
        ? { slug: t.slug, institutionId: t.id, outcome: 'already_queued' }
        : { slug: t.slug, institutionId: t.id, outcome: 'enqueued', snapshotId, jobId },
    );
  }
  return results;
}
