import { randomBytes } from 'node:crypto';
import Fastify, { type FastifyError, type FastifyInstance, type RouteOptions } from 'fastify';
import type { DestinationStream } from 'pino';
import { AccountService } from './account.js';
import { DEFAULT_RATE_LIMIT, type Config } from './config.js';
import type { Db } from './db.js';
import { AppError, RateLimitedError } from './errors.js';
import type { AccountMailQueue, CardPreviewQueue, CardRenderQueue, CardRerenderQueue, DesignAssetQueue, ErasureCleanupQueue, HolderBulkQueue, HolderDeliveryQueue, ImportBatchQueue, InstitutionExportQueue, OpsAlertQueue } from './notifications.js';
import { InstitutionExportService, registerInstitutionExport, registerInternalExport } from './institution-export.js';
import { HolderErasureService, registerHolderErasure, type ErasureLimits } from './holder-erasure.js';
import { registerHolderBulk, registerInternalHolderBulk } from './holder-bulk.js';
import { registerHolderGroups } from './holder-groups.js';
import { HolderLimiters, type HolderLimits } from './holder-limits.js';
import { registerHolderLink } from './holder-link.js';
import { BrandingLimiter, type BrandingRateLimits } from './branding-common.js';
import { registerBrandingTheme } from './branding-theme.js';
import { registerCardDesigns } from './card-designs.js';
import { DEFAULT_DESIGN_ASSET_MAX_BYTES, registerDesignAssets } from './design-assets.js';
import { registerCredentialImport } from './credential-import-routes.js';
import type { ImportLimits, ImportRateLimit } from './credential-import.js';
import { registerInternalImport } from './import-internal.js';
import { registerCardEndpoints } from './card-endpoints.js';
import { AuthService } from './auth.js';
import { registerAuth } from './auth-routes.js';
import { SessionAdminService, registerSessionAdmin } from './sessions-admin.js';
import { InstitutionService, registerInstitutions, type ResendRateLimit } from './institutions.js';
import { PlatformService, registerPlatform } from './platform.js';
import { SigningKeyService, registerSigningKeys, type KeyChangeRateLimit } from './signing-keys.js';
import { DEFAULT_LOGO_MAX_BYTES, registerInstitutionProfile } from './institution-profile.js';
import { registerCredentialTypes } from './credential-types.js';
import { CredentialService, registerCredentials } from './credentials.js';
import { CredentialLifecycleService, registerCredentialLifecycle } from './credential-lifecycle.js';
import { CredentialQueryService, registerCredentialQueries } from './credential-queries.js';
import { DEFAULT_PHOTO_MAX_BYTES, registerHolders } from './holders.js';
import type { ObjectStorage } from './storage.js';
import { PublicLookupService, platformKeyEntries, registerHolderView, registerPublicKeys } from './public-lookups.js';
import { VerifyService, registerVerify } from './verify.js';
import { OverviewService, registerOverview } from './overview.js';
import { hashIp, loggerOptions } from './logging.js';
import { registerReady } from './ready.js';

// Safe defaults when a caller (tests) does not pass cookie/session config: Secure cookie, 1 h idle, 12 h max.
const DEFAULT_COOKIE: Config['cookie'] = {
  name: 'igaro_session',
  secure: true,
  sameSite: 'lax',
  domain: undefined,
};
const DEFAULT_SESSION: Config['session'] = { idleSeconds: 3600, maxSeconds: 12 * 3600 };

export const API_PREFIX = '/api/v1';

