// Platform-admin institution management (T-015): list, create (with first signing key and first-admin
// invite) and suspend/unsuspend. Every query runs in platform scope through Db.withTenant; the scope
// comes from the authenticated session, never from the request.
//
// Key custody (invariant 8): the new Ed25519 private key exists unwrapped only inside
// generateSigningKey (packages/core) and is returned already AES-256-GCM-wrapped under the master key,
// bound to its kid. This module never unwraps and never holds a plaintext private key.
import { randomUUID } from 'node:crypto';
import type { FastifyBaseLogger, FastifyInstance, FastifyRequest } from 'fastify';
import type { PoolClient } from 'pg';
import { generateSigningKey } from '@igaro/core';
import { newOneTimeToken, normalizeEmail, type AccountService } from './account.js';
import { sha256Hex, type AuthSession } from './auth.js';
import { isUuid, type Db, type PlatformSession } from './db.js';
import { appendAudit } from './audit.js';
import { AppError, NotFoundError, RateLimitedError } from './errors.js';
import { PgRateLimiter } from './rate-limit.js';
import { lockExitShared } from './institution-guard.js';
import { enqueueRerenderAfterCommit } from './branding-common.js';
import type { CardRerenderQueue } from './notifications.js';

export const SLUG_RE = /^[a-z0-9](?:[a-z0-9-]{1,38}[a-z0-9])$/; // 3-40 chars, no leading/trailing hyphen
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const MAX_NAME = 200;
const MAX_RENAME = 120;
const MAX_EMAIL = 254;
const MAX_REASON = 500;
const MAX_KID_ATTEMPTS = 5;
export const DEFAULT_PAGE = 50;
export const MAX_PAGE = 200;

export type InstitutionStatus = 'ACTIVE' | 'SUSPENDED';
export type InviteState = 'ACCEPTED' | 'PENDING' | 'EXPIRED';
const STATUSES: readonly string[] = ['ACTIVE', 'SUSPENDED'];
const MAX_Q = 100;

/** Platform list row (T-099, ADR 0067): the base view plus counts and first-admin invite state. */
export interface InstitutionListItem extends InstitutionView {
  /** Credentials that are not DRAFT. */
  credentialCount: number;
  /** State of the first admin's invite; null when the institution has no admin and no invite at all. */
  firstAdminInvite: InviteState | null;
  /** Reason of the newest suspension (kept after reactivation), null if never suspended. */
  lastSuspensionReason: string | null;
}

export interface AdminView {
  /** User id once accepted; otherwise the id of the newest invite. */
  id: string;
  email: string;
  inviteState: InviteState;
  invitedAt: string | null;
  inviteExpiresAt: string | null;
  acceptedAt: string | null;
}

export interface InstitutionDetail extends InstitutionView {
  lastSuspensionReason: string | null;
  suspendedAt: string | null;
  reactivatedAt: string | null;
  /** Renames (T-113) from the audit log, newest first (capped at 50). */
  renames: { from: string; to: string; at: string }[];
  admins: AdminView[];
  keys: { kid: string; status: string; createdAt: string }[];
  counts: { credentials: number; holders: number; credentialTypes: number; admins: number };
}

interface AdminRow {
  admin_id: string;
  admin_email: string;
  invite_state: InviteState;
  invited_at: Date | null;
  invite_expires_at: Date | null;
  accepted_at: Date | null;
  is_first: boolean;
}

const toAdmin = (r: AdminRow): AdminView => ({
  id: r.admin_id,
  email: r.admin_email,
  inviteState: r.invite_state,
  invitedAt: r.invited_at?.toISOString() ?? null,
  inviteExpiresAt: r.invite_expires_at?.toISOString() ?? null,
  acceptedAt: r.accepted_at?.toISOString() ?? null,
});

export interface ResendRateLimit {
  /** Resends per target admin per window. */
  perTarget: number;
  /** Resends per acting platform admin per window. */
  perActor: number;
  windowSeconds: number;
}
export const DEFAULT_RESEND_RATE_LIMIT: ResendRateLimit = { perTarget: 5, perActor: 30, windowSeconds: 3600 };

