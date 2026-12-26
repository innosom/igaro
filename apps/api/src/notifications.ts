// Outbound account mail (invites, password resets). Sending is the worker's job (T-011); the API only
// enqueues through this interface. The job carries the RAW one-time token because the email must
// contain it: implementations must treat it as a secret (never log it; see ADR 0005 and ADR 0006). The pg-boss
// implementation seals {to, token} (AES-256-GCM) so the job table never holds a clear token (ADR 0038).
//
// The contract lives in @igaro/worker (producer and consumer share it; the worker never imports the API,
// so there is no cycle). It is re-exported here so API code keeps importing from './notifications.js'.
import type { AccountMailJob, AccountMailQueue, OpsAlertJob, OpsAlertQueue } from '@igaro/worker/producer';

// Type-only on purpose: the runtime producer is loaded lazily by server.ts (only when the pg-boss
// driver is configured), so tests and the default no-op path never load pg-boss.
export type { AccountMailJob, AccountMailQueue };

/** Drops every job. The default when the pg-boss queue is not configured (ACCOUNT_MAIL_QUEUE unset). */
export class NoopAccountMailQueue implements AccountMailQueue {
  async enqueue(): Promise<void> {
    // intentionally empty
  }
}

/** Card render jobs (T-040, ADR 0029). Ids only. Enqueued after the issuing transaction commits. */
export interface CardRenderQueue {
  /** `bulk`: part of a bulk run, queued behind interactive work (ADR 0092). */
  enqueue(job: { institutionId: string; credentialId: string; bulk?: boolean }): Promise<void>;
}

/** Drops every job (pg-boss not configured). Cards then simply do not exist and the endpoints answer CARD_NOT_READY. */
export class NoopCardRenderQueue implements CardRenderQueue {
  async enqueue(): Promise<void> {
    // intentionally empty
  }
}

/** Records jobs in memory for tests; `fail` makes enqueue reject. */
export class MemoryCardRenderQueue implements CardRenderQueue {
  readonly jobs: { institutionId: string; credentialId: string }[] = [];
  fail = false;
  async enqueue(job: { institutionId: string; credentialId: string; bulk?: boolean }): Promise<void> {
    if (this.fail) throw new Error('queue unavailable');
    this.jobs.push({ institutionId: job.institutionId, credentialId: job.credentialId });
  }
}

/**
 * Branding studio jobs (T-075, ADR 0052). Ids only. The consumers are the worker's `card.rerender_scope` (T-077),
 * `design.asset.process` (T-076) and `card.preview` (T-077) jobs; until they exist the Noop queues drop the jobs.
 */
export interface CardRerenderQueue {
  /** `kind: null` = every kind of the institution (a theme change). */
  enqueue(job: { institutionId: string; kind: 'ID_CARD' | 'CERTIFICATE' | null; credentialTypeId: string | null }): Promise<void>;
}
export interface DesignAssetQueue {
  enqueue(job: { institutionId: string; assetId: string }): Promise<void>;
}
export interface CardPreviewQueue {
  enqueue(job: { institutionId: string; previewId: string }): Promise<void>;
}

class NoopQueue {
  async enqueue(): Promise<void> {
    // intentionally empty
  }
}
export class NoopCardRerenderQueue extends NoopQueue implements CardRerenderQueue {}
export class NoopDesignAssetQueue extends NoopQueue implements DesignAssetQueue {}
export class NoopCardPreviewQueue extends NoopQueue implements CardPreviewQueue {}

/** Records jobs in memory for tests; `fail` makes enqueue reject. */
export class MemoryJobQueue<T> {
  readonly jobs: T[] = [];
  fail = false;
  async enqueue(job: T): Promise<void> {
    if (this.fail) throw new Error('queue unavailable');
    this.jobs.push({ ...job });
  }
}
export class MemoryCardRerenderQueue extends MemoryJobQueue<{ institutionId: string; kind: 'ID_CARD' | 'CERTIFICATE' | null; credentialTypeId: string | null }> implements CardRerenderQueue {}
export class MemoryDesignAssetQueue extends MemoryJobQueue<{ institutionId: string; assetId: string }> implements DesignAssetQueue {}
export class MemoryCardPreviewQueue extends MemoryJobQueue<{ institutionId: string; previewId: string }> implements CardPreviewQueue {}

/**
 * Holder delivery email jobs (T-041, ADR 0030). The job carries the RAW holder token and the recipient: the pg-boss
 * implementation seals them (AES-256-GCM) before they reach the queue. Implementations must never log them.
 */
export interface HolderDeliveryQueue {
  /** `bulk`: part of a bulk run (import, bulk issue), queued behind interactive work (ADR 0092). */
  enqueue(job: { institutionId: string; credentialId: string; to: string; holderToken: string; bulk?: boolean }): Promise<void>;
}

/** Drops every job (pg-boss or DELIVERY_PAYLOAD_KEY not configured): the holder simply gets no email. */
export class NoopHolderDeliveryQueue implements HolderDeliveryQueue {
  async enqueue(): Promise<void> {
    // intentionally empty
  }
}

