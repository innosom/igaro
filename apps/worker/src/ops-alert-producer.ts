// Producer side of ops.alert (T-065, ADR 0047). Used by the API. Ids only; a deduped enqueue is a no-op, not an error.
import { enqueueOpsAlert, type OpsAlertJob, type OpsAlertQueue, type OpsAlertSender } from './ops-alert-job.js';

export class PgBossOpsAlertQueue implements OpsAlertQueue {
  constructor(private readonly boss: OpsAlertSender) {}

  async enqueue(job: OpsAlertJob): Promise<void> {
    await enqueueOpsAlert(this.boss, job);
  }
}
