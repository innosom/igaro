// Contract for continuity.snapshot (T-122, ADR 0075 D8, ADR 0079). Shared by the ops command (producer) and the worker.
// Free of heavy imports on purpose. The job carries ids and the reason only: no key, no name, no token.
import { SNAPSHOT_REASONS, type SnapshotReason } from '@igaro/core';

export const CONTINUITY_SNAPSHOT_QUEUE = 'continuity.snapshot';

export interface ContinuitySnapshotJob {
  institutionId: string;
  reason: SnapshotReason;
  /** Fixed by the producer so a retry of the same job is idempotent (it never makes a second snapshot). */
  snapshotId: string;
}

/**
 * Retries back off; the last failure raises the ops alert (worker.ts). 'short' policy plus the singleton key below: at
 * most one queued job per institution and kind. Ids only in the data, but a snapshot is rare: keep the record for a week.
 */
export const CONTINUITY_SNAPSHOT_QUEUE_OPTIONS = {
  policy: 'short',
  retryLimit: 5,
  retryDelay: 60,
  retryBackoff: true,
  expireInSeconds: 60 * 60,
  retentionSeconds: 7 * 24 * 3600,
  deleteAfterSeconds: 7 * 24 * 3600,
} as const;

/** One FINAL job per institution at a time (the database allows only one ever); DRILL jobs are keyed by their own id. */
export const continuitySnapshotSingletonKey = (job: ContinuitySnapshotJob): string =>
  job.reason === 'DRILL'
    ? `continuity.snapshot:${job.institutionId}:drill:${job.snapshotId}`
    : `continuity.snapshot:${job.institutionId}:final`;

export class InvalidContinuitySnapshotJobError extends Error {
  constructor() {
    super('invalid continuity snapshot job payload');
    this.name = 'InvalidContinuitySnapshotJobError';
  }
}

/** The snapshot cannot or must not be made (second final, no final-capable role, timestamping off). A retry cannot fix it. */
export class ContinuitySnapshotRefusedError extends Error {
  constructor(readonly code: 'FINAL_EXISTS' | 'NOT_FINAL_ROLE' | 'TIMESTAMPING_DISABLED' | 'NO_SUCH_INSTITUTION' | 'UNSUPPORTED' | 'FINAL_CHANGED') {
    super(`continuity snapshot refused: ${code}`);
    this.name = 'ContinuitySnapshotRefusedError';
  }
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Strict allow-list parse: only the three fields survive, ids lower-cased. */
export function parseContinuitySnapshotJobData(data: unknown): ContinuitySnapshotJob {
  if (typeof data !== 'object' || data === null || Array.isArray(data)) throw new InvalidContinuitySnapshotJobError();
  const d = data as Record<string, unknown>;
  for (const k of Object.keys(d)) if (k !== 'institutionId' && k !== 'reason' && k !== 'snapshotId') throw new InvalidContinuitySnapshotJobError();
  if (typeof d.institutionId !== 'string' || !UUID.test(d.institutionId)) throw new InvalidContinuitySnapshotJobError();
  if (typeof d.snapshotId !== 'string' || !UUID.test(d.snapshotId)) throw new InvalidContinuitySnapshotJobError();
  if (typeof d.reason !== 'string' || !(SNAPSHOT_REASONS as readonly string[]).includes(d.reason)) throw new InvalidContinuitySnapshotJobError();
  return { institutionId: d.institutionId.toLowerCase(), reason: d.reason as SnapshotReason, snapshotId: d.snapshotId.toLowerCase() };
}

export interface ContinuitySnapshotSender {
  send(name: string, data: object, options: Record<string, unknown>): Promise<string | null>;
}

/** Enqueue one job. Returns the pg-boss job id, or null when an identical FINAL job is already queued. */
export function enqueueContinuitySnapshot(boss: ContinuitySnapshotSender, job: ContinuitySnapshotJob): Promise<string | null> {
  const clean = parseContinuitySnapshotJobData(job);
  return boss.send(CONTINUITY_SNAPSHOT_QUEUE, clean, { singletonKey: continuitySnapshotSingletonKey(clean) });
}

/**
 * Storage prefix of one snapshot (ADR 0075 D8). The snapshot's SHA-256 is part of it (ADR 0079, review M1), so two attempts
 * that built different bytes can never overwrite each other's files; the register row names the prefix that won.
 */
export const continuityStoragePrefix = (institutionId: string, snapshotId: string, sha256: string): string =>
  `continuity/${institutionId}/${snapshotId}/${sha256}/`;