export interface InstitutionView {
  id: string;
  name: string;
  slug: string;
  status: InstitutionStatus;
  createdAt: string;
  updatedAt: string;
  /** kid of the ACTIVE signing key (public identifier). Key material is never returned. */
  activeKid: string | null;
}

interface InstitutionRow {
  id: string;
  name: string;
  slug: string;
  status: InstitutionStatus;
  created_at: Date;
  updated_at: Date;
  active_kid: string | null;
  created_cursor?: string;
}

const toView = (r: InstitutionRow): InstitutionView => ({
  id: r.id,
  name: r.name,
  slug: r.slug,
  status: r.status,
  createdAt: r.created_at.toISOString(),
  updatedAt: r.updated_at.toISOString(),
  activeKid: r.active_kid,
});

const badRequest = (message = 'Invalid request') => new AppError(400, 'BAD_REQUEST', message);

const SELECT_VIEW = `
  SELECT i.id, i.name, i.slug, i.status, i.created_at, i.updated_at,
         i.created_at::text AS created_cursor,
         (SELECT k.kid FROM institution_keys k
           WHERE k.institution_id = i.id AND k.status = 'ACTIVE') AS active_kid
    FROM institutions i`;

const constraintOf = (e: unknown): string | undefined =>
  (e as { code?: string; constraint?: string }).code === '23505'
    ? (e as { constraint?: string }).constraint
    : undefined;

export interface InstitutionServiceOptions {
  /** 32-byte master key (key-encryption key). Without it creation is refused with 503. */
  masterKey: Buffer | undefined;
  log?: FastifyBaseLogger;
  /** Keyed IP hash for audit entries (ADR 0003). Without it entries store no IP. */
  hashIp?: (ip: string | undefined) => string | undefined;
  resendRateLimit?: ResendRateLimit;
}

interface ListRow extends InstitutionRow {
  credential_count: string;
  first_admin_invite: InviteState | null;
  last_suspension_reason: string | null;
}

export class InstitutionService {
  private readonly resendTarget: PgRateLimiter;
  private readonly resendActor: PgRateLimiter;

  constructor(
    private readonly db: Db,
    private readonly account: AccountService,
    private readonly opts: InstitutionServiceOptions,
  ) {
    const rl = opts.resendRateLimit ?? DEFAULT_RESEND_RATE_LIMIT;
    this.resendTarget = new PgRateLimiter({ db, family: 'invite-resend-target', max: rl.perTarget, windowSeconds: rl.windowSeconds, onError: 'closed' });
    this.resendActor = new PgRateLimiter({ db, family: 'invite-resend-actor', max: rl.perActor, windowSeconds: rl.windowSeconds, onError: 'closed' });
  }

  async list(
    scope: PlatformSession,
    page: { cursor?: string; limit?: number; q?: string; status?: InstitutionStatus },
  ): Promise<{ items: InstitutionListItem[]; nextCursor: string | null }> {
    const limit = page.limit ?? DEFAULT_PAGE;
    let after: [string, string] | undefined;
    if (page.cursor !== undefined) {
      try {
        const v: unknown = JSON.parse(Buffer.from(page.cursor, 'base64url').toString('utf8'));
        if (
          Array.isArray(v) &&
          v.length === 2 &&
          typeof v[0] === 'string' &&
          !Number.isNaN(Date.parse(v[0])) &&
          isUuid(v[1])
        ) {
          after = [v[0], v[1]];
        }
      } catch {
        // falls through to the error below
      }
      if (!after) throw badRequest('Invalid cursor');
    }
    const rows = await this.db.withTenant(scope, async (c) => {
      // Keyset on (created_at, id). The cursor carries created_at as Postgres text so microseconds
      // survive (a JS Date would truncate them and skip or repeat rows).
      // Cross-tenant aggregates come from a narrow SECURITY DEFINER function (ADR 0067).
      const r = await c.query<ListRow>(`SELECT * FROM platform_institutions($1, $2, $3, $4, $5)`, [
        page.q ?? null,
        page.status ?? null,
        after?.[0] ?? null,
        after?.[1] ?? null,
        limit + 1,
      ]);
      return r.rows;
    });
    const more = rows.length > limit;
    const items = rows.slice(0, limit);
    const last = items[items.length - 1];
    const nextCursor =
      more && last
        ? Buffer.from(JSON.stringify([last.created_cursor, last.id])).toString('base64url')
        : null;
    return {
      items: items.map((r) => ({
        ...toView(r),
        credentialCount: Number(r.credential_count),
        firstAdminInvite: r.first_admin_invite,
        lastSuspensionReason: r.last_suspension_reason,
      })),
      nextCursor,
    };
  }

