import { assertQueueRole, assertRuntimeRole } from '@igaro/db';
import { buildApp } from './app.js';
import { loadConfig } from './config.js';
import { Db } from './db.js';
import { S3ObjectStorage } from './storage.js';
import {
  NoopAccountMailQueue,
  NoopCardRenderQueue,
  NoopHolderDeliveryQueue,
  NoopHolderBulkQueue,
  NoopImportBatchQueue,
  type AccountMailQueue,
  type CardPreviewQueue,
  type CardRenderQueue,
  type CardRerenderQueue,
  type DesignAssetQueue,
  type ErasureCleanupQueue,
  type HolderBulkQueue,
  type HolderDeliveryQueue,
  type ImportBatchQueue,
  type InstitutionExportQueue,
  type OpsAlertQueue,
} from './notifications.js';

const config = loadConfig();
const db = new Db({ connectionString: config.appDatabaseUrl });
// T-050 (ADR 0037): refuse to start in production on a role that would bypass RLS.
await assertRuntimeRole(db.pool, {
  nodeEnv: config.nodeEnv,
  warn: (m) => console.warn(m),
});

// Account mail goes through pg-boss when ACCOUNT_MAIL_QUEUE=pgboss (ADR 0006); otherwise it is dropped.
let accountMail: AccountMailQueue = new NoopAccountMailQueue();
let cardRender: CardRenderQueue = new NoopCardRenderQueue();
let holderDelivery: HolderDeliveryQueue = new NoopHolderDeliveryQueue();
let importBatch: ImportBatchQueue = new NoopImportBatchQueue();
let holderBulk: HolderBulkQueue = new NoopHolderBulkQueue();
let opsAlerts: OpsAlertQueue | undefined;
// Branding asset processing (T-076, ADR 0052). Undefined = the upload route's own default (drops the job).
// Re-render fan-out after publish/revert/theme change and design previews (T-077). Undefined = the routes' own default (drops the job).
let designAssetQueue: DesignAssetQueue | undefined;
let cardRerender: CardRerenderQueue | undefined;
let cardPreviewQueue: CardPreviewQueue | undefined;
// Storage cleanup after a holder erasure (T-109, ADR 0069 D8). Undefined = not queued: the API reports it and the worker's daily sweep covers it.
let erasureCleanup: ErasureCleanupQueue | undefined;
// Full institution export (T-123, ADR 0075 D2). Undefined = POST /institutions/:id/export answers 503.
let institutionExport: InstitutionExportQueue | undefined;
let queueCheck: (() => Promise<void>) | undefined;
let stopQueue: (() => Promise<void>) | undefined;
if (config.accountMail.driver === 'pgboss') {
  // Lazy: needs the worker package built (`pnpm --filter @igaro/worker build`; `pnpm -r build` orders it).
  const { connectProducerQueues } = await import('@igaro/worker/producer');
  // One pg-boss connection for both producers (account mail and card render).
  // T-053 (ADR 0039): the queue login must be enqueue-only (not the worker role, cannot read job data).
  await assertQueueRole(db.pool, {
    nodeEnv: config.nodeEnv,
    schema: config.accountMail.schema,
    warn: (m) => console.warn(m),
  });
  if (config.nodeEnv === 'production' && config.accountMail.schemaMode === 'auto') {
    console.warn('PGBOSS_SCHEMA_MODE=auto in production: the API role would create and migrate the queue schema');
  }
  const q = await connectProducerQueues({
    connectionString: config.accountMail.databaseUrl,
    schema: config.accountMail.schema,
    deliveryKey: config.deliveryPayloadKey,
    schemaMode: config.accountMail.schemaMode,
  });
  // Invite and reset tokens are sealed with DELIVERY_PAYLOAD_KEY (ADR 0038). Without it (allowed outside production)
  // no account mail is queued: a clear token never goes into the job table.
  if (q.accountMail) accountMail = q.accountMail;
  else console.warn('DELIVERY_PAYLOAD_KEY not set: invite and password reset mail is not queued');
  cardRender = q.cardRender;
  importBatch = q.importBatch;
  holderBulk = q.holderBulk;
  designAssetQueue = q.designAsset;
  cardRerender = q.cardRerender;
  cardPreviewQueue = q.cardPreview;
  erasureCleanup = q.erasureCleanup;
  institutionExport = q.institutionExport;
  // Without DELIVERY_PAYLOAD_KEY (allowed outside production) no holder email is queued.
  if (q.holderDelivery) holderDelivery = q.holderDelivery;
  stopQueue = q.stop;
  queueCheck = q.ping;
  // OPS_ALERT_EMAIL unset = log only (ADR 0047): nothing is queued, so nothing waits for a worker that would not send it.
  if (config.opsAlertEmail) opsAlerts = q.opsAlert;
}

const storage = config.s3 ? new S3ObjectStorage(config.s3) : undefined;
const app = await buildApp({ config, db, accountMail, cardRender, holderDelivery, importBatch, holderBulk, storage, opsAlerts, ...(designAssetQueue ? { designAssetQueue } : {}), ...(cardRerender ? { cardRerender } : {}), ...(cardPreviewQueue ? { cardPreviewQueue } : {}), ...(erasureCleanup ? { erasureCleanup } : {}), ...(institutionExport ? { institutionExport } : {}), ...(queueCheck ? { queueCheck } : {}) });
app.addHook('onClose', async () => {
  await stopQueue?.();
  await db.close();
});
await app.listen({ host: config.host, port: config.port });
