// Producer side of holders.bulk_issue / holders.bulk_new_links (T-083). Used by the API (HolderBulkQueue).
import { enqueueHolderBulk, type HolderBulkJob, type HolderBulkSender } from './holder-bulk-job.js';

export class PgBossHolderBulkQueue {
  constructor(private readonly boss: HolderBulkSender) {}

  /** A declined duplicate (same job already queued) is a no-op, not an error. */
  async enqueue(job: HolderBulkJob): Promise<void> {
    await enqueueHolderBulk(this.boss, job);
  }
}
