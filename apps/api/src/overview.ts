// Overview (T-093, ADR 0064): GET /overview and POST /overview/getting-started/dismiss. Institution Admin only. The
// institution comes from the session; every query runs in Db.withTenant (RLS) and also filters on app_institution_id().
// Scan figures are COUNTS aggregated in SQL from verification_logs: no IP hash, user agent, token or credential id is
// ever selected from that table (it is only counted), and NOT_FOUND scans (no institution) never appear.
import type { FastifyBaseLogger, FastifyInstance, FastifyRequest } from 'fastify';
import type { PoolClient } from 'pg';
import type { AuthSession } from './auth.js';
import { appendAudit } from './audit.js';
import { EFFECTIVE_STATUS, STATUS_FILTERS, type StatusFilter } from './credential-queries.js';
import type { Db, TenantSession } from './db.js';
import { AppError } from './errors.js';
import { HISTORY_DETAIL_KEYS } from './holders.js';

export const OVERVIEW_CACHE_MS = 60_000;
export const EXPIRING_DAYS = 30;
export const EMAIL_FAILURE_DAYS = 14;
export const SCAN_DAYS = 30;
/** Signing key age flagged from 11 months (11 x 30.4 days). */
export const KEY_AGE_FLAG_DAYS = 335;
export const RECENT_COUNT = 8;

/** Theme defaults of a new institution (institutions column defaults). Anything else counts as "changed". */
const DEFAULT_THEME = {
  primary_color: '#1d4ed8',
  secondary_color: '#0f172a',
  accent_color: '#1d4ed8',
  text_color: '#0f172a',
  background_color: '#ffffff',
  heading_font: 'noto-sans',
  body_font: 'noto-sans',
} as const;

export interface OverviewResponse {
  generatedAt: string;
  counts: { total: number; byStatus: Record<StatusFilter, number> };
  attention: {
    expiringSoon?: { count: number; days: number };
    holdersWithoutPhoto?: { count: number };
    failedEmails?: { count: number; days: number; credentialId?: string };
    failedCards?: { count: number; credentialId?: string };
    importsToFix?: { count: number; batchId?: string };
    signingKeyAge?: { ageDays: number };
  };
  scans: {
    last7Days: number;
    last30Days: number;
    /** 30 entries, oldest first, UTC days, zero-filled. */
    daily: { day: string; count: number }[];
    revokedSuspendedOrExpired: number;
    verificationFailed: number;
  };
  recent: {
    at: string;
    action: string;
    actorName: string | null;
    target: { type: string; label: string } | null;
    text: string;
    details: Record<string, unknown>;
  }[];
  gettingStarted: {
    logoUploaded: boolean;
    themeChanged: boolean;
    credentialType: boolean;
    holder: boolean;
    publishedCardDesign: boolean;
    credentialIssued: boolean;
    dismissed: boolean;
  };
}

const VERBS: Record<string, string> = {
  'credential.issued': 'issued',
  'credential.reissued': 'reissued',
  'credential.suspended': 'suspended',
  'credential.reinstated': 'reinstated',
  'credential.revoked': 'revoked',
  'credential.holder_link_sent': 'sent a new link for',
  'holder.created': 'added',
  'holder.updated': 'updated',
  'holder.archived': 'archived',
  'holder.unarchived': 'restored',
  'holder.deleted': 'deleted',
  'holder.photo_updated': 'updated the photo of',
  'holder.group_changed': 'moved to another group',
  'credential_type.created': 'created the credential type',
  'credential_type.updated': 'updated the credential type',
  'credential_type.deleted': 'deleted the credential type',
  'card_design.created': 'started a card design',
  'card_design.updated': 'edited a card design',
  'card_design.published': 'published a card design',
  'card_design.reverted': 'reverted a card design',
  'card_design.discarded': 'discarded a card design draft',
  'theme.updated': 'changed the branding',
  'institution.updated': 'updated the institution profile',
  'institution.logo_updated': 'updated the logo',
  'key.rotated': 'rotated the signing key',
  'key.compromised': 'marked a signing key as compromised',
  'import.created': 'started an import',
  'import.problems_exported': 'downloaded an import problems file',
  'holders.exported': 'exported the holder list',
  'holders.bulk_completed': 'finished a bulk action on holders',
  'sessions.revoked_all': 'signed out all sessions',
  'overview.getting_started_dismissed': 'hid the getting started checklist',
};

