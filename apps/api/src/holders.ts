// Credential holders (T-018): CRUD and photo upload for the session's own institution. Institution Admin only.
// The institution id comes from the authenticated session, never from the request. Every query runs in
// Db.withTenant (RLS sets app.institution_id) and also filters on app_institution_id(). Another tenant's
// holder id is indistinguishable from an unknown one: 404.
import { createHash, randomUUID } from 'node:crypto';
import multipart from '@fastify/multipart';
import type { FastifyBaseLogger, FastifyInstance, FastifyRequest } from 'fastify';
import type { PoolClient } from 'pg';
import { appendAudit } from './audit.js';
import type { HolderLimiters } from './holder-limits.js';
import { setHolderGroup, type GroupAuditContext } from './holder-groups.js';
import { assertInstitutionActive } from './institution-guard.js';
import type { AuthSession } from './auth.js';
import { isUuid, type Db, type TenantSession } from './db.js';
import { AppError, NotFoundError, holderErased } from './errors.js';
import { extensionOf } from './image.js';
import { StorageError, type ObjectStorage } from './storage.js';
import { readImageUpload } from './uploads.js';

export const DEFAULT_PHOTO_MAX_BYTES = 2 * 1024 * 1024;
/** Lifetime of the signed GET URL returned with a holder (private bucket, ADR 0010). */
export const PHOTO_URL_TTL_SECONDS = 300;
const MAX_NAME = 200;
const MAX_EXTERNAL_ID = 100;
const MAX_EMAIL = 254;
const MAX_SEARCH = 100;
const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 200;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
// eslint-disable-next-line no-control-regex
const CONTROL_RE = /[\u0000-\u001f\u007f]/;

export interface HolderGroupRef {
  id: string;
  name: string;
  colour: string;
}

export interface HolderView {
  id: string;
  /** Null only for an erased holder (ADR 0069). */
  fullName: string | null;
  /** Set once the holder was erased (ADR 0069); every personal field is then null. */
  erasedAt: string | null;
  externalId: string | null;
  email: string | null;
  hasPhoto: boolean;
  /** SHA-256 (hex) of the stored, metadata-stripped photo bytes: what credential payloads commit to. */
  photoSha256: string | null;
  credentialCount: number;
  /** The institution's own label (T-082): never on a card, a payload or a public page. */
  groupId: string | null;
  group: HolderGroupRef | null;
  /** Set when the holder is archived (hidden from lists, cannot receive new credentials). */
  archivedAt: string | null;
  createdAt: string;
  updatedAt: string;
  /** Short-lived signed URL; only on single-holder responses and only when storage is configured. */
  photoUrl?: string;
}

interface Row {
  id: string;
  full_name: string | null;
  erased_at: Date | null;
  external_id: string | null;
  email: string | null;
  photo_key: string | null;
  photo_sha256: string | null;
  credential_count: number;
  group_id: string | null;
  group_name: string | null;
  group_colour: string | null;
  archived_at: Date | null;
  created_at: Date;
  updated_at: Date;
}

const SELECT = `SELECT h.id, h.full_name, h.erased_at, h.external_id, h.email, h.photo_key, h.photo_sha256,
    (SELECT count(*)::int FROM credentials c
      WHERE c.holder_id = h.id AND c.institution_id = app_institution_id()) AS credential_count,
    h.group_id, g.name AS group_name, g.colour AS group_colour, h.archived_at,
    h.created_at, h.updated_at
  FROM credential_holders h
  LEFT JOIN holder_groups g ON g.id = h.group_id AND g.institution_id = h.institution_id`;

// An erased row already has these columns NULL (DB CHECK); the view also forces them, so nothing personal can leak.
const toView = (r: Row): HolderView => ({
  id: r.id,
  fullName: r.erased_at ? null : r.full_name,
  erasedAt: r.erased_at ? r.erased_at.toISOString() : null,
  externalId: r.erased_at ? null : r.external_id,
  email: r.erased_at ? null : r.email,
  hasPhoto: r.erased_at ? false : r.photo_key !== null,
  photoSha256: r.erased_at ? null : r.photo_sha256,
  credentialCount: r.credential_count,
  groupId: r.erased_at ? null : r.group_id,
  group: !r.erased_at && r.group_id && r.group_name && r.group_colour ? { id: r.group_id, name: r.group_name, colour: r.group_colour } : null,
  archivedAt: r.archived_at ? r.archived_at.toISOString() : null,
  createdAt: r.created_at.toISOString(),
  updatedAt: r.updated_at.toISOString(),
});

const badRequest = (code: string, message: string) => new AppError(400, code, message);

export interface HolderInput {
  fullName?: string;
  externalId?: string | null;
  email?: string | null;
  /** Group id, or null for no group (T-082). */
  groupId?: string | null;
  /** Create only: a credential type code whose default group is applied when no group is given. Never stored. */
  credentialTypeCode?: string;
}

function parseName(v: unknown): string {
  if (typeof v !== 'string') throw badRequest('INVALID_FULL_NAME', 'Full name is required');
  const t = v.trim();
  if (t.length < 1 || t.length > MAX_NAME || CONTROL_RE.test(t)) {
    throw badRequest('INVALID_FULL_NAME', 'Full name must be 1-200 characters');
  }
  return t;
}

