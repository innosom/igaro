// pg-boss lifecycle for the worker: start, register handlers, stop.
import { PgBoss } from 'pg-boss';
import type { Logger } from 'pino';
import { createTransport } from 'nodemailer';
import {
  createAccountMailHandler,
  type AccountMailHandlerDeps,
} from './account-mail.js';
import { ACCOUNT_MAIL_QUEUE, InvalidAccountMailJobError } from './account-mail-job.js';
import { ACCOUNT_MAIL_QUEUE_OPTIONS } from './account-mail-producer.js';
import type { WorkerConfig } from './config.js';
import { externalSchemaOptions, type PgbossSchemaMode } from './pgboss-mode.js';
import pg from 'pg';
import {
  AUDIT_DAILY_HEAD_CRON,
  AUDIT_DAILY_HEAD_QUEUE,
  AUDIT_DAILY_HEAD_QUEUE_OPTIONS,
  assertHeadInsertPrivilege,
  headSignerFromEnvelope,
  runAuditDailyHead,
  type AuditHeadDeps,
} from './audit-head.js';
import {
  CARD_RENDER_BATCH_SIZE,
  DEFAULT_MAIL_RATE_PER_SECOND,
  EMAIL_DELIVER_BATCH_SIZE,
  createRateLimiter,
  drainWorkOptions,
  settleEach,
} from './drain.js';
import { CalendarTimestamper, NoopTimestamper } from './ots.js';
import { CARD_RENDER_QUEUE, CARD_RENDER_QUEUE_OPTIONS, InvalidCardRenderJobError } from './card-render-job.js';
import { ChromeCardRenderer, defaultFonts, runCardRender, type CardRenderDeps } from './card-render.js';
import {
  CARD_PREVIEW_QUEUE,
  CARD_PREVIEW_QUEUE_OPTIONS,
  CARD_RERENDER_QUEUE,
  CARD_RERENDER_QUEUE_OPTIONS,
  InvalidCardPreviewJobError,
  InvalidCardRerenderJobError,
} from './card-design-job.js';
import { runCardRerender, type CardRerenderDeps } from './card-rerender.js';
import { failCardPreview, runCardPreview, sweepExpiredPreviews, type CardPreviewDeps } from './card-preview.js';
import { DESIGN_ASSET_QUEUE, DESIGN_ASSET_QUEUE_OPTIONS, InvalidDesignAssetJobError } from './design-asset-job.js';
import { failDesignAsset, runDesignAssetProcess, sweepFailedDesignAssets, type DesignAssetDeps } from './design-asset.js';
import { ChromeDesignAssetRenderer } from './design-asset-render.js';
import { S3WorkerStorage } from './card-storage.js';
import { createBrandLoader } from './mail-layout.js';
import {
  HOLDER_DELIVERY_QUEUE,
  HOLDER_DELIVERY_QUEUE_OPTIONS,
  InvalidHolderDeliveryJobError,
} from './holder-delivery-job.js';
import { runHolderDelivery, type HolderDeliveryDeps } from './holder-delivery.js';
import {
  IMPORT_BATCH_QUEUE,
  IMPORT_BATCH_QUEUE_OPTIONS,
  InvalidImportBatchJobError,
} from './import-batch-job.js';
import { createOpsAlertHandler } from './ops-alert.js';
import {
  enqueueOpsAlert,
  InvalidOpsAlertJobError,
  OPS_ALERT_QUEUE,
  OPS_ALERT_QUEUE_OPTIONS,
  type OpsAlertJob,
} from './ops-alert-job.js';
import {
  HOLDER_BULK_ISSUE_QUEUE,
  HOLDER_BULK_NEW_LINKS_QUEUE,
  HOLDER_BULK_QUEUE_OPTIONS,
  InvalidHolderBulkJobError,
  type HolderBulkKind,
} from './holder-bulk-job.js';
import { failHolderBulk, HttpHolderBulkApi, runHolderBulk, type HolderBulkDeps } from './holder-bulk.js';
import {
  ERASURE_CLEANUP_QUEUE,
  ERASURE_CLEANUP_QUEUE_OPTIONS,
  ERASURE_SWEEP_CRON,
  ERASURE_SWEEP_QUEUE,
  ERASURE_SWEEP_QUEUE_OPTIONS,
  InvalidErasureCleanupJobError,
} from './erasure-cleanup-job.js';
import { runErasureCleanup, sweepErasedHolders, type ErasureCleanupDeps } from './erasure-cleanup.js';
import { sweepImportSources } from './import-source-cleanup.js';
import {
  CONTINUITY_SNAPSHOT_QUEUE,
  CONTINUITY_SNAPSHOT_QUEUE_OPTIONS,
  ContinuitySnapshotRefusedError,
  InvalidContinuitySnapshotJobError,
} from './continuity-snapshot-job.js';
import { assertContinuityEnqueueGuard, runContinuitySnapshot, type ContinuitySnapshotDeps } from './continuity-snapshot.js';
import { failImportBatch, HttpImportApi, runImportBatch, type ImportBatchDeps } from './import-batch.js';
import {
  INSTITUTION_EXPORT_QUEUE,
  INSTITUTION_EXPORT_QUEUE_OPTIONS,
  InvalidInstitutionExportJobError,
} from './institution-export-job.js';
import { failInstitutionExport, HttpInstitutionExportApi, runInstitutionExport, type InstitutionExportDeps } from './institution-export.js';

export interface WorkerHandle {
  boss: PgBoss;
  stop(): Promise<void>;
}

