// Producer side of card.render (T-040, ADR 0029): implements CardRenderQueue on pg-boss. Used by the API.
// The job carries ids only. One pg-boss connection serves both producers (account mail and card render).
import { PgBoss } from 'pg-boss';
import { ACCOUNT_MAIL_QUEUE } from './account-mail-job.js';
import { ACCOUNT_MAIL_QUEUE_OPTIONS, PgBossAccountMailQueue } from './account-mail-producer.js';
import { externalSchemaOptions, type PgbossSchemaMode } from './pgboss-mode.js';
import { HOLDER_DELIVERY_QUEUE, HOLDER_DELIVERY_QUEUE_OPTIONS } from './holder-delivery-job.js';
import { PgBossHolderDeliveryQueue } from './holder-delivery-producer.js';
import { IMPORT_BATCH_QUEUE, IMPORT_BATCH_QUEUE_OPTIONS } from './import-batch-job.js';
import { PgBossImportBatchQueue } from './import-batch-producer.js';
import { HOLDER_BULK_ISSUE_QUEUE, HOLDER_BULK_NEW_LINKS_QUEUE, HOLDER_BULK_QUEUE_OPTIONS } from './holder-bulk-job.js';
import { PgBossHolderBulkQueue } from './holder-bulk-producer.js';
import { ERASURE_CLEANUP_QUEUE, ERASURE_CLEANUP_QUEUE_OPTIONS } from './erasure-cleanup-job.js';
import { PgBossErasureCleanupQueue } from './erasure-cleanup-producer.js';
import { INSTITUTION_EXPORT_QUEUE, INSTITUTION_EXPORT_QUEUE_OPTIONS } from './institution-export-job.js';
import { PgBossInstitutionExportQueue } from './institution-export-producer.js';
import { OPS_ALERT_QUEUE, OPS_ALERT_QUEUE_OPTIONS } from './ops-alert-job.js';
import { PgBossOpsAlertQueue } from './ops-alert-producer.js';
import { DESIGN_ASSET_QUEUE, DESIGN_ASSET_QUEUE_OPTIONS } from './design-asset-job.js';
import { PgBossDesignAssetQueue } from './design-asset-producer.js';
import { CARD_PREVIEW_QUEUE, CARD_PREVIEW_QUEUE_OPTIONS, CARD_RERENDER_QUEUE, CARD_RERENDER_QUEUE_OPTIONS } from './card-design-job.js';
import { PgBossCardPreviewQueue, PgBossCardRerenderQueue } from './card-design-producer.js';
import {
  CARD_RENDER_QUEUE,
  CARD_RENDER_QUEUE_OPTIONS,
  enqueueCardRender,
  type CardRenderJob,
  type CardRenderSender,
} from './card-render-job.js';

/** What the API calls after a credential commits. A queued duplicate is a no-op, not an error. */
export interface CardRenderQueue {
  enqueue(job: CardRenderJob): Promise<void>;
}

export class PgBossCardRenderQueue implements CardRenderQueue {
  constructor(private readonly boss: CardRenderSender) {}

  async enqueue(job: CardRenderJob): Promise<void> {
    await enqueueCardRender(this.boss, job);
  }
}

export interface ConnectedProducerQueues {
  /** Present only when a delivery payload key was given: invite and reset mail are sealed with it (ADR 0038). */
  accountMail: PgBossAccountMailQueue | undefined;
  cardRender: PgBossCardRenderQueue;
  importBatch: PgBossImportBatchQueue;
  /** Holder bulk jobs (T-083, ADR 0057). Ids only. */
  holderBulk: PgBossHolderBulkQueue;
  /** Present only when a delivery payload key was given (ADR 0030). */
  holderDelivery: PgBossHolderDeliveryQueue | undefined;
  /** Ops alert emails (T-065, ADR 0047). Ids only. */
  opsAlert: PgBossOpsAlertQueue;
  /** Branding asset processing (T-076, ADR 0052). Ids only. */
  designAsset: PgBossDesignAssetQueue;
  /** Re-render fan-out after a publish, revert or theme change (T-077, ADR 0052). Ids only. */
  cardRerender: PgBossCardRerenderQueue;
  /** Design preview render (T-077, ADR 0052). Ids only. */
  cardPreview: PgBossCardPreviewQueue;
  /** Storage cleanup after a holder erasure (T-109, ADR 0069 D8). Ids only. */
  erasureCleanup: PgBossErasureCleanupQueue;
  /** Full institution export (T-123, ADR 0075 D2). Ids only. */
  institutionExport: PgBossInstitutionExportQueue;
  /** Readiness probe: resolves when the queue schema answers, rejects otherwise. Reads only the queue table (enqueue grants suffice). */
  ping(): Promise<void>;
  stop(): Promise<void>;
}

