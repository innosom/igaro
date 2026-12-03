// Contract for the holder bulk jobs (T-083, ADR 0056/0057). Shared by the producer (API) and the consumer (worker).
// Free of heavy imports on purpose. The payload is ids only: no tokens, attributes, names or addresses. The worker loads
// nothing itself: it drives the job through the API's internal routes (the API is the only component that signs).

export const HOLDER_BULK_ISSUE_QUEUE = 'holders.bulk_issue';
export const HOLDER_BULK_NEW_LINKS_QUEUE = 'holders.bulk_new_links';

export type HolderBulkKind = 'ISSUE' | 'NEW_LINKS';

export interface HolderBulkJob {
  kind: HolderBulkKind;
  institutionId: string;
  jobId: string;
}
/** What travels in the queue (the kind is the queue name). */
export type HolderBulkJobData = Omit<HolderBulkJob, 'kind'>;

export const holderBulkQueueFor = (kind: HolderBulkKind): string =>
  kind === 'ISSUE' ? HOLDER_BULK_ISSUE_QUEUE : HOLDER_BULK_NEW_LINKS_QUEUE;

/** A job can run for minutes (up to 1000 signed issuances); retries are safe because items are idempotent per (job, holder). */
export const HOLDER_BULK_QUEUE_OPTIONS = {
  policy: 'short',
  retryLimit: 3,
  retryDelay: 60,
  retryBackoff: true,
  expireInSeconds: 3600,
  retentionSeconds: 7 * 24 * 3600,
  deleteAfterSeconds: 7 * 24 * 3600,
} as const;

/** One queued job per bulk job. */
export const holderBulkSingletonKey = (jobId: string): string => `holders.bulk:${jobId}`;

export class InvalidHolderBulkJobError extends Error {
  constructor() {
    super('invalid holder bulk job payload');
    this.name = 'InvalidHolderBulkJobError';
  }
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function parseHolderBulkJobData(data: unknown): HolderBulkJobData {
  if (typeof data !== 'object' || data === null) throw new InvalidHolderBulkJobError();
  const d = data as Record<string, unknown>;
  if (typeof d.institutionId !== 'string' || !UUID.test(d.institutionId)) throw new InvalidHolderBulkJobError();
  if (typeof d.jobId !== 'string' || !UUID.test(d.jobId)) throw new InvalidHolderBulkJobError();
  return { institutionId: d.institutionId, jobId: d.jobId };
}

export interface HolderBulkSender {
  send(name: string, data: object, options: Record<string, unknown>): Promise<string | null>;
}

/** Enqueue helper (API side). Returns false when a job for this bulk job is already queued. */
export async function enqueueHolderBulk(boss: HolderBulkSender, job: HolderBulkJob): Promise<boolean> {
  const id = await boss.send(
    holderBulkQueueFor(job.kind),
    { institutionId: job.institutionId, jobId: job.jobId },
    { singletonKey: holderBulkSingletonKey(job.jobId) },
  );
  return id !== null;
}