function parseExternalId(v: unknown): string | null {
  if (v === null) return null;
  if (typeof v !== 'string') throw badRequest('INVALID_EXTERNAL_ID', 'Invalid external id');
  const t = v.trim();
  if (t.length < 1 || t.length > MAX_EXTERNAL_ID || CONTROL_RE.test(t)) {
    throw badRequest('INVALID_EXTERNAL_ID', 'External id must be 1-100 characters or null');
  }
  return t;
}

function parseEmail(v: unknown): string | null {
  if (v === null) return null;
  if (typeof v !== 'string') throw badRequest('INVALID_EMAIL', 'Invalid email');
  const t = v.trim().toLowerCase();
  if (t.length > MAX_EMAIL || !EMAIL_RE.test(t) || CONTROL_RE.test(t)) {
    throw badRequest('INVALID_EMAIL', 'Invalid email address');
  }
  return t;
}

/** Validate a create/patch body. Unknown properties are rejected; nothing from the body is echoed back. */
export function parseHolderBody(body: unknown, mode: 'create' | 'patch'): HolderInput {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw badRequest('BAD_REQUEST', 'Invalid request');
  const b = body as Record<string, unknown>;
  const known = new Set(['fullName', 'externalId', 'email', 'groupId', ...(mode === 'create' ? ['credentialTypeCode'] : [])]);
  if (Object.keys(b).some((k) => !known.has(k))) throw badRequest('UNKNOWN_PROPERTY', 'Unknown property');
  const out: HolderInput = {};
  if ('fullName' in b) out.fullName = parseName(b.fullName);
  else if (mode === 'create') throw badRequest('INVALID_FULL_NAME', 'Full name is required');
  if ('externalId' in b) out.externalId = parseExternalId(b.externalId);
  if ('email' in b) out.email = parseEmail(b.email);
  if ('groupId' in b) {
    if (b.groupId !== null && !isUuid(b.groupId)) throw badRequest('INVALID_GROUP_ID', 'groupId must be a group id or null');
    out.groupId = b.groupId;
  }
  if ('credentialTypeCode' in b) {
    if (typeof b.credentialTypeCode !== 'string' || b.credentialTypeCode.length > 40) {
      throw badRequest('INVALID_TYPE_CODE', 'credentialTypeCode must be a type code');
    }
    out.credentialTypeCode = b.credentialTypeCode;
  }
  if (mode === 'patch' && Object.keys(out).length === 0) throw badRequest('BAD_REQUEST', 'Nothing to update');
  return out;
}

export const HOLDER_SORTS = ['name', 'externalId', 'createdAt', 'credentialCount'] as const;
export type HolderSort = (typeof HOLDER_SORTS)[number];

export interface HolderFilter {
  q?: string;
  /** A group id or 'none'. */
  group?: string;
  photo?: 'missing' | 'present';
  credentials?: 'none' | 'problem' | 'any';
  /** false (default): active holders only; true: archived only; all: both. */
  archived: 'false' | 'true' | 'all';
}

export interface ListQuery extends HolderFilter {
  sort: HolderSort;
  order: 'asc' | 'desc';
  limit: number;
  offset: number;
}

function parseFilter(q: Record<string, unknown>): HolderFilter {
  const oneOf = <T extends string>(v: unknown, name: string, allowed: readonly T[]): T | undefined => {
    if (v === undefined) return undefined;
    if (typeof v !== 'string' || !(allowed as readonly string[]).includes(v)) throw badRequest('BAD_REQUEST', `Invalid ${name}`);
    return v as T;
  };
  let search: string | undefined;
  if (q.q !== undefined) {
    if (typeof q.q !== 'string' || q.q.length > MAX_SEARCH) throw badRequest('BAD_REQUEST', 'Invalid search');
    search = q.q.trim() || undefined;
  }
  let group: string | undefined;
  if (q.group !== undefined) {
    if (q.group !== 'none' && !isUuid(q.group)) throw badRequest('INVALID_GROUP_ID', 'group must be a group id or none');
    group = q.group as string;
  }
  const photo = oneOf(q.photo, 'photo', ['missing', 'present'] as const);
  const credentials = oneOf(q.credentials, 'credentials', ['none', 'problem', 'any'] as const);
  const archived = oneOf(q.archived, 'archived', ['false', 'true', 'all'] as const) ?? 'false';
  return {
    ...(search ? { q: search } : {}),
    ...(group ? { group } : {}),
    ...(photo ? { photo } : {}),
    ...(credentials ? { credentials } : {}),
    archived,
  };
}

/** Filters only (no paging): the JSON body of POST /holders/export (same names and values as the list's query string). */
export function parseExportQuery(query: unknown): HolderFilter & { sort: HolderSort; order: 'asc' | 'desc' } {
  if (query !== undefined && query !== null && (typeof query !== 'object' || Array.isArray(query))) throw badRequest('BAD_REQUEST', 'Invalid request');
  const q = (query ?? {}) as Record<string, unknown>;
  const known = new Set(['q', 'group', 'photo', 'credentials', 'archived', 'sort', 'order']);
  if (Object.keys(q).some((k) => !known.has(k))) throw badRequest('UNKNOWN_PROPERTY', 'Unknown query parameter');
  return { ...parseFilter(q), ...parseSort(q) };
}

