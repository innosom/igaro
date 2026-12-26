// Environment parsing for the worker. Fails fast (ConfigError); messages name the variable, never its value.

import { parseMasterKey } from '@igaro/core';
import { AUDIT_DAILY_HEAD_CRON } from './audit-head.js';
import { parseCalendarUrls } from './ots.js';
import { DEFAULT_MAIL_RATE_PER_SECOND, MAX_MAIL_RATE_PER_SECOND, MIN_MAIL_RATE_PER_SECOND } from './drain.js';
import { parsePgbossSchemaMode, type PgbossSchemaMode } from './pgboss-mode.js';
import type { S3Config } from './card-storage.js';
import { existsSync } from 'node:fs';
import { posix, win32 } from 'node:path';

/** Absolute by the rules of the host OS (so a backslash path is not "absolute" on Linux, where it could be PATH-searched). */
export function isAbsoluteChromePath(p: string, platform: NodeJS.Platform = process.platform): boolean {
  return (platform === 'win32' ? win32 : posix).isAbsolute(p);
}

const DEFAULT_CHROME_PATHS = ['/usr/bin/chromium', '/usr/bin/chromium-browser', '/usr/bin/google-chrome'];

/** CHROME_PATH wins; otherwise the first well-known install location that exists. */
export function findChrome(env: Record<string, string | undefined> = process.env): string | undefined {
  if (env.CHROME_PATH) return env.CHROME_PATH;
  return DEFAULT_CHROME_PATHS.find((p) => existsSync(p));
}

export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ConfigError';
  }
}

export interface WorkerConfig {
  nodeEnv: 'development' | 'test' | 'production';
  logLevel: string;
  /** Postgres URL for pg-boss (WORKER_DATABASE_URL, else APP_DATABASE_URL). Never the owner DATABASE_URL. */
  databaseUrl: string;
  /** pg-boss schema. Holds only queue tables, never tenant data. */
  pgbossSchema: string;
  /**
   * PGBOSS_SCHEMA_MODE (ADR 0038). `external` (production default): the schema and queues were provisioned by the owner
   * with `pnpm db:pgboss`, this process never creates or migrates them. `auto` (elsewhere): pg-boss installs itself.
   */
  pgbossSchemaMode: PgbossSchemaMode;
  smtp: {
    host: string;
    port: number;
    from: string;
    secure: boolean;
    user: string | undefined;
    pass: string | undefined;
  };
  /** Public base URL of the web app, no trailing slash. Used to build links in mail. */
  webBaseUrl: string;
  /**
   * Daily audit head job (T-028, ADR 0019). `undefined` = job not registered (allowed outside production).
   * The key is the PLATFORM head key (an igaro.key.v1 envelope under AUDIT_HEAD_WRAP_KEY, never MASTER_KEY);
   * never an institution key. The worker does not read MASTER_KEY at all (ADR 0019).
   */
  auditHead:
    | { keyEnvelope: string; kid: string; wrapKey: string; cron: string }
    | undefined;
  /** OpenTimestamps calendar base URLs. Empty = timestamping disabled (heads are still signed). */
  otsCalendars: string[];
  /**
   * card.render (T-039, ADR 0028). `undefined` = job not registered. Needs private storage (same S3_* variables
   * as the API) and a Chrome executable (CHROME_PATH, else the first of /usr/bin/chromium, chromium-browser, google-chrome).
   */
  cardRender:
    | { s3: S3Config; chromePath: string; chromeNoSandbox: boolean; verifyBaseUrl: string; bleedMm: number; fontDir?: string }
    | undefined;
  /**
   * email.deliver (T-041, ADR 0030). `undefined` = job not registered (allowed outside production). The key seals the
   * holder token and address in the job (same value as the API's DELIVERY_PAYLOAD_KEY); it is not MASTER_KEY.
   */
  holderDelivery: { key: Buffer } | undefined;
  /**
   * import.batch (T-044, ADR 0034). `undefined` = job not registered. Needs private storage (S3_*, to read the uploaded
   * photo ZIP and delete the sources) and the API's internal import endpoints: INTERNAL_API_URL (the API's /api/v1 base,
   * e.g. http://api:3001/api/v1) and INTERNAL_API_TOKEN (same value as the API's, 32-512 characters). The worker needs
   * no database grant for imports: all writes go through the API, the only component that signs.
   */
  importBatch: { s3: S3Config; apiUrl: string; token: string } | undefined;
  /**
   * holders.bulk_issue and holders.bulk_new_links (T-083, ADR 0057). `undefined` = jobs not registered. Needs only the
   * API's internal endpoints (INTERNAL_API_URL, INTERNAL_API_TOKEN); no storage and no database grant.
   */
  holderBulk: { apiUrl: string; token: string } | undefined;
  /**
   * OPS_ALERT_EMAIL (T-065, ADR 0047): where ops alert mail goes (verification integrity failure, card integrity failure,
   * a job failing repeatedly). Unset = alerts are logged only.
   */
  opsAlertEmail: string | undefined;
  /**
   * MAIL_SEND_RATE_PER_SECOND (T-144, ADR 0092): the most mail this worker sends per second, across account.mail and email.deliver.
   * Default 2 (inside the usual free-tier limits of Resend and SES sandbox-exit accounts); 0.1 to 50, decimals allowed.
   * 500 holder emails take about 4 minutes at the default. Raise it only to what your mail provider allows.
   */
  mailRatePerSecond: number;
  /**
   * continuity.snapshot and the snapshot proof upgrade in the daily head run (T-122, ADR 0075 D8, ADR 0079). `undefined` = not
   * registered. Needs the platform head key (AUDIT_HEAD_SIGNING_KEY: the snapshot is signed with it) and private storage (S3_*).
   * `databaseUrl` is CONTINUITY_DATABASE_URL, the igaro_continuity login: only that role may write a FINAL snapshot row
   * (ADR 0078 M1). Without it the job runs as the worker login and can make DRILL snapshots only.
   */
  continuity: { s3: S3Config; databaseUrl: string | undefined } | undefined;
}

