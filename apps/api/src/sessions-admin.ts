// "Sign out everywhere" (T-069). An institution admin ends all of their OWN sessions (password re-entry,
// rate limited, same pattern as signing-keys.ts); the platform admin ends all sessions of one institution
// admin, addressed by user id. Both write an audit entry in the same transaction (invariant 6).
//
// Platform scope: the sessions_platform RLS policy is FOR ALL and igaro_app holds DELETE on sessions, so a
// platform-scoped Db.withTenant transaction can delete a tenant user's sessions. No migration is needed.
// The audit entry goes on the target institution's chain (actor = platform user). Raw tokens are never
// read, logged or put in audit metadata: only the count and the target user id.
import type { FastifyBaseLogger, FastifyInstance, FastifyRequest } from 'fastify';
import type { AuthSession } from './auth.js';
import type { Db, PlatformSession, TenantSession } from './db.js';
import { isUuid } from './db.js';
import { appendAudit } from './audit.js';
import { verifyPassword } from './auth.js';
import { AppError, NotFoundError, RateLimitedError } from './errors.js';
import { PgRateLimiter } from './rate-limit.js';

export interface SignOutRateLimit {
  max: number;
  windowSeconds: number;
}
export const DEFAULT_SIGNOUT_RATE_LIMIT: SignOutRateLimit = { max: 10, windowSeconds: 3600 };

export interface SessionAdminOptions {
  rateLimit?: SignOutRateLimit;
  hashIp?: (ip: string | undefined) => string | undefined;
}

export class SessionAdminService {
  private readonly limiter: PgRateLimiter;

  constructor(
    private readonly db: Db,
    private readonly opts: SessionAdminOptions = {},
  ) {
    const rl = opts.rateLimit ?? DEFAULT_SIGNOUT_RATE_LIMIT;
    this.limiter = new PgRateLimiter({ db, family: 'signout', max: rl.max, windowSeconds: rl.windowSeconds, onError: 'closed' });
  }

  /** Delete every session of the caller (including the current one). Password re-entry required. */
  async signOutEverywhere(session: TenantSession, password: string, ip?: string): Promise<{ revoked: number }> {
    const wait = await this.limiter.consume(session.userId);
    if (wait > 0) throw new RateLimitedError(wait);
    const hash = await this.db.withTenant(session, async (c) => {
      const r = await c.query<{ password_hash: string | null }>(
        `SELECT password_hash FROM users WHERE id = $1 AND institution_id = app_institution_id() AND status = 'ACTIVE'`,
        [session.userId],
      );
      return r.rows[0]?.password_hash ?? null;
    });
    if (!(await verifyPassword(hash, password))) {
      throw new AppError(403, 'PASSWORD_INVALID', 'Password confirmation failed');
    }
    return this.db.withTenant(session, async (c) => {
      const del = await c.query(`DELETE FROM sessions WHERE user_id = $1 AND institution_id = app_institution_id()`, [
        session.userId,
      ]);
      const revoked = del.rowCount ?? 0;
      await appendAudit(c, {
        institutionId: session.institutionId,
        actorId: session.userId,
        action: 'sessions.revoked_all',
        targetType: 'user',
        targetId: session.userId,
        metadata: { count: revoked, targetUserId: session.userId },
        ip: this.opts.hashIp?.(ip) ?? null,
      });
      return { revoked };
    });
  }

  /** Platform admin ends all sessions of an institution admin. Unknown id, other role or no tenant: 404. */
  async revokeByPlatform(scope: PlatformSession, userId: string, ip?: string): Promise<{ revoked: number }> {
    if (!isUuid(userId)) throw new NotFoundError();
    return this.db.withTenant(scope, async (c) => {
      const u = await c.query<{ institution_id: string | null }>(
        `SELECT institution_id FROM users WHERE id = $1 AND role = 'INSTITUTION_ADMIN' AND institution_id IS NOT NULL`,
        [userId],
      );
      const institutionId = u.rows[0]?.institution_id;
      if (!institutionId) throw new NotFoundError();
      const del = await c.query(`DELETE FROM sessions WHERE user_id = $1`, [userId]);
      const revoked = del.rowCount ?? 0;
      await appendAudit(c, {
        institutionId,
        actorId: scope.userId,
        action: 'sessions.revoked_by_platform',
        targetType: 'user',
        targetId: userId,
        metadata: { count: revoked, targetUserId: userId },
        ip: this.opts.hashIp?.(ip) ?? null,
      });
      return { revoked };
    });
  }
}

const bodyOf = (req: FastifyRequest): Record<string, unknown> =>
  req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? (req.body as Record<string, unknown>) : {};

export function registerSessionAdmin(
  app: FastifyInstance,
  svc: SessionAdminService,
  log: FastifyBaseLogger,
  clearCookie: () => string,
): void {
  app.post('/auth/sessions/revoke-all', { preHandler: app.requireRole('INSTITUTION_ADMIN') }, async (req, reply) => {
    void reply.header('Cache-Control', 'no-store');
    const s: AuthSession | null = req.session;
    if (!s || s.kind !== 'tenant') throw new AppError(403, 'FORBIDDEN', 'Insufficient role');
    const p = bodyOf(req).password;
    if (typeof p !== 'string' || p.length === 0 || p.length > 1024) {
      throw new AppError(400, 'PASSWORD_REQUIRED', 'Password confirmation is required');
    }
    const out = await svc.signOutEverywhere(
      { kind: 'tenant', userId: s.userId, institutionId: s.institutionId },
      p,
      req.ip,
    );
    log.info({ event: 'sessions.revoked_all', actorId: s.userId, count: out.revoked }, 'user signed out everywhere');
    void reply.header('Set-Cookie', clearCookie());
    return out;
  });

  app.post('/users/:id/sessions/revoke', { preHandler: app.requireRole('PLATFORM_ADMIN') }, async (req, reply) => {
    void reply.header('Cache-Control', 'no-store');
    const s: AuthSession | null = req.session;
    if (!s || s.kind !== 'platform') throw new AppError(403, 'FORBIDDEN', 'Insufficient role');
    const { id } = req.params as { id: string };
    const out = await svc.revokeByPlatform({ kind: 'platform', userId: s.userId }, id, req.ip);
    log.info(
      { event: 'sessions.revoked_by_platform', actorId: s.userId, targetUserId: id, count: out.revoked },
      'sessions revoked by platform admin',
    );
    return out;
  });
}
