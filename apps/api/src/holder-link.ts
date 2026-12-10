// "Send a new link" (T-082, ADR 0056): POST /credentials/:id/holder-link.
// Replaces the credential's holder token with a new random 128-bit one (only its SHA-256 is stored, ADR 0002), so the
// old link stops working, and queues the holder email through the existing delivery job (the sealed token travels only
// in that job). ACTIVE and SUSPENDED credentials only. The token never appears in a response, a log line or the audit log.
// The same core (prepareHolderLink / rotateHolderLink) is used by the bulk new-links job.
import { createHash, randomBytes } from 'node:crypto';
import type { FastifyBaseLogger, FastifyInstance, FastifyRequest } from 'fastify';
import type { PoolClient } from 'pg';
import { appendAudit } from './audit.js';
import { isUuid, type Db, type TenantSession } from './db.js';
import { AppError, NotFoundError, holderErased } from './errors.js';
import { usableEmail, type HolderDeliveryHook } from './holder-delivery.js';
import type { HolderLimiters } from './holder-limits.js';
import { assertInstitutionActive } from './institution-guard.js';
import { tenantScope } from './holder-groups.js';

/** Reasons a link cannot be sent. Fixed vocabulary: also used as bulk item reason codes. */
export type LinkRefusal = 'CREDENTIAL_NOT_LINKABLE' | 'HOLDER_ARCHIVED' | 'HOLDER_EMAIL_REQUIRED' | 'HOLDER_ERASED';

export interface PreparedLink {
  credentialId: string;
  credentialNumber: string;
  holderId: string;
  to: string;
}

export interface LinkContext {
  institutionId: string;
  actorId: string | null;
  ipHash?: string | null | undefined;
}

/**
 * Lock the credential and check it can get a new link. Returns a refusal code or the data needed to send. Unknown or
 * foreign credential is 404. Nothing is changed here.
 */
export async function prepareHolderLink(c: PoolClient, credentialId: string): Promise<LinkRefusal | PreparedLink> {
  if (!isUuid(credentialId)) throw new NotFoundError();
  const r = await c.query<{ id: string; credential_number: string; status: string; holder_id: string; email: string | null; archived_at: Date | null; erased_at: Date | null }>(
    `SELECT c.id, c.credential_number, c.status::text AS status, c.holder_id, h.email, h.archived_at, c.erased_at
       FROM credentials c
       JOIN credential_holders h ON h.id = c.holder_id AND h.institution_id = c.institution_id
      WHERE c.id = $1 AND c.institution_id = app_institution_id()
      FOR UPDATE OF c`,
    [credentialId],
  );
  const row = r.rows[0];
  if (!row) throw new NotFoundError();
  if (row.erased_at !== null) return 'HOLDER_ERASED'; // ADR 0069 D7
  if (row.status !== 'ACTIVE' && row.status !== 'SUSPENDED') return 'CREDENTIAL_NOT_LINKABLE';
  if (row.archived_at) return 'HOLDER_ARCHIVED';
  if (!usableEmail(row.email)) return 'HOLDER_EMAIL_REQUIRED';
  return { credentialId: row.id, credentialNumber: row.credential_number, holderId: row.holder_id, to: row.email };
}

/** Replace the holder token hash and audit it. Returns the new plaintext token: hand it to the delivery queue only. */
export async function rotateHolderLink(c: PoolClient, ctx: LinkContext, p: PreparedLink): Promise<string> {
  const token = randomBytes(16).toString('base64url'); // 128 bits
  const hash = createHash('sha256').update(token, 'utf8').digest('hex');
  await c.query(
    `UPDATE credentials SET holder_token_hash = $2, updated_at = now() WHERE id = $1 AND institution_id = app_institution_id()`,
    [p.credentialId, hash],
  );
  await appendAudit(c, {
    institutionId: ctx.institutionId,
    actorId: ctx.actorId,
    action: 'credential.holder_link_sent',
    targetType: 'credential',
    targetId: p.credentialId,
    metadata: { credentialNumber: p.credentialNumber, holderId: p.holderId },
    ip: ctx.ipHash ?? null,
  });
  return token;
}

const REFUSALS: Record<LinkRefusal, AppError> = {
  CREDENTIAL_NOT_LINKABLE: new AppError(409, 'CREDENTIAL_NOT_LINKABLE', 'Only ACTIVE or SUSPENDED credentials can get a new link'),
  HOLDER_ARCHIVED: new AppError(409, 'HOLDER_ARCHIVED', 'This holder is archived: unarchive them first'),
  HOLDER_EMAIL_REQUIRED: new AppError(409, 'HOLDER_EMAIL_REQUIRED', 'The holder has no email address to send the link to'),
  HOLDER_ERASED: holderErased(),
};
export const refusalError = (r: LinkRefusal): AppError => REFUSALS[r];

export function registerHolderLink(
  app: FastifyInstance,
  o: {
    db: Db;
    delivery: HolderDeliveryHook | undefined;
    limiters: HolderLimiters;
    log: FastifyBaseLogger;
    hashIp?: (ip: string | undefined) => string | undefined;
  },
): void {
  const ia = { preHandler: app.requireRole('INSTITUTION_ADMIN') };

  app.post('/credentials/:id/holder-link', ia, async (req: FastifyRequest, reply) => {
    void reply.header('Cache-Control', 'no-store');
    const scope: TenantSession = tenantScope(req);
    const id = (req.params as { id: string }).id;
    if (req.body !== undefined && req.body !== null && (typeof req.body !== 'object' || Object.keys(req.body).length > 0)) {
      throw new AppError(400, 'UNKNOWN_PROPERTY', 'This request takes no body');
    }
    if (!isUuid(id)) throw new NotFoundError();
    // Refuse before changing anything when nothing could carry the new link.
    if (!o.delivery) throw new AppError(503, 'DELIVERY_UNAVAILABLE', 'Email delivery is not available');

    const sent = await o.db.withTenant(scope, async (c) => {
      await assertInstitutionActive(c);
      const p = await prepareHolderLink(c, id);
      if (typeof p === 'string') throw refusalError(p);
      // After the cheap checks, so a refused request does not use up the allowance. Per institution, then per credential.
      await o.limiters.linkForInstitution(scope.institutionId);
      await o.limiters.linkForCredential(scope.institutionId, p.credentialId);
      const token = await rotateHolderLink(c, { institutionId: scope.institutionId, actorId: scope.userId, ipHash: o.hashIp?.(req.ip) ?? null }, p);
      return { p, token };
    });

    // After commit. The old link is already dead, so a queue failure is reported (never silently dropped).
    try {
      await o.delivery.queue.enqueue({ institutionId: scope.institutionId, credentialId: sent.p.credentialId, to: sent.p.to, holderToken: sent.token });
    } catch (err) {
      o.log.error(
        { event: 'holder_link.enqueue_failed', institutionId: scope.institutionId, credentialId: sent.p.credentialId, errorClass: err instanceof Error ? err.name : 'UnknownError' },
        'holder link email could not be queued',
      );
      throw new AppError(503, 'QUEUE_UNAVAILABLE', 'The new link was created but the email could not be queued: send a new link again');
    }
    o.log.info({ event: 'credential.holder_link_sent', actorId: scope.userId, institutionId: scope.institutionId, credentialId: sent.p.credentialId }, 'holder link sent');
    return reply.status(202).send({ credentialId: sent.p.credentialId, queued: true });
  });
}