function parseSort(q: Record<string, unknown>): { sort: HolderSort; order: 'asc' | 'desc' } {
  const sort = q.sort === undefined ? 'createdAt' : q.sort;
  if (typeof sort !== 'string' || !(HOLDER_SORTS as readonly string[]).includes(sort)) throw badRequest('BAD_REQUEST', 'Invalid sort');
  const order = q.order === undefined ? (sort === 'createdAt' || sort === 'credentialCount' ? 'desc' : 'asc') : q.order;
  if (order !== 'asc' && order !== 'desc') throw badRequest('BAD_REQUEST', 'Invalid order');
  return { sort: sort as HolderSort, order };
}

export function parseListQuery(query: unknown): ListQuery {
  const q = (query ?? {}) as Record<string, unknown>;
  const known = new Set(['q', 'group', 'photo', 'credentials', 'archived', 'sort', 'order', 'limit', 'offset']);
  if (Object.keys(q).some((k) => !known.has(k))) throw badRequest('UNKNOWN_PROPERTY', 'Unknown query parameter');
  const int = (v: unknown, name: string, def: number, min: number, max: number): number => {
    if (v === undefined) return def;
    if (typeof v !== 'string' || !/^\d{1,9}$/.test(v)) throw badRequest('BAD_REQUEST', `Invalid ${name}`);
    const n = Number(v);
    if (n < min || n > max) throw badRequest('BAD_REQUEST', `Invalid ${name}`);
    return n;
  };
  return {
    ...parseFilter(q),
    ...parseSort(q),
    limit: int(q.limit, 'limit', DEFAULT_LIMIT, 1, MAX_LIMIT),
    offset: int(q.offset, 'offset', 0, 0, 1_000_000),
  };
}

const likeEscape = (s: string): string => s.replace(/[\\%_]/g, (c) => `\\${c}`);

const pgCode = (e: unknown): { code?: string; constraint?: string } =>
  e && typeof e === 'object' ? (e as { code?: string; constraint?: string }) : {};

const duplicateExternalId = () =>
  new AppError(409, 'DUPLICATE_EXTERNAL_ID', 'A holder with this external id already exists');

const EXPORT_MAX = 20_000;
const HISTORY_MAX = 100;
/** The only audit metadata keys the profile history shows. Everything else stays in the audit log. */
export const HISTORY_DETAIL_KEYS: ReadonlySet<string> = new Set([
  'reason',
  'credentialNumber',
  'credentialType',
  'previousStatus',
  'status',
  'newCredentialNumber',
  'fromGroupId',
  'toGroupId',
  'fields',
  'via',
]);

export interface GroupCounts {
  /** Holders matching every filter except the group filter. */
  all: number;
  /** ... of which have no group. */
  none: number;
  groups: { groupId: string; count: number }[];
}

export interface ProfileCredential {
  id: string;
  credentialNumber: string;
  type: { code: string; name: string };
  /** Includes the computed EXPIRED. */
  status: string;
  storedStatus: string;
  issuedAt: string | null;
  expiresAt: string | null;
  supersededBy: string | null;
}

export interface HistoryEntry {
  at: string;
  action: string;
  targetType: string | null;
  targetId: string | null;
  actorName: string | null;
  details: Record<string, unknown>;
}

/** WHERE clause for the list, counts and export. Values are always bound parameters; the institution is the session's. */
function buildWhere(f: HolderFilter, params: unknown[], withGroup: boolean, excludeErased = false): string {
  const parts = ['h.institution_id = app_institution_id()'];
  if (excludeErased) parts.push('h.erased_at IS NULL');
  if (f.q) {
    parts.push('h.erased_at IS NULL'); // `q` never matches an erased holder (ADR 0069 D7)
    params.push(`%${likeEscape(f.q)}%`);
    parts.push(`(h.full_name ILIKE $${params.length} OR h.external_id ILIKE $${params.length} OR h.email ILIKE $${params.length})`);
  }
  if (withGroup && f.group) {
    if (f.group === 'none') parts.push('h.group_id IS NULL');
    else {
      params.push(f.group);
      parts.push(`h.group_id = $${params.length}`);
    }
  }
  if (f.photo === 'missing') parts.push('h.photo_key IS NULL');
  if (f.photo === 'present') parts.push('h.photo_key IS NOT NULL');
  const creds = `FROM credentials c WHERE c.holder_id = h.id AND c.institution_id = app_institution_id()`;
  if (f.credentials === 'none') parts.push(`NOT EXISTS (SELECT 1 ${creds})`);
  if (f.credentials === 'any') parts.push(`EXISTS (SELECT 1 ${creds})`);
  if (f.credentials === 'problem') parts.push(`EXISTS (SELECT 1 ${creds} AND c.status IN ('SUSPENDED', 'REVOKED'))`);
  if (f.archived === 'false') parts.push('h.archived_at IS NULL');
  if (f.archived === 'true') parts.push('h.archived_at IS NOT NULL');
  return `WHERE ${parts.join(' AND ')}`;
}

