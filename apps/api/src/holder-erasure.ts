// Holder erasure (T-108, ADR 0069): POST /holders/:id/erase. Institution Admin only, own institution only (the
// institution id comes from the session; a foreign, unknown or malformed holder id is the same 404).
//
// One transaction holding the holder row FOR UPDATE: revoke every ACTIVE credential through the normal lifecycle code
// (generated reason, never free text), replace every credential's payload with its unsigned tombstone (built by
// @igaro/core, written through the SECURITY DEFINER function igaro_erase_credential_payload, ADR 0069 amendment T-104),
// clear the holder row, scrub the holder's import rows, and append the audit entries. Nothing is signed, so it works
// without a signing key. After commit the `erasure.cleanup` job (ids only) is queued; a refused queue is reported as
// `storageCleanupQueued: false` and the worker's daily sweep covers it.
//
// Never logged, audited or returned: the password, confirmName, the holder's name, email, external id, the salt, any token.
import { randomUUID } from 'node:crypto';
import type { FastifyBaseLogger, FastifyInstance, FastifyRequest } from 'fastify';
import type { PoolClient } from 'pg';
import { buildCredentialTombstone, tombstoneSha256, type CredentialPayloadV1, type CredentialStatus } from '@igaro/core';
import { appendAudit } from './audit.js';
import type { AuthSession } from './auth.js';
import { verifyPassword } from './auth.js';
import { applyStatusChange } from './credential-lifecycle.js';
import { finalSnapshotOf, lockExitShared } from './institution-guard.js';
import { isUuid, type Db, type TenantSession } from './db.js';
import { AppError, NotFoundError, RateLimitedError, holderErased } from './errors.js';
import type { ErasureCleanupQueue } from './notifications.js';
import { PgRateLimiter } from './rate-limit.js';

export const ERASURE_REASON_CODES = ['HOLDER_REQUEST', 'RETENTION_PERIOD_ENDED', 'OTHER_LEGAL_GROUND'] as const;
export type ErasureReasonCode = (typeof ERASURE_REASON_CODES)[number];

export interface ErasureLimits {
  /** Per acting admin (every attempt that reaches the password check counts, wrong passwords included). */
  perAdmin: { max: number; windowSeconds: number };
  /** Per institution (every attempt that passed the password check counts). */
  perInstitution: { max: number; windowSeconds: number };
}
export const DEFAULT_ERASURE_LIMITS: ErasureLimits = {
  perAdmin: { max: 10, windowSeconds: 3600 },
  perInstitution: { max: 50, windowSeconds: 86_400 },
};

export interface ErasureBody {
  password: string;
  confirmName: string;
  reasonCode: ErasureReasonCode;
}

export interface ErasureResult {
  id: string;
  erasedAt: string;
  credentials: { revoked: number; erased: number };
  storageCleanupQueued: boolean;
}

const bad = (code: string, message: string) => new AppError(400, code, message);
const MAX_PASSWORD = 1024;
const MAX_CONFIRM = 1000;

/** Exactly {password, confirmName, reasonCode}. Nothing from the body is echoed back. */
export function parseErasureBody(body: unknown): ErasureBody {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw bad('BAD_REQUEST', 'Invalid request');
  const b = body as Record<string, unknown>;
  if (Object.keys(b).some((k) => k !== 'password' && k !== 'confirmName' && k !== 'reasonCode')) {
    throw bad('UNKNOWN_PROPERTY', 'Unknown property');
  }
  if (typeof b.password !== 'string' || b.password.length === 0 || b.password.length > MAX_PASSWORD) {
    throw bad('PASSWORD_REQUIRED', 'Password confirmation is required');
  }
  if (typeof b.reasonCode !== 'string' || !(ERASURE_REASON_CODES as readonly string[]).includes(b.reasonCode)) {
    throw bad('INVALID_REASON_CODE', 'reasonCode must be one of the allowed codes');
  }
  if (typeof b.confirmName !== 'string' || b.confirmName.length > MAX_CONFIRM) {
    throw bad('CONFIRMATION_MISMATCH', 'The typed name does not match the holder');
  }
  return { password: b.password, confirmName: b.confirmName, reasonCode: b.reasonCode as ErasureReasonCode };
}

/** Trim, collapse inner whitespace, NFC, lower-case (ADR 0069 D5). */
export const normaliseConfirmName = (s: string): string => s.normalize('NFC').trim().replace(/\s+/g, ' ').toLowerCase();

