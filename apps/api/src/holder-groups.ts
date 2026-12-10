// Holder groups (T-082, ADR 0056): the institution's own labels for holders. Institution Admin only.
// Groups never reach a signed payload, a card or a public page (invariant 1). The institution id comes from the
// session; every query runs in Db.withTenant (RLS) and also filters on app_institution_id(). Another tenant's group id
// is indistinguishable from an unknown one: 404.
import { randomUUID } from 'node:crypto';
import type { FastifyBaseLogger, FastifyInstance, FastifyRequest } from 'fastify';
import type { PoolClient } from 'pg';
import { appendAudit } from './audit.js';
import type { AuthSession } from './auth.js';
import { isUuid, type Db, type TenantSession } from './db.js';
import { AppError, NotFoundError, holderErased } from './errors.js';

/** The fixed palette (tokens, not hex values: the web app maps them to brand colours). */
export const GROUP_COLOURS = ['slate', 'blue', 'teal', 'green', 'amber', 'orange', 'red', 'violet'] as const;
export type GroupColour = (typeof GROUP_COLOURS)[number];
export const MAX_GROUPS = 100;
const MAX_NAME = 60;
const MAX_SUGGESTED = 20;
// eslint-disable-next-line no-control-regex
const CONTROL_RE = /[\u0000-\u001f\u007f-\u009f]|\p{Cf}/u;

export interface GroupView {
  id: string;
  name: string;
  colour: GroupColour;
  sortOrder: number;
  /** Non-archived holders in the group. */
  holderCount: number;
  createdAt: string;
}

interface Row {
  id: string;
  name: string;
  colour: GroupColour;
  sort_order: number;
  holder_count: number;
  created_at: Date;
}

const SELECT = `SELECT g.id, g.name, g.colour, g.sort_order, g.created_at,
    (SELECT count(*)::int FROM credential_holders h
      WHERE h.group_id = g.id AND h.institution_id = app_institution_id() AND h.archived_at IS NULL) AS holder_count
  FROM holder_groups g`;

const toView = (r: Row): GroupView => ({
  id: r.id,
  name: r.name,
  colour: r.colour,
  sortOrder: r.sort_order,
  holderCount: r.holder_count,
  createdAt: r.created_at.toISOString(),
});

const badRequest = (code: string, message: string) => new AppError(400, code, message);
const duplicateName = () => new AppError(409, 'DUPLICATE_GROUP_NAME', 'A group with this name already exists');
const tooMany = () => new AppError(409, 'TOO_MANY_GROUPS', `An institution can have at most ${MAX_GROUPS} groups`);
const pgCode = (e: unknown): { code?: string } => (e && typeof e === 'object' ? (e as { code?: string }) : {});

export function parseGroupName(v: unknown): string {
  if (typeof v !== 'string') throw badRequest('INVALID_GROUP_NAME', 'Group name is required');
  const t = v.normalize('NFC').trim();
  if (t.length < 1 || t.length > MAX_NAME || CONTROL_RE.test(t)) {
    throw badRequest('INVALID_GROUP_NAME', `Group name must be 1-${MAX_NAME} characters`);
  }
  return t;
}

function parseColour(v: unknown): GroupColour {
  if (typeof v !== 'string' || !(GROUP_COLOURS as readonly string[]).includes(v)) {
    throw badRequest('INVALID_GROUP_COLOUR', `colour must be one of ${GROUP_COLOURS.join(', ')}`);
  }
  return v as GroupColour;
}

function object(body: unknown, known: string[]): Record<string, unknown> {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw badRequest('BAD_REQUEST', 'Invalid request');
  const b = body as Record<string, unknown>;
  if (Object.keys(b).some((k) => !known.includes(k))) throw badRequest('UNKNOWN_PROPERTY', 'Unknown property');
  return b;
}

export interface GroupInput {
  name?: string;
  colour?: GroupColour;
  sortOrder?: number;
}

