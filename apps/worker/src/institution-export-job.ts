// Contract for institution.export (T-123, ADR 0075 D2, ADR 0080). Shared by the producer (API, after a Platform Admin asks
// for an export and the audit entry has committed) and the worker. Free of heavy imports on purpose.
// The job carries ids only: no name, email, token or key. The export itself holds personal data, so it is built from the
// API's service-authenticated internal routes (the worker has no table grants for it) and stored privately.

export const INSTITUTION_EXPORT_QUEUE = 'institution.export';

export interface InstitutionExportJob {
  institutionId: string;
  exportId: string;
}

/** One export at a time per institution is enough; a retry is safe because the whole ZIP is rebuilt and overwritten. */
export const INSTITUTION_EXPORT_QUEUE_OPTIONS = {
  policy: 'short',
  retryLimit: 3,
  retryDelay: 60,
  retryBackoff: true,
  expireInSeconds: 3600,
  retentionSeconds: 24 * 3600,
  deleteAfterSeconds: 24 * 3600,
} as const;

export const institutionExportSingletonKey = (exportId: string): string => `institution.export:${exportId}`;

/** The ZIP and its status file stay downloadable this long (personal data: the shortest period that is practical). */
export const EXPORT_RETENTION_SECONDS = 7 * 24 * 3600;

export class InvalidInstitutionExportJobError extends Error {
  constructor() {
    super('invalid institution export job payload');
    this.name = 'InvalidInstitutionExportJobError';
  }
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function parseInstitutionExportJobData(data: unknown): InstitutionExportJob {
  if (typeof data !== 'object' || data === null) throw new InvalidInstitutionExportJobError();
  const d = data as Record<string, unknown>;
  if (typeof d.institutionId !== 'string' || !UUID.test(d.institutionId)) throw new InvalidInstitutionExportJobError();
  if (typeof d.exportId !== 'string' || !UUID.test(d.exportId)) throw new InvalidInstitutionExportJobError();
  return { institutionId: d.institutionId.toLowerCase(), exportId: d.exportId.toLowerCase() };
}

/**
 * Storage keys of one export (private bucket, never public). The status file is how the API learns the outcome, so no table
 * and no migration is needed: `status.json` is written last, after the ZIP object exists.
 */
export function exportStorageKeys(institutionId: string, exportId: string): { prefix: string; zip: string; status: string } {
  const prefix = `exports/${institutionId}/${exportId}/`;
  return { prefix, zip: `${prefix}export.zip`, status: `${prefix}status.json` };
}

/** Shape of `status.json`. Never holds a URL, a key or personal data. */
export interface ExportStatusFile {
  state: 'READY' | 'FAILED';
  fileName?: string;
  sha256?: string;
  bytes?: number;
  counts?: Record<string, number>;
  generatedAt: string;
  expiresAt: string;
  /** Fixed failure code (FAILED only). */
  code?: string;
}

export interface InstitutionExportSender {
  send(name: string, data: object, options: Record<string, unknown>): Promise<string | null>;
}

/** Enqueue helper (API side). Returns false when a job for this export is already queued. */
export async function enqueueInstitutionExport(boss: InstitutionExportSender, job: InstitutionExportJob): Promise<boolean> {
  const clean = parseInstitutionExportJobData(job);
  const id = await boss.send(INSTITUTION_EXPORT_QUEUE, clean, { singletonKey: institutionExportSingletonKey(clean.exportId) });
  return id !== null;
}
