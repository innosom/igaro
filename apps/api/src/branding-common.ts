// Shared helpers for the branding studio (T-075, ADR 0052): session scope, strict bodies, rate limits, theme and asset
// loading under RLS, the "does a theme change break a published design" check, and after-commit queue calls.
// Nothing here touches signed data. The institution always comes from the session.
import type { FastifyBaseLogger, FastifyRequest } from 'fastify';
import type { PoolClient } from 'pg';
import {
  publishIssues,
  type AssetInfo,
  type Canvas,
  type Issue,
  type Kind,
  type LuminanceGrid,
  type Template,
  type Theme,
} from '@igaro/card-design';
import type { AuthSession } from './auth.js';
import { isUuid, type Db, type TenantSession } from './db.js';
import { AppError, RateLimitedError } from './errors.js';
import type { CardRerenderQueue } from './notifications.js';
import { PgRateLimiter } from './rate-limit.js';

export const tenantScope = (req: FastifyRequest): TenantSession => {
  const s: AuthSession | null = req.session;
  if (!s || s.kind !== 'tenant') throw new AppError(403, 'FORBIDDEN', 'Insufficient role');
  return { kind: 'tenant', userId: s.userId, institutionId: s.institutionId };
};

export const badRequest = (code: string, message: string, extra?: Record<string, unknown>) =>
  new AppError(400, code, message, extra);

/** The body must be an object whose own keys are all in `allowed`. Nothing from the body is echoed back. */
export function strictBody(body: unknown, allowed: readonly string[]): Record<string, unknown> {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw badRequest('BAD_REQUEST', 'Invalid request');
  const b = body as Record<string, unknown>;
  if (Object.keys(b).some((k) => !allowed.includes(k))) throw badRequest('UNKNOWN_PROPERTY', 'Unknown property');
  return b;
}

export function strictQuery(query: unknown, allowed: readonly string[]): Record<string, unknown> {
  const q = (query ?? {}) as Record<string, unknown>;
  if (Object.keys(q).some((k) => !allowed.includes(k))) throw badRequest('UNKNOWN_PROPERTY', 'Unknown query parameter');
  return q;
}

export const invalidTemplate = (issues: Issue[]): AppError =>
  badRequest('INVALID_TEMPLATE', 'The template is not valid', { details: issues.slice(0, 100) });

/** A malformed id is the same 404 as an unknown or foreign one. */
export const uuidOr404 = (v: unknown): string => {
  if (!isUuid(v)) throw new AppError(404, 'NOT_FOUND', 'Not found');
  return v;
};

export interface RateRule {
  max: number;
  windowSeconds: number;
}
export interface BrandingRateLimits {
  /** Theme PATCH, publish, revert: 30 per hour per institution. */
  writes: RateRule;
  /** Design asset uploads: 30 per hour per institution. */
  uploads: RateRule;
  /** Previews: 60 per hour per institution (at most 3 pending is a separate rule). */
  previews: RateRule;
}
export const DEFAULT_BRANDING_LIMITS: BrandingRateLimits = {
  writes: { max: 30, windowSeconds: 3600 },
  uploads: { max: 30, windowSeconds: 3600 },
  previews: { max: 60, windowSeconds: 3600 },
};
export const MAX_PENDING_PREVIEWS = 3;

/** Per-institution fixed windows in the Postgres limiter (ADR 0040). Fails closed: 503 when counters are unreachable. */
export class BrandingLimiter {
  private readonly lim: Record<keyof BrandingRateLimits, PgRateLimiter>;
  constructor(db: Db, limits: Partial<BrandingRateLimits> = {}) {
    const l = { ...DEFAULT_BRANDING_LIMITS, ...limits };
    const mk = (family: string, r: RateRule) =>
      new PgRateLimiter({ db, family, max: r.max, windowSeconds: r.windowSeconds, onError: 'closed' });
    this.lim = {
      writes: mk('branding-write', l.writes),
      uploads: mk('branding-upload', l.uploads),
      previews: mk('branding-preview', l.previews),
    };
  }
  async consume(kind: keyof BrandingRateLimits, institutionId: string): Promise<void> {
    const wait = await this.lim[kind].consume(institutionId);
    if (wait > 0) throw new RateLimitedError(wait);
  }
}

// --- theme --------------------------------------------------------------------------------------------------------

export interface ThemeRow extends Theme {
  headingFont: string;
  bodyFont: string;
  logoKey: string | null;
  logoDarkKey: string | null;
  status: 'ACTIVE' | 'SUSPENDED';
  cardTitle: string | null;
  updatedAt: Date;
  logoAssetId: string | null;
  logoDarkAssetId: string | null;
}