export function parseGroupBody(body: unknown, mode: 'create' | 'patch'): GroupInput {
  const b = object(body, mode === 'create' ? ['name', 'colour'] : ['name', 'colour', 'sortOrder']);
  const out: GroupInput = {};
  if ('name' in b) out.name = parseGroupName(b.name);
  else if (mode === 'create') throw badRequest('INVALID_GROUP_NAME', 'Group name is required');
  if ('colour' in b) out.colour = parseColour(b.colour);
  if ('sortOrder' in b) {
    if (typeof b.sortOrder !== 'number' || !Number.isInteger(b.sortOrder) || b.sortOrder < 0 || b.sortOrder > 100_000) {
      throw badRequest('INVALID_SORT_ORDER', 'sortOrder must be an integer from 0 to 100000');
    }
    out.sortOrder = b.sortOrder;
  }
  if (mode === 'patch' && Object.keys(out).length === 0) throw badRequest('BAD_REQUEST', 'Nothing to update');
  return out;
}

export function parseSuggestedBody(body: unknown): string[] {
  const b = object(body, ['names']);
  if (!Array.isArray(b.names) || b.names.length < 1 || b.names.length > MAX_SUGGESTED) {
    throw badRequest('INVALID_GROUP_NAME', `names must be a list of 1-${MAX_SUGGESTED} group names`);
  }
  const seen = new Set<string>();
  const out: string[] = [];
  for (const n of b.names) {
    const name = parseGroupName(n);
    if (seen.has(name.toLowerCase())) continue; // duplicates inside the request are collapsed
    seen.add(name.toLowerCase());
    out.push(name);
  }
  return out;
}

export function parseOrderBody(body: unknown): string[] {
  const b = object(body, ['ids']);
  if (!Array.isArray(b.ids) || b.ids.length > MAX_GROUPS || b.ids.some((i) => !isUuid(i)) || new Set(b.ids).size !== b.ids.length) {
    throw badRequest('INVALID_GROUP_IDS', 'ids must be a list of distinct group ids');
  }
  return b.ids as string[];
}

export interface GroupAuditContext {
  institutionId: string;
  actorId: string | null;
  /** Already hashed (hashIp). */
  ipHash?: string | null | undefined;
}

/**
 * Put a holder into a group (or none). Runs inside the caller's tenant transaction. Unknown or foreign holder or group
 * is 404. Writes one audit entry per holder when the group actually changes. Returns whether anything changed.
 */
export async function setHolderGroup(
  c: PoolClient,
  ctx: GroupAuditContext,
  holderId: string,
  groupId: string | null,
  via?: string,
): Promise<boolean> {
  if (!isUuid(holderId) || (groupId !== null && !isUuid(groupId))) throw new NotFoundError();
  const cur = await c.query<{ group_id: string | null; erased_at: Date | null }>(
    `SELECT group_id, erased_at FROM credential_holders WHERE id = $1 AND institution_id = app_institution_id() FOR UPDATE`,
    [holderId],
  );
  if (!cur.rows[0]) throw new NotFoundError();
  if (cur.rows[0].erased_at !== null) throw holderErased(); // ADR 0069 D7
  if (groupId !== null) {
    const g = await c.query(`SELECT 1 FROM holder_groups WHERE id = $1 AND institution_id = app_institution_id()`, [groupId]);
    if (g.rowCount === 0) throw new NotFoundError();
  }
  if (cur.rows[0].group_id === groupId) return false;
  await c.query(
    `UPDATE credential_holders SET group_id = $2, updated_at = now() WHERE id = $1 AND institution_id = app_institution_id()`,
    [holderId, groupId],
  );
  await appendAudit(c, {
    institutionId: ctx.institutionId,
    actorId: ctx.actorId,
    action: 'holder.group_changed',
    targetType: 'holder',
    targetId: holderId,
    metadata: { fromGroupId: cur.rows[0].group_id, toGroupId: groupId, ...(via ? { via } : {}) },
    ip: ctx.ipHash ?? null,
  });
  return true;
}

