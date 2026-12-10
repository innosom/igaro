// Producer side of erasure.cleanup (T-109, ADR 0069 D8). Used by the API (ErasureCleanupQueue). Ids only.
import { enqueueErasureCleanup, type ErasureCleanupJob, type ErasureCleanupSender } from './erasure-cleanup-job.js';

export class PgBossErasureCleanupQueue {
  constructor(private readonly boss: ErasureCleanupSender) {}

  /** A declined duplicate (cleanup for this holder already queued) is a no-op, not an error. */
  async enqueue(job: ErasureCleanupJob): Promise<void> {
    await enqueueErasureCleanup(this.boss, job);
  }
}