/** Records jobs in memory for tests; `fail` makes enqueue reject. */
export class MemoryHolderDeliveryQueue implements HolderDeliveryQueue {
  readonly jobs: { institutionId: string; credentialId: string; to: string; holderToken: string; bulk?: boolean }[] = [];
  fail = false;
  async enqueue(job: { institutionId: string; credentialId: string; to: string; holderToken: string; bulk?: boolean }): Promise<void> {
    if (this.fail) throw new Error('queue unavailable');
    this.jobs.push({ ...job });
  }
}

/** Import batch jobs (T-043, ADR 0033). Ids only (institution and batch). Enqueued after the batch rows commit. */
export interface ImportBatchQueue {
  enqueue(job: { institutionId: string; batchId: string }): Promise<void>;
}

/** Drops every job (pg-boss not configured): the batch then stays PENDING. */
export class NoopImportBatchQueue implements ImportBatchQueue {
  async enqueue(): Promise<void> {
    // intentionally empty
  }
}

/** Records jobs in memory for tests; `fail` makes enqueue reject. */
export class MemoryImportBatchQueue implements ImportBatchQueue {
  readonly jobs: { institutionId: string; batchId: string }[] = [];
  fail = false;
  async enqueue(job: { institutionId: string; batchId: string }): Promise<void> {
    if (this.fail) throw new Error('queue unavailable');
    this.jobs.push({ institutionId: job.institutionId, batchId: job.batchId });
  }
}

/**
 * Holder bulk jobs (T-082, ADR 0056). Ids only. Queue names (pg-boss): `holders.bulk_issue` for kind ISSUE and
 * `holders.bulk_new_links` for kind NEW_LINKS; payload `{institutionId, jobId}`. The consumer is the worker (T-083); it
 * drives the job through the internal API (docs/api.md). Until a pg-boss producer exists the Noop queue drops the job
 * and it stays PENDING.
 */
export interface HolderBulkJob {
  kind: 'ISSUE' | 'NEW_LINKS';
  institutionId: string;
  jobId: string;
}
export interface HolderBulkQueue {
  enqueue(job: HolderBulkJob): Promise<void>;
}
export class NoopHolderBulkQueue implements HolderBulkQueue {
  async enqueue(): Promise<void> {
    // intentionally empty
  }
}
export class MemoryHolderBulkQueue extends MemoryJobQueue<HolderBulkJob> implements HolderBulkQueue {}

/**
 * Holder erasure storage cleanup (T-108, ADR 0069 D8). Queue name (pg-boss): `erasure.cleanup`, ids only
 * `{institutionId, holderId, credentialIds}`, singleton per holder. The consumer is the worker (T-109): it deletes every
 * object under `institutions/<inst>/holders/<holderId>/` and `institutions/<inst>/credentials/<credId>/`. No personal
 * data and no tokens travel in it. Enqueued after the erasure transaction commits; a refusal never fails the erasure.
 */
export interface ErasureCleanupJob {
  institutionId: string;
  holderId: string;
  credentialIds: string[];
}
export interface ErasureCleanupQueue {
  enqueue(job: ErasureCleanupJob): Promise<void>;
}
export class MemoryErasureCleanupQueue extends MemoryJobQueue<ErasureCleanupJob> implements ErasureCleanupQueue {}

/**
 * Full institution export (T-123, ADR 0075 D2, ADR 0080). Queue name (pg-boss): `institution.export`, ids only
 * `{institutionId, exportId}`, singleton per export. The consumer is the worker: it builds the ZIP through the API's internal
 * export routes and stores it privately. Enqueued after the request's audit entry commits. No personal data travels in it.
 */
export interface InstitutionExportJob {
  institutionId: string;
  exportId: string;
}
export interface InstitutionExportQueue {
  enqueue(job: InstitutionExportJob): Promise<void>;
}
export class MemoryInstitutionExportQueue extends MemoryJobQueue<InstitutionExportJob> implements InstitutionExportQueue {}

/**
 * Ops alert emails (T-065, ADR 0047). Ids only (institution, credential): never a token, salt, payload or IP.
 * Dedupe (one email per credential per hour) happens in the queue and the worker, not here.
 */
export type { OpsAlertJob, OpsAlertQueue } from '@igaro/worker/producer';

/** Records alerts in memory for tests; `fail` makes enqueue reject. */
export class MemoryOpsAlertQueue implements OpsAlertQueue {
  readonly jobs: OpsAlertJob[] = [];
  fail = false;
  async enqueue(job: OpsAlertJob): Promise<void> {
    if (this.fail) throw new Error('queue unavailable');
    this.jobs.push({ ...job });
  }
}

/** Records jobs in memory for tests. */
export class MemoryAccountMailQueue implements AccountMailQueue {
  readonly jobs: AccountMailJob[] = [];
  async enqueue(job: AccountMailJob): Promise<void> {
    this.jobs.push(job);
  }
}