/** Insert a group (next sort order, palette colour by position). Serialised per institution; 409 TOO_MANY_GROUPS at the cap. */
async function insertGroup(c: PoolClient, institutionId: string, name: string, colour: GroupColour | undefined): Promise<string> {
  // Serialise group creation per institution so the count and the sort order cannot race.
  await c.query(`SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`, [`igaro.holder_groups:${institutionId}`]);
  const st = await c.query<{ n: number; next: number }>(
    `SELECT count(*)::int AS n, COALESCE(max(sort_order), -1) + 1 AS next FROM holder_groups WHERE institution_id = app_institution_id()`,
  );
  const { n, next } = st.rows[0]!;
  if (n >= MAX_GROUPS) throw tooMany();
  const id = randomUUID();
  await c.query(
    `INSERT INTO holder_groups (id, institution_id, name, colour, sort_order) VALUES ($1, app_institution_id(), $2, $3, $4)`,
    [id, name, colour ?? GROUP_COLOURS[n % GROUP_COLOURS.length], next],
  );
  return id;
}

/**
 * Find a group by name (case-insensitive) inside the caller's tenant transaction; when it is missing and `create` is true,
 * create it and write the `holder_group.created` audit entry (T-083, import `createMissingGroups`). Returns null when the
 * group is missing and `create` is false. The name must already have passed `parseGroupName`.
 */
export async function findOrCreateGroup(
  c: PoolClient,
  ctx: GroupAuditContext,
  name: string,
  create: boolean,
  via: string,
): Promise<{ id: string; created: boolean } | null> {
  const find = async () =>
    (
      await c.query<{ id: string }>(
        `SELECT id FROM holder_groups WHERE institution_id = app_institution_id() AND lower(name) = lower($1)`,
        [name],
      )
    ).rows[0];
  const hit = await find();
  if (hit) return { id: hit.id, created: false };
  if (!create) return null;
  // Take the creation lock first, then look again: a concurrent creator must not turn into a unique violation.
  await c.query(`SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`, [`igaro.holder_groups:${ctx.institutionId}`]);
  const again = await find();
  if (again) return { id: again.id, created: false };
  const id = await insertGroup(c, ctx.institutionId, name, undefined);
  await appendAudit(c, {
    institutionId: ctx.institutionId,
    actorId: ctx.actorId,
    action: 'holder_group.created',
    targetType: 'holder_group',
    targetId: id,
    metadata: { name, via },
    ip: ctx.ipHash ?? null,
  });
  return { id, created: true };
}

/** Request-scoped repository: constructed from the session, the institution is never a parameter. */
export class HolderGroupRepository {
  constructor(
    private readonly db: Db,
    private readonly session: TenantSession,
    private readonly ipHash: string | null = null,
  ) {}

  private audit(c: PoolClient, action: string, targetId: string | null, metadata: Record<string, unknown>) {
    return appendAudit(c, {
      institutionId: this.session.institutionId,
      actorId: this.session.userId,
      action,
      targetType: 'holder_group',
      targetId,
      metadata,
      ip: this.ipHash,
    });
  }

