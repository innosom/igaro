// Queue draining for email.deliver and card.render (T-144 part 4, ADR 0092).
//
// Problem: with batchSize 1, pg-boss sleeps one polling interval (2 s) after EVERY job, so 500 imported holders took
// about 17 minutes. Fix: fetch small batches, keep fetching while a batch comes back full (`burstWhenBatchFull`), and
// settle each job on its own (`perJobResults`) so one failure never fails, and so never re-sends, its neighbours
// (at-most-once per job is unchanged). Jobs inside a batch run one after the other, in fetch order.
//
// Bulk work (CSV import, bulk issue, bulk new links) is queued with a lower priority than interactive work, so a single
// issued credential jumps ahead of the backlog (it waits for the current small batch only).
/** pg-boss runs higher priority first (default 0). Bulk jobs sit below every interactive job. */
export const BULK_JOB_PRIORITY = -10;

/** Jobs fetched per round. Small on purpose: an interactive job waits at most one batch (a few seconds). */
export const EMAIL_DELIVER_BATCH_SIZE = 5;
/** Renders start a browser each, so keep the batch smaller still. */
export const CARD_RENDER_BATCH_SIZE = 3;

export const DEFAULT_MAIL_RATE_PER_SECOND = 2;
export const MIN_MAIL_RATE_PER_SECOND = 0.1;
export const MAX_MAIL_RATE_PER_SECOND = 50;

export interface DrainWorkOptions {
  batchSize: number;
  includeMetadata: true;
  perJobResults: true;
  burstWhenBatchFull: true;
  pollingIntervalSeconds: number;
}

/** Options for `boss.work` that drain a backlog back to back and fall back to polling when the queue is empty. */
export function drainWorkOptions(batchSize: number, pollingIntervalSeconds = 2): DrainWorkOptions {
  return { batchSize, includeMetadata: true, perJobResults: true, burstWhenBatchFull: true, pollingIntervalSeconds };
}

/**
 * pg-boss picks a batch by (priority desc, created_on) but hands it over in no promised order (UPDATE ... RETURNING),
 * so restore that order before working through it. Stable: jobs that tie keep the order they arrived in.
 */
export function inFetchOrder<J extends { priority?: number; createdOn?: Date }>(jobs: readonly J[]): J[] {
  return jobs
    .map((job, i) => ({ job, i }))
    .sort(
      (a, b) =>
        (b.job.priority ?? 0) - (a.job.priority ?? 0) ||
        (a.job.createdOn?.getTime() ?? 0) - (b.job.createdOn?.getTime() ?? 0) ||
        a.i - b.i,
    )
    .map((x) => x.job);
}

export interface JobResult {
  id: string;
  status: 'completed' | 'failed';
  output?: { reason: string };
}

/**
 * Run `handle` for each job in fetch order (priority, then age) and report each outcome separately. `handle` resolves = completed (a dropped
 * invalid job also resolves); it throws = this job only fails and retries with pg-boss backoff. The failure output
 * carries the error class only, never a message (messages may hold addresses).
 */
export async function settleEach<J extends { id: string; priority?: number; createdOn?: Date }>(
  jobs: readonly J[],
  handle: (job: J) => Promise<void>,
): Promise<JobResult[]> {
  const results: JobResult[] = [];
  for (const job of inFetchOrder(jobs)) {
    try {
      await handle(job);
      results.push({ id: job.id, status: 'completed' });
    } catch (err) {
      results.push({ id: job.id, status: 'failed', output: { reason: err instanceof Error ? err.name : 'Error' } });
    }
  }
  return results;
}

/**
 * Spaces sends at most `perSecond` apart. Slots are reserved synchronously, so concurrent callers queue in call order
 * (one limiter is shared by email.deliver and account.mail: one mail provider, one rate).
 */
export interface RateLimiter {
  wait(): Promise<void>;
}

export function createRateLimiter(
  perSecond: number,
  clock: { now(): number; sleep(ms: number): Promise<void> } = { now: Date.now, sleep: (ms) => new Promise((r) => setTimeout(r, ms)) },
): RateLimiter {
  if (!Number.isFinite(perSecond) || perSecond < MIN_MAIL_RATE_PER_SECOND || perSecond > MAX_MAIL_RATE_PER_SECOND) {
    throw new RangeError('mail send rate out of range');
  }
  const gap = 1000 / perSecond;
  let next = 0;
  return {
    async wait() {
      const now = clock.now();
      const slot = Math.max(now, next);
      next = slot + gap;
      if (slot > now) await clock.sleep(slot - now);
    },
  };
}
