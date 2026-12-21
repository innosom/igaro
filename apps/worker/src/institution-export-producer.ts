// Producer side of institution.export (T-123, ADR 0080). Used by the API (InstitutionExportQueue). Ids only.
import { enqueueInstitutionExport, type InstitutionExportJob, type InstitutionExportSender } from './institution-export-job.js';

export class PgBossInstitutionExportQueue {
  constructor(private readonly boss: InstitutionExportSender) {}

  /** A declined duplicate (this export is already queued) is a no-op, not an error. */
  async enqueue(job: InstitutionExportJob): Promise<void> {
    await enqueueInstitutionExport(this.boss, job);
  }
}