type Env = Record<string, string | undefined>;

const PLACEHOLDER = /replace[_-]?me|change[_-]?me|your[_-]|<.*>/i;
// T-063: see the API's config.ts. Any production variable still holding the CHANGE_ME marker stops the start.
const PLACEHOLDER_MARKER = /(?:replace|change)[_-]?me/i;

export function assertNoPlaceholders(env: Env): void {
  for (const [name, value] of Object.entries(env)) {
    if (value !== undefined && PLACEHOLDER_MARKER.test(value)) {
      throw new ConfigError(`${name} still holds a placeholder value (CHANGE_ME): fill in every value before starting`);
    }
  }
}

/** T-063: http in production only with PRIVATE_NETWORK_HTTP=true and a loopback or single-label service host. */
export function isPrivateHttpAllowed(env: Env, u: URL): boolean {
  if (env.PRIVATE_NETWORK_HTTP !== 'true' || u.protocol !== 'http:') return false;
  const h = u.hostname.toLowerCase();
  return h === 'localhost' || h === '127.0.0.1' || h === '[::1]' || /^[a-z][a-z0-9_-]{0,62}$/.test(h);
}

function parseDbUrl(raw: string, name: string, env: Env): string {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw new ConfigError(`${name} is not a valid URL`);
  }
  if (u.protocol !== 'postgresql:' && u.protocol !== 'postgres:') {
    throw new ConfigError(`${name} must be a postgresql:// URL`);
  }
  if (PLACEHOLDER.test(raw)) throw new ConfigError(`${name} looks like a placeholder`);
  if (env.DATABASE_URL && env.DATABASE_URL === raw) {
    throw new ConfigError(`${name} must differ from the owner DATABASE_URL`);
  }
  return raw;
}

function parseWebBaseUrl(raw: string | undefined, nodeEnv: string): string {
  if (!raw) throw new ConfigError('WEB_BASE_URL is required');
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw new ConfigError('WEB_BASE_URL is not a valid URL');
  }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') {
    throw new ConfigError('WEB_BASE_URL must be http(s)');
  }
  if (nodeEnv === 'production' && u.protocol !== 'https:') {
    throw new ConfigError('WEB_BASE_URL must be https in production');
  }
  if (u.username || u.password || u.search || u.hash) {
    throw new ConfigError('WEB_BASE_URL must not contain credentials, query or fragment');
  }
  return `${u.origin}${u.pathname.replace(/\/+$/, '')}`;
}