  /** Read-only detail of one institution. Unknown or malformed id: 404. */
  async detail(scope: PlatformSession, id: string): Promise<InstitutionDetail> {
    if (!isUuid(id)) throw new NotFoundError();
    return this.db.withTenant(scope, async (c) => {
      const row = (await c.query<InstitutionRow>(`${SELECT_VIEW} WHERE i.id = $1`, [id])).rows[0];
      if (!row) throw new NotFoundError();
      const admins = (
        await c.query<AdminRow>(`SELECT * FROM platform_institution_admins($1)`, [id])
      ).rows;
      const keys = (
        await c.query<{ kid: string; status: string; created_at: Date }>(
          `SELECT kid, status::text, created_at FROM institution_keys
            WHERE institution_id = $1 ORDER BY created_at, kid`,
          [id],
        )
      ).rows;
      const counts = (
        await c.query<{ credentials: string; holders: string; types: string }>(
          `SELECT (SELECT count(*) FROM credentials WHERE institution_id = $1 AND status <> 'DRAFT') AS credentials,
                  (SELECT count(*) FROM credential_holders WHERE institution_id = $1) AS holders,
                  (SELECT count(*) FROM credential_types WHERE institution_id = $1) AS types`,
          [id],
        )
      ).rows[0]!;
      const hist = async (action: string) =>
        (
          await c.query<{ created_at: Date; reason: string | null }>(
            `SELECT created_at, metadata ->> 'reason' AS reason FROM audit_logs
              WHERE institution_id = $1 AND action = $2 ORDER BY seq DESC LIMIT 1`,
            [id, action],
          )
        ).rows[0];
      const suspended = await hist('institution.suspended');
      const reinstated = await hist('institution.reinstated');
      const renames = (
        await c.query<{ created_at: Date; from_name: string | null; to_name: string | null }>(
          `SELECT created_at, metadata ->> 'from' AS from_name, metadata ->> 'to' AS to_name FROM audit_logs
            WHERE institution_id = $1 AND action = 'institution.renamed' ORDER BY seq DESC LIMIT 50`,
          [id],
        )
      ).rows;
      return {
        ...toView(row),
        lastSuspensionReason: suspended?.reason ?? null,
        suspendedAt: suspended?.created_at.toISOString() ?? null,
        reactivatedAt: reinstated?.created_at.toISOString() ?? null,
        renames: renames.map((r) => ({ from: r.from_name ?? '', to: r.to_name ?? '', at: r.created_at.toISOString() })),
        admins: admins.map(toAdmin),
        keys: keys.map((k) => ({ kid: k.kid, status: k.status, createdAt: k.created_at.toISOString() })),
        counts: {
          credentials: Number(counts.credentials),
          holders: Number(counts.holders),
          credentialTypes: Number(counts.types),
          admins: admins.length,
        },
      };
    });
  }