/** Plain-language line, e.g. "Ada Admin issued SID-2026-0001". Never includes metadata values. */
export function recentText(actorName: string | null, action: string, label: string | null): string {
  const who = actorName ?? 'Someone';
  const verb = VERBS[action] ?? action.replace(/[._]/g, ' ');
  return label ? `${who} ${verb} ${label}` : `${who} ${verb}`;
}

const tenantScope = (req: FastifyRequest): TenantSession => {
  const s: AuthSession | null = req.session;
  if (!s || s.kind !== 'tenant') throw new AppError(403, 'FORBIDDEN', 'Insufficient role');
  return { kind: 'tenant', userId: s.userId, institutionId: s.institutionId };
};

export class OverviewService {
  private readonly cache = new Map<string, { at: number; value: OverviewResponse }>();

  constructor(
    private readonly db: Db,
    private readonly opts: { cacheMs?: number; hashIp?: (ip: string | undefined) => string | undefined } = {},
  ) {}

  async get(s: TenantSession): Promise<OverviewResponse> {
    const ttl = this.opts.cacheMs ?? OVERVIEW_CACHE_MS;
    const hit = this.cache.get(s.institutionId);
    if (ttl > 0 && hit && Date.now() - hit.at < ttl) return hit.value;
    const value = await this.db.withTenant(s, async (c) => this.build(c));
    if (ttl > 0) this.cache.set(s.institutionId, { at: Date.now(), value });
    return value;
  }

  /** Idempotent: a repeat writes no second audit entry. */
  async dismissGettingStarted(s: TenantSession, ip: string | undefined): Promise<void> {
    await this.db.withTenant(s, async (c) => {
      const r = await c.query(
        `UPDATE institutions SET getting_started_dismissed_at = now()
          WHERE id = app_institution_id() AND getting_started_dismissed_at IS NULL`,
      );
      if (r.rowCount) {
        await appendAudit(c, {
          institutionId: s.institutionId,
          actorId: s.userId,
          action: 'overview.getting_started_dismissed',
          targetType: 'institution',
          targetId: s.institutionId,
          metadata: {},
          ip: this.opts.hashIp?.(ip) ?? null,
        });
      }
    });
    this.cache.delete(s.institutionId);
  }

  private async build(c: PoolClient): Promise<OverviewResponse> {
    const counts = await this.counts(c);
    const [attention, scans, recent, gettingStarted] = [
      await this.attention(c),
      await this.scans(c),
      await this.recent(c),
      await this.gettingStarted(c),
    ];
    return { generatedAt: new Date().toISOString(), counts, attention, scans, recent, gettingStarted };
  }

  private async counts(c: PoolClient): Promise<OverviewResponse['counts']> {
    const r = await c.query<{ status: StatusFilter; n: number }>(
      `SELECT ${EFFECTIVE_STATUS} AS status, count(*)::int AS n FROM credentials c
        WHERE c.institution_id = app_institution_id() GROUP BY 1`,
    );
    const byStatus = Object.fromEntries(STATUS_FILTERS.map((k) => [k, 0])) as Record<StatusFilter, number>;
    let total = 0;
    for (const x of r.rows) {
      byStatus[x.status] = x.n;
      total += x.n;
    }
    return { total, byStatus };
  }