export function loadWorkerConfig(env: Env = process.env): WorkerConfig {
  const nodeEnv = env.NODE_ENV ?? 'development';
  if (nodeEnv !== 'development' && nodeEnv !== 'test' && nodeEnv !== 'production') {
    throw new ConfigError('NODE_ENV must be development, test or production');
  }
  if (nodeEnv === 'production') assertNoPlaceholders(env);
  const dbName = env.WORKER_DATABASE_URL ? 'WORKER_DATABASE_URL' : 'APP_DATABASE_URL';
  const rawDb = env.WORKER_DATABASE_URL || env.APP_DATABASE_URL;
  if (!rawDb) throw new ConfigError('WORKER_DATABASE_URL or APP_DATABASE_URL is required');

  const host = env.SMTP_HOST;
  if (!host) throw new ConfigError('SMTP_HOST is required');
  const portRaw = env.SMTP_PORT ?? '1025';
  const port = Number(portRaw);
  if (!/^\d+$/.test(portRaw) || port < 1 || port > 65535) {
    throw new ConfigError('SMTP_PORT must be an integer between 1 and 65535');
  }
  const from = env.SMTP_FROM;
  if (!from || /[\r\n]/.test(from)) throw new ConfigError('SMTP_FROM is required');
  if (env.SMTP_SECURE !== undefined && env.SMTP_SECURE !== 'true' && env.SMTP_SECURE !== 'false') {
    throw new ConfigError('SMTP_SECURE must be true or false');
  }
  const schema = env.PGBOSS_SCHEMA ?? 'pgboss';
  if (!/^[a-z_][a-z0-9_]{0,62}$/.test(schema)) {
    throw new ConfigError('PGBOSS_SCHEMA must be a simple lower-case identifier');
  }

  const auditHead = parseAuditHead(env, nodeEnv);
  return {
    nodeEnv,
    logLevel: env.LOG_LEVEL ?? 'info',
    databaseUrl: parseDbUrl(rawDb, dbName, env),
    pgbossSchema: schema,
    pgbossSchemaMode: parseSchemaMode(env.PGBOSS_SCHEMA_MODE, nodeEnv),
    smtp: {
      host,
      port,
      from,
      secure: env.SMTP_SECURE === 'true',
      user: env.SMTP_USER || undefined,
      pass: env.SMTP_PASS || undefined,
    },
    webBaseUrl: parseWebBaseUrl(env.WEB_BASE_URL || env.PUBLIC_WEB_URL, nodeEnv),
    auditHead,
    continuity: parseContinuity(env, nodeEnv, auditHead),
    otsCalendars: parseOtsCalendars(env, nodeEnv),
    cardRender: parseCardRender(env, nodeEnv),
    holderDelivery: parseHolderDelivery(env, nodeEnv),
    importBatch: parseImportBatch(env, nodeEnv),
    holderBulk: parseInternalApi(env, nodeEnv),
    opsAlertEmail: parseOpsAlertEmail(env),
    mailRatePerSecond: parseMailRate(env.MAIL_SEND_RATE_PER_SECOND),
  };
}

/** MAIL_SEND_RATE_PER_SECOND: unset or empty = 2. A positive decimal from 0.1 to 50, nothing else. */
export function parseMailRate(raw: string | undefined): number {
  if (raw === undefined || raw.trim() === '') return DEFAULT_MAIL_RATE_PER_SECOND;
  const t = raw.trim();
  const n = Number(t);
  if (!/^\d+(\.\d+)?$/.test(t) || n < MIN_MAIL_RATE_PER_SECOND || n > MAX_MAIL_RATE_PER_SECOND) {
    throw new ConfigError(`MAIL_SEND_RATE_PER_SECOND must be a number from ${MIN_MAIL_RATE_PER_SECOND} to ${MAX_MAIL_RATE_PER_SECOND}`);
  }
  return n;
}

function parseContinuity(env: Env, nodeEnv: string, auditHead: WorkerConfig['auditHead']): WorkerConfig['continuity'] {
  const s3 = parseS3(env, nodeEnv);
  const raw = env.CONTINUITY_DATABASE_URL;
  if (raw && !auditHead) throw new ConfigError('CONTINUITY_DATABASE_URL needs AUDIT_HEAD_SIGNING_KEY (snapshots are signed with the platform head key)');
  // Not configured = job not registered (startup warning), like card.render without storage.
  if (!auditHead || !s3) return undefined;
  const databaseUrl = raw ? parseDbUrl(raw, 'CONTINUITY_DATABASE_URL', env) : undefined;
  if (databaseUrl && databaseUrl === (env.WORKER_DATABASE_URL || env.APP_DATABASE_URL)) {
    throw new ConfigError('CONTINUITY_DATABASE_URL must be the igaro_continuity login, not the worker login');
  }
  return { s3, databaseUrl };
}