  async list(): Promise<{ items: GroupView[]; noGroupCount: number }> {
    return this.db.withTenant(this.session, async (c) => {
      const r = await c.query<Row>(`${SELECT} WHERE g.institution_id = app_institution_id() ORDER BY g.sort_order, g.created_at, g.id`);
      const n = await c.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM credential_holders
          WHERE institution_id = app_institution_id() AND group_id IS NULL AND archived_at IS NULL`,
      );
      return { items: r.rows.map(toView), noGroupCount: n.rows[0]!.n };
    });
  }

  private insert(c: PoolClient, name: string, colour: GroupColour | undefined): Promise<string> {
    return insertGroup(c, this.session.institutionId, name, colour);
  }

  private async one(c: PoolClient, id: string): Promise<GroupView> {
    const r = await c.query<Row>(`${SELECT} WHERE g.id = $1 AND g.institution_id = app_institution_id()`, [id]);
    if (!r.rows[0]) throw new NotFoundError();
    return toView(r.rows[0]);
  }

  async create(input: { name: string; colour?: GroupColour | undefined }): Promise<GroupView> {
    try {
      return await this.db.withTenant(this.session, async (c) => {
        const id = await this.insert(c, input.name, input.colour);
        await this.audit(c, 'holder_group.created', id, { name: input.name });
        return this.one(c, id);
      });
    } catch (e) {
      if (pgCode(e).code === '23505') throw duplicateName();
      throw e;
    }
  }

  async createSuggested(names: string[]): Promise<{ created: GroupView[]; skipped: string[] }> {
    try {
      return await this.db.withTenant(this.session, async (c) => {
        const existing = await c.query<{ k: string }>(
          `SELECT lower(name) AS k FROM holder_groups WHERE institution_id = app_institution_id()`,
        );
        const have = new Set(existing.rows.map((r) => r.k));
        const created: GroupView[] = [];
        const skipped: string[] = [];
        for (const name of names) {
          if (have.has(name.toLowerCase())) {
            skipped.push(name);
            continue;
          }
          const id = await this.insert(c, name, undefined);
          created.push(await this.one(c, id));
        }
        if (created.length > 0) {
          await this.audit(c, 'holder_group.suggested_added', null, { created: created.map((g) => g.name), skipped });
        }
        return { created, skipped };
      });
    } catch (e) {
      if (pgCode(e).code === '23505') throw duplicateName();
      throw e;
    }
  }

  async update(id: string, patch: GroupInput): Promise<GroupView> {
    if (!isUuid(id)) throw new NotFoundError();
    const sets: string[] = [];
    const params: unknown[] = [id];
    const add = (col: string, v: unknown) => {
      params.push(v);
      sets.push(`${col} = $${params.length}`);
    };
    if (patch.name !== undefined) add('name', patch.name);
    if (patch.colour !== undefined) add('colour', patch.colour);
    if (patch.sortOrder !== undefined) add('sort_order', patch.sortOrder);
    try {
      return await this.db.withTenant(this.session, async (c) => {
        const u = await c.query(`UPDATE holder_groups SET ${sets.join(', ')} WHERE id = $1 AND institution_id = app_institution_id()`, params);
        if (u.rowCount === 0) throw new NotFoundError();
        await this.audit(c, 'holder_group.updated', id, { fields: Object.keys(patch), ...(patch.name !== undefined ? { name: patch.name } : {}) });
        return this.one(c, id);
      });
    } catch (e) {
      if (pgCode(e).code === '23505') throw duplicateName();
      throw e;
    }
  }

  /** Set the order to the given list. The list must be exactly the institution's groups. */
  async reorder(ids: string[]): Promise<{ items: GroupView[] }> {
    return this.db.withTenant(this.session, async (c) => {
      await c.query(`SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`, [`igaro.holder_groups:${this.session.institutionId}`]);
      const cur = await c.query<{ id: string }>(`SELECT id FROM holder_groups WHERE institution_id = app_institution_id()`);
      const have = new Set(cur.rows.map((r) => r.id));
      // A foreign or unknown id is a 404 (same as any other lookup); an incomplete list is a plain 400.
      if (ids.some((i) => !have.has(i))) throw new NotFoundError();
      if (ids.length !== have.size) throw badRequest('INVALID_GROUP_IDS', 'ids must list every group exactly once');
      for (let i = 0; i < ids.length; i++) {
        await c.query(`UPDATE holder_groups SET sort_order = $2 WHERE id = $1 AND institution_id = app_institution_id()`, [ids[i], i]);
      }
      await this.audit(c, 'holder_group.reordered', null, { count: ids.length });
      const r = await c.query<Row>(`${SELECT} WHERE g.institution_id = app_institution_id() ORDER BY g.sort_order, g.created_at, g.id`);
      return { items: r.rows.map(toView) };
    });
  }

  /** Holders keep existing with no group (FK SET NULL). Returns how many holders (archived ones too) were ungrouped. */
  async delete(id: string): Promise<{ id: string; name: string; holdersUngrouped: number }> {
    if (!isUuid(id)) throw new NotFoundError();
    return this.db.withTenant(this.session, async (c) => {
      const cur = await c.query<{ name: string }>(
        `SELECT name FROM holder_groups WHERE id = $1 AND institution_id = app_institution_id() FOR UPDATE`,
        [id],
      );
      if (!cur.rows[0]) throw new NotFoundError();
      // History (T-085 L4): one holder.group_changed entry per affected holder (archived ones too), written before the
      // delete so each holder's history shows when and why the group went away.
      const members = await c.query<{ id: string }>(
        `SELECT id FROM credential_holders WHERE group_id = $1 AND institution_id = app_institution_id() ORDER BY id`,
        [id],
      );
      const ctx = { institutionId: this.session.institutionId, actorId: this.session.userId, ipHash: this.ipHash };
      for (const m of members.rows) await setHolderGroup(c, ctx, m.id, null, 'group_deleted');
      const n = { rows: [{ n: members.rows.length }] };
      await c.query(`DELETE FROM holder_groups WHERE id = $1 AND institution_id = app_institution_id()`, [id]);
      const out = { id, name: cur.rows[0].name, holdersUngrouped: n.rows[0]!.n };
      await this.audit(c, 'holder_group.deleted', id, { name: out.name, holdersUngrouped: out.holdersUngrouped });
      return out;
    });
  }
}

export const tenantScope = (req: FastifyRequest): TenantSession => {
  const s: AuthSession | null = req.session;
  if (!s || s.kind !== 'tenant') throw new AppError(403, 'FORBIDDEN', 'Insufficient role');
  return { kind: 'tenant', userId: s.userId, institutionId: s.institutionId };
};

export function registerHolderGroups(
  app: FastifyInstance,
  o: { db: Db; log: FastifyBaseLogger; hashIp?: (ip: string | undefined) => string | undefined },
): void {
  const ia = { preHandler: app.requireRole('INSTITUTION_ADMIN') };
  const repo = (req: FastifyRequest) => new HolderGroupRepository(o.db, tenantScope(req), o.hashIp?.(req.ip) ?? null);
  const noStore = (reply: { header: (k: string, v: string) => unknown }) => void reply.header('Cache-Control', 'no-store');
  const logEvent = (req: FastifyRequest, event: string, extra: object = {}) => {
    const s = tenantScope(req);
    o.log.info({ event, actorId: s.userId, institutionId: s.institutionId, ...extra }, event);
  };

  app.get('/holder-groups', ia, async (req, reply) => {
    noStore(reply);
    return repo(req).list();
  });

  app.post('/holder-groups', ia, async (req, reply) => {
    noStore(reply);
    const input = parseGroupBody(req.body, 'create') as { name: string; colour?: GroupColour };
    const view = await repo(req).create(input);
    logEvent(req, 'holder_group.created', { groupId: view.id });
    return reply.status(201).send(view);
  });

  app.post('/holder-groups/suggested', ia, async (req, reply) => {
    noStore(reply);
    const out = await repo(req).createSuggested(parseSuggestedBody(req.body));
    logEvent(req, 'holder_group.suggested_added', { created: out.created.length, skipped: out.skipped.length });
    return reply.status(201).send(out);
  });

  app.put('/holder-groups/order', ia, async (req, reply) => {
    noStore(reply);
    const out = await repo(req).reorder(parseOrderBody(req.body));
    logEvent(req, 'holder_group.reordered');
    return out;
  });

  app.patch('/holder-groups/:id', ia, async (req, reply) => {
    noStore(reply);
    const patch = parseGroupBody(req.body, 'patch');
    const view = await repo(req).update((req.params as { id: string }).id, patch);
    logEvent(req, 'holder_group.updated', { groupId: view.id, fields: Object.keys(patch) });
    return view;
  });

  app.delete('/holder-groups/:id', ia, async (req, reply) => {
    noStore(reply);
    const out = await repo(req).delete((req.params as { id: string }).id);
    logEvent(req, 'holder_group.deleted', { groupId: out.id, holdersUngrouped: out.holdersUngrouped });
    return out;
  });
}
