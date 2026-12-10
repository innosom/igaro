// Contract for erasure.cleanup (T-109, ADR 0069 D8). Shared by the producer (API, after the erasure commits) and the
// worker. Free of heavy imports on purpose. The job carries ids only: no name, email, external id, token or key.

export const ERASURE_CLEANUP_QUEUE = 'erasure.cleanup';

export interface ErasureCleanupJob {
  institutionId: string;
  holderId: string;
  credentialIds: string[];
}

/**
 * Singleton per holder ('short' policy + singletonKey): one queued cleanup per holder. Retries back off; the last
 * failure raises the ops alert (worker.ts). Short retention: the job holds ids only, but nothing needs to linger.
 */
export const ERASURE_CLEANUP_QUEUE_OPTIONS = {
  policy: 'short',
  retryLimit: 8,
  retryDelay: 30,
  retryBackoff: true,
  expireInSeconds: 600,
  retentionSeconds: 24 * 3600,
  deleteAfterSeconds: 24 * 3600,
} as const;

/** Daily sweep (scheduled by the worker, 00:40 UTC): re-runs the cleanup for holders erased in the last 30 days. */
export const ERASURE_SWEEP_QUEUE = 'erasure.sweep';
export const ERASURE_SWEEP_CRON = '40 0 * * *';
export const ERASURE_SWEEP_QUEUE_OPTIONS = {
  retryLimit: 3,
  retryDelay: 120,
  retryBackoff: true,
  expireInSeconds: 30 * 60,
  retentionSeconds: 24 * 3600,
} as const;

export const erasureCleanupSingletonKey = (holderId: string): string => `erasure.cleanup:${holderId}`;

export class InvalidErasureCleanupJobError extends Error {
  constructor() {
    super('invalid erasure cleanup job payload');
    this.name = 'InvalidErasureCleanupJobError';
  }
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** More credentials than this for one holder is not a real job. */
const MAX_CREDENTIAL_IDS = 5000;

/** Strict allow-list parse: only the three fields survive, lower-cased so a prefix always matches the stored keys. */
export function parseErasureCleanupJobData(data: unknown): ErasureCleanupJob {
  if (typeof data !== 'object' || data === null) throw new InvalidErasureCleanupJobError();
  const d = data as Record<string, unknown>;
  if (typeof d.institutionId !== 'string' || !UUID.test(d.institutionId)) throw new InvalidErasureCleanupJobError();
  if (typeof d.holderId !== 'string' || !UUID.test(d.holderId)) throw new InvalidErasureCleanupJobError();
  if (!Array.isArray(d.credentialIds) || d.credentialIds.length > MAX_CREDENTIAL_IDS) throw new InvalidErasureCleanupJobError();
  const credentialIds = d.credentialIds.map((x: unknown) => {
    if (typeof x !== 'string' || !UUID.test(x)) throw new InvalidErasureCleanupJobError();
    return x.toLowerCase();
  });
  return { institutionId: d.institutionId.toLowerCase(), holderId: d.holderId.toLowerCase(), credentialIds };
}

/** Storage prefixes of one holder and one credential (the same layout the API and card.render write). */
export const holderStoragePrefix = (institutionId: string, holderId: string): string => `institutions/${institutionId}/holders/${holderId}/`;
export const credentialStoragePrefix = (institutionId: string, credentialId: string): string =>
  `institutions/${institutionId}/credentials/${credentialId}/`;

export interface ErasureCleanupSender {
  send(name: string, data: object, options: Record<string, unknown>): Promise<string | null>;
}
/** Enqueue helper for a pg-boss-like sender (API side). Returns false when a cleanup for this holder is already queued. */
export async function enqueueErasureCleanup(boss: ErasureCleanupSender, job: ErasureCleanupJob): Promise<boolean> {
  const clean = parseErasureCleanupJobData(job);
  const id = await boss.send(ERASURE_CLEANUP_QUEUE, clean, { singletonKey: erasureCleanupSingletonKey(clean.holderId) });
  return id !== null;
}