export function parseOpsAlertEmail(env: Env): string | undefined {
  const raw = env.OPS_ALERT_EMAIL?.trim();
  if (!raw) return undefined;
  if (PLACEHOLDER.test(raw)) throw new ConfigError('OPS_ALERT_EMAIL looks like a placeholder');
  if (raw.length > 320 || !/^[^\s@<>,;"]+@[^\s@<>,;"]+\.[^\s@<>,;"]+$/.test(raw)) {
    throw new ConfigError('OPS_ALERT_EMAIL must be a single email address');
  }
  return raw;
}

function parseSchemaMode(raw: string | undefined, nodeEnv: string): PgbossSchemaMode {
  try {
    return parsePgbossSchemaMode(raw, nodeEnv);
  } catch {
    throw new ConfigError('PGBOSS_SCHEMA_MODE must be auto or external');
  }
}

function parseImportBatch(env: Env, nodeEnv: string): WorkerConfig['importBatch'] {
  const api = parseInternalApi(env, nodeEnv);
  if (!api) return undefined;
  const s3 = parseS3(env, nodeEnv);
  // Without private storage the photo archive cannot be read: the job is not registered (startup warning).
  if (!s3) return undefined;
  return { s3, apiUrl: api.apiUrl, token: api.token };
}

/** INTERNAL_API_URL + INTERNAL_API_TOKEN, shared by every job that drives the API's internal routes. */
function parseInternalApi(env: Env, nodeEnv: string): { apiUrl: string; token: string } | undefined {
  const rawUrl = env.INTERNAL_API_URL;
  const token = env.INTERNAL_API_TOKEN;
  if (!rawUrl && !token) return undefined;
  if (!rawUrl || !token) throw new ConfigError('INTERNAL_API_URL and INTERNAL_API_TOKEN must be set together');
  if (PLACEHOLDER.test(token)) throw new ConfigError('INTERNAL_API_TOKEN looks like a placeholder');
  if (token.length < 32 || token.length > 512 || /\s/.test(token)) {
    throw new ConfigError('INTERNAL_API_TOKEN must be 32-512 characters without whitespace');
  }
  let u: URL;
  try {
    u = new URL(rawUrl);
  } catch {
    throw new ConfigError('INTERNAL_API_URL is not a valid URL');
  }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') throw new ConfigError('INTERNAL_API_URL must be http(s)');
  if (nodeEnv === 'production' && u.protocol !== 'https:' && !isPrivateHttpAllowed(env, u)) {
    throw new ConfigError('INTERNAL_API_URL must be https in production');
  }
  if (u.username || u.password || u.search || u.hash) {
    throw new ConfigError('INTERNAL_API_URL must not contain credentials, query or fragment');
  }
  return { apiUrl: `${u.origin}${u.pathname.replace(/\/+$/, '')}`, token };
}

function parseHolderDelivery(env: Env, nodeEnv: string): WorkerConfig['holderDelivery'] {
  const raw = env.DELIVERY_PAYLOAD_KEY;
  if (!raw) {
    if (nodeEnv === 'production') throw new ConfigError('DELIVERY_PAYLOAD_KEY is required in production');
    return undefined;
  }
  if (PLACEHOLDER.test(raw)) throw new ConfigError('DELIVERY_PAYLOAD_KEY looks like a placeholder');
  let key: Buffer;
  try {
    key = parseMasterKey(raw);
  } catch {
    throw new ConfigError('DELIVERY_PAYLOAD_KEY must decode to 32 bytes');
  }
  // The worker never reads MASTER_KEY (ADR 0019); the API refuses a delivery key equal to it.
  // Reads use the igaro_worker column grants.
  if (nodeEnv === 'production' && !env.WORKER_DATABASE_URL) {
    throw new ConfigError('WORKER_DATABASE_URL (igaro_worker login) is required in production for email.deliver');
  }
  return { key };
}

export function parseS3(env: Env, nodeEnv: string): S3Config | undefined {
  const { S3_BUCKET: bucket, S3_ACCESS_KEY: accessKey, S3_SECRET_KEY: secretKey } = env;
  if (!bucket && !accessKey && !secretKey) return undefined;
  if (!bucket || !accessKey || !secretKey) {
    throw new ConfigError('S3_BUCKET, S3_ACCESS_KEY and S3_SECRET_KEY must be set together');
  }
  if (PLACEHOLDER.test(secretKey) || PLACEHOLDER.test(accessKey)) throw new ConfigError('S3 credentials look like placeholders');
  if (!/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(bucket)) throw new ConfigError('S3_BUCKET is not a valid bucket name');
  const region = env.S3_REGION || 'us-east-1';
  const endpoint = env.S3_ENDPOINT || `https://s3.${region}.amazonaws.com`;
  let u: URL;
  try {
    u = new URL(endpoint);
  } catch {
    throw new ConfigError('S3_ENDPOINT is not a valid URL');
  }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') throw new ConfigError('S3_ENDPOINT must be http(s)');
  if (u.username || u.password) throw new ConfigError('S3_ENDPOINT must not contain credentials');
  if (nodeEnv === 'production' && u.protocol !== 'https:' && !isPrivateHttpAllowed(env, u)) {
    throw new ConfigError('S3_ENDPOINT must use https in production');
  }
  const fps = env.S3_FORCE_PATH_STYLE;
  if (fps !== undefined && fps !== '' && fps !== 'true' && fps !== 'false') {
    throw new ConfigError('S3_FORCE_PATH_STYLE must be true or false');
  }
  return { endpoint, region, bucket, accessKey, secretKey, forcePathStyle: fps === undefined || fps === '' ? Boolean(env.S3_ENDPOINT) : fps === 'true' };
}

function parseCardRender(env: Env, nodeEnv: string): WorkerConfig['cardRender'] {
  const s3 = parseS3(env, nodeEnv);
  // Not configured = job not registered (the worker logs a warning at startup), like audit.dailyHead outside production.
  if (!s3) return undefined;
  const chromePath = findChrome(env);
  if (!chromePath) return undefined;
  // The credential column grants for cards exist only for igaro_worker.
  if (nodeEnv === 'production' && !env.WORKER_DATABASE_URL) {
    throw new ConfigError('WORKER_DATABASE_URL (igaro_worker login) is required in production for card.render');
  }
  if (!isAbsoluteChromePath(chromePath)) throw new ConfigError('CHROME_PATH must be an absolute path');
  if (env.CHROME_NO_SANDBOX !== undefined && env.CHROME_NO_SANDBOX !== 'true' && env.CHROME_NO_SANDBOX !== 'false') {
    throw new ConfigError('CHROME_NO_SANDBOX must be true or false');
  }
  if (nodeEnv === 'production' && env.CHROME_NO_SANDBOX === 'true') {
    throw new ConfigError('CHROME_NO_SANDBOX=true is refused in production (Chrome sandbox must stay on)');
  }
  // The QR points at the public verification site. Default: verify.igaro.app in production, the web app elsewhere.
  const raw = env.VERIFY_BASE_URL || (nodeEnv === 'production' ? 'https://verify.igaro.app' : env.WEB_BASE_URL || env.PUBLIC_WEB_URL);
  if (!raw) throw new ConfigError('VERIFY_BASE_URL or WEB_BASE_URL is required for card.render');
  // CARD_FONT_DIR (T-077): directory with the bundled font files; default packages/card-design/fonts next to the code.
  if (env.CARD_FONT_DIR && !isAbsoluteChromePath(env.CARD_FONT_DIR)) throw new ConfigError('CARD_FONT_DIR must be an absolute path');
  return {
    s3,
    chromePath,
    chromeNoSandbox: env.CHROME_NO_SANDBOX === 'true',
    verifyBaseUrl: parseWebBaseUrl(raw, nodeEnv),
    bleedMm: parseBleedMm(env.CARD_BLEED_MM),
    ...(env.CARD_FONT_DIR ? { fontDir: env.CARD_FONT_DIR } : {}),
  };
}

/** CARD_BLEED_MM (T-067): print bleed for ID card PDFs, 0 to 5 mm, default 0. Use 3 for most print shops. */
export function parseBleedMm(raw: string | undefined): number {
  if (raw === undefined || raw.trim() === '') return 0;
  const n = Number(raw);
  if (!/^\d+(\.\d+)?$/.test(raw.trim()) || n > 5) throw new ConfigError('CARD_BLEED_MM must be a number from 0 to 5');
  return n;
}

const DEFAULT_OTS_CALENDARS = [
  'https://alice.btc.calendar.opentimestamps.org',
  'https://bob.btc.calendar.opentimestamps.org',
  'https://finney.calendar.eternitywall.com',
];

export function parseOtsCalendars(env: Env, nodeEnv: string): string[] {
  const raw = env.OTS_CALENDAR_URLS;
  // Unset: public calendars in production only; development and tests never touch the network.
  if (raw === undefined) return nodeEnv === 'production' ? DEFAULT_OTS_CALENDARS : [];
  if (raw.trim() === '' || raw.trim() === 'disabled') return [];
  try {
    return parseCalendarUrls(raw, { requireHttps: nodeEnv === 'production' });
  } catch (e) {
    throw new ConfigError(e instanceof Error ? e.message.replace(/^OTS calendar/, 'OTS_CALENDAR_URLS entry') : 'OTS_CALENDAR_URLS invalid');
  }
}

export function parseAuditHead(env: Env, nodeEnv: string): WorkerConfig['auditHead'] {
  const keyEnvelope = env.AUDIT_HEAD_SIGNING_KEY;
  if (!keyEnvelope) {
    if (nodeEnv === 'production') throw new ConfigError('AUDIT_HEAD_SIGNING_KEY is required in production');
    return undefined;
  }
  const kid = env.AUDIT_HEAD_KEY_ID;
  if (!kid || !/^[A-Za-z0-9_-]{1,64}$/.test(kid)) throw new ConfigError('AUDIT_HEAD_KEY_ID is required (letters, digits, _ and -)');
  const wrapKey = env.AUDIT_HEAD_WRAP_KEY;
  if (!wrapKey) throw new ConfigError('AUDIT_HEAD_WRAP_KEY is required with AUDIT_HEAD_SIGNING_KEY');
  try {
    parseMasterKey(wrapKey);
  } catch {
    throw new ConfigError('AUDIT_HEAD_WRAP_KEY must decode to 32 bytes');
  }
  // M2: the head INSERT grant exists only for igaro_worker, so production must use its dedicated login.
  if (nodeEnv === 'production' && !env.WORKER_DATABASE_URL) {
    throw new ConfigError('WORKER_DATABASE_URL (igaro_worker login) is required in production for the audit head job');
  }
  const cron = env.AUDIT_HEAD_CRON ?? AUDIT_DAILY_HEAD_CRON;
  if (!/^[0-9*/,\- ]+$/.test(cron) || cron.trim().split(/\s+/).length !== 5) {
    throw new ConfigError('AUDIT_HEAD_CRON must be a 5-field cron expression');
  }
  return { keyEnvelope, kid, wrapKey, cron };
}

/**
 * AUDIT_HEAD_KEYS_META (optional; same JSON and rules as the API: {"<kid>":{"status":"ACTIVE|RETIRED|COMPROMISED","createdAt":"<ISO>","retiredAt":"<ISO>"}}).
 * The worker only needs the COMPROMISED kids (T-134, ADR 0086): the re-sign command refuses to sign with one. Malformed = ConfigError.
 */
export function parseCompromisedHeadKids(raw: string | undefined): ReadonlySet<string> {
  const out = new Set<string>();
  if (!raw || raw.trim() === '') return out;
  const fail = (): never => {
    throw new ConfigError('AUDIT_HEAD_KEYS_META must be JSON like {"<kid>":{"status":"ACTIVE|RETIRED|COMPROMISED","createdAt":"<ISO>","retiredAt":"<ISO>"}}');
  };
  let v: unknown;
  try {
    v = JSON.parse(raw);
  } catch {
    return fail();
  }
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return fail();
  const date = (x: unknown): void => {
    if (x === undefined || x === null) return;
    if (typeof x !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/.test(x) || Number.isNaN(Date.parse(x))) fail();
  };
  for (const [kid, m] of Object.entries(v)) {
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(kid) || typeof m !== 'object' || m === null || Array.isArray(m)) return fail();
    const o = m as Record<string, unknown>;
    if (Object.keys(o).some((k) => k !== 'status' && k !== 'createdAt' && k !== 'retiredAt')) return fail();
    if (o.status !== 'ACTIVE' && o.status !== 'RETIRED' && o.status !== 'COMPROMISED') return fail();
    date(o.createdAt);
    date(o.retiredAt);
    if (o.status === 'COMPROMISED') out.add(kid);
  }
  return out;
}
