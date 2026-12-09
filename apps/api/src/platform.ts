// Platform dashboard reads (T-099, ADR 0067): GET /platform/stats and GET /platform/alerts. Platform Admin only.
// Both call narrow SECURITY DEFINER functions that return counts or a fixed short column list; there is no IP (raw or
// hashed), user agent, token, holder data or email anywhere in these responses, and nothing is written to logs.
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { AuthSession } from './auth.js';
import type { Db, PlatformSession } from './db.js';
import { AppError } from './errors.js';

export const DEFAULT_ALERTS = 10;
export const MAX_ALERTS = 100;

export interface PlatformStats {
  institutions: { total: number; active: number; suspended: number };
  credentials: {
    total: number;
    draft: number;
    active: number;
    expired: number;
    suspended: number;
    revoked: number;
    superseded: number;
  };
  verifications: { last7Days: number; last30Days: number };
  failedVerifications: { last30Days: number };
}

export interface PlatformAlert {
  time: string;
  institutionName: string;
  institutionSlug: string;
  credentialNumber: string | null;
  result: 'VERIFICATION_FAILED' | 'KEY_COMPROMISED';
}

export class PlatformService {
  constructor(private readonly db: Db) {}

  async stats(scope: PlatformSession): Promise<PlatformStats> {
    return this.db.withTenant(scope, async (c) => {
      const r = await c.query<{ s: PlatformStats }>(`SELECT platform_stats() AS s`);
      return r.rows[0]!.s;
    });
  }

  async alerts(scope: PlatformSession, limit: number): Promise<{ items: PlatformAlert[] }> {
    const rows = await this.db.withTenant(scope, async (c) => {
      const r = await c.query<{
        occurred_at: Date;
        institution_name: string;
        institution_slug: string;
        credential_number: string | null;
        result: PlatformAlert['result'];
      }>(`SELECT * FROM platform_alerts($1)`, [limit]);
      return r.rows;
    });
    return {
      items: rows.map((r) => ({
        time: r.occurred_at.toISOString(),
        institutionName: r.institution_name,
        institutionSlug: r.institution_slug,
        credentialNumber: r.credential_number,
        result: r.result,
      })),
    };
  }
}

const platformScope = (req: FastifyRequest): PlatformSession => {
  const s: AuthSession | null = req.session;
  if (!s || s.kind !== 'platform') throw new AppError(403, 'FORBIDDEN', 'Insufficient role');
  return { kind: 'platform', userId: s.userId };
};

export function registerPlatform(app: FastifyInstance, svc: PlatformService): void {
  const pa = { preHandler: app.requireRole('PLATFORM_ADMIN') };

  app.get('/platform/stats', pa, async (req, reply) => {
    void reply.header('Cache-Control', 'no-store');
    return svc.stats(platformScope(req));
  });

  app.get('/platform/alerts', pa, async (req, reply) => {
    void reply.header('Cache-Control', 'no-store');
    const q = req.query as Record<string, unknown>;
    if (Object.keys(q).some((k) => k !== 'limit')) throw new AppError(400, 'BAD_REQUEST', 'Invalid request');
    let limit = DEFAULT_ALERTS;
    if (q.limit !== undefined) {
      if (typeof q.limit !== 'string' || !/^\d{1,4}$/.test(q.limit)) {
        throw new AppError(400, 'BAD_REQUEST', 'Invalid request');
      }
      limit = Number(q.limit);
      if (limit < 1 || limit > MAX_ALERTS) throw new AppError(400, 'BAD_REQUEST', 'Invalid request');
    }
    return svc.alerts(platformScope(req), limit);
  });
}