  /**
   * Send a fresh invite to an admin whose invite is PENDING or EXPIRED. Earlier still-valid links for the address are
   * cancelled (expired now) and a new hashed token is stored in the same transaction; the mail is queued after commit.
   * 409 if already accepted. `adminId` is the id reported by detail(): the newest invite's id for an admin who has not
   * accepted yet.
   */
  async resendInvite(
    scope: PlatformSession,
    institutionId: string,
    adminId: string,
    ip?: string,
  ): Promise<{ admin: AdminView; inviteQueued: boolean }> {
    if (!isUuid(institutionId) || !isUuid(adminId)) throw new NotFoundError();
    const actorWait = await this.resendActor.consume(sha256Hex(scope.userId));
    if (actorWait > 0) throw new RateLimitedError(actorWait);
    // The target limiter is keyed on institution + address, not on the admin id: the id of a pending admin changes
    // with every resend (it is the newest invite's id), so an id key could be dodged. Read-only lookup first.
    const email = await this.db.withTenant(scope, async (c) => {
      const rows = (await c.query<AdminRow>(`SELECT * FROM platform_institution_admins($1)`, [institutionId])).rows;
      return rows.find((a) => a.admin_id === adminId)?.admin_email;
    });
    if (!email) throw new NotFoundError();
    const targetWait = await this.resendTarget.consume(sha256Hex(`${institutionId}:${email}`));
    if (targetWait > 0) throw new RateLimitedError(targetWait);
    const token = newOneTimeToken();
    const out = await this.db.withTenant(scope, async (c) => {
      const inst = await c.query(`SELECT 1 FROM institutions WHERE id = $1 FOR UPDATE`, [institutionId]);
      if (!inst.rowCount) throw new NotFoundError();
      const admins = (
        await c.query<AdminRow>(`SELECT * FROM platform_institution_admins($1)`, [institutionId])
      ).rows;
      const target = admins.find((a) => a.admin_id === adminId);
      if (!target) throw new NotFoundError();
      if (target.invite_state === 'ACCEPTED') {
        throw new AppError(409, 'INVITE_ALREADY_ACCEPTED', 'This administrator has already accepted the invite');
      }
      await c.query(
        `UPDATE invites SET expires_at = now()
          WHERE institution_id = $1 AND email = $2 AND used_at IS NULL AND expires_at > now()`,
        [institutionId, target.admin_email],
      );
      const expiresAt = await this.account.insertInvite(c, institutionId, target.admin_email, token);
      const fresh = (
        await c.query<AdminRow>(`SELECT * FROM platform_institution_admins($1)`, [institutionId])
      ).rows.find((a) => a.admin_email === target.admin_email)!;
      await appendAudit(c, {
        institutionId,
        actorId: scope.userId,
        action: 'institution.admin_invite_resent',
        targetType: 'invite',
        targetId: fresh.admin_id,
        metadata: { previousState: target.invite_state },
        ip: this.opts.hashIp?.(ip),
      });
      return { admin: toAdmin(fresh), email: target.admin_email, expiresAt };
    });
    let inviteQueued = true;
    try {
      await this.account.sendInvite({ email: out.email, token, expiresAt: out.expiresAt, institutionId });
    } catch (err) {
      inviteQueued = false;
      this.opts.log?.error({ err, institutionId }, 'invite resend enqueue failed');
    }
    return { admin: out.admin, inviteQueued };
  }