  private async attention(c: PoolClient): Promise<OverviewResponse['attention']> {
    const out: OverviewResponse['attention'] = {};
    const one = async <T extends object>(sql: string, params: unknown[] = []): Promise<T> => (await c.query<T>(sql, params)).rows[0]!;

    const exp = await one<{ n: number }>(
      `SELECT count(*)::int AS n FROM credentials c
        WHERE c.institution_id = app_institution_id() AND c.status = 'ACTIVE'
          AND c.expires_at > now() AND c.expires_at <= now() + make_interval(days => $1)`,
      [EXPIRING_DAYS],
    );
    if (exp.n > 0) out.expiringSoon = { count: exp.n, days: EXPIRING_DAYS };

    const ph = await one<{ n: number }>(
      `SELECT count(*)::int AS n FROM credential_holders h
        WHERE h.institution_id = app_institution_id() AND h.archived_at IS NULL AND h.photo_key IS NULL`,
    );
    if (ph.n > 0) out.holdersWithoutPhoto = { count: ph.n };

    const fail = async (kind: 'EMAIL' | 'CARD', days: number | null) =>
      one<{ n: number; first: string | null }>(
        `SELECT count(*)::int AS n, (array_agg(credential_id ORDER BY created_at DESC))[1]::text AS first
           FROM credential_job_failures
          WHERE institution_id = app_institution_id() AND kind = $1 AND resolved_at IS NULL
            AND ($2::int IS NULL OR created_at >= now() - make_interval(days => $2::int))`,
        [kind, days],
      );
    const em = await fail('EMAIL', EMAIL_FAILURE_DAYS);
    if (em.n > 0) out.failedEmails = { count: em.n, days: EMAIL_FAILURE_DAYS, ...(em.n === 1 && em.first ? { credentialId: em.first } : {}) };
    const cd = await fail('CARD', null);
    if (cd.n > 0) out.failedCards = { count: cd.n, ...(cd.n === 1 && cd.first ? { credentialId: cd.first } : {}) };

    const im = await one<{ n: number; first: string | null }>(
      `SELECT count(DISTINCT batch_id)::int AS n,
              (array_agg(batch_id ORDER BY created_at DESC))[1]::text AS first
         FROM import_rows WHERE institution_id = app_institution_id() AND status = 'ERROR'`,
    );
    if (im.n > 0) out.importsToFix = { count: im.n, ...(im.n === 1 && im.first ? { batchId: im.first } : {}) };

    const key = (
      await c.query<{ age: number }>(
        `SELECT floor(extract(epoch FROM (now() - created_at)) / 86400)::int AS age FROM institution_keys
          WHERE institution_id = app_institution_id() AND status = 'ACTIVE' ORDER BY created_at DESC LIMIT 1`,
      )
    ).rows[0];
    if (key && key.age >= KEY_AGE_FLAG_DAYS) out.signingKeyAge = { ageDays: key.age };
    return out;
  }

  private async scans(c: PoolClient): Promise<OverviewResponse['scans']> {
    // One aggregate over at most 30 UTC days, using (institution_id, created_at). Only counts leave the database.
    const r = await c.query<{ day: string; total: number; dead: number; failed: number }>(
      `WITH today AS (SELECT (now() AT TIME ZONE 'UTC')::date AS d),
            days AS (SELECT g::date AS day FROM today, generate_series(today.d - ${SCAN_DAYS - 1}, today.d, interval '1 day') g),
            agg AS (
              SELECT (v.created_at AT TIME ZONE 'UTC')::date AS day,
                     count(*)::int AS total,
                     count(*) FILTER (WHERE v.result IN ('REVOKED', 'SUSPENDED', 'EXPIRED'))::int AS dead,
                     count(*) FILTER (WHERE v.result = 'VERIFICATION_FAILED')::int AS failed
                FROM verification_logs v, today
               WHERE v.institution_id = app_institution_id()
                 AND v.created_at >= (today.d - ${SCAN_DAYS - 1})::timestamp AT TIME ZONE 'UTC'
                 AND v.result <> 'NOT_FOUND'
               GROUP BY 1)
       SELECT days.day::text AS day, coalesce(agg.total, 0) AS total, coalesce(agg.dead, 0) AS dead, coalesce(agg.failed, 0) AS failed
         FROM days LEFT JOIN agg ON agg.day = days.day ORDER BY days.day`,
    );
    const daily = r.rows.map((x) => ({ day: x.day, count: x.total }));
    const sum = (xs: number[]) => xs.reduce((a, b) => a + b, 0);
    return {
      last7Days: sum(daily.slice(-7).map((x) => x.count)),
      last30Days: sum(daily.map((x) => x.count)),
      daily,
      revokedSuspendedOrExpired: sum(r.rows.map((x) => x.dead)),
      verificationFailed: sum(r.rows.map((x) => x.failed)),
    };
  }