const lc = (s: string): string => s.normalize('NFC').trim().toLowerCase();

/**
 * Import rows that carry the holder's data (ADR 0069 D7, review H1). A row is matched by its credential, by the external
 * id in `data` (rows that reached the worker), or by a cell of `original` (the raw spreadsheet cells; rows refused at
 * upload have `data = {}` and only `original`) equal to the holder's external id, email or name (trimmed, NFC,
 * case-insensitive). Name cells can also match another person of the same name: over-scrubbing an import record is the
 * safe side. A still-pending row must not be issued from scrubbed data, so it becomes an ERROR row; finished rows keep
 * their status. `problems.csv` skips rows whose data is exactly `{"erased":true}`.
 */
async function scrubImportRows(
  c: PoolClient,
  holderId: string,
  h: { full_name: string | null; external_id: string | null; email: string | null },
  credentialIds?: string[],
): Promise<void> {
  const needles = [h.external_id, h.email, h.full_name].filter((x): x is string => x !== null && x.trim() !== '').map(lc);
  await c.query(
    `UPDATE import_rows
        SET data = '{"erased":true}'::jsonb, original = NULL, error = 'Holder data erased',
            status = CASE WHEN status = 'PENDING' THEN 'ERROR' ELSE status END
      WHERE institution_id = app_institution_id()
        AND (credential_id = ANY($1::uuid[])
             OR credential_id IN (SELECT id FROM credentials WHERE holder_id = $2 AND institution_id = app_institution_id())
             OR ($3::text IS NOT NULL AND data ->> 'externalId' = $3::text)
             OR (jsonb_typeof(original) = 'array' AND EXISTS (
                   SELECT 1 FROM jsonb_array_elements_text(original) AS cell
                    WHERE lower(btrim(cell)) = ANY($4::text[]))))`,
    [credentialIds ?? [], holderId, h.external_id, needles],
  );
}

interface CredRow {
  id: string;
  credential_number: string;
  status: CredentialStatus;
  payload: unknown;
  data_hash: string;
  erased_at: Date | null;
}

export interface HolderErasureOptions {
  /** Where `erasure.cleanup` goes after commit. Undefined = not queued (reported, the daily sweep covers it). */
  queue?: ErasureCleanupQueue | undefined;
  log: FastifyBaseLogger;
  hashIp?: (ip: string | undefined) => string | undefined;
  limits?: Partial<ErasureLimits>;
}

export class HolderErasureService {
  private readonly adminLimiter: PgRateLimiter;
  private readonly institutionLimiter: PgRateLimiter;

  constructor(
    private readonly db: Db,
    private readonly o: HolderErasureOptions,
  ) {
    const l = { ...DEFAULT_ERASURE_LIMITS, ...(o.limits ?? {}) };
    // Fail closed: an unreachable counter store refuses with 503 RATE_LIMIT_UNAVAILABLE, before anything changes.
    this.adminLimiter = new PgRateLimiter({ db, family: 'erase-admin', max: l.perAdmin.max, windowSeconds: l.perAdmin.windowSeconds, onError: 'closed' });
    this.institutionLimiter = new PgRateLimiter({ db, family: 'erase-institution', max: l.perInstitution.max, windowSeconds: l.perInstitution.windowSeconds, onError: 'closed' });
  }

  private async checkPassword(session: TenantSession, password: string): Promise<void> {
    const hash = await this.db.withTenant(session, async (c) => {
      const r = await c.query<{ password_hash: string | null }>(
        `SELECT password_hash FROM users WHERE id = $1 AND institution_id = app_institution_id() AND status = 'ACTIVE'`,
        [session.userId],
      );
      return r.rows[0]?.password_hash ?? null;
    });
    if (!(await verifyPassword(hash, password))) throw new AppError(403, 'PASSWORD_INVALID', 'Password confirmation failed');
  }