/** ORDER BY from the whitelist only (never from request text), with a stable tie-break. */
function orderBy(q: { sort: HolderSort; order: 'asc' | 'desc' }): string {
  const dir = q.order === 'asc' ? 'ASC' : 'DESC';
  const col =
    q.sort === 'name'
      ? 'lower(h.full_name)'
      : q.sort === 'externalId'
        ? 'h.external_id'
        : q.sort === 'credentialCount'
          ? 'credential_count'
          : 'h.created_at';
  return `ORDER BY ${col} ${dir}${q.sort === 'externalId' ? ' NULLS LAST' : ''}, h.id ${dir}`;
}

/** Request-scoped repository: constructed from the session, the institution is never a parameter. */
export class HolderRepository {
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
      targetType: 'holder',
      targetId,
      metadata,
      ip: this.ipHash,
    });
  }

  /** Early check (before an upload body is read or stored); setPhoto re-checks inside its transaction. */
  async assertActive(): Promise<void> {
    await this.db.withTenant(this.session, assertInstitutionActive);
  }

  private ctx(): GroupAuditContext {
    return { institutionId: this.session.institutionId, actorId: this.session.userId, ipHash: this.ipHash };
  }

  async list(q: ListQuery): Promise<{
    items: HolderView[];
    total: number;
    limit: number;
    offset: number;
    groupCounts: GroupCounts;
  }> {
    return this.db.withTenant(this.session, async (c) => {
      const params: unknown[] = [];
      const where = buildWhere(q, params, true);
      const total = await c.query<{ n: number }>(`SELECT count(*)::int AS n FROM credential_holders h ${where}`, params);
      // Tab counts follow every filter except the group itself, so each tab shows what it would list.
      const cParams: unknown[] = [];
      const cWhere = buildWhere(q, cParams, false);
      const counts = await c.query<{ group_id: string | null; n: number }>(
        `SELECT h.group_id, count(*)::int AS n FROM credential_holders h ${cWhere} GROUP BY h.group_id`,
        cParams,
      );
      params.push(q.limit, q.offset);
      const rows = await c.query<Row>(
        `${SELECT} ${where} ${orderBy(q)} LIMIT $${params.length - 1} OFFSET $${params.length}`,
        params,
      );
      const groups = counts.rows.filter((r) => r.group_id !== null).map((r) => ({ groupId: r.group_id!, count: r.n }));
      const groupCounts: GroupCounts = {
        all: counts.rows.reduce((s, r) => s + r.n, 0),
        none: counts.rows.find((r) => r.group_id === null)?.n ?? 0,
        groups,
      };
      return { items: rows.rows.map(toView), total: total.rows[0]!.n, limit: q.limit, offset: q.offset, groupCounts };
    });
  }

  /** The whole filtered list, for export.csv. Refuses more than EXPORT_MAX rows rather than truncating silently. */
  async exportRows(q: HolderFilter & { sort: HolderSort; order: 'asc' | 'desc' }): Promise<HolderView[]> {
    return this.db.withTenant(this.session, async (c) => {
      const params: unknown[] = [];
      const where = buildWhere(q, params, true, true); // erased holders are never exported (ADR 0069 D7)
      const total = await c.query<{ n: number }>(`SELECT count(*)::int AS n FROM credential_holders h ${where}`, params);
      if (total.rows[0]!.n > EXPORT_MAX) {
        throw new AppError(400, 'EXPORT_TOO_LARGE', `The export is limited to ${EXPORT_MAX} holders: narrow the filter`);
      }
      const rows = await c.query<Row>(`${SELECT} ${where} ${orderBy(q)}`, params);
      await this.audit(c, 'holders.exported', null, {
        count: rows.rows.length,
        filters: { ...(q.q ? { q: true } : {}), ...(q.group ? { group: q.group } : {}), ...(q.photo ? { photo: q.photo } : {}), ...(q.credentials ? { credentials: q.credentials } : {}), archived: q.archived },
      });
      return rows.rows.map(toView);
    });
  }

  /** Holder profile (T-082): the view plus every credential and a capped history from the audit log. */
  async profile(id: string): Promise<{ view: HolderView; photoKey: string | null; credentials: ProfileCredential[]; history: HistoryEntry[] }> {
    if (!isUuid(id)) throw new NotFoundError();
    return this.db.withTenant(this.session, async (c) => {
      const r = await c.query<Row>(`${SELECT} WHERE h.id = $1 AND h.institution_id = app_institution_id()`, [id]);
      const row = r.rows[0];
      if (!row) throw new NotFoundError();
      const creds = await c.query<{
        id: string;
        credential_number: string;
        status: string;
        issued_at: Date | null;
        expires_at: Date | null;
        type_code: string;
        type_name: string;
        superseded_by: string | null;
      }>(
        `SELECT c.id, c.credential_number, c.status::text AS status, c.issued_at, c.expires_at, c.superseded_by,
                t.code AS type_code, t.name AS type_name
           FROM credentials c
           JOIN credential_types t ON t.id = c.type_id AND t.institution_id = c.institution_id
          WHERE c.holder_id = $1 AND c.institution_id = app_institution_id()
          ORDER BY c.created_at DESC, c.id DESC`,
        [id],
      );
      const now = Date.now();
      const credentials: ProfileCredential[] = creds.rows.map((x) => ({
        id: x.id,
        credentialNumber: x.credential_number,
        type: { code: x.type_code, name: x.type_name },
        // EXPIRED is computed at read time, never stored (invariant 4).
        status: x.status === 'ACTIVE' && x.expires_at && x.expires_at.getTime() <= now ? 'EXPIRED' : x.status,
        storedStatus: x.status,
        issuedAt: x.issued_at ? x.issued_at.toISOString() : null,
        expiresAt: x.expires_at ? x.expires_at.toISOString() : null,
        supersededBy: x.superseded_by,
      }));
      const hist = await c.query<{
        created_at: Date;
        action: string;
        target_type: string | null;
        target_id: string | null;
        metadata: Record<string, unknown>;
        actor_name: string | null;
      }>(
        `SELECT a.created_at, a.action, a.target_type, a.target_id, a.metadata, u.name AS actor_name
           FROM audit_logs a
           LEFT JOIN users u ON u.id = a.actor_id
          WHERE a.institution_id = app_institution_id()
            AND ((a.target_type = 'holder' AND a.target_id = $1)
              OR (a.target_type = 'credential' AND a.target_id = ANY($2::text[])))
          ORDER BY a.seq DESC LIMIT ${HISTORY_MAX}`,
        [id, credentials.map((x) => x.id)],
      );
      const history: HistoryEntry[] = hist.rows.map((h) => ({
        at: h.created_at.toISOString(),
        action: h.action,
        targetType: h.target_type,
        targetId: h.target_id,
        actorName: h.actor_name,
        details: Object.fromEntries(Object.entries(h.metadata ?? {}).filter(([k]) => HISTORY_DETAIL_KEYS.has(k))),
      }));
      return { view: toView(row), photoKey: row.photo_key, credentials, history };
    });
  }

  /** Archive or unarchive. Idempotent: repeating the action changes nothing and writes no second audit entry. */
  async setArchived(id: string, archived: boolean): Promise<HolderView> {
    if (!isUuid(id)) throw new NotFoundError();
    return this.db.withTenant(this.session, async (c) => {
      const cur = await c.query<{ archived_at: Date | null; erased_at: Date | null }>(
        `SELECT archived_at, erased_at FROM credential_holders WHERE id = $1 AND institution_id = app_institution_id() FOR UPDATE`,
        [id],
      );
      if (!cur.rows[0]) throw new NotFoundError();
      if (cur.rows[0].erased_at !== null) throw holderErased();
      if ((cur.rows[0].archived_at !== null) !== archived) {
        await c.query(
          `UPDATE credential_holders SET archived_at = ${archived ? 'now()' : 'NULL'}, updated_at = now()
            WHERE id = $1 AND institution_id = app_institution_id()`,
          [id],
        );
        await this.audit(c, archived ? 'holder.archived' : 'holder.unarchived', id, {});
      }
      const r = await c.query<Row>(`${SELECT} WHERE h.id = $1 AND h.institution_id = app_institution_id()`, [id]);
      return toView(r.rows[0]!);
    });
  }

  async get(id: string): Promise<{ view: HolderView; photoKey: string | null }> {
    if (!isUuid(id)) throw new NotFoundError();
    return this.db.withTenant(this.session, async (c) => {
      const r = await c.query<Row>(`${SELECT} WHERE h.id = $1 AND h.institution_id = app_institution_id()`, [id]);
      const row = r.rows[0];
      if (!row) throw new NotFoundError();
      return { view: toView(row), photoKey: row.photo_key };
    });
  }

  async create(input: HolderInput): Promise<HolderView> {
    const id = randomUUID();
    try {
      return await this.db.withTenant(this.session, async (c) => {
        let groupId = input.groupId ?? null;
        let via: string | undefined;
        if (input.credentialTypeCode !== undefined) {
          const t = await c.query<{ default_group_id: string | null }>(
            `SELECT default_group_id FROM credential_types WHERE code = $1 AND institution_id = app_institution_id()`,
            [input.credentialTypeCode],
          );
          if (!t.rows[0]) throw new NotFoundError();
          if (groupId === null && t.rows[0].default_group_id) {
            groupId = t.rows[0].default_group_id;
            via = 'default_group';
          }
        }
        if (groupId !== null) {
          const g = await c.query(`SELECT 1 FROM holder_groups WHERE id = $1 AND institution_id = app_institution_id()`, [groupId]);
          if (g.rowCount === 0) throw new NotFoundError();
        }
        await c.query(
          `INSERT INTO credential_holders (id, institution_id, full_name, external_id, email, group_id, updated_at)
           VALUES ($1, app_institution_id(), $2, $3, $4, $5, now())`,
          [id, input.fullName, input.externalId ?? null, input.email ?? null, groupId],
        );
        const r = await c.query<Row>(`${SELECT} WHERE h.id = $1 AND h.institution_id = app_institution_id()`, [id]);
        await this.audit(c, 'holder.created', id, { ...(groupId ? { groupId } : {}), ...(via ? { via } : {}) });
        return toView(r.rows[0]!);
      });
    } catch (e) {
      if (pgCode(e).code === '23505') throw duplicateExternalId();
      throw e;
    }
  }

  async update(id: string, patch: HolderInput): Promise<HolderView> {
    if (!isUuid(id)) throw new NotFoundError();
    const sets: string[] = [];
    const params: unknown[] = [id];
    const add = (col: string, v: unknown) => {
      params.push(v);
      sets.push(`${col} = $${params.length}`);
    };
    if (patch.fullName !== undefined) add('full_name', patch.fullName);
    if (patch.externalId !== undefined) add('external_id', patch.externalId);
    if (patch.email !== undefined) add('email', patch.email);
    try {
      return await this.db.withTenant(this.session, async (c) => {
        await lockLiveHolder(c, id); // 404 when not ours, 409 HOLDER_ERASED when erased (ADR 0069 D7)
        if (sets.length > 0) {
          const u = await c.query(
            `UPDATE credential_holders SET ${sets.join(', ')}, updated_at = now()
              WHERE id = $1 AND institution_id = app_institution_id()`,
            params,
          );
          if (u.rowCount === 0) throw new NotFoundError();
          await this.audit(c, 'holder.updated', id, {
            fields: Object.keys(patch).filter((k) => k !== 'groupId'),
          }); // names only, never PII values
        }
        if (patch.groupId !== undefined) await setHolderGroup(c, this.ctx(), id, patch.groupId);
        const r = await c.query<Row>(`${SELECT} WHERE h.id = $1 AND h.institution_id = app_institution_id()`, [id]);
        return toView(r.rows[0]!);
      });
    } catch (e) {
      if (pgCode(e).code === '23505') throw duplicateExternalId();
      throw e;
    }
  }

  /**
   * Point the holder at a new photo object. Returns the previous key only when it is safe to delete after commit:
   * an object that a signed credential payload commits to (holder.photoSha256), or that is the same object as the
   * new one, is kept (T-018 review M1, ADR 0016). Keys are content-addressed, so card/verify can find it by hash.
   */
  async setPhoto(
    id: string,
    key: string,
    sha256: string,
  ): Promise<{ view: HolderView; previousKey: string | null }> {
    if (!isUuid(id)) throw new NotFoundError();
    return this.db.withTenant(this.session, async (c) => {
      await assertInstitutionActive(c);
      const cur = await c.query<{ photo_key: string | null; photo_sha256: string | null; erased_at: Date | null }>(
        `SELECT photo_key, photo_sha256, erased_at FROM credential_holders
          WHERE id = $1 AND institution_id = app_institution_id() FOR UPDATE`,
        [id],
      );
      const prev = cur.rows[0];
      if (!prev) throw new NotFoundError();
      if (prev.erased_at !== null) throw holderErased();
      await c.query(
        `UPDATE credential_holders SET photo_key = $2, photo_sha256 = $3, updated_at = now()
          WHERE id = $1 AND institution_id = app_institution_id()`,
        [id, key, sha256],
      );
      let deletable = prev.photo_key !== null && prev.photo_key !== key;
      if (deletable && prev.photo_sha256) {
        const used = await c.query(
          `SELECT 1 FROM credentials
            WHERE holder_id = $1 AND institution_id = app_institution_id()
              AND payload -> 'holder' ->> 'photoSha256' = $2 LIMIT 1`,
          [id, prev.photo_sha256],
        );
        if (used.rowCount) deletable = false;
      }
      await this.audit(c, 'holder.photo_updated', id, { photoSha256: sha256, previousPhotoSha256: prev.photo_sha256 });
      const r = await c.query<Row>(`${SELECT} WHERE h.id = $1 AND h.institution_id = app_institution_id()`, [id]);
      return { view: toView(r.rows[0]!), previousKey: deletable ? prev.photo_key : null };
    });
  }

  /** Delete a holder that has no credentials; returns the photo key to remove after commit. */
  async delete(id: string): Promise<string | null> {
    if (!isUuid(id)) throw new NotFoundError();
    try {
      return await this.db.withTenant(this.session, async (c) => {
        // Lock the holder row first so a concurrent issuance (which needs it to exist) cannot slip in.
        const cur = await c.query<{ photo_key: string | null; erased_at: Date | null }>(
          `SELECT photo_key, erased_at FROM credential_holders
            WHERE id = $1 AND institution_id = app_institution_id() FOR UPDATE`,
          [id],
        );
        if (!cur.rows[0]) throw new NotFoundError();
        if (cur.rows[0].erased_at !== null) throw holderErased();
        const n = await c.query<{ n: number }>(
          `SELECT count(*)::int AS n FROM credentials WHERE holder_id = $1 AND institution_id = app_institution_id()`,
          [id],
        );
        if (n.rows[0]!.n > 0) throw hasCredentials();
        await c.query(`DELETE FROM credential_holders WHERE id = $1 AND institution_id = app_institution_id()`, [id]);
        await this.audit(c, 'holder.deleted', id, {});
        return cur.rows[0].photo_key;
      });
    } catch (e) {
      if (pgCode(e).code === '23503') throw hasCredentials(); // FK RESTRICT is the backstop
      throw e;
    }
  }
}

