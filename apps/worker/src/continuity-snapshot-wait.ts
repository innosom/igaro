// T-135: no silent refusal for a FINAL status list.
//  1. `checkFinalPrerequisites` runs BEFORE anything is enqueued: a FINAL reason needs the igaro_continuity login
//     (CONTINUITY_DATABASE_URL, a different login from the worker's) and timestamping that is not disabled. The same two
//     refusals the job would make later (NOT_FINAL_ROLE, TIMESTAMPING_DISABLED), but said at once, with exit 1.
//  2. `waitForSnapshots` (`--wait`) follows each enqueued job to its end and reports per institution: created (with the list's
//     SHA-256), refused (fixed code), failed, or still running when the time limit ends.
// Output is slugs, outcomes, fixed codes and SHA-256 fingerprints of public lists only: never a URL, key or connection string.
import { parseOtsCalendars, ConfigError } from './config.js';
import type { EnqueueResult } from './continuity-snapshot-enqueue.js';

type Env = Record<string, string | undefined>;

export const DEFAULT_WAIT_SECONDS = 300;
export const MAX_WAIT_SECONDS = 3600;

/** Returns a plain-English problem, or null when a FINAL list can be made with this configuration. */
export function checkFinalPrerequisites(env: Env): string | null {
  const cont = env.CONTINUITY_DATABASE_URL?.trim();
  if (!cont) {
    return 'a final status list needs the igaro_continuity login: CONTINUITY_DATABASE_URL is not set on this worker (production: set CONTINUITY_DB_PASSWORD in deploy/.env.production and run deploy/update.sh). Nothing was queued.';
  }
  if (cont === (env.WORKER_DATABASE_URL ?? '').trim() || cont === (env.APP_DATABASE_URL ?? '').trim()) {
    return 'CONTINUITY_DATABASE_URL must be the igaro_continuity login, not the worker login. Nothing was queued.';
  }
  try {
    if (parseOtsCalendars(env, env.NODE_ENV ?? 'development').length === 0) {
      return 'a final status list needs timestamping, but OTS_CALENDAR_URLS is disabled on this worker. Nothing was queued.';
    }
  } catch (e) {
    return e instanceof ConfigError ? `${e.message}. Nothing was queued.` : 'OTS_CALENDAR_URLS is invalid. Nothing was queued.';
  }
  return null;
}

export type WaitOutcome =
  | { slug: string; status: 'created'; sha256: string }
  | { slug: string; status: 'refused'; code: string }
  | { slug: string; status: 'failed' }
  | { slug: string; status: 'running' }
  | { slug: string; status: 'skipped' };

/** What the CLI can see of a queued job: its pg-boss state and output (the handler returns `{refusal}` or `{outcome}`). */
export interface JobView {
  state: 'created' | 'retry' | 'active' | 'completed' | 'cancelled' | 'failed';
  output?: unknown;
}

export interface WaitDeps {
  getJob(jobId: string): Promise<JobView | null>;
  /** SHA-256 of the institution's FINAL list, or null while there is none (or for a DRILL: the snapshot row by id). */
  getSnapshotSha(institutionId: string, snapshotId: string, final: boolean): Promise<string | null>;
  sleep(ms: number): Promise<void>;
  now(): number;
}

const REFUSAL_CODES = new Set(['FINAL_EXISTS', 'NOT_FINAL_ROLE', 'TIMESTAMPING_DISABLED', 'NO_SUCH_INSTITUTION', 'UNSUPPORTED', 'FINAL_CHANGED']);

function refusalOf(output: unknown): string | null {
  if (typeof output !== 'object' || output === null) return null;
  const r = (output as { refusal?: unknown }).refusal;
  // Only a fixed code is ever shown.
  return typeof r === 'string' && REFUSAL_CODES.has(r) ? r : null;
}

export async function waitForSnapshots(
  deps: WaitDeps,
  results: readonly EnqueueResult[],
  isFinal: boolean,
  waitSeconds: number,
  pollMs = 2000,
): Promise<WaitOutcome[]> {
  const deadline = deps.now() + waitSeconds * 1000;
  const out = new Map<string, WaitOutcome>();
  const pending: EnqueueResult[] = [];
  for (const r of results) {
    if (r.outcome === 'enqueued' && r.jobId && r.snapshotId) pending.push(r);
    else if (r.outcome === 'skipped_final_exists') out.set(r.slug, { slug: r.slug, status: 'skipped' });
    else if (r.outcome === 'refused_final_exists') out.set(r.slug, { slug: r.slug, status: 'refused', code: 'FINAL_EXISTS' });
    else if (r.outcome === 'not_found') out.set(r.slug, { slug: r.slug, status: 'refused', code: 'NO_SUCH_INSTITUTION' });
    // already_queued: an identical job exists but this run cannot follow it, so it is not reported as done.
    else out.set(r.slug, { slug: r.slug, status: 'running' });
  }
  for (;;) {
    for (const r of [...pending]) {
      const job = await deps.getJob(r.jobId as string);
      const sha = await deps.getSnapshotSha(r.institutionId, r.snapshotId as string, isFinal);
      // This run's own refusal comes first: a list made by another run must not be reported as this run's result.
      const own = job && job.state === 'completed' ? refusalOf(job.output) : null;
      if (own) {
        out.set(r.slug, { slug: r.slug, status: 'refused', code: own });
      } else if (sha) {
        out.set(r.slug, { slug: r.slug, status: 'created', sha256: sha });
      } else if (job && job.state === 'completed') {
        // Done without a list: the worker refused it (and said why in the output), or dropped it.
        const code = refusalOf(job.output);
        out.set(r.slug, code ? { slug: r.slug, status: 'refused', code } : { slug: r.slug, status: 'failed' });
      } else if (job && (job.state === 'failed' || job.state === 'cancelled')) {
        out.set(r.slug, { slug: r.slug, status: 'failed' });
      } else if (!job) {
        // The job record is gone and no list exists.
        out.set(r.slug, { slug: r.slug, status: 'failed' });
      } else continue;
      pending.splice(pending.indexOf(r), 1);
    }
    if (pending.length === 0 || deps.now() >= deadline) break;
    await deps.sleep(pollMs);
  }
  for (const r of pending) out.set(r.slug, { slug: r.slug, status: 'running' });
  // (a pending job at the deadline, or an already queued one, is "running": the exit code is non-zero)
  return results.map((r) => out.get(r.slug) as WaitOutcome);
}

/** Exit code for a wait report: 0 only when every list was created or correctly skipped. */
export function waitExitCode(outcomes: readonly WaitOutcome[]): number {
  return outcomes.every((o) => o.status === 'created' || o.status === 'skipped') ? 0 : 1;
}

export function formatWaitOutcome(o: WaitOutcome): string {
  switch (o.status) {
    case 'created':
      return `${o.slug}: created sha256=${o.sha256}`;
    case 'refused':
      return `${o.slug}: refused ${o.code}`;
    case 'failed':
      return `${o.slug}: failed (see the worker log; nothing was written)`;
    case 'running':
      return `${o.slug}: still running when the time limit ended (check again with --wait, or the worker log)`;
    case 'skipped':
      return `${o.slug}: skipped (already has its final list)`;
  }
}