  /**
   * Create the institution, its ACTIVE signing key and the first-admin invite in ONE transaction,
   * then enqueue the invite mail after commit.
   */
  async create(
    scope: PlatformSession,
    input: { name: string; slug: string; adminEmail: string },
    ip?: string,
  ): Promise<{ institution: InstitutionView; inviteQueued: boolean }> {
    const masterKey = this.opts.masterKey;
    if (!masterKey) {
      throw new AppError(503, 'KEY_CUSTODY_UNAVAILABLE', 'Signing keys cannot be created right now');
    }
    const email = normalizeEmail(input.adminEmail);
    const id = randomUUID();
    const token = newOneTimeToken();

    let result: { institution: InstitutionView; expiresAt: Date };
    try {
      result = await this.db.withTenant(scope, async (c) => {
        const taken = await c.query(`SELECT 1 FROM users WHERE email = $1`, [email]);
        if (taken.rowCount) throw new AppError(409, 'EMAIL_IN_USE', 'That email already has an account');

        await c.query(
          `INSERT INTO institutions (id, name, slug, status, updated_at)
           VALUES ($1, $2, $3, 'ACTIVE', now())`,
          [id, input.name, input.slug],
        );
        await this.insertActiveKey(c, id, masterKey);
        const expiresAt = await this.account.insertInvite(c, id, email, token);
        await appendAudit(c, {
          institutionId: id,
          actorId: scope.userId,
          action: 'institution.created',
          targetType: 'institution',
          targetId: id,
          metadata: { slug: input.slug },
          ip: this.opts.hashIp?.(ip),
        });
        const row = (await c.query<InstitutionRow>(`${SELECT_VIEW} WHERE i.id = $1`, [id])).rows[0]!;
        return { institution: toView(row), expiresAt };
      });
    } catch (e) {
      if (constraintOf(e) === 'institutions_slug_key') {
        throw new AppError(409, 'SLUG_TAKEN', 'That slug is already in use');
      }
      throw e;
    }

    // After commit. A queue failure must not undo the institution; report it instead.
    let inviteQueued = true;
    try {
      await this.account.sendInvite({
        email,
        token,
        expiresAt: result.expiresAt,
        institutionId: id,
      });
    } catch (err) {
      inviteQueued = false;
      this.opts.log?.error({ err, institutionId: id }, 'first-admin invite enqueue failed');
    }
    return { institution: result.institution, inviteQueued };
  }

  /** Generate and store the ACTIVE key, retrying (under a savepoint) if the random kid collides. */
  private async insertActiveKey(c: PoolClient, institutionId: string, masterKey: Buffer): Promise<string> {
    for (let attempt = 1; attempt <= MAX_KID_ATTEMPTS; attempt++) {
      const key = generateSigningKey(masterKey);
      await c.query('SAVEPOINT key_insert');
      try {
        await c.query(
          `INSERT INTO institution_keys
             (id, institution_id, kid, algorithm, public_key, encrypted_private_key, status)
           VALUES (gen_random_uuid(), $1, $2, 'Ed25519', $3, $4, 'ACTIVE')`,
          [institutionId, key.kid, key.publicKey, key.encryptedPrivateKey],
        );
        await c.query('RELEASE SAVEPOINT key_insert');
        return key.kid;
      } catch (e) {
        if (constraintOf(e) !== 'institution_keys_kid_key' || attempt === MAX_KID_ATTEMPTS) throw e;
        await c.query('ROLLBACK TO SAVEPOINT key_insert');
      }
    }
    throw new Error('unreachable');
  }

  /**
   * Suspend or reinstate an institution. Idempotent: setting the current status changes nothing.
   * Returns the previous status so the caller can record the change.
   */
  async setStatus(
    scope: PlatformSession,
    id: string,
    status: InstitutionStatus,
    reason?: string,
    ip?: string,
  ): Promise<{ institution: InstitutionView; previous: InstitutionStatus }> {
    if (!isUuid(id)) throw new NotFoundError();
    return this.db.withTenant(scope, async (c) => {
      // T-139/T-140 (ADR 0088 decision 2): the FINAL status list contains the institution status. Shared exit lock for THIS
      // institution (a platform session has none of its own) FIRST, held to commit, BEFORE the row lock: the worker's FINAL insert
      // holds the exit lock exclusive and its FK check needs FOR KEY SHARE on this row, which FOR UPDATE would block (deadlock).
      // Not refused after exit (behaviour unchanged).
      await lockExitShared(c, id);
      const cur = await c.query<{ status: InstitutionStatus }>(
        `SELECT status FROM institutions WHERE id = $1 FOR UPDATE`,
        [id],
      );
      const previous = cur.rows[0]?.status;
      if (!previous) throw new NotFoundError();
      if (previous !== status) {
        await c.query(`UPDATE institutions SET status = $2, updated_at = now() WHERE id = $1`, [
          id,
          status,
        ]);
        await appendAudit(c, {
          institutionId: id,
          actorId: scope.userId,
          action: status === 'SUSPENDED' ? 'institution.suspended' : 'institution.reinstated',
          targetType: 'institution',
          targetId: id,
          metadata: { from: previous, to: status, ...(reason ? { reason } : {}) },
          ip: this.opts.hashIp?.(ip),
        });
      }
      const row = (await c.query<InstitutionRow>(`${SELECT_VIEW} WHERE i.id = $1`, [id])).rows[0]!;
      return { institution: toView(row), previous };
    });
  }

