// holders.bulk_issue / holders.bulk_new_links consumer (T-083, ADR 0057). Drives a bulk job created by
// POST /holders/bulk/issue or /holders/bulk/new-links (ADR 0056).
//
// The worker never signs, never holds key material and has no database grant on the bulk tables. It
//   1. asks the API to start the job (marks it RUNNING, safe to repeat) and list its items (holder ids and status only),
//   2. calls the API once per PENDING item: the API does the whole item in one transaction through the single-issue code
//      or the "Send a new link" logic, then queues the card render and the sealed holder email after commit,
//   3. asks the API to finish the job.
//
// Resumable and idempotent: items that are no longer PENDING are not called again, and the API answers a repeated item
// with its stored result. A transient failure (API unreachable, 5xx) leaves the item PENDING and makes the run throw
// so pg-boss retries it; after the last retry the job is marked FAILED. A per-holder refusal (archived, no photo, rate
// limit) is a stored SKIPPED/FAILED result, never an error here. A 4xx the API gives for an item is recorded through
// failItem (FAILED, ITEM_REJECTED) so the job still completes (T-085). Items the API flags deliveryPending (committed,
// but their card render or email was never queued) are called again until the API has queued them. Never log tokens, names, addresses or attributes:
// ids, counts and fixed codes only.
import type { Logger } from 'pino';
import { parseHolderBulkJobData, type HolderBulkJobData, type HolderBulkKind } from './holder-bulk-job.js';

export type BulkItemStatus = 'PENDING' | 'DONE' | 'SKIPPED' | 'FAILED';

export interface BulkStartResponse {
  kind: HolderBulkKind;
  status: string;
  /** deliveryPending: the item committed but its render/email jobs were never queued; call processItem again. */
  items: { holderId: string; status: BulkItemStatus; deliveryPending?: boolean }[];
}
export interface BulkItemResponse {
  status: BulkItemStatus;
  reasonCode: string | null;
  credentialId: string | null;
  linksSent: number;
  replayed: boolean;
}
export interface BulkFinishResponse {
  status: string;
  counts: { pending: number; done: number; skipped: number; failed: number };
}

export interface HolderBulkApi {
  start(job: HolderBulkJobData): Promise<BulkStartResponse>;
  processItem(job: HolderBulkJobData, holderId: string): Promise<BulkItemResponse>;
  /** Record an item the API refused with a 4xx as FAILED (the API stores the fixed reason code ITEM_REJECTED). */
  failItem(job: HolderBulkJobData, holderId: string): Promise<void>;
  finish(job: HolderBulkJobData, failed: boolean): Promise<BulkFinishResponse>;
}

/** Generic on purpose: response bodies and URLs are never part of the message. */
export class HolderBulkApiError extends Error {
  constructor(readonly status: number) {
    super(`holder bulk api call failed (${status})`);
    this.name = 'HolderBulkApiError';
  }
}

/** Calls the API's internal bulk endpoints (ADR 0056) with the shared secret. */
export class HttpHolderBulkApi implements HolderBulkApi {
  constructor(private readonly opts: { baseUrl: string; token: string; timeoutMs?: number; fetchImpl?: typeof fetch }) {}

  private async post<T>(path: string, body: object): Promise<T> {
    const f = this.opts.fetchImpl ?? fetch;
    let res: Response;
    try {
      res = await f(`${this.opts.baseUrl.replace(/\/+$/, '')}${path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${this.opts.token}` },
        body: JSON.stringify(body),
        // One item signs and writes in a transaction; allow for a busy API.
        signal: AbortSignal.timeout(this.opts.timeoutMs ?? 60_000),
      });
    } catch {
      throw new HolderBulkApiError(0); // network error or timeout; never echo the cause (it can embed the URL)
    }
    if (!res.ok) {
      await res.arrayBuffer().catch(() => undefined);
      throw new HolderBulkApiError(res.status);
    }
    try {
      return (await res.json()) as T;
    } catch {
      throw new HolderBulkApiError(res.status); // a malformed body: never echo it or the parse error
    }
  }

  start(job: HolderBulkJobData): Promise<BulkStartResponse> {
    return this.post(`/internal/holders/bulk/jobs/${job.jobId}/start`, { institutionId: job.institutionId });
  }
  processItem(job: HolderBulkJobData, holderId: string): Promise<BulkItemResponse> {
    return this.post(`/internal/holders/bulk/jobs/${job.jobId}/items/${holderId}`, { institutionId: job.institutionId });
  }
  async failItem(job: HolderBulkJobData, holderId: string): Promise<void> {
    await this.post(`/internal/holders/bulk/jobs/${job.jobId}/items/${holderId}/fail`, { institutionId: job.institutionId });
  }
  finish(job: HolderBulkJobData, failed: boolean): Promise<BulkFinishResponse> {
    return this.post(`/internal/holders/bulk/jobs/${job.jobId}/finish`, {
      institutionId: job.institutionId,
      ...(failed ? { failed: true } : {}),
    });
  }
}