  private async recent(c: PoolClient): Promise<OverviewResponse['recent']> {
    const r = await c.query<{
      created_at: Date;
      action: string;
      target_type: string | null;
      metadata: Record<string, unknown> | null;
      actor_name: string | null;
      label: string | null;
    }>(
      `SELECT a.created_at, a.action, a.target_type, a.metadata, u.name AS actor_name,
              CASE a.target_type WHEN 'credential' THEN cr.credential_number WHEN 'holder' THEN CASE WHEN h.erased_at IS NOT NULL THEN 'Erased holder' ELSE h.full_name END END AS label
         FROM (SELECT * FROM audit_logs WHERE institution_id = app_institution_id() ORDER BY seq DESC LIMIT ${RECENT_COUNT}) a
         LEFT JOIN users u ON u.id = a.actor_id AND u.institution_id = a.institution_id
         LEFT JOIN credentials cr ON a.target_type = 'credential' AND cr.id::text = a.target_id AND cr.institution_id = a.institution_id
         LEFT JOIN credential_holders h ON a.target_type = 'holder' AND h.id::text = a.target_id AND h.institution_id = a.institution_id
        ORDER BY a.seq DESC`,
    );
    return r.rows.map((x) => ({
      at: x.created_at.toISOString(),
      action: x.action,
      actorName: x.actor_name,
      target: x.target_type && x.label ? { type: x.target_type, label: x.label } : null,
      text: recentText(x.actor_name, x.action, x.label),
      details: Object.fromEntries(Object.entries(x.metadata ?? {}).filter(([k]) => HISTORY_DETAIL_KEYS.has(k))),
    }));
  }

  private async gettingStarted(c: PoolClient): Promise<OverviewResponse['gettingStarted']> {
    const d = DEFAULT_THEME;
    const r = await c.query<Record<string, boolean>>(
      `SELECT (i.logo_key IS NOT NULL OR i.logo_dark_key IS NOT NULL) AS logo,
              (lower(i.primary_color) <> $1 OR lower(i.secondary_color) <> $2 OR lower(i.accent_color) <> $3
               OR lower(i.text_color) <> $4 OR lower(i.background_color) <> $5
               OR i.heading_font <> $6 OR i.body_font <> $7) AS theme,
              EXISTS (SELECT 1 FROM credential_types t WHERE t.institution_id = i.id) AS type,
              EXISTS (SELECT 1 FROM credential_holders h WHERE h.institution_id = i.id) AS holder,
              EXISTS (SELECT 1 FROM card_designs d WHERE d.institution_id = i.id AND d.status = 'PUBLISHED') AS design,
              EXISTS (SELECT 1 FROM credentials c WHERE c.institution_id = i.id AND c.status <> 'DRAFT') AS issued,
              (i.getting_started_dismissed_at IS NOT NULL) AS dismissed
         FROM institutions i WHERE i.id = app_institution_id()`,
      [d.primary_color, d.secondary_color, d.accent_color, d.text_color, d.background_color, d.heading_font, d.body_font],
    );
    const x = r.rows[0]!;
    return {
      logoUploaded: x.logo!,
      themeChanged: x.theme!,
      credentialType: x.type!,
      holder: x.holder!,
      publishedCardDesign: x.design!,
      credentialIssued: x.issued!,
      dismissed: x.dismissed!,
    };
  }
}

export function registerOverview(
  app: FastifyInstance,
  o: { svc: OverviewService; log: FastifyBaseLogger },
): void {
  const ia = { preHandler: app.requireRole('INSTITUTION_ADMIN') };
  app.get('/overview', ia, async (req, reply) => {
    void reply.header('Cache-Control', 'no-store');
    return o.svc.get(tenantScope(req));
  });
  app.post('/overview/getting-started/dismiss', ia, async (req, reply) => {
    void reply.header('Cache-Control', 'no-store');
    const s = tenantScope(req);
    await o.svc.dismissGettingStarted(s, req.ip);
    o.log.info({ event: 'overview.getting_started_dismissed', actorId: s.userId, institutionId: s.institutionId }, 'getting started hidden');
    return reply.status(200).send({ dismissed: true });
  });
}