  /**
   * Rename an institution (T-113). One transaction: lock the row, update the name (the slug never changes) and append
   * `institution.renamed` (old and new name) to that institution's chain. Same name = no change, no audit entry.
   * The name is not in any signed payload, so no signature is affected.
   */
  async rename(
    scope: PlatformSession,
    id: string,
    name: string,
    ip?: string,
  ): Promise<{ institution: InstitutionView; previousName: string; changed: boolean }> {
    if (!isUuid(id)) throw new NotFoundError();
    return this.db.withTenant(scope, async (c) => {
      await lockExitShared(c, id); // T-139/T-140 (ADR 0088): the name is in the FINAL list; exit lock BEFORE the row lock, see setStatus
      const cur = await c.query<{ name: string }>(`SELECT name FROM institutions WHERE id = $1 FOR UPDATE`, [id]);
      const previousName = cur.rows[0]?.name;
      if (previousName === undefined) throw new NotFoundError();
      const changed = previousName !== name;
      if (changed) {
        await c.query(`UPDATE institutions SET name = $2, updated_at = now() WHERE id = $1`, [id, name]);
        await appendAudit(c, {
          institutionId: id,
          actorId: scope.userId,
          action: 'institution.renamed',
          targetType: 'institution',
          targetId: id,
          metadata: { from: previousName, to: name },
          ip: this.opts.hashIp?.(ip),
        });
      }
      const row = (await c.query<InstitutionRow>(`${SELECT_VIEW} WHERE i.id = $1`, [id])).rows[0]!;
      return { institution: toView(row), previousName, changed };
    });
  }
}

// --- HTTP -------------------------------------------------------------------------------------------

const bodyOf = (req: FastifyRequest): Record<string, unknown> => {
  const b = req.body;
  return b && typeof b === 'object' && !Array.isArray(b) ? (b as Record<string, unknown>) : {};
};

const text = (v: unknown, max: number): string => {
  if (typeof v !== 'string') throw badRequest();
  const t = v.trim();
  if (t.length === 0 || t.length > max) throw badRequest();
  // NUL / control characters and lone surrogates cannot be stored as JSONB (audit metadata).
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(t) || /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/.test(t)) {
    throw badRequest();
  }
  return t;
};

const platformScope = (req: FastifyRequest): PlatformSession => {
  const s: AuthSession | null = req.session;
  if (!s || s.kind !== 'platform') throw new AppError(403, 'FORBIDDEN', 'Insufficient role');
  return { kind: 'platform', userId: s.userId };
};