/** Lock the holder row; 404 when it is not this institution's, 409 HOLDER_ERASED when it was erased. */
async function lockLiveHolder(c: PoolClient, id: string): Promise<void> {
  const r = await c.query<{ erased_at: Date | null }>(
    `SELECT erased_at FROM credential_holders WHERE id = $1 AND institution_id = app_institution_id() FOR UPDATE`,
    [id],
  );
  if (!r.rows[0]) throw new NotFoundError();
  if (r.rows[0].erased_at !== null) throw holderErased();
}

const hasCredentials = () =>
  new AppError(409, 'HOLDER_HAS_CREDENTIALS', 'This holder has credentials and cannot be deleted');

const tenantScope = (req: FastifyRequest): TenantSession => {
  const s: AuthSession | null = req.session;
  if (!s || s.kind !== 'tenant') throw new AppError(403, 'FORBIDDEN', 'Insufficient role');
  return { kind: 'tenant', userId: s.userId, institutionId: s.institutionId };
};

export interface HolderRoutesOptions {
  db: Db;
  /** Undefined when object storage is not configured: photo upload answers 503, photoUrl is omitted. */
  storage: ObjectStorage | undefined;
  photoMaxBytes: number;
  log: FastifyBaseLogger;
  hashIp?: (ip: string | undefined) => string | undefined;
  limiters?: HolderLimiters;
}

