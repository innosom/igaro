// Contract for ops.alert (T-065, ADR 0047). Shared by the producers (API, worker) and the worker handler.
// Free of heavy imports on purpose. The job carries INTERNAL IDS ONLY: never a verification, holder or other token,
// salt, payload, holder data or IP. The recipient (OPS_ALERT_EMAIL) is not in the job; the worker reads it from its env.

export const OPS_ALERT_QUEUE = 'ops.alert';

export type OpsAlertKind = 'VERIFICATION_FAILED' | 'CARD_INTEGRITY_FAILURE' | 'JOB_FAILED';

export interface OpsAlertJob {
  kind: OpsAlertKind;
  institutionId?: string | undefined;
  credentialId?: string | undefined;
  /** JOB_FAILED of erasure.cleanup: the erased holder's internal id (an id, never personal data). */
  holderId?: string | undefined;
  /** JOB_FAILED: the pg-boss queue name of the failing job. */
  queue?: string | undefined;
  /** JOB_FAILED: the pg-boss job id (a random UUID). */
  jobId?: string | undefined;
}

export interface OpsAlertQueue {
  enqueue(job: OpsAlertJob): Promise<void>;
}

/** At most one alert email per credential (or per queue, when no credential is known) in this window. */
export const OPS_ALERT_WINDOW_SECONDS = 3600;

export const OPS_ALERT_QUEUE_OPTIONS = {
  retryLimit: 3,
  retryDelay: 60,
  retryBackoff: true,
  expireInSeconds: 120,
  retentionSeconds: 24 * 3600,
  // Completed jobs are the durable "already sent" marker for the rolling one-hour dedupe: keep them well past it.
  deleteAfterSeconds: 3 * 3600,
} as const;

export class InvalidOpsAlertJobError extends Error {
  constructor() {
    super('invalid ops alert job payload');
    this.name = 'InvalidOpsAlertJobError';
  }
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const QUEUE_NAME = /^[a-z][a-z0-9._-]{0,63}$/;
const KINDS: readonly string[] = ['VERIFICATION_FAILED', 'CARD_INTEGRITY_FAILURE', 'JOB_FAILED'];

/**
 * Strict allow-list parse. Only these five fields survive; anything else in the data (or a malformed value) is dropped
 * or rejected, so a stray token can never be copied from a job into an email.
 */
export function parseOpsAlertJobData(data: unknown): OpsAlertJob {
  if (typeof data !== 'object' || data === null) throw new InvalidOpsAlertJobError();
  const d = data as Record<string, unknown>;
  if (typeof d.kind !== 'string' || !KINDS.includes(d.kind)) throw new InvalidOpsAlertJobError();
  const out: OpsAlertJob = { kind: d.kind as OpsAlertKind };
  for (const f of ['institutionId', 'credentialId', 'holderId', 'jobId'] as const) {
    const v = d[f];
    if (v === undefined || v === null) continue;
    if (typeof v !== 'string' || !UUID.test(v)) throw new InvalidOpsAlertJobError();
    out[f] = v;
  }
  if (d.queue !== undefined && d.queue !== null) {
    if (typeof d.queue !== 'string' || !QUEUE_NAME.test(d.queue)) throw new InvalidOpsAlertJobError();
    out.queue = d.queue;
  }
  if (out.credentialId === undefined && out.queue === undefined && out.institutionId === undefined) {
    throw new InvalidOpsAlertJobError();
  }
  return out;
}

/** Dedupe key: one per credential whatever the kind (a tampered credential trips verify and card together), else per queue. */
export function opsAlertSingletonKey(job: OpsAlertJob): string {
  // Integrity kinds share one key per credential; a JOB_FAILED must not suppress (or be suppressed by) them.
  if (job.credentialId) return `ops.alert:credential:${job.credentialId}${job.kind === 'JOB_FAILED' ? ':job' : ''}`;
  if (job.holderId) return `ops.alert:holder:${job.holderId}`;
  if (job.queue) return `ops.alert:queue:${job.queue}`;
  return `ops.alert:${job.kind}:${job.institutionId ?? '-'}`;
}

export interface OpsAlertSender {
  send(name: string, data: object, options: Record<string, unknown>): Promise<string | null>;
}

/**
 * Enqueue with a producer-side throttle (singletonSeconds). The throttle is slot-aligned, so the handler additionally
 * enforces the rolling one-hour rule. Returns false when pg-boss declined (already queued in this slot).
 */
export async function enqueueOpsAlert(boss: OpsAlertSender, job: OpsAlertJob): Promise<boolean> {
  const clean = parseOpsAlertJobData(job);
  const id = await boss.send(OPS_ALERT_QUEUE, clean, {
    singletonKey: opsAlertSingletonKey(clean),
    singletonSeconds: OPS_ALERT_WINDOW_SECONDS,
  });
  return id !== null;
}