export function registerInstitutions(
  app: FastifyInstance,
  svc: InstitutionService,
  log: FastifyBaseLogger,
  rerender?: CardRerenderQueue,
): void {
  const pa = { preHandler: app.requireRole('PLATFORM_ADMIN') };

  app.get('/institutions', pa, async (req, reply) => {
    void reply.header('Cache-Control', 'no-store');
    const q = req.query as Record<string, unknown>;
    let limit: number | undefined;
    if (q.limit !== undefined) {
      if (typeof q.limit !== 'string' || !/^\d{1,4}$/.test(q.limit)) throw badRequest();
      limit = Number(q.limit);
      if (limit < 1 || limit > MAX_PAGE) throw badRequest();
    }
    if (q.cursor !== undefined && (typeof q.cursor !== 'string' || q.cursor.length > 200)) {
      throw badRequest('Invalid cursor');
    }
    let search: string | undefined;
    if (q.q !== undefined) {
      if (typeof q.q !== 'string' || q.q.length > MAX_Q) throw badRequest();
      // eslint-disable-next-line no-control-regex
      if (/[\u0000-\u001f\u007f]/.test(q.q)) throw badRequest();
      search = q.q.trim() || undefined;
    }
    let status: InstitutionStatus | undefined;
    if (q.status !== undefined) {
      if (typeof q.status !== 'string' || !STATUSES.includes(q.status)) throw badRequest();
      status = q.status as InstitutionStatus;
    }
    return svc.list(platformScope(req), { cursor: q.cursor as string | undefined, limit, q: search, status });
  });

  app.get('/institutions/:id', pa, async (req, reply) => {
    void reply.header('Cache-Control', 'no-store');
    const { id } = req.params as { id: string };
    return svc.detail(platformScope(req), id);
  });

  app.post('/institutions/:id/admins/:userId/resend-invite', pa, async (req, reply) => {
    void reply.header('Cache-Control', 'no-store');
    const { id, userId } = req.params as { id: string; userId: string };
    const scope = platformScope(req);
    const out = await svc.resendInvite(scope, id, userId, req.ip);
    // Ids only: no address, no token.
    log.info(
      { event: 'institution.admin_invite_resent', actorId: scope.userId, institutionId: id },
      'admin invite resent',
    );
    return out;
  });

  app.post('/institutions', pa, async (req, reply) => {
    void reply.header('Cache-Control', 'no-store');
    const b = bodyOf(req);
    const name = text(b.name, MAX_NAME);
    const slug = text(b.slug, 40);
    if (!SLUG_RE.test(slug)) {
      throw new AppError(400, 'INVALID_SLUG', 'Slug must be 3-40 lowercase letters, digits or hyphens');
    }
    const adminEmail = text(b.adminEmail, MAX_EMAIL);
    if (!EMAIL_RE.test(adminEmail)) throw new AppError(400, 'INVALID_EMAIL', 'Invalid email address');

    const scope = platformScope(req);
    const out = await svc.create(scope, { name, slug, adminEmail }, req.ip);
    log.info(
      { event: 'institution.created', actorId: scope.userId, institutionId: out.institution.id },
      'institution created',
    );
    return reply.status(201).send(out);
  });

  app.patch('/institutions/:id', pa, async (req, reply) => {
    void reply.header('Cache-Control', 'no-store');
    const { id } = req.params as { id: string };
    const b = bodyOf(req);
    // Only `name` is editable here; the slug never changes.
    if (Object.keys(b).some((k) => k !== 'name')) throw badRequest('Only name can be changed');
    const name = text(b.name, MAX_RENAME);
    const scope = platformScope(req);
    const out = await svc.rename(scope, id, name, req.ip);
    if (out.changed) {
      // Cards show the institution name: redraw every ACTIVE credential's card, after commit (ADR 0052 queue).
      await enqueueRerenderAfterCommit(rerender, log, { institutionId: id, kind: null, credentialTypeId: null });
      // Ids only: the names live in the hash-chained audit log.
      log.info({ event: 'institution.renamed', actorId: scope.userId, institutionId: id }, 'institution renamed');
    }
    return out.institution;
  });

  app.patch('/institutions/:id/status', pa, async (req, reply) => {
    void reply.header('Cache-Control', 'no-store');
    const { id } = req.params as { id: string };
    const b = bodyOf(req);
    if (b.status !== 'ACTIVE' && b.status !== 'SUSPENDED') throw badRequest();
    let reason: string | undefined;
    if (b.status === 'SUSPENDED') {
      if (b.reason === undefined) throw new AppError(400, 'REASON_REQUIRED', 'A reason is required');
      reason = text(b.reason, MAX_REASON);
    } else if (b.reason !== undefined && b.reason !== null) {
      reason = text(b.reason, MAX_REASON);
    }
    const scope = platformScope(req);
    const out = await svc.setStatus(scope, id, b.status, reason, req.ip);
    if (out.previous !== b.status) {
      // The reason lives in the hash-chained audit log (same transaction), not in the log line.
      log.info(
        {
          event: 'institution.status_changed',
          actorId: scope.userId,
          institutionId: id,
          from: out.previous,
          to: b.status,
        },
        'institution status changed',
      );
    }
    return out.institution;
  });
}