  async erase(session: TenantSession, holderId: string, body: ErasureBody, ip?: string): Promise<ErasureResult> {
    if (!isUuid(holderId)) throw new NotFoundError();
    const wait = await this.adminLimiter.consume(session.userId);
    if (wait > 0) throw new RateLimitedError(wait);
    await this.checkPassword(session, body.password);

    const ipHash = this.o.hashIp?.(ip) ?? null;
    const reason = `Holder data erased (${body.reasonCode})`;
    const out = await this.db.withTenant(session, (c) => this.eraseInTransaction(c, session, holderId, body, reason, ipHash));

    // After commit. A queue that refuses is not an error: the daily sweep removes the objects (ADR 0069 D8).
    let queued = false;
    if (this.o.queue) {
      try {
        await this.o.queue.enqueue({ institutionId: session.institutionId, holderId, credentialIds: out.credentialIds });
        queued = true;
      } catch (err) {
        this.o.log.error(
          { event: 'erasure.enqueue_failed', institutionId: session.institutionId, holderId, errorClass: err instanceof Error ? err.name : 'UnknownError' },
          'erasure cleanup job could not be queued',
        );
      }
    }
    this.o.log.info(
      { event: 'holder.erased', actorId: session.userId, institutionId: session.institutionId, holderId, credentialCount: out.credentialIds.length, revokedCount: out.revoked },
      'holder erased',
    );
    return {
      id: holderId,
      erasedAt: out.erasedAt.toISOString(),
      credentials: { revoked: out.revoked, erased: out.credentialIds.length },
      storageCleanupQueued: queued,
    };
  }