/** One producer-only pg-boss connection (no maintenance, no scheduling) that creates both queues. */
export async function connectProducerQueues(opts: {
  connectionString: string;
  schema?: string;
  /** DELIVERY_PAYLOAD_KEY (32 bytes). Without it the email.deliver queue is not created and no delivery is queued. */
  deliveryKey?: Buffer | undefined;
  /** `external` (ADR 0038): the schema and queues were provisioned by the owner; this connection creates nothing. */
  schemaMode?: PgbossSchemaMode;
}): Promise<ConnectedProducerQueues> {
  const mode = opts.schemaMode ?? 'auto';
  const boss = new PgBoss({
    connectionString: opts.connectionString,
    ...(opts.schema ? { schema: opts.schema } : {}),
    ...externalSchemaOptions(mode),
    ...(mode === 'external' ? { registerInstance: false } : {}),
    supervise: false,
    schedule: false,
    max: 2,
  });
  boss.on('error', (err: Error & { code?: string }) => {
    console.error(JSON.stringify({ msg: 'queue producer error', code: err.code }));
  });
  await boss.start();
  if (mode === 'auto') {
    await boss.createQueue(ACCOUNT_MAIL_QUEUE, ACCOUNT_MAIL_QUEUE_OPTIONS);
    await boss.createQueue(CARD_RENDER_QUEUE, CARD_RENDER_QUEUE_OPTIONS);
    await boss.createQueue(IMPORT_BATCH_QUEUE, IMPORT_BATCH_QUEUE_OPTIONS);
    await boss.createQueue(HOLDER_BULK_ISSUE_QUEUE, HOLDER_BULK_QUEUE_OPTIONS);
    await boss.createQueue(HOLDER_BULK_NEW_LINKS_QUEUE, HOLDER_BULK_QUEUE_OPTIONS);
    await boss.createQueue(OPS_ALERT_QUEUE, OPS_ALERT_QUEUE_OPTIONS);
    await boss.createQueue(DESIGN_ASSET_QUEUE, DESIGN_ASSET_QUEUE_OPTIONS);
    await boss.createQueue(CARD_RERENDER_QUEUE, CARD_RERENDER_QUEUE_OPTIONS);
    await boss.createQueue(CARD_PREVIEW_QUEUE, CARD_PREVIEW_QUEUE_OPTIONS);
    await boss.createQueue(ERASURE_CLEANUP_QUEUE, ERASURE_CLEANUP_QUEUE_OPTIONS);
    await boss.createQueue(INSTITUTION_EXPORT_QUEUE, INSTITUTION_EXPORT_QUEUE_OPTIONS);
    if (opts.deliveryKey) await boss.createQueue(HOLDER_DELIVERY_QUEUE, HOLDER_DELIVERY_QUEUE_OPTIONS);
  }
  return {
    accountMail: opts.deliveryKey ? new PgBossAccountMailQueue(boss, opts.deliveryKey) : undefined,
    cardRender: new PgBossCardRenderQueue(boss),
    importBatch: new PgBossImportBatchQueue(boss),
    holderBulk: new PgBossHolderBulkQueue(boss),
    holderDelivery: opts.deliveryKey ? new PgBossHolderDeliveryQueue(boss, opts.deliveryKey) : undefined,
    opsAlert: new PgBossOpsAlertQueue(boss),
    designAsset: new PgBossDesignAssetQueue(boss),
    cardRerender: new PgBossCardRerenderQueue(boss),
    cardPreview: new PgBossCardPreviewQueue(boss),
    erasureCleanup: new PgBossErasureCleanupQueue(boss),
    institutionExport: new PgBossInstitutionExportQueue(boss),
    ping: async () => {
      // A SELECT on the queue table: needs the schema installed and reachable, and nothing beyond enqueue grants.
      if (!(await boss.getQueue(CARD_RENDER_QUEUE))) throw new Error('queue not provisioned');
    },
    stop: () => boss.stop({ graceful: true, timeout: 5000 }),
  };
}