export interface BuildAppOptions {
  /** ipHashKey and trustProxy come from loadConfig in production; tests may omit them. */
  config: Pick<Config, 'logLevel'> &
    Partial<
      Pick<
        Config,
        'ipHashKey' | 'trustProxy' | 'cookie' | 'session' | 'termsVersion' | 'tokenTtl' | 'rateLimit' | 'masterKey' | 'internalApiToken' | 'internalAllowedCidrs' | 'logoMaxBytes' | 'photoMaxBytes' | 'auditHeadPublicKeys' | 'auditHeadKeyMeta'
      >
    >;
  db?: Db;
  /** Called once for every route as it is registered (T-138 route inventory test). Never set in production. */
  onRoute?: (route: RouteOptions) => void;
  /** Where invite/reset mail jobs go. Defaults to a no-op until the worker queue exists (T-011). */
  accountMail?: AccountMailQueue;
  /** Where card.render jobs go after issuance/reissue commit (ids only). Without it nothing is queued. */
  cardRender?: CardRenderQueue;
  /** Holder email delivery after issue/reissue (T-041, ADR 0030). Omitted = nothing is queued. */
  holderDelivery?: HolderDeliveryQueue;
  /** Import batch jobs (T-043, ADR 0033). Omitted = the batch stays PENDING. */
  importBatch?: ImportBatchQueue;
  /** Holder bulk jobs (T-082, ADR 0056). Omitted = a created job stays PENDING (nothing is queued). */
  holderBulk?: HolderBulkQueue;
  /** Overrides for the holder rate limits (tests). */
  holderLimits?: Partial<HolderLimits>;
  /** Holder erasure (T-108, ADR 0069): the `erasure.cleanup` queue (omitted = not queued, reported as such) and limit overrides (tests). */
  erasureCleanup?: ErasureCleanupQueue;
  erasureLimits?: Partial<ErasureLimits>;
  /** Full institution export (T-123, ADR 0075 D2): the `institution.export` queue (omitted = the endpoint answers 503) and a limit override (tests). */
  institutionExport?: InstitutionExportQueue;
  exportLimit?: { max: number; windowSeconds: number };
  /** Branding studio jobs (T-075, ADR 0052); consumers are the worker's T-076/T-077 jobs. Omitted = nothing is queued. */
  cardRerender?: CardRerenderQueue;
  designAssetQueue?: DesignAssetQueue;
  cardPreviewQueue?: CardPreviewQueue;
  /** Per-institution branding limits (defaults 30/h writes, 30/h uploads, 60/h previews). */
  brandingRateLimit?: Partial<BrandingRateLimits>;
  /** Largest design upload in bytes (default 10 MB). */
  designAssetMaxBytes?: number;
  /** Ops alert emails (T-065, ADR 0047). Omitted = integrity failures are logged only. */
  opsAlerts?: OpsAlertQueue;
  /**
   * Readiness probe for the job queue (GET /ready). Resolves when the queue answers, rejects otherwise. Omitted = the
   * queue is not configured (reported as "not_configured", not a failure).
   */
  queueCheck?: () => Promise<void>;
  /** Overrides for import limits and the per-institution import rate limit (tests). */
  importLimits?: Partial<ImportLimits>;
  importRateLimit?: ImportRateLimit;
  /** Private object storage for logos. Without it POST /institution/logo answers 503. */
  storage?: ObjectStorage;
  /** Limits for POST /institutions/:id/admins/:userId/resend-invite (default 5 per admin and 30 per actor per hour). */
  inviteResendRateLimit?: ResendRateLimit;
  /** Per-institution limit for key rotation and compromise (default 10 per hour). */
  keyChangeRateLimit?: KeyChangeRateLimit;
  /** How long GET /overview is cached per institution (default 60 s, the maximum; 0 disables, tests). */
  overviewCacheMs?: number;
  /** Log destination; tests capture logs here. */
  logStream?: DestinationStream;
}

declare module 'fastify' {
  interface FastifyInstance {
    db: Db | undefined;
  }
}

/** Map the TRUST_PROXY setting to Fastify: a hop count trusts the nearest N proxies (ADR 0003). */
function fastifyTrustProxy(
  v: false | number | string,
): boolean | string | ((addr: string, i: number) => boolean) {
  if (typeof v === 'number') return (_addr: string, i: number) => i < v;
  return v;
}

const errBody = (code: string, message: string, extra?: Record<string, unknown>) => ({ error: { code, message, ...extra } });