  private async eraseInTransaction(
    c: PoolClient,
    session: TenantSession,
    holderId: string,
    body: ErasureBody,
    reason: string,
    ipHash: string | null,
  ): Promise<{ erasedAt: Date; revoked: number; credentialIds: string[] }> {
    const ctx = { institutionId: session.institutionId, actorId: session.userId, ipHash };
    // T-141 (ADR 0088 decision 2, ADR 0089 D4): the shared exit lock comes FIRST, before any row lock and before the import-row
    // scrub (the tombstone changes the FINAL list's `erased` flag, T-137). Held to commit, so a FINAL insert either committed
    // before this point (the next statement sees it) or waits for this transaction and re-checks the list afterwards.
    await lockExitShared(c);
    // A NEW statement after the lock (READ COMMITTED): it sees a FINAL row that committed while we waited for the lock.
    const afterExit = (await finalSnapshotOf(c)) !== null;
    const credSql = `SELECT id, credential_number, status::text AS status, payload, data_hash, erased_at
                       FROM credentials WHERE holder_id = $1 AND institution_id = app_institution_id()
                      ORDER BY created_at, id FOR UPDATE`;
    // Pre-checks on an unlocked read: 404, already erased, typed name. Only then the institution limit is counted (L2:
    // a refused request does not use the allowance), and the import rows are scrubbed BEFORE any credential or holder
    // lock (L1): the import worker locks batch -> row -> holder, so scrubbing rows after the holder lock could deadlock.
    const pre = (
      await c.query<{ full_name: string | null; external_id: string | null; email: string | null; erased_at: Date | null }>(
        `SELECT full_name, external_id, email, erased_at FROM credential_holders WHERE id = $1 AND institution_id = app_institution_id()`,
        [holderId],
      )
    ).rows[0];
    if (!pre) throw new NotFoundError();
    if (pre.erased_at !== null || pre.full_name === null) throw holderErased();
    if (normaliseConfirmName(body.confirmName) !== normaliseConfirmName(pre.full_name)) {
      throw bad('CONFIRMATION_MISMATCH', 'The typed name does not match the holder');
    }
    const instWait = await this.institutionLimiter.consume(session.institutionId);
    if (instWait > 0) throw new RateLimitedError(instWait);
    await scrubImportRows(c, holderId, pre);

    // Lock order credential -> holder, the same as reissue (credential, then holder FOR SHARE), so the two cannot deadlock.
    await c.query<CredRow>(credSql, [holderId]);
    const holder = (
      await c.query<{ full_name: string | null; external_id: string | null; email: string | null; erased_at: Date | null }>(
        `SELECT full_name, external_id, email, erased_at FROM credential_holders
          WHERE id = $1 AND institution_id = app_institution_id() FOR UPDATE`,
        [holderId],
      )
    ).rows[0];
    if (!holder) throw new NotFoundError();
    if (holder.erased_at !== null || holder.full_name === null) throw holderErased();
    if (normaliseConfirmName(body.confirmName) !== normaliseConfirmName(holder.full_name)) {
      throw bad('CONFIRMATION_MISMATCH', 'The typed name does not match the holder');
    }
    // Re-read under the holder lock: an issuance that was waiting on the holder has committed by now (and no new one can start).
    const creds = (await c.query<CredRow>(credSql, [holderId])).rows;

    const suspended = creds.filter((x) => x.status === 'SUSPENDED').map((x) => x.credential_number);
    if (suspended.length > 0) {
      throw new AppError(409, 'HOLDER_HAS_SUSPENDED_CREDENTIALS', 'Reinstate the suspended credentials first, then erase the holder', {
        credentialNumbers: suspended,
      });
    }
    if (creds.some((x) => x.status === 'DRAFT' || x.erased_at !== null)) {
      throw new AppError(409, 'CREDENTIAL_NOT_ERASABLE', 'This holder has a credential that cannot be erased');
    }

    const erasedAt = (await c.query<{ t: Date }>(`SELECT now() AS t`)).rows[0]!.t;

    // 2. Revoke every ACTIVE credential through the lifecycle code path (event, status, audit).
    let revoked = 0;
    for (const x of creds) {
      if (x.status !== 'ACTIVE') continue;
      await applyStatusChange(c, ctx, { id: x.id, credential_number: x.credential_number, status: x.status }, 'REVOKE', reason);
      revoked += 1;
    }

    // 3. Tombstone every credential (all REVOKED or SUPERSEDED now).
    for (const x of creds) {
      let tombstone;
      try {
        // Throws when the stored payload does not match its own hash: erasing it would destroy the evidence.
        tombstone = buildCredentialTombstone(x.payload as CredentialPayloadV1, x.data_hash, erasedAt);
      } catch {
        throw new AppError(409, 'CREDENTIAL_NOT_ERASABLE', 'A stored credential failed its integrity check; nothing was erased');
      }
      const tombstoneHash = tombstoneSha256(tombstone);
      await c.query(
        `INSERT INTO credential_events (id, institution_id, credential_id, type, payload)
         VALUES ($1, app_institution_id(), $2, 'ERASED', $3::jsonb)`,
        [randomUUID(), x.id, JSON.stringify({ dataHash: x.data_hash, tombstoneSha256: tombstoneHash })],
      );
      try {
        await c.query(`SELECT igaro_erase_credential_payload($1::uuid, $2::jsonb)`, [x.id, JSON.stringify(tombstone)]);
      } catch (e) {
        if ((e as { code?: string } | null)?.code === 'P0002') throw new NotFoundError();
        throw e;
      }
      await appendAudit(c, {
        institutionId: session.institutionId,
        actorId: session.userId,
        action: 'credential.erased',
        targetType: 'credential',
        targetId: x.id,
        metadata: { credentialNumber: x.credential_number, dataHash: x.data_hash, tombstoneSha256: tombstoneHash, reasonCode: body.reasonCode, afterExit },
        ip: ipHash,
      });
    }

    // 4. The holder row: personal columns to NULL, archived, erased (the DB CHECKs and triggers verify exactly this).
    await c.query(
      `UPDATE credential_holders
          SET full_name = NULL, external_id = NULL, email = NULL, photo_key = NULL, photo_sha256 = NULL, group_id = NULL,
              archived_at = COALESCE(archived_at, now()), erased_at = now(), updated_at = now()
        WHERE id = $1 AND institution_id = app_institution_id()`,
      [holderId],
    );

    // 5. Rows that point at the holder's credentials (a row finished while we waited for the locks). The rest of the
    //    import rows were scrubbed before the locks.
    await scrubImportRows(c, holderId, holder, creds.map((x) => x.id));

    await appendAudit(c, {
      institutionId: session.institutionId,
      actorId: session.userId,
      action: 'holder.erased',
      targetType: 'holder',
      targetId: holderId,
      metadata: { reasonCode: body.reasonCode, credentialCount: creds.length, revokedCount: revoked, afterExit },
      ip: ipHash,
    });
    return { erasedAt, revoked, credentialIds: creds.map((x) => x.id) };
  }
}

const tenantScope = (req: FastifyRequest): TenantSession => {
  const s: AuthSession | null = req.session;
  if (!s || s.kind !== 'tenant') throw new AppError(403, 'FORBIDDEN', 'Insufficient role');
  return { kind: 'tenant', userId: s.userId, institutionId: s.institutionId };
};

export function registerHolderErasure(app: FastifyInstance, svc: HolderErasureService): void {
  const ia = { preHandler: app.requireRole('INSTITUTION_ADMIN') };
  app.post<{ Params: { id: string } }>('/holders/:id/erase', ia, async (req, reply) => {
    void reply.header('Cache-Control', 'no-store');
    const scope = tenantScope(req);
    const body = parseErasureBody(req.body);
    return svc.erase(scope, req.params.id, body, req.ip);
  });
}