export interface HolderBulkDeps {
  api: HolderBulkApi;
  logger: Logger;
  /** Items in flight at once. The API serialises issuance per institution anyway. Default 2. */
  concurrency?: number;
  /** Stop a run after this many transient failures in a row (the API is down; do not hammer it). Default 5. */
  maxConsecutiveTransient?: number;
}

export type HolderBulkOutcome = 'completed' | 'skipped_finished';

/** Thrown when some items could not be processed for transient reasons; pg-boss retries the job. */
export class HolderBulkIncompleteError extends Error {
  constructor(readonly transientItems: number) {
    super('holder bulk job has items that must be retried');
    this.name = 'HolderBulkIncompleteError';
  }
}

export async function runHolderBulk(deps: HolderBulkDeps, expectedKind: HolderBulkKind, data: unknown): Promise<HolderBulkOutcome> {
  const job = parseHolderBulkJobData(data);
  const log = deps.logger;
  const ids = { institutionId: job.institutionId, jobId: job.jobId };
  const started = await deps.api.start(job);
  if (started.status === 'COMPLETED' || started.status === 'FAILED') {
    log.info({ ...ids, status: started.status }, 'holder bulk job already finished');
    return 'skipped_finished';
  }
  // The kind decides what the API does; a job on the wrong queue is a bug, not something to run.
  if (started.kind !== expectedKind) {
    log.error(ids, 'holder bulk job kind does not match its queue');
    await deps.api.finish(job, true); // do not leave the job RUNNING
    return 'skipped_finished';
  }

  const pending = started.items.filter((i) => i.status === 'PENDING' || i.deliveryPending === true);
  const counts = { done: 0, skipped: 0, failed: 0, replayed: 0 };
  let transient = 0;
  let consecutive = 0;
  let ended = false; // the API says the job already ended (409 JOB_FINISHED): stop calling
  let next = 0;
  const maxConsecutive = deps.maxConsecutiveTransient ?? 5;

  const lane = async (): Promise<void> => {
    while (!ended && consecutive < maxConsecutive) {
      const item = pending[next++];
      if (!item) return;
      try {
        const res = await deps.api.processItem(job, item.holderId);
        consecutive = 0;
        if (res.replayed) counts.replayed += 1;
        else if (res.status === 'DONE') counts.done += 1;
        else if (res.status === 'SKIPPED') counts.skipped += 1;
        else if (res.status === 'FAILED') counts.failed += 1;
      } catch (err) {
        const status = err instanceof HolderBulkApiError ? err.status : 0;
        if (status === 409) {
          ended = true;
          return;
        }
        if (status >= 400 && status < 500 && status !== 429) {
          // Not retryable (the call was refused): record the item FAILED so the job completes with the others processed.
          log.error({ ...ids, holderId: item.holderId, status }, 'holder bulk item refused');
          try {
            await deps.api.failItem(job, item.holderId);
            counts.failed += 1;
            consecutive = 0;
          } catch (e2) {
            const s2 = e2 instanceof HolderBulkApiError ? e2.status : 0;
            if (s2 === 409) {
              ended = true;
              return;
            }
            transient += 1; // could not even record it: retry the whole item later
            consecutive += 1;
          }
          continue;
        }
        transient += 1;
        consecutive += 1;
        log.warn({ ...ids, holderId: item.holderId, status }, 'holder bulk item failed, will retry');
      }
    }
  };
  const lanes = Math.max(1, Math.min(deps.concurrency ?? 2, 8));
  await Promise.all(Array.from({ length: lanes }, lane));
  log.info({ ...ids, kind: expectedKind, ...counts, transient, pending: pending.length }, 'holder bulk pass done');
  if (ended) return 'skipped_finished';
  if (transient > 0) throw new HolderBulkIncompleteError(transient);

  const res = await deps.api.finish(job, false);
  log.info({ ...ids, status: res.status, ...res.counts }, 'holder bulk job finished');
  return 'completed';
}

/** Last retry used up: mark the job FAILED (items not yet processed stay PENDING). */
export async function failHolderBulk(deps: HolderBulkDeps, data: unknown): Promise<void> {
  const job = parseHolderBulkJobData(data);
  await deps.api.finish(job, true);
  deps.logger.error({ institutionId: job.institutionId, jobId: job.jobId }, 'holder bulk job failed after retries');
}