export async function buildApp(opts: BuildAppOptions): Promise<FastifyInstance> {
  const ipHashKey = opts.config.ipHashKey ?? randomBytes(32);
  const base = loggerOptions(opts.config.logLevel, ipHashKey);
  const app = Fastify({
    logger: opts.logStream ? { ...base, stream: opts.logStream } : base,
    trustProxy: fastifyTrustProxy(opts.config.trustProxy ?? false),
    bodyLimit: 1024 * 1024,
    routerOptions: { maxParamLength: 1024 }, // so over-long verification tokens reach the handler as a normal NOT_FOUND
  });
  app.decorate('db', opts.db);
  if (opts.onRoute) app.addHook('onRoute', opts.onRoute); // before any route is registered, so every child scope inherits it

  app.setErrorHandler((err: FastifyError | AppError, req, reply) => {
    if (err instanceof RateLimitedError) {
      void reply.header('Retry-After', String(err.retryAfterSeconds));
    }
    if (err instanceof AppError) {
      return reply.status(err.statusCode).send(errBody(err.code, err.message, err.extra));
    }
    const status = (err as FastifyError).statusCode;
    if (status && status >= 400 && status < 500) {
      // Fastify's own client errors (bad JSON, too large, ...). Fixed messages, nothing echoed.
      const code =
        status === 413
          ? 'PAYLOAD_TOO_LARGE'
          : status === 415
            ? 'UNSUPPORTED_MEDIA_TYPE'
            : 'BAD_REQUEST';
      return reply.status(status).send(errBody(code, 'Invalid request'));
    }
    req.log.error({ err }, 'unhandled error');
    return reply.status(500).send(errBody('INTERNAL', 'Internal server error'));
  });
  app.setNotFoundHandler((_req, reply) =>
    reply.status(404).send(errBody('NOT_FOUND', 'Not found')),
  );

  const publicLookups = opts.db
    ? new PublicLookupService({ db: opts.db, hashIp: (ip) => hashIp(ip, ipHashKey), rateLimit: opts.config.rateLimit?.verify, storage: opts.storage, log: app.log, opsAlerts: opts.opsAlerts, platformKeys: platformKeyEntries(opts.config.auditHeadPublicKeys, opts.config.auditHeadKeyMeta) })
    : undefined;
  // Public keys live at the site root (/i/:slug/keys.json), outside /api/v1 (ADR 0023).
  if (publicLookups) registerPublicKeys(app, publicLookups);

  await app.register(
    async (api) => {
      api.get('/health', async () => ({ status: 'ok' }));
      registerReady(api, opts.db, opts.queueCheck);
      if (opts.db) {
        const account = new AccountService(opts.db, {
          queue: opts.accountMail,
          tokenTtl: opts.config.tokenTtl,
          log: app.log,
        });
        const authSvc = new AuthService(opts.db, {
          cookie: opts.config.cookie ?? DEFAULT_COOKIE,
          session: opts.config.session ?? DEFAULT_SESSION,
          termsVersion: opts.config.termsVersion,
          hashIp: (ip) => hashIp(ip, ipHashKey),
        });
        registerAuth(api, authSvc, account, opts.config.rateLimit ?? DEFAULT_RATE_LIMIT);
        registerSessionAdmin(
          api,
          new SessionAdminService(opts.db, { hashIp: (ip) => hashIp(ip, ipHashKey) }),
          app.log,
          () => authSvc.clearCookie(),
        );
        registerInstitutions(
          api,
          new InstitutionService(opts.db, account, {
            masterKey: opts.config.masterKey,
            log: app.log,
            hashIp: (ip) => hashIp(ip, ipHashKey),
            ...(opts.inviteResendRateLimit ? { resendRateLimit: opts.inviteResendRateLimit } : {}),
          }),
          app.log,
          opts.cardRerender,
        );
        registerPlatform(api, new PlatformService(opts.db));
        const exportSvc = new InstitutionExportService(opts.db, {
          queue: opts.institutionExport,
          storage: opts.storage,
          log: app.log,
          hashIp: (ip) => hashIp(ip, ipHashKey),
          ...(opts.exportLimit ? { limit: opts.exportLimit } : {}),
        });
        registerInstitutionExport(api, exportSvc, app.log);
        if (opts.config.internalApiToken) {
          registerInternalExport(api, exportSvc, { token: opts.config.internalApiToken, allowedCidrs: opts.config.internalAllowedCidrs });
        }
        registerSigningKeys(
          api,
          new SigningKeyService(opts.db, opts.config.masterKey, {
            ...(opts.keyChangeRateLimit ? { rateLimit: opts.keyChangeRateLimit } : {}),
            hashIp: (ip) => hashIp(ip, ipHashKey),
          }),
          app.log,
        );
        registerInstitutionProfile(api, {
          db: opts.db,
          storage: opts.storage,
          logoMaxBytes: opts.config.logoMaxBytes ?? DEFAULT_LOGO_MAX_BYTES,
          log: app.log,
          hashIp: (ip) => hashIp(ip, ipHashKey),
          cardRerender: opts.cardRerender,
        });
        const branding = new BrandingLimiter(opts.db, opts.brandingRateLimit);
        registerBrandingTheme(api, { db: opts.db, storage: opts.storage, limiter: branding, rerender: opts.cardRerender, log: app.log, hashIp: (ip) => hashIp(ip, ipHashKey) });
        registerDesignAssets(api, { db: opts.db, storage: opts.storage, queue: opts.designAssetQueue, limiter: branding, maxBytes: opts.designAssetMaxBytes ?? DEFAULT_DESIGN_ASSET_MAX_BYTES, log: app.log, hashIp: (ip) => hashIp(ip, ipHashKey) });
        registerCardDesigns(api, { db: opts.db, storage: opts.storage, limiter: branding, rerender: opts.cardRerender, previewQueue: opts.cardPreviewQueue, log: app.log, hashIp: (ip) => hashIp(ip, ipHashKey) });
        registerCredentialTypes(api, { db: opts.db, log: app.log, hashIp: (ip) => hashIp(ip, ipHashKey) });
        const credentialOpts = { masterKey: opts.config.masterKey, hashIp: (ip: string | undefined) => hashIp(ip, ipHashKey) };
        const delivery = opts.holderDelivery ? { queue: opts.holderDelivery, db: opts.db } : undefined;
        registerCredentials(api, new CredentialService(opts.db, credentialOpts), app.log, opts.cardRender, delivery);
        registerCredentialLifecycle(api, new CredentialLifecycleService(opts.db, credentialOpts), app.log, opts.cardRender, delivery);
        registerCredentialImport(api, {
          db: opts.db,
          storage: opts.storage,
          queue: opts.importBatch,
          limits: { maxPhotoBytes: opts.config.photoMaxBytes ?? DEFAULT_PHOTO_MAX_BYTES, ...opts.importLimits },
          rateLimit: opts.importRateLimit,
          log: app.log,
          hashIp: (ip) => hashIp(ip, ipHashKey),
        });
        if (opts.config.internalApiToken) {
          registerInternalImport(api, {
            db: opts.db,
            token: opts.config.internalApiToken,
            allowedCidrs: opts.config.internalAllowedCidrs,
            storage: opts.storage,
            masterKey: opts.config.masterKey,
            maxPhotoBytes: opts.config.photoMaxBytes ?? DEFAULT_PHOTO_MAX_BYTES,
            cardRender: opts.cardRender,
            delivery,
            log: app.log,
          });
        }
        registerCardEndpoints(api, { db: opts.db, storage: opts.storage, log: app.log, opsAlerts: opts.opsAlerts });
        registerCredentialQueries(api, new CredentialQueryService(opts.db, opts.config.auditHeadPublicKeys ?? {}, opts.config.auditHeadKeyMeta ?? {}));
        registerOverview(api, {
          svc: new OverviewService(opts.db, { cacheMs: opts.overviewCacheMs, hashIp: (ip) => hashIp(ip, ipHashKey) }),
          log: app.log,
        });
        registerVerify(
          api,
          new VerifyService({
            db: opts.db,
            storage: opts.storage,
            log: app.log,
            hashIp: (ip) => hashIp(ip, ipHashKey),
            rateLimit: opts.config.rateLimit?.verify,
            opsAlerts: opts.opsAlerts,
          }),
        );
        if (publicLookups) registerHolderView(api, publicLookups);
        const holderLimiters = new HolderLimiters(opts.db, opts.holderLimits);
        registerHolders(api, {
          db: opts.db,
          storage: opts.storage,
          photoMaxBytes: opts.config.photoMaxBytes ?? DEFAULT_PHOTO_MAX_BYTES,
          log: app.log,
          hashIp: (ip) => hashIp(ip, ipHashKey),
          limiters: holderLimiters,
        });
        registerHolderErasure(
          api,
          new HolderErasureService(opts.db, {
            queue: opts.erasureCleanup,
            log: app.log,
            hashIp: (ip) => hashIp(ip, ipHashKey),
            ...(opts.erasureLimits ? { limits: opts.erasureLimits } : {}),
          }),
        );
        registerHolderGroups(api, { db: opts.db, log: app.log, hashIp: (ip) => hashIp(ip, ipHashKey) });
        registerHolderLink(api, { db: opts.db, delivery, limiters: holderLimiters, log: app.log, hashIp: (ip) => hashIp(ip, ipHashKey) });
        registerHolderBulk(api, { db: opts.db, queue: opts.holderBulk, limiters: holderLimiters, log: app.log, hashIp: (ip) => hashIp(ip, ipHashKey) });
        if (opts.config.internalApiToken) {
          registerInternalHolderBulk(api, {
            db: opts.db,
            token: opts.config.internalApiToken,
            allowedCidrs: opts.config.internalAllowedCidrs,
            masterKey: opts.config.masterKey,
            limiters: holderLimiters,
            cardRender: opts.cardRender,
            delivery,
            log: app.log,
          });
        }
      }
    },
    { prefix: API_PREFIX },
  );

  return app;
}
