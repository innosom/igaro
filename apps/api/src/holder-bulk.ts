// Holder bulk actions (T-082, ADR 0056).
//   POST /holders/bulk/issue      {holderIds | groupId, credentialTypeCode, attributes?, expiresAt?} -> 202 {jobId}
//   POST /holders/bulk/new-links  {holderIds}                                                       -> 202 {jobId}
//   POST /holders/bulk/move       {holderIds, groupId|null}  synchronous, one audit entry per holder
//   GET  /holders/bulk/jobs/:id   status and per-holder results
// Issue and new-links create a bulk_jobs row plus one bulk_job_items row per holder and queue a worker job (ids only).
// The worker (T-083) never signs and never touches tenant tables: it drives the job through the internal,
// service-authenticated routes at the bottom of this file, and the API does every write through the same code as single
// issuance (issueInTransaction) and single "Send a new link" (holder-link.ts). Items are idempotent per (job, holder).
//
// Tenancy: the institution is the session's (internal routes: the body's institutionId, usable only together with the
// shared secret). Every query runs in Db.withTenant and filters on app_institution_id(); another tenant's holder, group
// or job is a 404. Nothing here logs or stores a token, salt or key.
import type { FastifyBaseLogger, FastifyInstance, FastifyRequest } from 'fastify';
import { randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import { appendAudit } from './audit.js';
import { enqueueCardAfterCommit } from './card-endpoints.js';
import { buildAttributes, issueInTransaction, parseIssueBody, type IssuedCredential } from './credentials.js';
import { isUuid, type Db, type TenantSession } from './db.js';
import { AppError, NotFoundError, RateLimitedError } from './errors.js';
import { enqueueDeliveryAfterCommit, type HolderDeliveryHook } from './holder-delivery.js';
import { setHolderGroup, tenantScope } from './holder-groups.js';
import type { HolderLimiters } from './holder-limits.js';
import { prepareHolderLink, rotateHolderLink, type PreparedLink } from './holder-link.js';
import { internalAuthenticator } from './import-internal.js';
import { assertInstitutionActive } from './institution-guard.js';
import type { CardRenderQueue, HolderBulkQueue } from './notifications.js';

export const BULK_MAX_HOLDERS = 1000;
type Kind = 'ISSUE' | 'NEW_LINKS';
type ItemStatus = 'PENDING' | 'DONE' | 'SKIPPED' | 'FAILED';

const bad = (code: string, message: string) => new AppError(400, code, message);

function object(body: unknown, known: string[]): Record<string, unknown> {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw bad('BAD_REQUEST', 'Invalid request');
  const b = body as Record<string, unknown>;
  if (Object.keys(b).some((k) => !known.includes(k))) throw bad('UNKNOWN_PROPERTY', 'Unknown property');
  return b;
}

/** 1-1000 distinct holder ids; duplicates are collapsed, anything malformed is a 400. */
export function parseHolderIds(v: unknown): string[] {
  if (!Array.isArray(v) || v.length < 1) throw bad('INVALID_HOLDER_IDS', 'holderIds must be a non-empty list of holder ids');
  if (v.length > BULK_MAX_HOLDERS) throw bad('TOO_MANY_HOLDERS', `At most ${BULK_MAX_HOLDERS} holders per request`);
  if (v.some((i) => !isUuid(i))) throw bad('INVALID_HOLDER_IDS', 'holderIds must be a non-empty list of holder ids');
  return [...new Set(v as string[])];
}

export interface BulkIssueInput {
  holderIds?: string[];
  groupId?: string;
  credentialTypeCode: string;
  attributes: Record<string, unknown>;
  expiresAt?: string | null;
}

export function parseBulkIssueBody(body: unknown): BulkIssueInput {
  const b = object(body, ['holderIds', 'groupId', 'credentialTypeCode', 'attributes', 'expiresAt']);
  if (('holderIds' in b) === ('groupId' in b)) throw bad('INVALID_SELECTION', 'Give either holderIds or groupId');
  // Shape and expiry rules are the single-issue ones (a placeholder holder id satisfies the shared parser).
  const shared = parseIssueBody({
    holderId: 'bulk',
    credentialTypeCode: b.credentialTypeCode,
    ...('attributes' in b ? { attributes: b.attributes } : {}),
    ...('expiresAt' in b ? { expiresAt: b.expiresAt } : {}),
  });
  const out: BulkIssueInput = { credentialTypeCode: shared.credentialTypeCode, attributes: shared.attributes };
  if (shared.expiresAt !== undefined) out.expiresAt = shared.expiresAt;
  if ('holderIds' in b) out.holderIds = parseHolderIds(b.holderIds);
  else {
    if (!isUuid(b.groupId)) throw bad('INVALID_GROUP_ID', 'groupId must be a group id');
    out.groupId = b.groupId;
  }
  return out;
}

const statusUrl = (id: string) => `/api/v1/holders/bulk/jobs/${id}`;

interface JobRow {
  id: string;
  kind: Kind;
  status: string;
  params: { credentialTypeCode?: string; attributes?: Record<string, unknown>; expiresAt?: string | null };
  total: number;
  created_by: string | null;
  created_at: Date;
  started_at: Date | null;
  completed_at: Date | null;
}

async function insertJob(
  c: PoolClient,
  scope: TenantSession,
  kind: Kind,
  params: Record<string, unknown>,
  holderIds: string[],
  ipHash: string | null,
  auditExtra: Record<string, unknown>,
): Promise<string> {
  const id = randomUUID();
  await c.query(
    `INSERT INTO bulk_jobs (id, institution_id, kind, params, total, created_by)
     VALUES ($1, app_institution_id(), $2, $3::jsonb, $4, $5)`,
    [id, kind, JSON.stringify(params), holderIds.length, scope.userId],
  );
  await c.query(
    `INSERT INTO bulk_job_items (job_id, institution_id, holder_id, position)
     SELECT $1, app_institution_id(), t.h, t.ord - 1 FROM unnest($2::uuid[]) WITH ORDINALITY AS t(h, ord)`,
    [id, holderIds],
  );
  await appendAudit(c, {
    institutionId: scope.institutionId,
    actorId: scope.userId,
    action: kind === 'ISSUE' ? 'holders.bulk_issue_requested' : 'holders.bulk_new_links_requested',
    targetType: 'bulk_job',
    targetId: id,
    metadata: { count: holderIds.length, ...auditExtra },
    ip: ipHash,
  });
  return id;
}

/** Every id must be one of this institution's holders (a foreign or unknown id fails the whole request with 404). */
async function assertHolders(c: PoolClient, ids: string[]): Promise<void> {
  const r = await c.query<{ n: number }>(
    `SELECT count(*)::int AS n FROM credential_holders WHERE id = ANY($1::uuid[]) AND institution_id = app_institution_id()`,
    [ids],
  );
  if (r.rows[0]!.n !== ids.length) throw new NotFoundError();
}

export interface BulkRoutesOptions {
  db: Db;
  queue: HolderBulkQueue | undefined;
  limiters: HolderLimiters;
  log: FastifyBaseLogger;
  hashIp?: (ip: string | undefined) => string | undefined;
}

export function registerHolderBulk(app: FastifyInstance, o: BulkRoutesOptions): void {
  const ia = { preHandler: app.requireRole('INSTITUTION_ADMIN') };
  const noStore = (reply: { header: (k: string, v: string) => unknown }) => void reply.header('Cache-Control', 'no-store');

  /** Queue after commit. A queue that refuses marks the job FAILED (QUEUE_UNAVAILABLE) so it is never left waiting. */
  const queueJob = async (scope: TenantSession, kind: Kind, jobId: string): Promise<void> => {
    if (!o.queue) return; // not configured: the job stays PENDING, as imports do
    try {
      await o.queue.enqueue({ kind, institutionId: scope.institutionId, jobId });
    } catch (err) {
      o.log.error(
        { event: 'holder_bulk.enqueue_failed', institutionId: scope.institutionId, jobId, errorClass: err instanceof Error ? err.name : 'UnknownError' },
        'bulk job could not be queued',
      );
      await o.db.withTenant(scope, (c) =>
        c.query(
          `UPDATE bulk_jobs SET status = 'FAILED', completed_at = now() WHERE id = $1 AND institution_id = app_institution_id() AND status = 'PENDING'`,
          [jobId],
        ),
      );
      throw new AppError(503, 'QUEUE_UNAVAILABLE', 'The job could not be queued');
    }
  };

  app.post('/holders/bulk/issue', ia, async (req, reply) => {
    noStore(reply);
    const scope = tenantScope(req);
    const input = parseBulkIssueBody(req.body);
    await o.limiters.bulkJob(scope.institutionId);
    const jobId = await o.db.withTenant(scope, async (c) => {
      await assertInstitutionActive(c);
      const type = (
        await c.query<{ attribute_schema: unknown }>(
          `SELECT attribute_schema FROM credential_types WHERE code = $1 AND institution_id = app_institution_id()`,
          [input.credentialTypeCode],
        )
      ).rows[0];
      if (!type) throw new NotFoundError();
      buildAttributes(type.attribute_schema, input.attributes); // 400 now, not 500 failures later
      let holderIds: string[];
      if (input.holderIds) {
        await assertHolders(c, input.holderIds);
        holderIds = input.holderIds;
      } else {
        const g = await c.query(`SELECT 1 FROM holder_groups WHERE id = $1 AND institution_id = app_institution_id()`, [input.groupId]);
        if (g.rowCount === 0) throw new NotFoundError();
        const r = await c.query<{ id: string }>(
          `SELECT id FROM credential_holders
            WHERE group_id = $1 AND institution_id = app_institution_id() AND archived_at IS NULL
            ORDER BY created_at, id LIMIT ${BULK_MAX_HOLDERS + 1}`,
          [input.groupId],
        );
        if (r.rows.length === 0) throw bad('NO_HOLDERS', 'The group has no holders');
        if (r.rows.length > BULK_MAX_HOLDERS) throw bad('TOO_MANY_HOLDERS', `At most ${BULK_MAX_HOLDERS} holders per request`);
        holderIds = r.rows.map((x) => x.id);
      }
      const params: Record<string, unknown> = {
        credentialTypeCode: input.credentialTypeCode,
        attributes: input.attributes,
        ...(input.expiresAt !== undefined ? { expiresAt: input.expiresAt } : {}),
      };
      return insertJob(c, scope, 'ISSUE', params, holderIds, o.hashIp?.(req.ip) ?? null, {
        credentialType: input.credentialTypeCode,
        ...(input.groupId ? { groupId: input.groupId } : {}),
      });
    });
    await queueJob(scope, 'ISSUE', jobId);
    o.log.info({ event: 'holders.bulk_issue_requested', actorId: scope.userId, institutionId: scope.institutionId, jobId }, 'bulk issue queued');
    return reply.status(202).send(await jobAccepted(scope, jobId));
  });

  app.post('/holders/bulk/new-links', ia, async (req, reply) => {
    noStore(reply);
    const scope = tenantScope(req);
    const b = object(req.body, ['holderIds']);
    const holderIds = parseHolderIds(b.holderIds);
    await o.limiters.bulkJob(scope.institutionId);
    const jobId = await o.db.withTenant(scope, async (c) => {
      await assertInstitutionActive(c);
      await assertHolders(c, holderIds);
      return insertJob(c, scope, 'NEW_LINKS', {}, holderIds, o.hashIp?.(req.ip) ?? null, {});
    });
    await queueJob(scope, 'NEW_LINKS', jobId);
    o.log.info({ event: 'holders.bulk_new_links_requested', actorId: scope.userId, institutionId: scope.institutionId, jobId }, 'bulk new links queued');
    return reply.status(202).send(await jobAccepted(scope, jobId));
  });

  const jobAccepted = async (scope: TenantSession, jobId: string) => {
    const j = await o.db.withTenant(scope, (c) =>
      c.query<{ total: number; status: string }>(`SELECT total, status FROM bulk_jobs WHERE id = $1 AND institution_id = app_institution_id()`, [jobId]),
    );
    return { jobId, status: j.rows[0]!.status, total: j.rows[0]!.total, statusUrl: statusUrl(jobId) };
  };

  app.post('/holders/bulk/move', ia, async (req, reply) => {
    noStore(reply);
    const scope = tenantScope(req);
    const b = object(req.body, ['holderIds', 'groupId']);
    const holderIds = parseHolderIds(b.holderIds);
    if (!('groupId' in b) || (b.groupId !== null && !isUuid(b.groupId))) throw bad('INVALID_GROUP_ID', 'groupId must be a group id or null');
    const groupId = b.groupId as string | null;
    const ctx = { institutionId: scope.institutionId, actorId: scope.userId, ipHash: o.hashIp?.(req.ip) ?? null };
    // One transaction: a foreign or unknown holder or group is a 404 and nothing moves.
    const out = await o.db.withTenant(scope, async (c) => {
      let moved = 0;
      for (const id of holderIds) if (await setHolderGroup(c, ctx, id, groupId, 'bulk_move')) moved += 1;
      return { total: holderIds.length, moved, unchanged: holderIds.length - moved };
    });
    o.log.info({ event: 'holders.bulk_moved', actorId: scope.userId, institutionId: scope.institutionId, moved: out.moved }, 'holders moved');
    return out;
  });

  app.get('/holders/bulk/jobs/:id', ia, async (req, reply) => {
    noStore(reply);
    const scope = tenantScope(req);
    const id = (req.params as { id: string }).id;
    if (!isUuid(id)) throw new NotFoundError();
    return o.db.withTenant(scope, async (c) => {
      const j = await c.query<JobRow>(
        `SELECT id, kind, status, params, total, created_by, created_at, started_at, completed_at
           FROM bulk_jobs WHERE id = $1 AND institution_id = app_institution_id()`,
        [id],
      );
      const job = j.rows[0];
      if (!job) throw new NotFoundError();
      const items = await c.query<{ holder_id: string; full_name: string; status: ItemStatus; reason_code: string | null; credential_id: string | null; links_sent: number }>(
        `SELECT i.holder_id, h.full_name, i.status, i.reason_code, i.credential_id, i.links_sent
           FROM bulk_job_items i
           JOIN credential_holders h ON h.id = i.holder_id AND h.institution_id = i.institution_id
          WHERE i.job_id = $1 AND i.institution_id = app_institution_id()
          ORDER BY i.position`,
        [id],
      );
      const count = (s: ItemStatus) => items.rows.filter((x) => x.status === s).length;
      return {
        id: job.id,
        kind: job.kind,
        status: job.status,
        total: job.total,
        counts: { pending: count('PENDING'), done: count('DONE'), skipped: count('SKIPPED'), failed: count('FAILED') },
        createdAt: job.created_at.toISOString(),
        startedAt: job.started_at ? job.started_at.toISOString() : null,
        completedAt: job.completed_at ? job.completed_at.toISOString() : null,
        items: items.rows.map((x) => ({
          holderId: x.holder_id,
          fullName: x.full_name,
          status: x.status,
          reasonCode: x.reason_code,
          ...(job.kind === 'ISSUE' ? { credentialId: x.credential_id } : { linksSent: x.links_sent }),
        })),
      };
    });
  });
}

// ---------------------------------------------------------------------------------------------------------------
// Internal routes for the worker (T-083). Same private-listener and shared-secret rules as the import routes.
// ---------------------------------------------------------------------------------------------------------------

export interface InternalBulkOptions {
  db: Db;
  token: string;
  allowedCidrs?: string[] | undefined;
  masterKey: Buffer | undefined;
  limiters: HolderLimiters;
  cardRender?: CardRenderQueue | undefined;
  delivery?: HolderDeliveryHook | undefined;
  log: FastifyBaseLogger;
}

/** Preconditions a holder can fail: recorded as SKIPPED. Anything else below 500 is recorded as FAILED. */
const SKIP_CODES = new Set(['HOLDER_ARCHIVED', 'HOLDER_PHOTO_REQUIRED']);

export function registerInternalHolderBulk(app: FastifyInstance, o: InternalBulkOptions): void {
  const authenticate = internalAuthenticator(o.token, o.allowedCidrs);
  const noStore = (reply: { header: (k: string, v: string) => unknown }) => void reply.header('Cache-Control', 'no-store');
  const scopeOf = (body: unknown, extra: string[] = []): { scope: TenantSession; body: Record<string, unknown> } => {
    const b = object(body, ['institutionId', ...extra]);
    if (!isUuid(b.institutionId)) throw bad('INVALID_INSTITUTION_ID', 'institutionId is required');
    return { scope: { kind: 'tenant', userId: '00000000-0000-4000-8000-000000000000', institutionId: b.institutionId }, body: b };
  };
  const idParam = (req: FastifyRequest, name: string): string => {
    const v = (req.params as Record<string, string>)[name];
    if (!isUuid(v)) throw new NotFoundError();
    return v;
  };
  const lockJob = async (c: PoolClient, id: string): Promise<JobRow> => {
    const r = await c.query<JobRow>(
      `SELECT id, kind, status, params, total, created_by, created_at, started_at, completed_at
         FROM bulk_jobs WHERE id = $1 AND institution_id = app_institution_id() FOR UPDATE`,
      [id],
    );
    if (!r.rows[0]) throw new NotFoundError();
    return r.rows[0];
  };

  void app.register(async (sub) => {
    sub.addHook('onRequest', authenticate);

    sub.post('/internal/holders/bulk/jobs/:id/start', async (req, reply) => {
      noStore(reply);
      const { scope } = scopeOf(req.body);
      const jobId = idParam(req, 'id');
      return o.db.withTenant(scope, async (c) => {
        const job = await lockJob(c, jobId);
        if (job.status === 'PENDING') {
          await c.query(`UPDATE bulk_jobs SET status = 'RUNNING', started_at = now() WHERE id = $1 AND institution_id = app_institution_id()`, [jobId]);
        }
        const items = await c.query<{ holder_id: string; status: ItemStatus }>(
          `SELECT holder_id, status FROM bulk_job_items WHERE job_id = $1 AND institution_id = app_institution_id() ORDER BY position`,
          [jobId],
        );
        return {
          kind: job.kind,
          status: job.status === 'PENDING' ? 'RUNNING' : job.status,
          params: job.params,
          items: items.rows.map((x) => ({ holderId: x.holder_id, status: x.status })),
        };
      });
    });

    sub.post('/internal/holders/bulk/jobs/:id/items/:holderId', async (req, reply) => {
      noStore(reply);
      const { scope } = scopeOf(req.body);
      const jobId = idParam(req, 'id');
      const holderId = idParam(req, 'holderId');
      const result = await o.db.withTenant(scope, (c) => processItem(c, scope, jobId, holderId));
      // After commit only: card render and holder email (sealed token), exactly as single issuance and single link do.
      for (const issued of result.issued) {
        await enqueueCardAfterCommit(o.cardRender, o.log, { institutionId: scope.institutionId, credentialId: issued.id });
        await enqueueDeliveryAfterCommit(o.delivery, o.log, scope, issued);
      }
      if (result.links.length > 0 && o.delivery) {
        let failed = false;
        for (const l of result.links) {
          try {
            await o.delivery.queue.enqueue({ institutionId: scope.institutionId, credentialId: l.p.credentialId, to: l.p.to, holderToken: l.token });
          } catch (err) {
            failed = true;
            o.log.error(
              { event: 'holder_bulk.delivery_enqueue_failed', institutionId: scope.institutionId, jobId, credentialId: l.p.credentialId, errorClass: err instanceof Error ? err.name : 'UnknownError' },
              'holder link email could not be queued',
            );
          }
        }
        if (failed) {
          await o.db.withTenant(scope, (c) =>
            c.query(
              `UPDATE bulk_job_items SET status = 'FAILED', reason_code = 'QUEUE_UNAVAILABLE'
                WHERE job_id = $1 AND holder_id = $2 AND institution_id = app_institution_id()`,
              [jobId, holderId],
            ),
          );
          return { status: 'FAILED', reasonCode: 'QUEUE_UNAVAILABLE', credentialId: null, linksSent: result.out.linksSent, replayed: false };
        }
      }
      return result.out;
    });

    sub.post('/internal/holders/bulk/jobs/:id/finish', async (req, reply) => {
      noStore(reply);
      const { scope, body } = scopeOf(req.body, ['failed']);
      if (body.failed !== undefined && typeof body.failed !== 'boolean') throw bad('BAD_REQUEST', 'Invalid request');
      const jobId = idParam(req, 'id');
      return o.db.withTenant(scope, async (c) => {
        const job = await lockJob(c, jobId);
        const n = await c.query<{ pending: number; done: number; skipped: number; failed: number }>(
          `SELECT count(*) FILTER (WHERE status = 'PENDING')::int AS pending, count(*) FILTER (WHERE status = 'DONE')::int AS done,
                  count(*) FILTER (WHERE status = 'SKIPPED')::int AS skipped, count(*) FILTER (WHERE status = 'FAILED')::int AS failed
             FROM bulk_job_items WHERE job_id = $1 AND institution_id = app_institution_id()`,
          [jobId],
        );
        const counts = n.rows[0]!;
        if (job.status === 'COMPLETED' || job.status === 'FAILED') return { status: job.status, counts };
        const status = body.failed === true ? 'FAILED' : 'COMPLETED';
        if (status === 'COMPLETED' && counts.pending > 0) {
          throw new AppError(409, 'JOB_NOT_FINISHED', 'Some holders have not been processed yet', { pending: counts.pending });
        }
        await c.query(`UPDATE bulk_jobs SET status = $2, completed_at = now() WHERE id = $1 AND institution_id = app_institution_id()`, [jobId, status]);
        await appendAudit(c, {
          institutionId: scope.institutionId,
          actorId: job.created_by,
          action: 'holders.bulk_completed',
          targetType: 'bulk_job',
          targetId: jobId,
          metadata: { kind: job.kind, status, done: counts.done, skipped: counts.skipped, failed: counts.failed, pending: counts.pending },
          ip: null,
        });
        return { status, counts };
      });
    });
  });

  interface ItemResult {
    status: ItemStatus;
    reasonCode: string | null;
    credentialId: string | null;
    linksSent: number;
    replayed: boolean;
  }

  async function record(c: PoolClient, jobId: string, holderId: string, r: Omit<ItemResult, 'replayed'>): Promise<ItemResult> {
    await c.query(
      `UPDATE bulk_job_items SET status = $3, reason_code = $4, credential_id = $5, links_sent = $6, processed_at = now()
        WHERE job_id = $1 AND holder_id = $2 AND institution_id = app_institution_id()`,
      [jobId, holderId, r.status, r.reasonCode, r.credentialId, r.linksSent],
    );
    return { ...r, replayed: false };
  }

  async function processItem(
    c: PoolClient,
    scope: TenantSession,
    jobId: string,
    holderId: string,
  ): Promise<{ out: ItemResult; issued: IssuedCredential[]; links: { p: PreparedLink; token: string }[] }> {
    const job = await lockJob(c, jobId);
    const it = await c.query<{ status: ItemStatus; reason_code: string | null; credential_id: string | null; links_sent: number }>(
      `SELECT status, reason_code, credential_id, links_sent FROM bulk_job_items
        WHERE job_id = $1 AND holder_id = $2 AND institution_id = app_institution_id() FOR UPDATE`,
      [jobId, holderId],
    );
    const item = it.rows[0];
    if (!item) throw new NotFoundError();
    // Idempotent per (job, holder): a processed item answers with its stored result and does nothing.
    if (item.status !== 'PENDING') {
      return { out: { status: item.status, reasonCode: item.reason_code, credentialId: item.credential_id, linksSent: item.links_sent, replayed: true }, issued: [], links: [] };
    }
    if (job.status !== 'RUNNING' && job.status !== 'PENDING') throw new AppError(409, 'JOB_FINISHED', 'This job has finished');
    const ctx = { institutionId: scope.institutionId, actorId: job.created_by, ipHash: undefined };

    const inst = await c.query<{ status: string }>(`SELECT status FROM institutions WHERE id = app_institution_id()`);
    if (inst.rows[0]?.status !== 'ACTIVE') {
      return { out: await record(c, jobId, holderId, { status: 'FAILED', reasonCode: 'INSTITUTION_SUSPENDED', credentialId: null, linksSent: 0 }), issued: [], links: [] };
    }

    if (job.kind === 'ISSUE') {
      await c.query('SAVEPOINT bulk_item');
      try {
        const issued = await issueInTransaction(
          c,
          { ...ctx, masterKey: o.masterKey },
          {
            holderId,
            credentialTypeCode: job.params.credentialTypeCode ?? '',
            attributes: job.params.attributes ?? {},
            ...(job.params.expiresAt !== undefined ? { expiresAt: job.params.expiresAt } : {}),
          },
        );
        await c.query('RELEASE SAVEPOINT bulk_item');
        return { out: await record(c, jobId, holderId, { status: 'DONE', reasonCode: null, credentialId: issued.id, linksSent: 0 }), issued: [issued], links: [] };
      } catch (e) {
        await c.query('ROLLBACK TO SAVEPOINT bulk_item');
        // 5xx (signing or key custody unavailable) is transient: leave the item PENDING so the worker retries it.
        if (!(e instanceof AppError) || e.statusCode >= 500) throw e;
        const reasonCode = e.code === 'NOT_FOUND' ? 'NOT_FOUND' : e.code;
        const status: ItemStatus = SKIP_CODES.has(e.code) ? 'SKIPPED' : 'FAILED';
        return { out: await record(c, jobId, holderId, { status, reasonCode: reasonCode === 'HOLDER_PHOTO_REQUIRED' ? 'PHOTO_REQUIRED' : reasonCode, credentialId: null, linksSent: 0 }), issued: [], links: [] };
      }
    }

    // NEW_LINKS: the same logic as "Send a new link" for each ACTIVE or SUSPENDED credential of the holder.
    if (!o.delivery) throw new AppError(503, 'DELIVERY_UNAVAILABLE', 'Email delivery is not available');
    const h = await c.query<{ archived_at: Date | null }>(
      `SELECT archived_at FROM credential_holders WHERE id = $1 AND institution_id = app_institution_id()`,
      [holderId],
    );
    if (!h.rows[0]) throw new NotFoundError();
    if (h.rows[0].archived_at) {
      return { out: await record(c, jobId, holderId, { status: 'SKIPPED', reasonCode: 'HOLDER_ARCHIVED', credentialId: null, linksSent: 0 }), issued: [], links: [] };
    }
    const creds = await c.query<{ id: string }>(
      `SELECT id FROM credentials WHERE holder_id = $1 AND institution_id = app_institution_id() AND status IN ('ACTIVE', 'SUSPENDED')
        ORDER BY created_at, id`,
      [holderId],
    );
    if (creds.rows.length === 0) {
      return { out: await record(c, jobId, holderId, { status: 'SKIPPED', reasonCode: 'NO_ACTIVE_CREDENTIAL', credentialId: null, linksSent: 0 }), issued: [], links: [] };
    }
    const links: { p: PreparedLink; token: string }[] = [];
    let rateLimited = 0;
    let instExhausted = false;
    let refusal: string | null = null;
    for (const row of creds.rows) {
      const p = await prepareHolderLink(c, row.id);
      if (typeof p === 'string') {
        refusal = p;
        continue;
      }
      if (instExhausted) {
        rateLimited += 1;
        continue;
      }
      try {
        // Same allowance as the single "Send a new link" route: per institution first, then per credential.
        await o.limiters.linkForInstitution(scope.institutionId);
      } catch (e) {
        if (e instanceof RateLimitedError) {
          instExhausted = true; // the rest of this holder's links, and later holders' links, are skipped
          rateLimited += 1;
          continue;
        }
        throw e;
      }
      try {
        await o.limiters.linkForCredential(scope.institutionId, p.credentialId);
      } catch (e) {
        if (e instanceof RateLimitedError) {
          rateLimited += 1;
          continue;
        }
        throw e;
      }
      links.push({ p, token: await rotateHolderLink(c, ctx, p) });
    }
    if (links.length > 0) {
      return {
        out: await record(c, jobId, holderId, { status: 'DONE', reasonCode: rateLimited > 0 ? 'PARTIAL_RATE_LIMITED' : null, credentialId: null, linksSent: links.length }),
        issued: [],
        links,
      };
    }
    const reasonCode = rateLimited > 0 ? 'RATE_LIMITED' : (refusal ?? 'NO_ACTIVE_CREDENTIAL');
    return { out: await record(c, jobId, holderId, { status: 'SKIPPED', reasonCode, credentialId: null, linksSent: 0 }), issued: [], links: [] };
  }
}