/** A spreadsheet treats a cell that starts with these as a formula: prefix an apostrophe (CSV injection). */
const FORMULA_START = /^[=+\-@\t\r]/;
export const csvCell = (v: string): string => {
  const t = FORMULA_START.test(v) ? `'${v}` : v;
  return /[",\r\n]/.test(t) ? `"${t.replace(/"/g, '""')}"` : t;
};

/** CSV of the holder list: name, external id, email, group, has photo, credential count, archived. No tokens, no keys. */
export function holdersCsv(rows: HolderView[]): string {
  const lines = [['Name', 'External ID', 'Email', 'Group', 'Has photo', 'Credentials', 'Archived'].join(',')];
  for (const r of rows) {
    lines.push(
      [
        csvCell(r.fullName ?? ''),
        csvCell(r.externalId ?? ''),
        csvCell(r.email ?? ''),
        csvCell(r.group?.name ?? ''),
        r.hasPhoto ? 'yes' : 'no',
        String(r.credentialCount),
        r.archivedAt ? 'yes' : 'no',
      ].join(','),
    );
  }
  return `${String.fromCharCode(0xfeff)}${lines.join('\r\n')}\r\n`; // UTF-8 BOM so spreadsheets read accents correctly
}

export function registerHolders(app: FastifyInstance, o: HolderRoutesOptions): void {
  const ia = { preHandler: app.requireRole('INSTITUTION_ADMIN') };
  const repo = (req: FastifyRequest) => new HolderRepository(o.db, tenantScope(req), o.hashIp?.(req.ip) ?? null);
  const noStore = (reply: { header: (k: string, v: string) => unknown }) => void reply.header('Cache-Control', 'no-store');

  const withPhotoUrl = async (view: HolderView, key: string | null): Promise<HolderView> => {
    if (!key || !o.storage) return view;
    return { ...view, photoUrl: await o.storage.signedGetUrl(key, PHOTO_URL_TTL_SECONDS) };
  };

  app.get('/holders', ia, async (req, reply) => {
    noStore(reply);
    return repo(req).list(parseListQuery(req.query));
  });

  app.post('/holders', ia, async (req, reply) => {
    noStore(reply);
    const scope = tenantScope(req);
    const input = parseHolderBody(req.body, 'create');
    const view = await repo(req).create(input);
    o.log.info(
      { event: 'holder.created', actorId: scope.userId, institutionId: scope.institutionId, holderId: view.id },
      'holder created',
    );
    return reply.status(201).send(view);
  });

  // Export of the current filter (T-082). Audit-logged inside the repository; never contains tokens.
  // It writes an audit entry and uses quota, so it is a POST that needs the CSRF header (a GET could be triggered
  // cross-site under SameSite=Lax). The old GET answers 405 and points here (ADR 0059).
  app.get('/holders/export.csv', ia, async (_req, reply) => {
    noStore(reply);
    void reply.header('Allow', 'POST');
    return reply.status(405).send({ error: { code: 'METHOD_NOT_ALLOWED', message: 'Use POST /api/v1/holders/export with the filters as a JSON body', use: 'POST /api/v1/holders/export' } });
  });

  app.post('/holders/export', ia, async (req, reply) => {
    noStore(reply);
    const scope = tenantScope(req);
    const filters = parseExportQuery(req.body);
    await o.limiters?.exportCsv(scope.institutionId);
    const rows = await repo(req).exportRows(filters);
    o.log.info({ event: 'holders.exported', actorId: scope.userId, institutionId: scope.institutionId, count: rows.length }, 'holders exported');
    void reply.header('Content-Type', 'text/csv; charset=utf-8');
    void reply.header('Content-Disposition', 'attachment; filename="holders.csv"');
    return holdersCsv(rows);
  });

  app.get('/holders/:id', ia, async (req, reply) => {
    noStore(reply);
    const p = await repo(req).profile((req.params as { id: string }).id);
    return { ...(await withPhotoUrl(p.view, p.photoKey)), credentials: p.credentials, history: p.history };
  });

  for (const action of ['archive', 'unarchive'] as const) {
    app.post(`/holders/:id/${action}`, ia, async (req, reply) => {
      noStore(reply);
      const scope = tenantScope(req);
      const id = (req.params as { id: string }).id;
      const view = await repo(req).setArchived(id, action === 'archive');
      o.log.info({ event: `holder.${action}d`, actorId: scope.userId, institutionId: scope.institutionId, holderId: view.id }, `holder ${action}d`);
      return view;
    });
  }

  app.patch('/holders/:id', ia, async (req, reply) => {
    noStore(reply);
    const scope = tenantScope(req);
    const id = (req.params as { id: string }).id;
    const patch = parseHolderBody(req.body, 'patch');
    const view = await repo(req).update(id, patch);
    o.log.info(
      { event: 'holder.updated', actorId: scope.userId, institutionId: scope.institutionId, holderId: view.id, fields: Object.keys(patch) },
      'holder updated',
    );
    const { photoKey } = await repo(req).get(id);
    return withPhotoUrl(view, photoKey);
  });

  app.delete('/holders/:id', ia, async (req, reply) => {
    noStore(reply);
    const scope = tenantScope(req);
    const id = (req.params as { id: string }).id;
    const photoKey = await repo(req).delete(id);
    if (photoKey && o.storage) {
      await o.storage.delete(photoKey).catch(() => {
        o.log.warn({ event: 'holder.photo_cleanup_failed', institutionId: scope.institutionId }, 'photo not deleted');
      });
    }
    o.log.info(
      { event: 'holder.deleted', actorId: scope.userId, institutionId: scope.institutionId, holderId: id },
      'holder deleted',
    );
    return reply.status(204).send();
  });

  // Multipart is registered only in this encapsulated scope, so no other holder route accepts uploads.
  void app.register(async (sub) => {
    await sub.register(multipart, {
      limits: { fileSize: o.photoMaxBytes, files: 1, fields: 0, parts: 2, headerPairs: 20 },
    });

    sub.post('/holders/:id/photo', ia, async (req, reply) => {
      noStore(reply);
      const scope = tenantScope(req);
      const id = (req.params as { id: string }).id;
      if (!o.storage) throw new AppError(503, 'STORAGE_UNAVAILABLE', 'File storage is not available');
      const existing = await repo(req).get(id); // 404 before reading the body when the holder is not ours
      if (existing.view.erasedAt !== null) throw holderErased(); // ADR 0069 D7: refuse before anything is read or stored
      await repo(req).assertActive(); // suspended institution: refuse before reading or storing anything

      const { type, bytes } = await readImageUpload(req, 'Photo');
      // Hash of exactly the bytes that are stored (after stripping), as credential payloads commit to it.
      const sha256 = createHash('sha256').update(bytes).digest('hex');
      // Server-generated, content-addressed key: session institution, holder id (validated uuid), SHA-256 of the bytes.
      const key = `institutions/${scope.institutionId}/holders/${id}/photo/${sha256}.${extensionOf(type)}`;
      try {
        await o.storage.put(key, bytes, type);
      } catch (e) {
        if (!(e instanceof StorageError)) throw e;
        o.log.error({ event: 'holder.photo_store_failed', institutionId: scope.institutionId }, 'photo store failed');
        throw new AppError(503, 'STORAGE_UNAVAILABLE', 'File storage is not available');
      }

      // If this fails the new object is left in place: the key is content-addressed, so it may be the very object
      // the holder or a signed credential already uses (ADR 0016).
      let result: Awaited<ReturnType<HolderRepository['setPhoto']>>;
      try {
        result = await repo(req).setPhoto(id, key, sha256);
      } catch (e) {
        // Erased while the upload was in flight: nothing may stay under the erased holder's prefix.
        if (e instanceof AppError && e.code === 'HOLDER_ERASED') {
          await o.storage.delete(key).catch(() => {
            o.log.warn({ event: 'holder.photo_cleanup_failed', institutionId: scope.institutionId }, 'photo not deleted');
          });
        }
        throw e;
      }
      if (result.previousKey) {
        await o.storage.delete(result.previousKey).catch(() => {
          o.log.warn({ event: 'holder.photo_cleanup_failed', institutionId: scope.institutionId }, 'old photo not deleted');
        });
      }
      o.log.info(
        { event: 'holder.photo_updated', actorId: scope.userId, institutionId: scope.institutionId, holderId: id },
        'holder photo updated',
      );
      return withPhotoUrl(result.view, key);
    });
  });
}