export interface StartWorkerOptions {
  databaseUrl: string;
  schema?: string;
  logger: Logger;
  /**
   * Mail transport and links. `key` (DELIVERY_PAYLOAD_KEY) opens the sealed invite/reset jobs (ADR 0038); without it
   * the account.mail handler is not registered (jobs wait; the API without the key queues none).
   */
  mail: Omit<AccountMailHandlerDeps, 'key'> & { key?: Buffer };
  /** `external` (ADR 0038): the schema was provisioned by `setupPgbossSchema`; never create or migrate it here. */
  schemaMode?: PgbossSchemaMode;
  /** Seconds between polls for new jobs (default 2). Tests lower it. */
  pollingIntervalSeconds?: number;
  /** Mail sends per second across account.mail and email.deliver (MAIL_SEND_RATE_PER_SECOND, default 2; ADR 0092). */
  mailRatePerSecond?: number;
  /** audit.dailyHead (T-028). Omitted = the job is not registered. */
  auditHead?: Omit<AuditHeadDeps, 'logger'> & { cron?: string };
  /** card.render (T-039). Omitted = the job is not registered. */
  cardRender?: Omit<CardRenderDeps, 'logger'>;
  /** design.asset.process (T-076, ADR 0052). Same Chrome and storage as card.render. Omitted = the job is not registered. */
  designAsset?: Omit<DesignAssetDeps, 'logger'>;
  /** email.deliver (T-041, ADR 0030). Uses `mail` for transport, sender and web URL. Omitted = the job is not registered. */
  holderDelivery?: Pick<HolderDeliveryDeps, 'pool' | 'key' | 'assumeRole'>;
  /** erasure.cleanup and its daily sweep erasure.sweep (T-109, ADR 0069 D8). Omitted = not registered. */
  erasureCleanup?: Omit<ErasureCleanupDeps, 'logger'>;
  /** import.batch (T-044, ADR 0034). Omitted = the job is not registered. */
  importBatch?: Omit<ImportBatchDeps, 'logger'>;
  /** institution.export (T-123, ADR 0075 D2, ADR 0080): builds the full export ZIP through the API's internal routes. Omitted = not registered. */
  institutionExport?: Omit<InstitutionExportDeps, 'logger'>;
  /** holders.bulk_issue and holders.bulk_new_links (T-083, ADR 0057). Omitted = the jobs are not registered. */
  holderBulk?: Omit<HolderBulkDeps, 'logger'>;
  /**
   * ops.alert (T-065, ADR 0047). `to` is OPS_ALERT_EMAIL; `pool` reads the pg-boss job table for the rolling one-hour
   * dedupe. Omitted = no alert email: failures are only logged (as before).
   */
  opsAlert?: { to: string; pool: pg.Pool };
  /**
   * continuity.snapshot (T-122, ADR 0075 D8). `pool` should log in as igaro_continuity (CONTINUITY_DATABASE_URL), the only
   * role the database lets write a FINAL snapshot. Omitted = the job is not registered.
   */
  continuity?: Omit<ContinuitySnapshotDeps, 'logger'> & {
    /**
     * Refuse to register the job unless the enqueue guard trigger exists on the pg-boss job table (re-review M-1). Always on
     * in `external` mode. startWorkerFromConfig also sets it whenever CONTINUITY_DATABASE_URL is set, in any mode, because
     * that login can write a FINAL snapshot. Without it (development, DRILL only) a missing guard is only logged.
     */
    requireEnqueueGuard?: boolean;
  };
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** A UUID field of a job's data, or undefined. Nothing else of the data is ever read for an alert. */
function idField(data: unknown, field: 'institutionId' | 'credentialId' | 'holderId'): string | undefined {
  const v = typeof data === 'object' && data !== null ? (data as Record<string, unknown>)[field] : undefined;
  return typeof v === 'string' && UUID.test(v) ? v : undefined;
}

export async function startWorker(opts: StartWorkerOptions): Promise<WorkerHandle> {
  const { logger } = opts;
  if (opts.continuity) {
    // The API role can insert into the job table: refuse to start the job (and the worker) unless it is blocked from enqueueing
    // continuity jobs. Checked first, before pg-boss starts, so a refusal leaves nothing running. Catalog reads only, so it
    // works on the igaro_continuity pool, which has no USAGE on the pgboss schema.
    const schema = opts.schema ?? 'pgboss';
    if ((opts.schemaMode ?? 'auto') === 'external' || opts.continuity.requireEnqueueGuard) {
      await assertContinuityEnqueueGuard(opts.continuity.pool, schema);
    } else {
      await assertContinuityEnqueueGuard(opts.continuity.pool, schema).catch(() =>
        logger.warn('continuity.snapshot enqueue guard missing on the pg-boss job table (run pnpm db:pgboss); DRILL only, fine in development'),
      );
    }
  }
  const boss = new PgBoss({
    connectionString: opts.databaseUrl,
    ...(opts.schema ? { schema: opts.schema } : {}),
    ...externalSchemaOptions(opts.schemaMode ?? 'auto'),
    max: 4,
  });
  boss.on('error', (err: Error & { code?: string }) => logger.error({ err }, 'pg-boss error'));
  await boss.start();
  await boss.createQueue(ACCOUNT_MAIL_QUEUE, ACCOUNT_MAIL_QUEUE_OPTIONS);

  // Ops alerts (T-065). A failed job alerts on its LAST attempt only ("fails repeatedly"); ids only, never job data.
  const opsSchema = opts.schema ?? 'pgboss';
  let sweepTimer: NodeJS.Timeout | undefined;
  let previewSweepTimer: NodeJS.Timeout | undefined;
  if (opts.opsAlert) await boss.createQueue(OPS_ALERT_QUEUE, OPS_ALERT_QUEUE_OPTIONS);
  const alertFailedJob = async (
    queue: string,
    job: { id: string; data: unknown; retryCount: number; retryLimit: number },
  ): Promise<void> => {
    if (job.retryCount < job.retryLimit) return;
    const alert: OpsAlertJob = {
      kind: 'JOB_FAILED',
      queue,
      jobId: job.id,
      institutionId: idField(job.data, 'institutionId'),
      credentialId: idField(job.data, 'credentialId'),
      holderId: idField(job.data, 'holderId'),
    };
    logger.error(
      { event: 'JOB_FAILED', alert: 'ops', queue, jobId: job.id, institutionId: alert.institutionId, credentialId: alert.credentialId, holderId: alert.holderId },
      'job failed repeatedly',
    );
    if (!opts.opsAlert) return;
    try {
      await enqueueOpsAlert(boss, alert);
    } catch {
      logger.error({ queue }, 'could not enqueue ops alert');
    }
  };

  if (opts.opsAlert) {
    const { to, pool } = opts.opsAlert;
    const handle = createOpsAlertHandler({
      transport: opts.mail.transport,
      from: opts.mail.from,
      to,
      // Rolling one-hour rule: the producer throttle is slot-aligned, so also look at jobs that already completed.
      recentlySent: async (key, jobId, windowSeconds) => {
        const r = await pool.query(
          `SELECT 1 FROM "${opsSchema}".job
            WHERE name = $1 AND singleton_key = $2 AND id <> $3::uuid AND state = 'completed'
              AND output->>'sent' = 'true' AND completed_on > now() - make_interval(secs => $4) LIMIT 1`,
          [OPS_ALERT_QUEUE, key, jobId, windowSeconds],
        );
        return r.rows.length > 0;
      },
    });
    await boss.work<unknown>(OPS_ALERT_QUEUE, { batchSize: 1, pollingIntervalSeconds: opts.pollingIntervalSeconds ?? 2 }, async (jobs) => {
      let result: { sent: boolean } | undefined;
      for (const job of jobs) {
        try {
          const outcome = await handle(job.data, job.id);
          logger.info({ jobId: job.id, queue: OPS_ALERT_QUEUE, outcome }, 'ops alert job done');
          // Stored as the job output: only jobs that really sent open the one-hour window (skipped ones must not).
          result = { sent: outcome === 'sent' };
        } catch (err) {
          if (err instanceof InvalidOpsAlertJobError) {
            logger.error({ jobId: job.id, queue: OPS_ALERT_QUEUE }, 'invalid job dropped');
            continue;
          }
          logger.warn({ jobId: job.id, queue: OPS_ALERT_QUEUE, retryCount: job.retryCount }, 'ops alert job failed, will retry');
          throw err;
        }
      }
      return result;
    });
    logger.info({ queue: OPS_ALERT_QUEUE }, 'ops alert job registered');
  }

  // One send rate for all mail this process sends (account.mail and email.deliver): one provider, one limit (ADR 0092).
  const mailLimiter = createRateLimiter(opts.mailRatePerSecond ?? DEFAULT_MAIL_RATE_PER_SECOND);
  const accountMailKey = opts.mail.key;
  if (!accountMailKey) logger.warn('DELIVERY_PAYLOAD_KEY not set: account.mail is not registered');
  const handle = accountMailKey ? createAccountMailHandler({ ...opts.mail, key: accountMailKey }) : undefined;
  if (handle) await boss.work(
    ACCOUNT_MAIL_QUEUE,
    { batchSize: 1, includeMetadata: true, pollingIntervalSeconds: opts.pollingIntervalSeconds ?? 2 },
    async (jobs) => {
      for (const job of jobs) {
        try {
          // Only the job id and outcome are logged: never job.data (raw token, recipient).
          await mailLimiter.wait();
          const outcome = await handle(job.data);
          logger.info({ jobId: job.id, queue: ACCOUNT_MAIL_QUEUE, outcome }, 'account mail job done');
        } catch (err) {
          if (err instanceof InvalidAccountMailJobError) {
            // Retrying cannot fix a malformed payload: drop it (completes, then is deleted).
            logger.error({ jobId: job.id, queue: ACCOUNT_MAIL_QUEUE }, 'invalid job dropped');
            continue;
          }
          logger.warn(
            { jobId: job.id, queue: ACCOUNT_MAIL_QUEUE, retryCount: job.retryCount, err },
            'account mail job failed, will retry',
          );
          await alertFailedJob(ACCOUNT_MAIL_QUEUE, job);
          throw err;
        }
      }
    },
  );
  if (handle) logger.info({ queue: ACCOUNT_MAIL_QUEUE }, 'worker started');

  if (opts.auditHead) {
    const { cron, ...deps } = opts.auditHead;
    // M2: fail loudly at startup if this login cannot write heads (e.g. APP_DATABASE_URL by mistake).
    await assertHeadInsertPrivilege(deps.pool, deps.assumeRole);
    await boss.createQueue(AUDIT_DAILY_HEAD_QUEUE, AUDIT_DAILY_HEAD_QUEUE_OPTIONS);
    // pg-boss schedules are keyed per queue (one schedule, one tick per cron slot). A duplicate or manual
    // run for the same UTC day is harmless: the job is idempotent per chain and day (unique constraint).
    await boss.schedule(AUDIT_DAILY_HEAD_QUEUE, cron ?? AUDIT_DAILY_HEAD_CRON, {}, { tz: 'UTC' });
    await boss.work(AUDIT_DAILY_HEAD_QUEUE, { batchSize: 1, includeMetadata: true, pollingIntervalSeconds: opts.pollingIntervalSeconds ?? 2 }, async (jobs) => {
      for (const job of jobs) {
        try {
          const summary = await runAuditDailyHead({ ...deps, logger });
          logger.info({ jobId: job.id, queue: AUDIT_DAILY_HEAD_QUEUE }, 'audit head job done');
          // Fail (and retry with backoff) when any chain failed; completed chains are skipped next time.
          if (summary.failures > 0) throw new Error(`audit head run had ${summary.failures} failure(s)`);
        } catch (err) {
          await alertFailedJob(AUDIT_DAILY_HEAD_QUEUE, job);
          throw err;
        }
      }
    });
    logger.info({ queue: AUDIT_DAILY_HEAD_QUEUE }, 'audit head job registered');
  }

  if (opts.continuity) {
    const continuityDeps: Omit<ContinuitySnapshotDeps, 'logger'> = {
      pool: opts.continuity.pool,
      signer: opts.continuity.signer,
      timestamper: opts.continuity.timestamper,
      storage: opts.continuity.storage,
      ...(opts.continuity.assumeRole ? { assumeRole: opts.continuity.assumeRole } : {}),
    };
    const deps: ContinuitySnapshotDeps = { ...continuityDeps, logger };
    await boss.createQueue(CONTINUITY_SNAPSHOT_QUEUE, CONTINUITY_SNAPSHOT_QUEUE_OPTIONS);
    // One at a time. Ids, outcome, counts and the snapshot SHA-256 are logged: never keys, signatures or file contents.
    await boss.work(CONTINUITY_SNAPSHOT_QUEUE, { batchSize: 1, includeMetadata: true, pollingIntervalSeconds: opts.pollingIntervalSeconds ?? 2 }, async (jobs) => {
      for (const job of jobs) {
        try {
          const r = await runContinuitySnapshot(deps, job.data);
          logger.info({ jobId: job.id, queue: CONTINUITY_SNAPSHOT_QUEUE, outcome: r.outcome, snapshotId: r.snapshotId }, 'continuity snapshot job done');
          // The output lets `continuity-snapshot --wait` report the result (T-135). Ids and a fixed word only.
          return { outcome: r.outcome, snapshotId: r.snapshotId };
        } catch (err) {
          if (err instanceof InvalidContinuitySnapshotJobError) {
            logger.error({ jobId: job.id, queue: CONTINUITY_SNAPSHOT_QUEUE }, 'invalid job dropped');
            continue;
          }
          if (err instanceof ContinuitySnapshotRefusedError) {
            // A retry cannot fix a refusal (second final, wrong login, timestamping off): drop it and tell ops now.
            logger.error({ jobId: job.id, queue: CONTINUITY_SNAPSHOT_QUEUE, refusal: err.code }, 'continuity snapshot refused, job dropped');
            await alertFailedJob(CONTINUITY_SNAPSHOT_QUEUE, { ...job, retryCount: job.retryLimit });
            // Completed with the fixed code as output, so `--wait` can say why (T-135).
            return { refusal: err.code };
          }
          // The error class only: database and storage errors can carry hosts or object keys.
          logger.warn(
            { jobId: job.id, queue: CONTINUITY_SNAPSHOT_QUEUE, retryCount: job.retryCount, errorClass: err instanceof Error ? err.name : 'UnknownError' },
            'continuity snapshot job failed, will retry',
          );
          await alertFailedJob(CONTINUITY_SNAPSHOT_QUEUE, job);
          throw err;
        }
      }
    });
    logger.info({ queue: CONTINUITY_SNAPSHOT_QUEUE }, 'continuity snapshot job registered');
  }

  if (opts.cardRender) {
    const deps: CardRenderDeps = { ...opts.cardRender, logger };
    await boss.createQueue(CARD_RENDER_QUEUE, CARD_RENDER_QUEUE_OPTIONS);
    // One render at a time (each job starts a browser; 500-card imports must not exhaust memory), but no idle wait between
    // jobs while a backlog exists: small batches, back to back, each job settled on its own (ADR 0092).
    await boss.work(CARD_RENDER_QUEUE, drainWorkOptions(CARD_RENDER_BATCH_SIZE, opts.pollingIntervalSeconds), async (jobs) =>
      settleEach(jobs, async (job) => {
        try {
          const outcome = await runCardRender(deps, job.data);
          logger.info({ jobId: job.id, queue: CARD_RENDER_QUEUE, outcome }, 'card render job done');
        } catch (err) {
          if (err instanceof InvalidCardRenderJobError) {
            logger.error({ jobId: job.id, queue: CARD_RENDER_QUEUE }, 'invalid job dropped');
            return;
          }
          logger.warn({ jobId: job.id, queue: CARD_RENDER_QUEUE, retryCount: job.retryCount, err }, 'card render job failed, will retry');
          await alertFailedJob(CARD_RENDER_QUEUE, job);
          throw err;
        }
      }),
    );
    logger.info({ queue: CARD_RENDER_QUEUE }, 'card render job registered');

    // card.rerender_scope (T-077): fan-out of card.render jobs after a publish, revert or theme change. Cheap, DB only.
    const rerenderDeps: CardRerenderDeps = { pool: deps.pool, sender: boss, logger, ...(deps.assumeRole ? { assumeRole: deps.assumeRole } : {}) };
    await boss.createQueue(CARD_RERENDER_QUEUE, CARD_RERENDER_QUEUE_OPTIONS);
    await boss.work(CARD_RERENDER_QUEUE, { batchSize: 1, includeMetadata: true, pollingIntervalSeconds: opts.pollingIntervalSeconds ?? 2 }, async (jobs) => {
      for (const job of jobs) {
        try {
          const result = await runCardRerender(rerenderDeps, job.data);
          logger.info({ jobId: job.id, queue: CARD_RERENDER_QUEUE, ...result }, 'card rerender job done');
        } catch (err) {
          if (err instanceof InvalidCardRerenderJobError) {
            logger.error({ jobId: job.id, queue: CARD_RERENDER_QUEUE }, 'invalid job dropped');
            continue;
          }
          logger.warn({ jobId: job.id, queue: CARD_RERENDER_QUEUE, retryCount: job.retryCount }, 'card rerender job failed, will retry');
          await alertFailedJob(CARD_RERENDER_QUEUE, job);
          throw err;
        }
      }
    });
    logger.info({ queue: CARD_RERENDER_QUEUE }, 'card rerender job registered');

    // card.preview (T-077): same Chrome and storage as card.render, one at a time.
    const previewDeps: CardPreviewDeps = {
      pool: deps.pool,
      storage: deps.storage,
      renderer: deps.renderer,
      verifyBaseUrl: deps.verifyBaseUrl,
      ...(deps.fonts ? { fonts: deps.fonts } : {}),
      logger,
      ...(deps.assumeRole ? { assumeRole: deps.assumeRole } : {}),
    };
    await boss.createQueue(CARD_PREVIEW_QUEUE, CARD_PREVIEW_QUEUE_OPTIONS);
    await boss.work(CARD_PREVIEW_QUEUE, { batchSize: 1, includeMetadata: true, pollingIntervalSeconds: opts.pollingIntervalSeconds ?? 2 }, async (jobs) => {
      for (const job of jobs) {
        try {
          const outcome = await runCardPreview(previewDeps, job.data);
          logger.info({ jobId: job.id, queue: CARD_PREVIEW_QUEUE, outcome }, 'card preview job done');
        } catch (err) {
          if (err instanceof InvalidCardPreviewJobError) {
            logger.error({ jobId: job.id, queue: CARD_PREVIEW_QUEUE }, 'invalid job dropped');
            continue;
          }
          if (job.retryCount >= job.retryLimit) {
            // Last attempt: end the preview (FAILED) so the dashboard stops waiting.
            await failCardPreview(previewDeps, job.data).catch(() => logger.error({ jobId: job.id, queue: CARD_PREVIEW_QUEUE }, 'could not end card preview'));
          }
          logger.warn({ jobId: job.id, queue: CARD_PREVIEW_QUEUE, retryCount: job.retryCount }, 'card preview job failed');
          await alertFailedJob(CARD_PREVIEW_QUEUE, job);
          throw err;
        }
      }
    });
    logger.info({ queue: CARD_PREVIEW_QUEUE }, 'card preview job registered');
    // Previews live one hour: at start and every 10 minutes remove expired rows and their output objects.
    const sweepPreviews = (): void => {
      sweepExpiredPreviews(previewDeps).then(
        (n) => (n > 0 ? logger.info({ queue: CARD_PREVIEW_QUEUE, swept: n }, 'card preview sweep') : undefined),
        () => logger.warn({ queue: CARD_PREVIEW_QUEUE }, 'card preview sweep failed'),
      );
    };
    sweepPreviews();
    previewSweepTimer = setInterval(sweepPreviews, 10 * 60_000);
    previewSweepTimer.unref();
  }

  if (opts.designAsset) {
    const deps: DesignAssetDeps = { ...opts.designAsset, logger };
    await boss.createQueue(DESIGN_ASSET_QUEUE, DESIGN_ASSET_QUEUE_OPTIONS);
    // One at a time: each job starts a browser. Only ids, the outcome and a fixed rejection code are logged.
    await boss.work(DESIGN_ASSET_QUEUE, { batchSize: 1, includeMetadata: true, pollingIntervalSeconds: opts.pollingIntervalSeconds ?? 2 }, async (jobs) => {
      for (const job of jobs) {
        try {
          const outcome = await runDesignAssetProcess(deps, job.data);
          logger.info({ jobId: job.id, queue: DESIGN_ASSET_QUEUE, outcome }, 'design asset job done');
        } catch (err) {
          if (err instanceof InvalidDesignAssetJobError) {
            logger.error({ jobId: job.id, queue: DESIGN_ASSET_QUEUE }, 'invalid job dropped');
            continue;
          }
          if (job.retryCount >= job.retryLimit) {
            // Last attempt: end the asset (REJECTED, source deleted) so it does not stay PROCESSING forever.
            await failDesignAsset(deps, job.data).catch(() => logger.error({ jobId: job.id, queue: DESIGN_ASSET_QUEUE }, 'could not end design asset'));
          }
          logger.warn({ jobId: job.id, queue: DESIGN_ASSET_QUEUE, retryCount: job.retryCount }, 'design asset job failed');
          await alertFailedJob(DESIGN_ASSET_QUEUE, job);
          throw err;
        }
      }
    });
    logger.info({ queue: DESIGN_ASSET_QUEUE }, 'design asset job registered');
    // Sweep: a job that expired or died without running our last-attempt branch must not leave a PROCESSING row and a
    // quarantined source forever. At start and every 5 minutes; idempotent.
    const sweep = (): void => {
      sweepFailedDesignAssets(deps, opsSchema).then(
        (n) => (n > 0 ? logger.info({ queue: DESIGN_ASSET_QUEUE, swept: n }, 'design asset sweep') : undefined),
        () => logger.warn({ queue: DESIGN_ASSET_QUEUE }, 'design asset sweep failed'),
      );
    };
    sweep();
    sweepTimer = setInterval(sweep, 5 * 60_000);
    sweepTimer.unref();
  }

  if (opts.holderDelivery) {
    const deps: HolderDeliveryDeps = {
      ...opts.holderDelivery,
      transport: opts.mail.transport,
      from: opts.mail.from,
      webBaseUrl: opts.mail.webBaseUrl,
      ...(opts.mail.brand ? { brand: opts.mail.brand } : {}),
      logger,
    };
    await boss.createQueue(HOLDER_DELIVERY_QUEUE, HOLDER_DELIVERY_QUEUE_OPTIONS);
    // Back to back while a backlog exists, paced by the shared send rate; per-job settlement keeps at-most-once (ADR 0092).
    await boss.work(HOLDER_DELIVERY_QUEUE, drainWorkOptions(EMAIL_DELIVER_BATCH_SIZE, opts.pollingIntervalSeconds), async (jobs) =>
      settleEach(jobs, async (job) => {
        try {
          // Only ids and outcome are logged: never job.data (sealed token and recipient).
          await mailLimiter.wait();
          // The batch expiry clock started at fetch: if it ran out while waiting, leave the mail to the retry (no double send).
          if (job.signal?.aborted) throw new Error('job expired before sending');
          const outcome = await runHolderDelivery(deps, job.data);
          logger.info({ jobId: job.id, queue: HOLDER_DELIVERY_QUEUE, outcome }, 'holder delivery job done');
          // The sealed token must not linger: remove the finished job now (deleteAfterSeconds is the backstop).
          await boss.deleteJob(HOLDER_DELIVERY_QUEUE, job.id).catch(() => undefined);
        } catch (err) {
          if (err instanceof InvalidHolderDeliveryJobError) {
            // A retry cannot fix a malformed, tampered or wrongly keyed payload: drop it.
            logger.error({ jobId: job.id, queue: HOLDER_DELIVERY_QUEUE }, 'invalid job dropped');
            return;
          }
          logger.warn({ jobId: job.id, queue: HOLDER_DELIVERY_QUEUE, retryCount: job.retryCount, err }, 'holder delivery job failed, will retry');
          await alertFailedJob(HOLDER_DELIVERY_QUEUE, job);
          throw err;
        }
      }),
    );
    logger.info({ queue: HOLDER_DELIVERY_QUEUE }, 'holder delivery job registered');
  }

  if (opts.erasureCleanup) {
    const deps: ErasureCleanupDeps = { ...opts.erasureCleanup, logger };
    await boss.createQueue(ERASURE_CLEANUP_QUEUE, ERASURE_CLEANUP_QUEUE_OPTIONS);
    await boss.work(ERASURE_CLEANUP_QUEUE, { batchSize: 1, includeMetadata: true, pollingIntervalSeconds: opts.pollingIntervalSeconds ?? 2 }, async (jobs) => {
      for (const job of jobs) {
        try {
          // Ids and outcome only. Retries back off; the last failure alerts ops (ids only, never object keys).
          const outcome = await runErasureCleanup(deps, job.data);
          logger.info({ jobId: job.id, queue: ERASURE_CLEANUP_QUEUE, outcome }, 'erasure cleanup job done');
        } catch (err) {
          if (err instanceof InvalidErasureCleanupJobError) {
            logger.error({ jobId: job.id, queue: ERASURE_CLEANUP_QUEUE }, 'invalid job dropped');
            continue;
          }
          // The error class only: storage and database errors can carry keys or hosts.
          logger.warn(
            { jobId: job.id, queue: ERASURE_CLEANUP_QUEUE, retryCount: job.retryCount, errorClass: err instanceof Error ? err.name : 'UnknownError' },
            'erasure cleanup job failed, will retry',
          );
          await alertFailedJob(ERASURE_CLEANUP_QUEUE, job);
          throw err;
        }
      }
    });
    logger.info({ queue: ERASURE_CLEANUP_QUEUE }, 'erasure cleanup job registered');

    // Daily sweep: covers a lost enqueue or a crash between the erasure commit and the enqueue.
    await boss.createQueue(ERASURE_SWEEP_QUEUE, ERASURE_SWEEP_QUEUE_OPTIONS);
    await boss.schedule(ERASURE_SWEEP_QUEUE, ERASURE_SWEEP_CRON, {}, { tz: 'UTC' });
    await boss.work(ERASURE_SWEEP_QUEUE, { batchSize: 1, includeMetadata: true, pollingIntervalSeconds: opts.pollingIntervalSeconds ?? 2 }, async (jobs) => {
      for (const job of jobs) {
        try {
          const summary = await sweepErasedHolders(deps);
          const sources = await sweepImportSources(deps); // T-111: import source files, same daily job
          logger.info({ jobId: job.id, queue: ERASURE_SWEEP_QUEUE, ...summary, importSources: sources }, 'erasure sweep job done');
          const failures = summary.failures + sources.failures;
          if (failures > 0) throw new Error(`erasure sweep had ${failures} failure(s)`);
        } catch (err) {
          await alertFailedJob(ERASURE_SWEEP_QUEUE, job);
          throw err;
        }
      }
    });
    logger.info({ queue: ERASURE_SWEEP_QUEUE }, 'erasure sweep job registered');
  }

  if (opts.importBatch) {
    const deps: ImportBatchDeps = { ...opts.importBatch, logger };
    await boss.createQueue(IMPORT_BATCH_QUEUE, IMPORT_BATCH_QUEUE_OPTIONS);
    // One batch at a time: each issuance is signed by the API and every row is serial by design (ADR 0034).
    await boss.work(IMPORT_BATCH_QUEUE, { batchSize: 1, includeMetadata: true, pollingIntervalSeconds: opts.pollingIntervalSeconds ?? 2 }, async (jobs) => {
      for (const job of jobs) {
        try {
          const outcome = await runImportBatch(deps, job.data);
          logger.info({ jobId: job.id, queue: IMPORT_BATCH_QUEUE, outcome }, 'import batch job done');
        } catch (err) {
          if (err instanceof InvalidImportBatchJobError) {
            logger.error({ jobId: job.id, queue: IMPORT_BATCH_QUEUE }, 'invalid job dropped');
            continue;
          }
          if (job.retryCount >= job.retryLimit) {
            // Last attempt: record the batch as FAILED so the admin sees it, then let pg-boss mark the job failed.
            await failImportBatch(deps, job.data).catch(() => logger.error({ jobId: job.id, queue: IMPORT_BATCH_QUEUE }, 'could not mark import batch failed'));
          }
          logger.warn({ jobId: job.id, queue: IMPORT_BATCH_QUEUE, retryCount: job.retryCount, err }, 'import batch job failed');
          await alertFailedJob(IMPORT_BATCH_QUEUE, job);
          throw err;
        }
      }
    });
    logger.info({ queue: IMPORT_BATCH_QUEUE }, 'import batch job registered');
  }

  if (opts.institutionExport) {
    const deps: InstitutionExportDeps = { ...opts.institutionExport, logger };
    await boss.createQueue(INSTITUTION_EXPORT_QUEUE, INSTITUTION_EXPORT_QUEUE_OPTIONS);
    // One at a time: the ZIP is built in memory. Only ids, counts and fixed codes are logged (the export holds personal data).
    await boss.work(INSTITUTION_EXPORT_QUEUE, { batchSize: 1, includeMetadata: true, pollingIntervalSeconds: opts.pollingIntervalSeconds ?? 2 }, async (jobs) => {
      for (const job of jobs) {
        try {
          const outcome = await runInstitutionExport(deps, job.data);
          logger.info({ jobId: job.id, queue: INSTITUTION_EXPORT_QUEUE, outcome }, 'institution export job done');
        } catch (err) {
          if (err instanceof InvalidInstitutionExportJobError) {
            logger.error({ jobId: job.id, queue: INSTITUTION_EXPORT_QUEUE }, 'invalid job dropped');
            continue;
          }
          if (job.retryCount >= job.retryLimit) {
            await failInstitutionExport(deps, job.data).catch(() => logger.error({ jobId: job.id, queue: INSTITUTION_EXPORT_QUEUE }, 'could not record export failure'));
          }
          logger.warn({ jobId: job.id, queue: INSTITUTION_EXPORT_QUEUE, retryCount: job.retryCount, errorClass: err instanceof Error ? err.name : 'UnknownError' }, 'institution export job failed');
          await alertFailedJob(INSTITUTION_EXPORT_QUEUE, job);
          throw err;
        }
      }
    });
    logger.info({ queue: INSTITUTION_EXPORT_QUEUE }, 'institution export job registered');
  }

  if (opts.holderBulk) {
    const deps: HolderBulkDeps = { ...opts.holderBulk, logger };
    const queues: [string, HolderBulkKind][] = [
      [HOLDER_BULK_ISSUE_QUEUE, 'ISSUE'],
      [HOLDER_BULK_NEW_LINKS_QUEUE, 'NEW_LINKS'],
    ];
    for (const [queue, kind] of queues) {
      await boss.createQueue(queue, HOLDER_BULK_QUEUE_OPTIONS);
      // One job at a time per queue: items are signed by the API one after another per institution anyway.
      await boss.work(queue, { batchSize: 1, includeMetadata: true, pollingIntervalSeconds: opts.pollingIntervalSeconds ?? 2 }, async (jobs) => {
        for (const job of jobs) {
          try {
            const outcome = await runHolderBulk(deps, kind, job.data);
            logger.info({ jobId: job.id, queue, outcome }, 'holder bulk job done');
          } catch (err) {
            if (err instanceof InvalidHolderBulkJobError) {
              logger.error({ jobId: job.id, queue }, 'invalid job dropped');
              continue;
            }
            if (job.retryCount >= job.retryLimit) {
              // Last attempt: record the bulk job as FAILED so the admin sees it, then let pg-boss mark the job failed.
              await failHolderBulk(deps, job.data).catch(() => logger.error({ jobId: job.id, queue }, 'could not mark holder bulk job failed'));
            }
            logger.warn({ jobId: job.id, queue, retryCount: job.retryCount, err }, 'holder bulk job failed');
            await alertFailedJob(queue, job);
            throw err;
          }
        }
      });
      logger.info({ queue }, 'holder bulk job registered');
    }
  }

  return {
    boss,
    stop: async () => {
      await boss.stop({ graceful: true, timeout: 10000 });
      await opts.auditHead?.pool.end();
      await opts.cardRender?.pool.end();
      if (sweepTimer) clearInterval(sweepTimer);
      if (previewSweepTimer) clearInterval(previewSweepTimer);
      await opts.designAsset?.pool.end();
      await opts.holderDelivery?.pool.end();
      await opts.opsAlert?.pool.end();
      await opts.erasureCleanup?.pool.end();
      await opts.continuity?.pool.end();
      logger.info('worker stopped');
    },
  };
}

export function startWorkerFromConfig(config: WorkerConfig, logger: Logger): Promise<WorkerHandle> {
  const transport = createTransport({
    host: config.smtp.host,
    port: config.smtp.port,
    secure: config.smtp.secure,
    ...(config.smtp.user ? { auth: { user: config.smtp.user, pass: config.smtp.pass ?? '' } } : {}),
    // Mailpit speaks plain SMTP; real providers are reached with SMTP_SECURE/STARTTLS.
    connectionTimeout: 10000,
    socketTimeout: 20000,
  });
  const ah = config.auditHead;
  if (!ah) logger.warn('AUDIT_HEAD_SIGNING_KEY not set: audit.dailyHead is not registered');
  if (!config.continuity) logger.warn('AUDIT_HEAD_SIGNING_KEY or S3_* not set: continuity.snapshot is not registered');
  else if (!config.continuity.databaseUrl) logger.warn('CONTINUITY_DATABASE_URL not set: continuity.snapshot can make DRILL snapshots only (a final one needs the igaro_continuity login)');
  const timestamper = config.otsCalendars.length > 0 ? new CalendarTimestamper({ calendars: config.otsCalendars }) : new NoopTimestamper();
  const cr = config.cardRender;
  if (!cr) logger.warn('S3_* or CHROME_PATH not set: card.render is not registered');
  const hd = config.holderDelivery;
  if (!hd) logger.warn('DELIVERY_PAYLOAD_KEY not set: email.deliver is not registered');
  if (!config.opsAlertEmail) logger.warn('OPS_ALERT_EMAIL not set: ops alerts are logged only');
  const ib = config.importBatch;
  if (!ib) logger.warn('INTERNAL_API_URL/INTERNAL_API_TOKEN or S3_* not set: import.batch is not registered');
  const hb = config.holderBulk;
  if (!hb) logger.warn('INTERNAL_API_URL/INTERNAL_API_TOKEN not set: holders.bulk_issue and holders.bulk_new_links are not registered');
  return startWorker({
    mailRatePerSecond: config.mailRatePerSecond,
    databaseUrl: config.databaseUrl,
    schema: config.pgbossSchema,
    logger,
    schemaMode: config.pgbossSchemaMode,
    mail: {
      transport,
      from: config.smtp.from,
      webBaseUrl: config.webBaseUrl,
      ...(hd ? { key: hd.key } : {}),
      brand: createBrandLoader({
        pool: new pg.Pool({ connectionString: config.databaseUrl, max: 1 }),
        storage: cr ? new S3WorkerStorage(cr.s3) : ib ? new S3WorkerStorage(ib.s3) : null,
      }),
    },
    ...(config.opsAlertEmail
      ? { opsAlert: { to: config.opsAlertEmail, pool: new pg.Pool({ connectionString: config.databaseUrl, max: 1 }) } }
      : {}),
    ...(hd ? { holderDelivery: { pool: new pg.Pool({ connectionString: config.databaseUrl, max: 2 }), key: hd.key } } : {}),
    ...(ib
      ? { importBatch: { api: new HttpImportApi({ baseUrl: ib.apiUrl, token: ib.token }), storage: new S3WorkerStorage(ib.s3) } }
      : {}),
    // Same internal API and private bucket as import.batch.
    ...(ib
      ? { institutionExport: { api: new HttpInstitutionExportApi({ baseUrl: ib.apiUrl, token: ib.token }), storage: new S3WorkerStorage(ib.s3) } }
      : {}),
    ...(cr ? { erasureCleanup: { pool: new pg.Pool({ connectionString: config.databaseUrl, max: 2 }), storage: new S3WorkerStorage(cr.s3) } } : {}),
    ...(hb ? { holderBulk: { api: new HttpHolderBulkApi({ baseUrl: hb.apiUrl, token: hb.token }) } } : {}),
    ...(cr
      ? {
          cardRender: {
            pool: new pg.Pool({ connectionString: config.databaseUrl, max: 2 }),
            storage: new S3WorkerStorage(cr.s3),
            renderer: new ChromeCardRenderer({ executablePath: cr.chromePath, noSandbox: cr.chromeNoSandbox }),
            verifyBaseUrl: cr.verifyBaseUrl,
            bleedMm: cr.bleedMm,
            fonts: defaultFonts(logger, cr.fontDir),
          },
        }
      : {}),
    ...(cr
      ? {
          designAsset: {
            pool: new pg.Pool({ connectionString: config.databaseUrl, max: 2 }),
            storage: new S3WorkerStorage(cr.s3),
            renderer: new ChromeDesignAssetRenderer({ executablePath: cr.chromePath, noSandbox: cr.chromeNoSandbox }),
          },
        }
      : {}),
    ...(ah
      ? {
          auditHead: {
            pool: new pg.Pool({ connectionString: config.databaseUrl, max: 2 }),
            signer: headSignerFromEnvelope(ah.keyEnvelope, ah.wrapKey, ah.kid),
            timestamper,
            cron: ah.cron,
            // T-122: the daily run also upgrades pending snapshot proofs, which live in private storage.
            ...(config.continuity ? { storage: new S3WorkerStorage(config.continuity.s3) } : {}),
          },
        }
      : {}),
    ...(ah && config.continuity
      ? {
          continuity: {
            pool: new pg.Pool({ connectionString: config.continuity.databaseUrl ?? config.databaseUrl, max: 2 }),
            signer: headSignerFromEnvelope(ah.keyEnvelope, ah.wrapKey, ah.kid),
            timestamper,
            storage: new S3WorkerStorage(config.continuity.s3),
            requireEnqueueGuard: config.pgbossSchemaMode === 'external' || Boolean(config.continuity.databaseUrl),
          },
        }
      : {}),
  });
}