/** Read the session institution's theme. `lock` takes the row lock so concurrent theme writes serialise. */
export async function loadTheme(c: PoolClient, lock = false): Promise<ThemeRow | undefined> {
  const r = await c.query(
    `SELECT i.primary_color, i.secondary_color, i.accent_color, i.text_color, i.background_color, i.heading_font, i.body_font,
            i.logo_key, i.logo_dark_key, i.status, i.card_title, i.updated_at,
            (SELECT a.id FROM design_assets a WHERE a.institution_id = i.id AND a.output_key = i.logo_key LIMIT 1) AS logo_asset_id,
            (SELECT a.id FROM design_assets a WHERE a.institution_id = i.id AND a.output_key = i.logo_dark_key LIMIT 1) AS logo_dark_asset_id
       FROM institutions i WHERE i.id = app_institution_id() ${lock ? 'FOR UPDATE OF i' : ''}`,
  );
  const x = r.rows[0];
  if (!x) return undefined;
  return {
    primaryColor: x.primary_color.toLowerCase(),
    secondaryColor: x.secondary_color.toLowerCase(),
    accentColor: x.accent_color,
    textColor: x.text_color,
    backgroundColor: x.background_color,
    headingFont: x.heading_font,
    bodyFont: x.body_font,
    logoKey: x.logo_key,
    logoDarkKey: x.logo_dark_key,
    status: x.status,
    cardTitle: x.card_title,
    updatedAt: x.updated_at,
    logoAssetId: x.logo_asset_id,
    logoDarkAssetId: x.logo_dark_asset_id,
  };
}

// --- assets -------------------------------------------------------------------------------------------------------

/** Asset facts for the validator, for the session institution only (a foreign id is simply absent). */
export async function loadAssetInfos(c: PoolClient, ids: readonly string[]): Promise<Map<string, AssetInfo>> {
  const out = new Map<string, AssetInfo>();
  if (ids.length === 0) return out;
  const r = await c.query(
    `SELECT id, purpose, canvas, status, luminance_grid FROM design_assets
      WHERE institution_id = app_institution_id() AND id = ANY($1::uuid[])`,
    [ids],
  );
  for (const x of r.rows) {
    out.set(String(x.id).toLowerCase(), {
      purpose: x.purpose,
      canvas: (x.canvas as Canvas | null) ?? null,
      status: x.status,
      luminanceGrid: (x.luminance_grid as LuminanceGrid | null) ?? null,
    });
  }
  return out;
}

// --- published designs vs a new theme ---------------------------------------------------------------------------

export interface DesignBreak extends Issue {
  designId: string;
}

/** Would any PUBLISHED design of the session institution fail the publish rules with this theme? (ADR 0052 (a)) */
export async function publishedDesignBreaks(c: PoolClient, theme: Theme): Promise<DesignBreak[]> {
  const rows = (
    await c.query<{ id: string; kind: Kind; template: Template }>(
      `SELECT id, kind, template FROM card_designs WHERE institution_id = app_institution_id() AND status = 'PUBLISHED'`,
    )
  ).rows;
  const out: DesignBreak[] = [];
  for (const d of rows) {
    const ids = [d.template.front.backgroundAssetId, d.template.back?.backgroundAssetId ?? null].filter(
      (x): x is string => typeof x === 'string',
    );
    const assets = await loadAssetInfos(c, ids);
    for (const i of publishIssues(d.template, { kind: d.kind, theme, assets })) out.push({ designId: d.id, ...i });
  }
  return out;
}

export const themeBreaksDesign = (breaks: DesignBreak[]): AppError =>
  new AppError(409, 'THEME_BREAKS_DESIGN', 'This theme would make a published design fail its checks', {
    details: breaks.slice(0, 100),
  });

// --- after commit -------------------------------------------------------------------------------------------------

/** Queue a re-render of a scope after the change committed. A queue failure is logged (ids only) and returns false. */
export async function enqueueRerenderAfterCommit(
  queue: CardRerenderQueue | undefined,
  log: FastifyBaseLogger,
  job: { institutionId: string; kind: Kind | null; credentialTypeId: string | null },
): Promise<boolean> {
  if (!queue) return false;
  try {
    await queue.enqueue(job);
    return true;
  } catch (err) {
    log.error(
      { event: 'card.rerender_enqueue_failed', institutionId: job.institutionId, errorClass: err instanceof Error ? err.name : 'UnknownError' },
      'card re-render could not be queued',
    );
    return false;
  }
}

// --- paging -------------------------------------------------------------------------------------------------------

export const DEFAULT_LIMIT = 50;
export const MAX_LIMIT = 200;
const CURSOR_RE = /^[A-Za-z0-9_-]{1,120}$/;
const CURSOR_TS_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}$/;

export function parseLimit(v: unknown): number {
  if (v === undefined) return DEFAULT_LIMIT;
  if (typeof v !== 'string' || !/^\d{1,9}$/.test(v)) throw badRequest('INVALID_LIMIT', 'Invalid limit');
  const n = Number(v);
  if (n < 1 || n > MAX_LIMIT) throw badRequest('INVALID_LIMIT', `limit must be 1-${MAX_LIMIT}`);
  return n;
}

export function parseCursor(v: unknown): { createdAt: string; id: string } | undefined {
  if (v === undefined) return undefined;
  if (typeof v !== 'string' || !CURSOR_RE.test(v)) throw badRequest('INVALID_CURSOR', 'Invalid cursor');
  const [createdAt, id] = Buffer.from(v, 'base64url').toString('utf8').split('|');
  if (!createdAt || !id || !CURSOR_TS_RE.test(createdAt) || !isUuid(id)) throw badRequest('INVALID_CURSOR', 'Invalid cursor');
  return { createdAt, id };
}

export const makeCursor = (createdCursor: string, id: string): string =>
  Buffer.from(`${createdCursor}|${id}`, 'utf8').toString('base64url');

/** SQL fragment returning the keyset cursor timestamp of a created_at column (microsecond precision, UTC). */
export const CURSOR_TS_SQL = (col: string): string =>
  `to_char(${col} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US')`;
