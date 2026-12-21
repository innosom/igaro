export const name = '@igaro/worker';

export * from './account-mail-job.js';
export {
  PgBossAccountMailQueue,
  connectAccountMailQueue,
  retentionFor,
  ACCOUNT_MAIL_QUEUE_OPTIONS,
} from './account-mail-producer.js';
export { setupPgbossSchema, grantSql, skeletonSql, PGBOSS_QUEUES, type PgbossSetupOptions } from './pgboss-setup.js';
export { parsePgbossSchemaMode, externalSchemaOptions, type PgbossSchemaMode } from './pgboss-mode.js';
export { createAccountMailHandler, renderAccountMail, buildLink } from './account-mail.js';
export { loadWorkerConfig, ConfigError, type WorkerConfig } from './config.js';
export { startWorker, startWorkerFromConfig } from './worker.js';
export {
  runAuditDailyHead,
  headSignerFromEnvelope,
  AUDIT_DAILY_HEAD_QUEUE,
  AUDIT_DAILY_HEAD_CRON,
  type AuditHeadDeps,
  type AuditHeadSummary,
  type HeadSigner,
} from './audit-head.js';
export * from './continuity-snapshot-job.js';
export { runContinuitySnapshot, type ContinuitySnapshotDeps, type ContinuitySnapshotResult } from './continuity-snapshot.js';
export { enqueueSnapshots, parseEnqueueArgs, type EnqueueArgs, type EnqueueResult } from './continuity-snapshot-enqueue.js';
export {
  CalendarTimestamper,
  NoopTimestamper,
  parseCalendarUrls,
  parseProof,
  isCompleteProof,
  OtsError,
  type Timestamper,
} from './ots.js';

export * from './card-render-job.js';
export * from './holder-delivery-job.js';
export { PgBossHolderDeliveryQueue } from './holder-delivery-producer.js';
export { runHolderDelivery, renderHolderMail, holderLink, type HolderDeliveryDeps } from './holder-delivery.js';
export { runCardRender, ChromeCardRenderer, type CardRenderer, type CardRenderDeps } from './card-render.js';
export { qrSvg } from './card-template.js';
export { composeCardHtml, type ComposeInput } from './card-compose.js';
export * from './erasure-cleanup-job.js';
export { PgBossErasureCleanupQueue } from './erasure-cleanup-producer.js';
export * from './institution-export-job.js';
export { PgBossInstitutionExportQueue } from './institution-export-producer.js';
export {
  buildInstitutionExport,
  runInstitutionExport,
  failInstitutionExport,
  purgeExpiredExports,
  HttpInstitutionExportApi,
  ExportApiError,
  ExportRefusedError,
  EXPORT_SCHEMA_VERSION,
  type InstitutionExportApi,
  type InstitutionExportDeps,
  type ExportSection,
} from './institution-export.js';
export {
  runErasureCleanup,
  cleanupErasedHolder,
  sweepErasedHolders,
  ErasureCleanupIncompleteError,
  type ErasureCleanupDeps,
  type ErasureCleanupOutcome,
  type ErasureSweepSummary,
} from './erasure-cleanup.js';
export { deleteImportSources, deleteImportSourcesOfHolder, sweepImportSources, importBatchPrefix, type ImportSourceSweepSummary } from './import-source-cleanup.js';
export * from './card-design-job.js';
export { PgBossCardRerenderQueue, PgBossCardPreviewQueue } from './card-design-producer.js';
export { runCardRerender, type CardRerenderDeps, type CardRerenderResult } from './card-rerender.js';
export { runCardPreview, failCardPreview, sweepExpiredPreviews, type CardPreviewDeps } from './card-preview.js';
export { S3WorkerStorage, MemoryWorkerStorage, type WorkerObjectStorage } from './card-storage.js';

export * from './design-asset-job.js';
export { PgBossDesignAssetQueue, type DesignAssetQueue } from './design-asset-producer.js';
export {
  runDesignAssetProcess,
  processUpload,
  failDesignAsset,
  sweepFailedDesignAssets,
  DESIGN_ASSET_MAX_BYTES,
  type DesignAssetDeps,
  type DesignAssetOutcome,
} from './design-asset.js';
export {
  ChromeDesignAssetRenderer,
  DesignAssetReject,
  CANVAS_OUTPUT,
  type DesignAssetRenderer,
  type RejectionCode,
} from './design-asset-render.js';
export { sanitiseSvg } from './design-asset-svg.js';

export * from './import-batch-job.js';
export {
  runImportBatch,
  failImportBatch,
  HttpImportApi,
  ImportApiError,
  ImportBatchIncompleteError,
  DEFAULT_WORKER_IMPORT_LIMITS,
  type ImportApi,
  type ImportBatchDeps,
} from './import-batch.js';

export * from './holder-bulk-job.js';
export { PgBossHolderBulkQueue } from './holder-bulk-producer.js';
export {
  runHolderBulk,
  failHolderBulk,
  HttpHolderBulkApi,
  HolderBulkApiError,
  HolderBulkIncompleteError,
  type HolderBulkApi,
  type HolderBulkDeps,
} from './holder-bulk.js';

// --- Slots for later tasks (not implemented here) ---
// (import.batch: import-batch.ts, T-044.) (email.deliver: holder-delivery.ts, T-041.) (audit.dailyHead: audit-head.ts, T-028; card.render: card-render.ts, T-039.)
// anchor.credential: Phase 1 only. It will read credential_events (the outbox); do NOT implement in the MVP.
