// T-082 (ADR 0056): holder groups, list filters, profile, archive, default group, "Send a new link", bulk jobs and
// export. Integration tests: skipped when DATABASE_URL is unset. They run as igaro_app (RLS on) in a scratch schema.
import { createHash, randomBytes } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { Writable } from 'node:stream';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import pg from 'pg';
import type { FastifyInstance } from 'fastify';
import { generateSigningKey } from '@igaro/core';
import { failHolderBulk, HolderBulkApiError, HolderBulkIncompleteError, runHolderBulk, type HolderBulkApi, type HolderBulkDeps } from '@igaro/worker';
import { buildApp } from './app.js';
import { csrfTokenFor, hashPassword } from './auth.js';
import { Db } from './db.js';
import { holdersCsv, parseListQuery, type HolderView } from './holders.js';
import { parseBulkIssueBody } from './holder-bulk.js';
import { MemoryCardRenderQueue, MemoryHolderBulkQueue, MemoryHolderDeliveryQueue } from './notifications.js';

const url = process.env.DATABASE_URL;
const migrationsDir = new URL('../../../packages/db/prisma/migrations/', import.meta.url);

const INST_A = '11111111-1111-4111-8111-111111111111';
const INST_B = '22222222-2222-4222-8222-222222222222';
const U_PA = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const U_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const U_B = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const PW = 'correct horse battery staple';
const INTERNAL = 'internal-secret-for-tests-0123456789abcdef';
const MISSING = '99999999-9999-4999-8999-999999999999';
// A third institution whose counts the list tests control completely.
const INST_L = '33333333-3333-4333-8333-333333333333';
const U_L = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const PHOTO_SHA = createHash('sha256').update('photo').digest('hex');
const json = { 'content-type': 'application/json' };
const BIG = { ipMax: 10000, accountMax: 10000, windowSeconds: 900 };
const rateLimit = { login: BIG, reset: BIG, token: { ipMax: 10000, windowSeconds: 900 } };
const sha = (s: string) => createHash('sha256').update(s).digest('hex');

describe('request parsing (no database)', () => {
  it('parses list filters and refuses anything else', () => {
    const q = parseListQuery({ group: 'none', photo: 'missing', credentials: 'problem', archived: 'all', sort: 'name', order: 'desc', q: ' ada ' });
    expect(q).toMatchObject({ group: 'none', photo: 'missing', credentials: 'problem', archived: 'all', sort: 'name', order: 'desc', q: 'ada', limit: 50, offset: 0 });
    expect(parseListQuery({})).toMatchObject({ archived: 'false', sort: 'createdAt', order: 'desc' });
    for (const bad of [{ group: 'x' }, { photo: 'maybe' }, { credentials: 'all' }, { archived: 'yes' }, { sort: 'email' }, { order: 'up' }, { evil: '1' }, { sort: 'name; DROP TABLE x' }]) {
      expect(() => parseListQuery(bad)).toThrow();
    }
  });
  it('bulk issue needs exactly one of holderIds and groupId and at most 1000 holders', () => {
    const base = { credentialTypeCode: 'T', attributes: {} };
    expect(() => parseBulkIssueBody({ ...base })).toThrow();
    expect(() => parseBulkIssueBody({ ...base, holderIds: [MISSING], groupId: MISSING })).toThrow();
    expect(() => parseBulkIssueBody({ ...base, holderIds: [] })).toThrow();
    expect(() => parseBulkIssueBody({ ...base, holderIds: ['nope'] })).toThrow();
    const many = Array.from({ length: 1001 }, (_, i) => `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`);
    expect(() => parseBulkIssueBody({ ...base, holderIds: many })).toThrow(/At most 1000/);
    expect(parseBulkIssueBody({ ...base, holderIds: many.slice(0, 1000) }).holderIds).toHaveLength(1000);
    expect(parseBulkIssueBody({ ...base, groupId: MISSING }).groupId).toBe(MISSING);
  });
  it('csv cells that look like formulas are neutralised and quotes are escaped', () => {
    const row = { fullName: '=HYPERLINK("x")', externalId: '+1', email: null, group: { id: 'g', name: 'A,B', colour: 'blue' }, hasPhoto: true, credentialCount: 2, archivedAt: null } as unknown as HolderView;
    const csv = holdersCsv([row]);
    expect(csv).toContain(`"'=HYPERLINK(""x"")",'+1,,"A,B",yes,2,no`);
  });
});

interface Client {
  headers: Record<string, string>;
}

describe.skipIf(!url)('holders groups, profile, links and bulk (needs Postgres)', () => {
  const schema = `t082_${randomBytes(4).toString('hex')}`;
  const master = randomBytes(32);
  let owner: pg.Client;
  let db: Db;
  let app: FastifyInstance;
  let pa: Client;
  let a: Client;
  let b: Client;
  let l: Client;
  const logs: string[] = [];
  const delivery = new MemoryHolderDeliveryQueue();
  const cards = new MemoryCardRenderQueue();
  const bulkQueue = new MemoryHolderBulkQueue();

  const ownerQuery = async (sql: string, params: unknown[] = []) => {
    await owner.query('BEGIN');
    await owner.query(`SELECT set_config('app.is_platform_admin','true',true)`);
    try {
      const r = await owner.query(sql, params);
      await owner.query('COMMIT');
      return r;
    } catch (e) {
      await owner.query('ROLLBACK');
      throw e;
    }
  };

  const loginAs = async (email: string): Promise<Client> => {
    const res = await app.inject({ method: 'POST', url: '/api/v1/auth/login', headers: json, payload: { email, password: PW } });
    expect(res.statusCode).toBe(200);
    const cookie = String(res.headers['set-cookie']).split(';')[0]!;
    const token = cookie.slice(cookie.indexOf('=') + 1);
    return { headers: { cookie, 'x-csrf-token': csrfTokenFor(token) } };
  };

  const call = (c: Client | null, method: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE', path: string, payload?: unknown) =>
    app.inject({
      method,
      url: `/api/v1${path}`,
      headers: { ...(c?.headers ?? {}), ...(payload === undefined ? {} : json) },
      ...(payload === undefined ? {} : { payload: payload as Record<string, unknown> }),
    });

  const internal = (path: string, payload: unknown, headers: Record<string, string> = { authorization: `Bearer ${INTERNAL}` }) =>
    app.inject({ method: 'POST', url: `/api/v1/internal/holders/bulk/jobs${path}`, headers: { ...headers, ...json }, payload: payload as Record<string, unknown>, remoteAddress: '127.0.0.1' });

  const mkGroup = async (c: Client, name: string, colour?: string): Promise<{ id: string; name: string }> => {
    const res = await call(c, 'POST', '/holder-groups', { name, ...(colour ? { colour } : {}) });
    expect(res.statusCode).toBe(201);
    return res.json();
  };

  /** Insert holders directly (so tests can control photo and e-mail); returns ids. */
  const mkHolder = async (inst: string, name: string, o: { photo?: boolean; email?: string | null; ext?: string | null; group?: string | null; archived?: boolean } = {}): Promise<string> => {
    const id = crypto.randomUUID();
    const photo = o.photo ?? true;
    await ownerQuery(
      `INSERT INTO credential_holders (id, institution_id, full_name, external_id, email, photo_key, photo_sha256, group_id, archived_at, updated_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,now())`,
      [id, inst, name, o.ext ?? null, o.email === undefined ? null : o.email, photo ? `institutions/${inst}/holders/${id}/photo/${PHOTO_SHA}.png` : null, photo ? PHOTO_SHA : null, o.group ?? null, o.archived ? new Date() : null],
    );
    return id;
  };

  const issue = async (c: Client, holderId: string, code = 'STUDENT_ID') => {
    const res = await call(c, 'POST', '/credentials', { holderId, credentialTypeCode: code, attributes: { program: 'Law' } });
    expect(res.statusCode).toBe(201);
    return res.json() as { id: string; verificationToken: string; holderToken: string };
  };

  const auditCount = async (inst: string, action: string) =>
    Number((await ownerQuery(`SELECT count(*)::int AS n FROM audit_logs WHERE institution_id = $1 AND action = $2`, [inst, action])).rows[0]!.n);

  beforeAll(async () => {
    owner = new pg.Client({ connectionString: url });
    await owner.connect();
    await owner.query(`CREATE SCHEMA "${schema}"`);
    await owner.query(`SET search_path TO "${schema}"`);
    const dirs = readdirSync(migrationsDir, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => d.name)
      .sort();
    for (const d of dirs) await owner.query(readFileSync(new URL(`${d}/migration.sql`, migrationsDir), 'utf8'));
    await owner.query(`GRANT USAGE ON SCHEMA "${schema}" TO igaro_app`);

    const pwHash = await hashPassword(PW);
    for (const [id, slug] of [[INST_A, 'inst-a'], [INST_B, 'inst-b']] as const) {
      await ownerQuery(`INSERT INTO institutions (id, name, slug, updated_at) VALUES ($1,$2,$3,now())`, [id, `Inst ${slug}`, slug]);
      const k = generateSigningKey(master);
      await ownerQuery(
        `INSERT INTO institution_keys (id, institution_id, kid, algorithm, public_key, encrypted_private_key, status)
         VALUES (gen_random_uuid(), $1, $2, 'Ed25519', $3, $4, 'ACTIVE')`,
        [id, k.kid, k.publicKey, k.encryptedPrivateKey],
      );
      await ownerQuery(
        `INSERT INTO credential_types (id, institution_id, code, name, kind, attribute_schema, validity_days, updated_at)
         VALUES (gen_random_uuid(), $1, 'STUDENT_ID', 'Student ID', 'ID_CARD', $2::jsonb, 365, now()),
                (gen_random_uuid(), $1, 'CERT', 'Certificate', 'CERTIFICATE', $2::jsonb, NULL, now())`,
        [id, JSON.stringify([{ key: 'program', label: 'Programme', type: 'string', required: true }])],
      );
    }
    for (const [id, inst, email, role] of [
      [U_PA, null, 'pa@example.test', 'PLATFORM_ADMIN'],
      [U_A, INST_A, 'a@example.test', 'INSTITUTION_ADMIN'],
      [U_B, INST_B, 'b@example.test', 'INSTITUTION_ADMIN'],
    ] as const) {
      await ownerQuery(
        `INSERT INTO users (id, institution_id, email, name, password_hash, role, status, updated_at)
         VALUES ($1,$2,$3,'Admin Name',$4,$5,'ACTIVE',now())`,
        [id, inst, email, pwHash, role],
      );
    }

    db = new Db({ connectionString: url!, max: 8, poolConfig: { options: `-c search_path=${schema} -c role=igaro_app` } });
    app = await buildApp({
      config: { logLevel: 'debug', rateLimit, masterKey: master, internalApiToken: INTERNAL },
      db,
      holderDelivery: delivery,
      cardRender: cards,
      holderBulk: bulkQueue,
      holderLimits: { linkPerInstitution: { max: 1000, windowSeconds: 3600 }, bulkJobs: { max: 1000, windowSeconds: 3600 } },
      logStream: new Writable({
        write(c, _e, cb) {
          logs.push(String(c));
          cb();
        },
      }),
    });
    pa = await loginAs('pa@example.test');
    a = await loginAs('a@example.test');
    b = await loginAs('b@example.test');
  });

  afterAll(async () => {
    await app?.close();
    await db?.close();
    if (!owner) return;
    await owner.query('ROLLBACK').catch(() => undefined);
    await owner.query('RESET search_path');
    await owner.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    await owner.end();
  });

  describe('authorization', () => {
    it('401 without a session, 403 for a platform admin, on every new route', async () => {
      const routes: ['GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE', string, unknown?][] = [
        ['GET', '/holder-groups'],
        ['POST', '/holder-groups', { name: 'x' }],
        ['POST', '/holder-groups/suggested', { names: ['x'] }],
        ['PUT', '/holder-groups/order', { ids: [] }],
        ['PATCH', `/holder-groups/${MISSING}`, { name: 'x' }],
        ['DELETE', `/holder-groups/${MISSING}`],
        ['GET', '/holders/export.csv'],
        ['POST', '/holders/export', {}],
        ['POST', `/holders/${MISSING}/archive`, {}],
        ['POST', `/holders/${MISSING}/unarchive`, {}],
        ['POST', `/credentials/${MISSING}/holder-link`],
        ['POST', '/holders/bulk/issue', {}],
        ['POST', '/holders/bulk/move', {}],
        ['POST', '/holders/bulk/new-links', {}],
        ['GET', `/holders/bulk/jobs/${MISSING}`],
      ];
      for (const [m, p, body] of routes) {
        expect((await call(null, m, p, body)).statusCode, `${m} ${p}`).toBe(401);
        expect((await call(pa, m, p, body)).statusCode, `${m} ${p}`).toBe(403);
      }
    });
    it('mutating routes need the CSRF header', async () => {
      const res = await app.inject({ method: 'POST', url: '/api/v1/holder-groups', headers: { cookie: a.headers.cookie!, ...json }, payload: { name: 'No csrf' } });
      expect(res.statusCode).toBe(403);
    });
    it('internal routes need the shared secret and a loopback peer', async () => {
      expect((await internal(`/${MISSING}/start`, { institutionId: INST_A }, {})).statusCode).toBe(401);
      expect((await internal(`/${MISSING}/start`, { institutionId: INST_A }, { authorization: 'Bearer wrong' })).statusCode).toBe(401);
      const far = await app.inject({ method: 'POST', url: `/api/v1/internal/holders/bulk/jobs/${MISSING}/start`, headers: { authorization: `Bearer ${INTERNAL}`, ...json }, payload: { institutionId: INST_A }, remoteAddress: '203.0.113.9' });
      expect(far.statusCode).toBe(404);
    });
  });

  describe('groups', () => {
    it('creates, lists with counts (archived excluded), renames, recolours and rejects bad input', async () => {
      const g = await mkGroup(a, 'Students', 'blue');
      expect(g).toMatchObject({ name: 'Students' });
      const dup = await call(a, 'POST', '/holder-groups', { name: 'sTUDENTS' });
      expect(dup.statusCode).toBe(409);
      expect(dup.json().error.code).toBe('DUPLICATE_GROUP_NAME');
      // another tenant may reuse the name
      expect((await call(b, 'POST', '/holder-groups', { name: 'Students' })).statusCode).toBe(201);
      for (const bad of [{ name: '' }, { name: 'x'.repeat(61) }, { name: 'x', colour: 'pink' }, { name: 'x', extra: 1 }, {}]) {
        expect((await call(a, 'POST', '/holder-groups', bad)).statusCode).toBe(400);
      }
      await mkHolder(INST_A, 'In Students', { group: g.id });
      await mkHolder(INST_A, 'Archived In Students', { group: g.id, archived: true });
      const list = (await call(a, 'GET', '/holder-groups')).json();
      expect(list.items.find((x: { id: string }) => x.id === g.id).holderCount).toBe(1);
      const patched = await call(a, 'PATCH', `/holder-groups/${g.id}`, { name: 'Learners', colour: 'teal' });
      expect(patched.json()).toMatchObject({ name: 'Learners', colour: 'teal' });
      expect((await call(a, 'PATCH', `/holder-groups/${g.id}`, {})).statusCode).toBe(400);
      expect((await call(a, 'PATCH', `/holder-groups/${g.id}`, { colour: 'nope' })).statusCode).toBe(400);
      expect(await auditCount(INST_A, 'holder_group.created')).toBeGreaterThan(0);
    });

    it('reorders, adds suggested groups (skipping existing names) and deletes with the holder count', async () => {
      const x = await mkGroup(a, 'Ord X');
      const y = await mkGroup(a, 'Ord Y');
      const all = (await call(a, 'GET', '/holder-groups')).json().items as { id: string }[];
      const ids = all.map((i) => i.id).reverse();
      const re = await call(a, 'PUT', '/holder-groups/order', { ids });
      expect(re.statusCode).toBe(200);
      expect(re.json().items.map((i: { id: string }) => i.id)).toEqual(ids);
      expect((await call(a, 'PUT', '/holder-groups/order', { ids: ids.slice(1) })).statusCode).toBe(400);

      const sug = await call(a, 'POST', '/holder-groups/suggested', { names: ['Staff', 'ord x', 'Alumni', 'staff'] });
      expect(sug.statusCode).toBe(201);
      expect(sug.json().created.map((g: { name: string }) => g.name)).toEqual(['Staff', 'Alumni']);
      expect(sug.json().skipped).toEqual(['ord x']);
      expect((await call(a, 'POST', '/holder-groups/suggested', { names: [] })).statusCode).toBe(400);

      const h1 = await mkHolder(INST_A, 'Del 1', { group: y.id });
      const h2 = await mkHolder(INST_A, 'Del 2 archived', { group: y.id, archived: true });
      const del = await call(a, 'DELETE', `/holder-groups/${y.id}`);
      expect(del.statusCode).toBe(200);
      expect(del.json()).toMatchObject({ id: y.id, holdersUngrouped: 2 });
      for (const h of [h1, h2]) expect((await call(a, 'GET', `/holders/${h}`)).json()).toMatchObject({ groupId: null, group: null });
      expect((await call(a, 'DELETE', `/holder-groups/${y.id}`)).statusCode).toBe(404);
      expect((await call(a, 'GET', '/holder-groups')).json().items.some((i: { id: string }) => i.id === x.id)).toBe(true);
    });

    it('is capped at 100 groups', async () => {
      const bt = await mkGroup(b, 'cap-0');
      expect(bt.id).toBeTruthy();
      const have = (await call(b, 'GET', '/holder-groups')).json().items.length as number;
      for (let i = have; i < 100; i++) await ownerQuery(`INSERT INTO holder_groups (id, institution_id, name, sort_order) VALUES (gen_random_uuid(), $1, $2, $3)`, [INST_B, `cap-fill-${i}`, i]);
      const res = await call(b, 'POST', '/holder-groups', { name: 'one too many' });
      expect(res.statusCode).toBe(409);
      expect(res.json().error.code).toBe('TOO_MANY_GROUPS');
    });
  });

  describe('holders list, filters, sort, counts', () => {
    let gl: string; // group "Law" in tenant A (own tenant to keep counts exact)
    const ids: Record<string, string> = {};
    beforeAll(async () => {
      // A fresh institution keeps these counts independent of the other tests.
      await ownerQuery(`INSERT INTO institutions (id, name, slug, updated_at) VALUES ($1,'Inst L','inst-l',now())`, [INST_L]);
      const k = generateSigningKey(master);
      await ownerQuery(
        `INSERT INTO institution_keys (id, institution_id, kid, algorithm, public_key, encrypted_private_key, status)
         VALUES (gen_random_uuid(), $1, $2, 'Ed25519', $3, $4, 'ACTIVE')`,
        [INST_L, k.kid, k.publicKey, k.encryptedPrivateKey],
      );
      await ownerQuery(
        `INSERT INTO credential_types (id, institution_id, code, name, kind, attribute_schema, updated_at)
         VALUES (gen_random_uuid(), $1, 'STUDENT_ID', 'Student ID', 'ID_CARD', $2::jsonb, now())`,
        [INST_L, JSON.stringify([{ key: 'program', label: 'Programme', type: 'string', required: true }])],
      );
      await ownerQuery(
        `INSERT INTO users (id, institution_id, email, name, password_hash, role, status, updated_at)
         VALUES ($1,$2,'l@example.test','L',$3,'INSTITUTION_ADMIN','ACTIVE',now())`,
        [U_L, INST_L, await hashPassword(PW)],
      );
      l = await loginAs('l@example.test');
      gl = (await mkGroup(l, 'Law')).id;
      const gm = (await mkGroup(l, 'Med')).id;
      ids.zed = await mkHolder(INST_L, 'Zed', { group: gl, ext: 'E3', email: 'zed@h.test' });
      ids.amy = await mkHolder(INST_L, 'amy', { group: gl, ext: 'E1', photo: false });
      ids.bob = await mkHolder(INST_L, 'Bob', { group: gm, ext: null });
      ids.cat = await mkHolder(INST_L, 'Cat', { ext: 'E2' });
      ids.dan = await mkHolder(INST_L, 'Dan', { archived: true, group: gl });
      // credentials: zed ACTIVE, bob SUSPENDED, cat REVOKED
      const cz = await issue(l, ids.zed!);
      const cb = await issue(l, ids.bob!);
      const cc = await issue(l, ids.cat!);
      expect((await call(l, 'POST', `/credentials/${cb.id}/suspend`, { reason: 'test' })).statusCode).toBe(200);
      expect((await call(l, 'POST', `/credentials/${cc.id}/revoke`, { reason: 'test' })).statusCode).toBe(200);
      expect(cz.id).toBeTruthy();
    });
    const names = async (qs: string) => ((await call(l, 'GET', `/holders${qs}`)).json().items as { fullName: string }[]).map((i) => i.fullName);

    it('hides archived holders by default and filters by group, photo, credentials and search', async () => {
      expect((await names('?sort=name&order=asc')).sort()).toEqual(['Bob', 'Cat', 'Zed', 'amy']);
      expect(await names(`?group=${gl}&sort=name`)).toEqual(['amy', 'Zed']);
      expect(await names('?group=none&sort=name')).toEqual(['Cat']);
      expect(await names('?photo=missing')).toEqual(['amy']);
      expect((await names('?photo=present')).sort()).toEqual(['Bob', 'Cat', 'Zed']);
      expect(await names('?credentials=none')).toEqual(['amy']);
      expect((await names('?credentials=problem&sort=name&order=asc'))).toEqual(['Bob', 'Cat']);
      expect((await names('?credentials=any&sort=name&order=asc'))).toEqual(['Bob', 'Cat', 'Zed']);
      expect(await names('?archived=true')).toEqual(['Dan']);
      expect((await names('?archived=all')).length).toBe(5);
      expect(await names('?q=zed%40h')).toEqual(['Zed']);
      expect(await names(`?group=${gl}&photo=present`)).toEqual(['Zed']);
    });

    it('sorts by name, external id (nulls last), created date and credential count', async () => {
      expect(await names('?sort=name&order=asc')).toEqual(['amy', 'Bob', 'Cat', 'Zed']); // case-insensitive
      expect(await names('?sort=name&order=desc')).toEqual(['Zed', 'Cat', 'Bob', 'amy']);
      expect(await names('?sort=externalId&order=asc')).toEqual(['amy', 'Cat', 'Zed', 'Bob']);
      expect(await names('?sort=externalId&order=desc')).toEqual(['Zed', 'Cat', 'amy', 'Bob']);
      expect((await names('?sort=createdAt&order=asc'))[0]).toBe('Zed');
      expect((await names('?sort=credentialCount&order=asc'))[0]).toBe('amy');
      expect((await call(l, 'GET', '/holders?sort=password')).statusCode).toBe(400);
    });

    it('paginates with total and returns per-group counts that ignore the group filter', async () => {
      const p1 = (await call(l, 'GET', '/holders?sort=name&order=asc&limit=2&offset=0')).json();
      const p2 = (await call(l, 'GET', '/holders?sort=name&order=asc&limit=2&offset=2')).json();
      expect(p1.total).toBe(4);
      expect([...p1.items, ...p2.items].map((i: { fullName: string }) => i.fullName)).toEqual(['amy', 'Bob', 'Cat', 'Zed']);
      const f = (await call(l, 'GET', `/holders?group=${gl}`)).json();
      expect(f.total).toBe(2);
      expect(f.groupCounts).toMatchObject({ all: 4, none: 1 });
      expect(f.groupCounts.groups).toEqual(expect.arrayContaining([{ groupId: gl, count: 2 }]));
      expect(f.items[0].group).toMatchObject({ name: 'Law' });
      const filtered = (await call(l, 'GET', '/holders?photo=present')).json();
      expect(filtered.groupCounts.all).toBe(3);
    });
  });

  describe('profile', () => {
    it('shows holder fields, group, credentials with computed EXPIRED and a history newest first', async () => {
      const g = await mkGroup(a, 'Prof');
      const h = await mkHolder(INST_A, 'Profile Person', { group: g.id, email: 'pp@h.test' });
      // c1 expires one second after issue (signed data cannot be edited, so wait for it)
      const soon = new Date(Date.now() + 1000).toISOString().slice(0, 19) + 'Z';
      const r1 = await call(a, 'POST', '/credentials', { holderId: h, credentialTypeCode: 'STUDENT_ID', attributes: { program: 'Law' }, expiresAt: soon });
      expect(r1.statusCode).toBe(201);
      const c1 = r1.json() as { id: string; holderToken: string; verificationToken: string };
      const c2 = await issue(a, h);
      expect((await call(a, 'POST', `/credentials/${c2.id}/suspend`, { reason: 'checking' })).statusCode).toBe(200);
      await new Promise((r) => setTimeout(r, 2200));
      const res = await call(a, 'GET', `/holders/${h}`);
      expect(res.statusCode).toBe(200);
      const p = res.json();
      expect(p).toMatchObject({ id: h, group: { id: g.id, name: 'Prof' }, hasPhoto: true, archivedAt: null });
      expect(p.credentials).toHaveLength(2);
      const byId = Object.fromEntries(p.credentials.map((c: { id: string }) => [c.id, c]));
      expect(byId[c1.id]).toMatchObject({ status: 'EXPIRED', storedStatus: 'ACTIVE', type: { code: 'STUDENT_ID', name: 'Student ID' } });
      expect(byId[c2.id]).toMatchObject({ status: 'SUSPENDED' });
      expect(p.history[0]).toMatchObject({ action: 'credential.suspended', actorName: 'Admin Name', details: { reason: 'checking' } });
      expect(p.history.map((x: { action: string }) => x.action)).toEqual(expect.arrayContaining(['credential.issued']));
      const times = p.history.map((x: { at: string }) => Date.parse(x.at));
      expect([...times].sort((x, y) => y - x)).toEqual(times);
      // no tokens, hashes or signatures anywhere in the profile
      const text = res.body;
      expect(text).not.toContain(c1.holderToken);
      expect(text).not.toContain(c1.verificationToken);
      expect(text).not.toMatch(/holder_?token|signature|dataHash/i);
    });

    it('caps the history at 100 entries', async () => {
      const h = await mkHolder(INST_A, 'Busy Person');
      for (let i = 0; i < 105; i++) expect((await call(a, 'PATCH', `/holders/${h}`, { fullName: `Busy Person ${i}` })).statusCode).toBe(200);
      const p = (await call(a, 'GET', `/holders/${h}`)).json();
      expect(p.history).toHaveLength(100);
      expect(p.history[0].details.fields).toEqual(['fullName']);
    });
  });

  describe('edit, default group, archive', () => {
    it('sets and clears the group on edit and writes one audit entry per change', async () => {
      const g = await mkGroup(a, 'Edit G');
      const h = (await call(a, 'POST', '/holders', { fullName: 'Edit Me', groupId: g.id })).json();
      expect(h.group).toMatchObject({ id: g.id });
      const before = await auditCount(INST_A, 'holder.group_changed');
      expect((await call(a, 'PATCH', `/holders/${h.id}`, { groupId: g.id })).statusCode).toBe(200); // unchanged: no entry
      expect(await auditCount(INST_A, 'holder.group_changed')).toBe(before);
      const cleared = await call(a, 'PATCH', `/holders/${h.id}`, { groupId: null });
      expect(cleared.json()).toMatchObject({ groupId: null, group: null });
      expect(await auditCount(INST_A, 'holder.group_changed')).toBe(before + 1);
      expect((await call(a, 'PATCH', `/holders/${h.id}`, { groupId: 'nope' })).statusCode).toBe(400);
    });

    it('a holder created or issued with a type that has a default group joins that group, once', async () => {
      const dg = await mkGroup(a, 'Default For Cert');
      const other = await mkGroup(a, 'Already Here');
      const types = (await call(a, 'GET', '/credential-types')).json().items as { id: string; code: string }[];
      const cert = types.find((t) => t.code === 'CERT')!;
      const set = await call(a, 'PATCH', `/credential-types/${cert.id}`, { defaultGroupId: dg.id });
      expect(set.statusCode).toBe(200);
      expect(set.json().defaultGroupId).toBe(dg.id);
      expect((await call(a, 'GET', `/credential-types/${cert.id}`)).json().defaultGroupId).toBe(dg.id);
      // at creation
      const created = await call(a, 'POST', '/holders', { fullName: 'Cert Person', credentialTypeCode: 'CERT' });
      expect(created.json().group).toMatchObject({ id: dg.id });
      expect((await call(a, 'POST', '/holders', { fullName: 'Unknown Type', credentialTypeCode: 'NOPE' })).statusCode).toBe(404);
      // at issuance: groupless holder joins, grouped holder keeps its group
      const loose = await mkHolder(INST_A, 'Loose');
      const kept = await mkHolder(INST_A, 'Kept', { group: other.id });
      await issue(a, loose, 'CERT');
      await issue(a, kept, 'CERT');
      expect((await call(a, 'GET', `/holders/${loose}`)).json().group).toMatchObject({ id: dg.id });
      expect((await call(a, 'GET', `/holders/${kept}`)).json().group).toMatchObject({ id: other.id });
      // deleting the group clears the default (FK SET NULL)
      await call(a, 'DELETE', `/holder-groups/${dg.id}`);
      expect((await call(a, 'GET', `/credential-types/${cert.id}`)).json().defaultGroupId).toBeNull();
    });

    it('archive hides the holder, blocks new credentials (409 HOLDER_ARCHIVED) and leaves existing ones verifying', async () => {
      const h = await mkHolder(INST_A, 'To Archive');
      const cred = await issue(a, h);
      const before = await auditCount(INST_A, 'holder.archived');
      const arch = await call(a, 'POST', `/holders/${h}/archive`, {});
      expect(arch.statusCode).toBe(200);
      expect(arch.json().archivedAt).toBeTruthy();
      expect((await call(a, 'POST', `/holders/${h}/archive`, {})).statusCode).toBe(200); // idempotent
      expect(await auditCount(INST_A, 'holder.archived')).toBe(before + 1);
      const names = ((await call(a, 'GET', '/holders?q=To%20Archive')).json().items as unknown[]).length;
      expect(names).toBe(0);
      expect(((await call(a, 'GET', '/holders?q=To%20Archive&archived=true')).json().items as unknown[]).length).toBe(1);
      const blocked = await call(a, 'POST', '/credentials', { holderId: h, credentialTypeCode: 'STUDENT_ID', attributes: { program: 'x' } });
      expect(blocked.statusCode).toBe(409);
      expect(blocked.json().error.code).toBe('HOLDER_ARCHIVED');
      const ri = await call(a, 'POST', `/credentials/${cred.id}/reissue`, { reason: 'fix' });
      expect(ri.statusCode).toBe(409);
      expect(ri.json().error.code).toBe('HOLDER_ARCHIVED');
      const v = await app.inject({ method: 'GET', url: `/api/v1/verify/${cred.verificationToken}` });
      expect(v.json().result).toBe('VERIFIED');
      expect((await call(a, 'GET', `/holders/${h}`)).json().credentials[0].status).toBe('ACTIVE');
      const un = await call(a, 'POST', `/holders/${h}/unarchive`, {});
      expect(un.json().archivedAt).toBeNull();
      expect((await call(a, 'POST', '/credentials', { holderId: h, credentialTypeCode: 'STUDENT_ID', attributes: { program: 'x' } })).statusCode).toBe(201);
    });
  });

  describe('Send a new link (POST /credentials/:id/holder-link)', () => {
    it('replaces the token hash, kills the old link, queues the email and never logs the token', async () => {
      const h = await mkHolder(INST_A, 'Link Person', { email: 'link@h.test' });
      const c = await issue(a, h);
      delivery.jobs.length = 0;
      const logsBefore = logs.length;
      const res = await call(a, 'POST', `/credentials/${c.id}/holder-link`);
      expect(res.statusCode).toBe(202);
      expect(res.json()).toEqual({ credentialId: c.id, queued: true });
      expect(delivery.jobs).toHaveLength(1);
      const job = delivery.jobs[0]!;
      expect(job).toMatchObject({ institutionId: INST_A, credentialId: c.id, to: 'link@h.test' });
      expect(job.holderToken).not.toBe(c.holderToken);
      expect(Buffer.from(job.holderToken, 'base64url')).toHaveLength(16);
      const row = (await ownerQuery(`SELECT holder_token_hash FROM credentials WHERE id = $1`, [c.id])).rows[0] as { holder_token_hash: string };
      expect(row.holder_token_hash).toBe(sha(job.holderToken));
      expect(row.holder_token_hash).not.toBe(sha(c.holderToken));
      expect(res.body).not.toContain(job.holderToken);
      expect((await app.inject({ method: 'GET', url: `/api/v1/holder/${c.holderToken}` })).statusCode).toBe(404);
      expect((await app.inject({ method: 'GET', url: `/api/v1/holder/${job.holderToken}` })).statusCode).toBe(200);
      expect(logs.slice(logsBefore).join('')).not.toContain(job.holderToken);
      expect(logs.join('')).not.toContain(c.holderToken);
      const audit = (await ownerQuery(`SELECT metadata::text AS m FROM audit_logs WHERE institution_id = $1 AND action = 'credential.holder_link_sent' AND target_id = $2`, [INST_A, c.id])).rows;
      expect(audit).toHaveLength(1);
      expect(audit[0]!.m).not.toContain(job.holderToken);
    });

    it('works for SUSPENDED, refuses REVOKED, archived holders, holders without email and bodies', async () => {
      const h = await mkHolder(INST_A, 'Link States', { email: 'states@h.test' });
      const c = await issue(a, h);
      expect((await call(a, 'POST', `/credentials/${c.id}/suspend`, { reason: 'r' })).statusCode).toBe(200);
      expect((await call(a, 'POST', `/credentials/${c.id}/holder-link`)).statusCode).toBe(202);
      expect((await call(a, 'POST', `/credentials/${c.id}/holder-link`, { x: 1 })).statusCode).toBe(400);
      expect((await call(a, 'POST', `/credentials/${c.id}/reinstate`, {})).statusCode).toBe(200);
      expect((await call(a, 'POST', `/credentials/${c.id}/revoke`, { reason: 'r' })).statusCode).toBe(200);
      const rev = await call(a, 'POST', `/credentials/${c.id}/holder-link`);
      expect(rev.statusCode).toBe(409);
      expect(rev.json().error.code).toBe('CREDENTIAL_NOT_LINKABLE');

      const nm = await mkHolder(INST_A, 'No Mail');
      const cn = await issue(a, nm);
      const hashBefore = (await ownerQuery(`SELECT holder_token_hash FROM credentials WHERE id = $1`, [cn.id])).rows[0]!.holder_token_hash;
      const r2 = await call(a, 'POST', `/credentials/${cn.id}/holder-link`);
      expect(r2.statusCode).toBe(409);
      expect(r2.json().error.code).toBe('HOLDER_EMAIL_REQUIRED');
      expect((await ownerQuery(`SELECT holder_token_hash FROM credentials WHERE id = $1`, [cn.id])).rows[0]!.holder_token_hash).toBe(hashBefore); // untouched

      const ar = await mkHolder(INST_A, 'Arch Mail', { email: 'arch@h.test' });
      const ca = await issue(a, ar);
      await call(a, 'POST', `/holders/${ar}/archive`, {});
      expect((await call(a, 'POST', `/credentials/${ca.id}/holder-link`)).json().error.code).toBe('HOLDER_ARCHIVED');
      expect((await call(a, 'POST', `/credentials/not-a-uuid/holder-link`)).statusCode).toBe(404);
    });

    it('is limited to 3 per hour per credential and answers 429 with Retry-After', async () => {
      const h = await mkHolder(INST_A, 'Limited', { email: 'lim@h.test' });
      const c = await issue(a, h);
      for (let i = 0; i < 3; i++) expect((await call(a, 'POST', `/credentials/${c.id}/holder-link`)).statusCode).toBe(202);
      const fourth = await call(a, 'POST', `/credentials/${c.id}/holder-link`);
      expect(fourth.statusCode).toBe(429);
      expect(Number(fourth.headers['retry-after'])).toBeGreaterThan(0);
      // a different credential is unaffected
      const c2 = await issue(a, h);
      expect((await call(a, 'POST', `/credentials/${c2.id}/holder-link`)).statusCode).toBe(202);
    });

    it('is limited per institution', async () => {
      await ownerQuery(`DELETE FROM rate_limit_counters WHERE "key" LIKE 'holder-%'`); // counters are shared by every app in this schema
      const lim = await buildApp({
        config: { logLevel: 'silent', rateLimit, masterKey: master },
        db,
        holderDelivery: delivery,
        holderLimits: { linkPerInstitution: { max: 2, windowSeconds: 3600 } },
      });
      try {
        const login = await lim.inject({ method: 'POST', url: '/api/v1/auth/login', headers: json, payload: { email: 'b@example.test', password: PW } });
        const cookie = String(login.headers['set-cookie']).split(';')[0]!;
        const hdr = { cookie, 'x-csrf-token': csrfTokenFor(cookie.slice(cookie.indexOf('=') + 1)) };
        const h = await mkHolder(INST_B, 'Inst Limited', { email: 'il@h.test' });
        const cs = [await issue(b, h), await issue(b, h), await issue(b, h)];
        const codes: number[] = [];
        for (const c of cs) codes.push((await lim.inject({ method: 'POST', url: `/api/v1/credentials/${c.id}/holder-link`, headers: hdr })).statusCode);
        expect(codes).toEqual([202, 202, 429]);
      } finally {
        await lim.close();
      }
    });

    it('a queue failure is reported, not hidden', async () => {
      const h = await mkHolder(INST_A, 'Queue Down', { email: 'qd@h.test' });
      const c = await issue(a, h);
      delivery.fail = true;
      try {
        const res = await call(a, 'POST', `/credentials/${c.id}/holder-link`);
        expect(res.statusCode).toBe(503);
        expect(res.json().error.code).toBe('QUEUE_UNAVAILABLE');
      } finally {
        delivery.fail = false;
      }
    });
  });

  // T-083: the real worker consumer (runHolderBulk) drives the job through this API, like HttpHolderBulkApi does over HTTP.
  describe('worker consumer (T-083)', () => {
    const workerLogs: string[] = [];
    const logger = Object.fromEntries(['info', 'warn', 'error', 'debug'].map((l) => [l, (o: unknown, m?: string) => workerLogs.push(JSON.stringify([o, m]))])) as unknown as HolderBulkDeps['logger'];
    const apiFor = (hook?: (path: string, n: number) => void): HolderBulkApi => {
      let n = 0;
      const post = async <T>(path: string, payload: object): Promise<T> => {
        hook?.(path, n++);
        const r = await internal(path, payload);
        if (r.statusCode !== 200) throw new HolderBulkApiError(r.statusCode);
        return r.json() as T;
      };
      return {
        start: (j) => post(`/${j.jobId}/start`, { institutionId: j.institutionId }),
        processItem: (j, h) => post(`/${j.jobId}/items/${h}`, { institutionId: j.institutionId }),
        failItem: async (j, h) => void (await post(`/${j.jobId}/items/${h}/fail`, { institutionId: j.institutionId })),
        finish: (j, failed) => post(`/${j.jobId}/finish`, { institutionId: j.institutionId, ...(failed ? { failed: true } : {}) }),
      };
    };
    const deps = (api: HolderBulkApi = apiFor()): HolderBulkDeps => ({ api, logger });
    const jobOf = async (path: string, payload: unknown) => {
      const res = await call(a, 'POST', path, payload);
      expect(res.statusCode).toBe(202);
      return { institutionId: INST_A, jobId: res.json().jobId as string };
    };
    const status = async (jobId: string) => (await call(a, 'GET', `/holders/bulk/jobs/${jobId}`)).json();
    const credCount = async (h: string) => Number((await ownerQuery(`SELECT count(*)::int AS n FROM credentials WHERE holder_id = $1`, [h])).rows[0]!.n);

    it('bulk issue: a mixed batch with skips is processed end to end, once, and a rerun does nothing', async () => {
      const g = await mkGroup(a, 'W83 Issue');
      const ok1 = await mkHolder(INST_A, 'W83 Ok One', { group: g.id, email: 'w83a@h.test' });
      const ok2 = await mkHolder(INST_A, 'W83 Ok Two', { group: g.id });
      const noPhoto = await mkHolder(INST_A, 'W83 No Photo', { photo: false });
      const archived = await mkHolder(INST_A, 'W83 Archived', { archived: true });
      cards.jobs.length = 0;
      delivery.jobs.length = 0;
      const job = await jobOf('/holders/bulk/issue', { holderIds: [ok1, noPhoto, ok2, archived], credentialTypeCode: 'STUDENT_ID', attributes: { program: 'W83 Programme' } });

      await expect(runHolderBulk(deps(), 'ISSUE', job)).resolves.toBe('completed');
      const s = await status(job.jobId);
      expect(s).toMatchObject({ status: 'COMPLETED', counts: { pending: 0, done: 2, skipped: 2, failed: 0 } });
      const by = (id: string) => s.items.find((i: { holderId: string }) => i.holderId === id);
      expect(by(ok1)).toMatchObject({ status: 'DONE', reasonCode: null });
      expect(by(ok2)).toMatchObject({ status: 'DONE' });
      expect(by(noPhoto)).toMatchObject({ status: 'SKIPPED', reasonCode: 'PHOTO_REQUIRED' });
      expect(by(archived)).toMatchObject({ status: 'SKIPPED', reasonCode: 'HOLDER_ARCHIVED' });
      expect([await credCount(ok1), await credCount(ok2), await credCount(noPhoto), await credCount(archived)]).toEqual([1, 1, 0, 0]);
      // Card render for both, holder email only for the one with an address, after commit.
      expect(cards.jobs.map((j) => j.credentialId).sort()).toEqual([by(ok1).credentialId, by(ok2).credentialId].sort());
      expect(delivery.jobs.map((j) => j.to)).toEqual(['w83a@h.test']);
      // The credentials verify (signed by the API, not the worker).
      const tok = (await ownerQuery(`SELECT verification_token FROM credentials WHERE id = $1`, [by(ok1).credentialId])).rows[0]!;
      expect((await app.inject({ method: 'GET', url: `/api/v1/verify/${tok.verification_token}` })).json().result).toBe('VERIFIED');

      // Idempotent: the same queue message again changes nothing.
      await expect(runHolderBulk(deps(), 'ISSUE', job)).resolves.toBe('skipped_finished');
      expect(await credCount(ok1)).toBe(1);
      expect(cards.jobs).toHaveLength(2);
      // No token, name or address in the worker log.
      const all = workerLogs.join('') + logs.join('');
      for (const secret of [INTERNAL, 'W83 Ok One', 'w83a@h.test', delivery.jobs[0]!.holderToken]) expect(all).not.toContain(secret);
    });

    it('resumes after a transient failure: the item stays PENDING, the job is retried, nothing is issued twice', async () => {
      const hs = [await mkHolder(INST_A, 'W83 R1'), await mkHolder(INST_A, 'W83 R2'), await mkHolder(INST_A, 'W83 R3')];
      const job = await jobOf('/holders/bulk/issue', { holderIds: hs, credentialTypeCode: 'STUDENT_ID', attributes: { program: 'W83 Programme' } });
      let failed = 0;
      const flaky = apiFor((path) => {
        if (path.includes('/items/') && failed === 0) {
          failed += 1;
          throw new HolderBulkApiError(503); // the API (or key custody) is unavailable for one call
        }
      });
      await expect(runHolderBulk(deps(flaky), 'ISSUE', job)).rejects.toBeInstanceOf(HolderBulkIncompleteError);
      const mid = await status(job.jobId);
      expect(mid).toMatchObject({ status: 'RUNNING', counts: { pending: 1, done: 2 } });
      await expect(runHolderBulk(deps(), 'ISSUE', job)).resolves.toBe('completed');
      expect(await status(job.jobId)).toMatchObject({ status: 'COMPLETED', counts: { pending: 0, done: 3 } });
      expect(await Promise.all(hs.map(credCount))).toEqual([1, 1, 1]);
    });

    it('marks the job FAILED when the last retry is used up, and refuses a job on the wrong queue', async () => {
      const h = await mkHolder(INST_A, 'W83 Failed');
      const job = await jobOf('/holders/bulk/issue', { holderIds: [h], credentialTypeCode: 'STUDENT_ID', attributes: { program: 'x' } });
      await expect(runHolderBulk(deps(), 'NEW_LINKS', job)).resolves.toBe('skipped_finished'); // wrong kind: nothing runs
      expect(await credCount(h)).toBe(0);
      await failHolderBulk(deps(), job);
      expect(await status(job.jobId)).toMatchObject({ status: 'FAILED', counts: { pending: 1 } });
      await expect(runHolderBulk(deps(), 'ISSUE', job)).resolves.toBe('skipped_finished');
      expect(await credCount(h)).toBe(0);
    });

    it('new links: a mixed batch with skips and a rate-limited holder, sealed emails queued once', async () => {
      const withCred = await mkHolder(INST_A, 'W83 NL With', { email: 'w83nl@h.test' });
      const c1 = await issue(a, withCred);
      const revokedOnly = await mkHolder(INST_A, 'W83 NL Revoked', { email: 'w83nl2@h.test' });
      const cr = await issue(a, revokedOnly);
      await call(a, 'POST', `/credentials/${cr.id}/revoke`, { reason: 'r' });
      const noMail = await mkHolder(INST_A, 'W83 NL No Mail');
      await issue(a, noMail);
      const archived = await mkHolder(INST_A, 'W83 NL Archived', { email: 'w83nl3@h.test' });
      await issue(a, archived);
      await call(a, 'POST', `/holders/${archived}/archive`, {});
      const limited = await mkHolder(INST_A, 'W83 NL Limited', { email: 'w83nl4@h.test' });
      const cl = await issue(a, limited);
      for (let i = 0; i < 3; i++) expect((await call(a, 'POST', `/credentials/${cl.id}/holder-link`)).statusCode).toBe(202);
      const oldHash = (await ownerQuery(`SELECT holder_token_hash FROM credentials WHERE id = $1`, [c1.id])).rows[0]!.holder_token_hash;
      delivery.jobs.length = 0;

      const job = await jobOf('/holders/bulk/new-links', { holderIds: [withCred, revokedOnly, noMail, archived, limited] });
      await expect(runHolderBulk(deps(), 'NEW_LINKS', job)).resolves.toBe('completed');
      const s = await status(job.jobId);
      expect(s).toMatchObject({ status: 'COMPLETED', counts: { pending: 0, done: 1, skipped: 4, failed: 0 } });
      const by = (id: string) => s.items.find((i: { holderId: string }) => i.holderId === id);
      expect(by(withCred)).toMatchObject({ status: 'DONE', linksSent: 1 });
      expect(by(revokedOnly)).toMatchObject({ status: 'SKIPPED', reasonCode: 'NO_ACTIVE_CREDENTIAL' });
      expect(by(noMail)).toMatchObject({ status: 'SKIPPED', reasonCode: 'HOLDER_EMAIL_REQUIRED' });
      expect(by(archived)).toMatchObject({ status: 'SKIPPED', reasonCode: 'HOLDER_ARCHIVED' });
      expect(by(limited)).toMatchObject({ status: 'SKIPPED', reasonCode: 'RATE_LIMITED' });
      expect(delivery.jobs).toHaveLength(1);
      expect(delivery.jobs[0]).toMatchObject({ credentialId: c1.id, to: 'w83nl@h.test' });
      // The old link is dead, the new one is the stored hash; the token is in no response or log.
      const now = (await ownerQuery(`SELECT holder_token_hash FROM credentials WHERE id = $1`, [c1.id])).rows[0]!.holder_token_hash;
      expect(now).not.toBe(oldHash);
      expect(now).toBe(sha(delivery.jobs[0]!.holderToken));
      expect(JSON.stringify(s) + workerLogs.join('') + logs.join('')).not.toContain(delivery.jobs[0]!.holderToken);
      // Rerun: no second link.
      await expect(runHolderBulk(deps(), 'NEW_LINKS', job)).resolves.toBe('skipped_finished');
      expect(delivery.jobs).toHaveLength(1);
    });

    it('new links are charged to the per-institution link limiter; once exhausted the rest are SKIPPED as RATE_LIMITED', async () => {
      await ownerQuery(`DELETE FROM rate_limit_counters WHERE "key" LIKE 'holder-%'`); // counters are shared by every app in this schema
      const lim = await buildApp({
        config: { logLevel: 'silent', rateLimit, masterKey: master, internalApiToken: INTERNAL },
        db,
        holderDelivery: delivery,
        holderBulk: bulkQueue,
        holderLimits: { linkPerInstitution: { max: 2, windowSeconds: 3600 }, bulkJobs: { max: 1000, windowSeconds: 3600 } },
      });
      try {
        const hs: string[] = [];
        for (let i = 0; i < 3; i++) {
          const h = await mkHolder(INST_A, `W83 Inst Lim ${i}`, { email: `w83il${i}@h.test` });
          await issue(a, h);
          hs.push(h);
        }
        delivery.jobs.length = 0;
        const login = await lim.inject({ method: 'POST', url: '/api/v1/auth/login', headers: json, payload: { email: 'a@example.test', password: PW } });
        const cookie = String(login.headers['set-cookie']).split(';')[0]!;
        const hdr = { cookie, 'x-csrf-token': csrfTokenFor(cookie.slice(cookie.indexOf('=') + 1)), ...json };
        const created = await lim.inject({ method: 'POST', url: '/api/v1/holders/bulk/new-links', headers: hdr, payload: { holderIds: hs } });
        expect(created.statusCode).toBe(202);
        const jobId = created.json().jobId as string;
        const post = async <T>(path: string): Promise<T> => {
          const r = await lim.inject({ method: 'POST', url: `/api/v1/internal/holders/bulk/jobs${path}`, headers: { authorization: `Bearer ${INTERNAL}`, ...json }, payload: { institutionId: INST_A }, remoteAddress: '127.0.0.1' });
          if (r.statusCode !== 200) throw new HolderBulkApiError(r.statusCode);
          return r.json() as T;
        };
        const api: HolderBulkApi = {
          start: () => post(`/${jobId}/start`),
          processItem: (_j, h) => post(`/${jobId}/items/${h}`),
          failItem: async (_j, h) => void (await post(`/${jobId}/items/${h}/fail`)),
          finish: () => post(`/${jobId}/finish`),
        };
        await expect(runHolderBulk({ api, logger, concurrency: 1 }, 'NEW_LINKS', { institutionId: INST_A, jobId })).resolves.toBe('completed');
        const s = (await lim.inject({ method: 'GET', url: `/api/v1/holders/bulk/jobs/${jobId}`, headers: hdr })).json();
        expect(s).toMatchObject({ status: 'COMPLETED', counts: { pending: 0, done: 2, skipped: 1, failed: 0 } });
        const by = (id: string) => s.items.find((i: { holderId: string }) => i.holderId === id);
        expect(by(hs[0]!)).toMatchObject({ status: 'DONE', linksSent: 1 });
        expect(by(hs[1]!)).toMatchObject({ status: 'DONE', linksSent: 1 });
        expect(by(hs[2]!)).toMatchObject({ status: 'SKIPPED', reasonCode: 'RATE_LIMITED', linksSent: 0 });
        expect(delivery.jobs).toHaveLength(2);
      } finally {
        await lim.close();
      }
    });

    it('a job of another institution is a 404 for the worker routes (no cross-tenant processing)', async () => {
      const h = await mkHolder(INST_A, 'W83 Foreign');
      const job = await jobOf('/holders/bulk/issue', { holderIds: [h], credentialTypeCode: 'STUDENT_ID', attributes: { program: 'x' } });
      await expect(runHolderBulk(deps(), 'ISSUE', { institutionId: INST_B, jobId: job.jobId })).rejects.toMatchObject({ status: 404 });
      expect(await credCount(h)).toBe(0);
    });
  });

  describe('bulk move', () => {
    it('moves holders in one request with one audit entry per holder and rolls back on a foreign id', async () => {
      const g = await mkGroup(a, 'Bulk Target');
      const hs = [await mkHolder(INST_A, 'Mv1'), await mkHolder(INST_A, 'Mv2'), await mkHolder(INST_A, 'Mv3', { group: g.id })];
      const before = await auditCount(INST_A, 'holder.group_changed');
      const res = await call(a, 'POST', '/holders/bulk/move', { holderIds: hs, groupId: g.id });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({ total: 3, moved: 2, unchanged: 1 });
      expect(await auditCount(INST_A, 'holder.group_changed')).toBe(before + 2);
      const none = await call(a, 'POST', '/holders/bulk/move', { holderIds: hs, groupId: null });
      expect(none.json()).toEqual({ total: 3, moved: 3, unchanged: 0 });
      const foreign = await mkHolder(INST_B, 'Foreign Mv');
      const bad = await call(a, 'POST', '/holders/bulk/move', { holderIds: [hs[0], foreign], groupId: g.id });
      expect(bad.statusCode).toBe(404);
      expect((await call(a, 'GET', `/holders/${hs[0]}`)).json().groupId).toBeNull(); // nothing moved
      expect((await call(a, 'POST', '/holders/bulk/move', { holderIds: hs })).statusCode).toBe(400); // groupId required
      expect((await call(a, 'POST', '/holders/bulk/move', { holderIds: [], groupId: null })).statusCode).toBe(400);
    });
  });

  describe('bulk issue and new links (API side and worker contract)', () => {
    it('creates a job, queues {kind, institutionId, jobId}, and the worker can drive it through the internal routes', async () => {
      const g = await mkGroup(a, 'Bulk Issue G');
      const ok = await mkHolder(INST_A, 'Bulk Ok', { group: g.id, email: 'ok@h.test' });
      const noPhoto = await mkHolder(INST_A, 'Bulk No Photo', { group: g.id, photo: false });
      const archived = await mkHolder(INST_A, 'Bulk Archived', { archived: true });
      bulkQueue.jobs.length = 0;
      delivery.jobs.length = 0;
      cards.jobs.length = 0;

      const res = await call(a, 'POST', '/holders/bulk/issue', { holderIds: [ok, noPhoto, archived, ok], credentialTypeCode: 'STUDENT_ID', attributes: { program: 'Bulk Program' } });
      expect(res.statusCode).toBe(202);
      const { jobId, status, total, statusUrl } = res.json();
      expect(status).toBe('PENDING');
      expect(total).toBe(3); // duplicate collapsed
      expect(statusUrl).toBe(`/api/v1/holders/bulk/jobs/${jobId}`);
      expect(bulkQueue.jobs).toEqual([{ kind: 'ISSUE', institutionId: INST_A, jobId }]);

      const pending = (await call(a, 'GET', `/holders/bulk/jobs/${jobId}`)).json();
      expect(pending).toMatchObject({ kind: 'ISSUE', status: 'PENDING', total: 3, counts: { pending: 3, done: 0, skipped: 0, failed: 0 } });

      const start = await internal(`/${jobId}/start`, { institutionId: INST_A });
      expect(start.statusCode).toBe(200);
      expect(start.json()).toMatchObject({ kind: 'ISSUE', status: 'RUNNING', params: { credentialTypeCode: 'STUDENT_ID', attributes: { program: 'Bulk Program' } } });
      expect(start.json().items).toHaveLength(3);

      const early = await internal(`/${jobId}/finish`, { institutionId: INST_A });
      expect(early.statusCode).toBe(409);
      expect(early.json().error.code).toBe('JOB_NOT_FINISHED');

      const item = (h: string) => internal(`/${jobId}/items/${h}`, { institutionId: INST_A });
      const r1 = (await item(ok)).json();
      expect(r1).toMatchObject({ status: 'DONE', reasonCode: null, replayed: false });
      expect(r1.credentialId).toBeTruthy();
      expect((await item(noPhoto)).json()).toMatchObject({ status: 'SKIPPED', reasonCode: 'PHOTO_REQUIRED' });
      expect((await item(archived)).json()).toMatchObject({ status: 'SKIPPED', reasonCode: 'HOLDER_ARCHIVED' });
      // idempotent per (job, holder): no second credential, same answer
      const again = (await item(ok)).json();
      expect(again).toMatchObject({ status: 'DONE', credentialId: r1.credentialId, replayed: true });
      expect(Number((await ownerQuery(`SELECT count(*)::int AS n FROM credentials WHERE holder_id = $1`, [ok])).rows[0]!.n)).toBe(1);
      // card render and delivery are queued after commit, once
      expect(cards.jobs.filter((j) => j.credentialId === r1.credentialId)).toHaveLength(1);
      expect(delivery.jobs.filter((j) => j.credentialId === r1.credentialId)).toHaveLength(1);

      const fin = await internal(`/${jobId}/finish`, { institutionId: INST_A });
      expect(fin.json()).toMatchObject({ status: 'COMPLETED', counts: { done: 1, skipped: 2, failed: 0, pending: 0 } });
      expect((await internal(`/${jobId}/finish`, { institutionId: INST_A })).json().status).toBe('COMPLETED'); // idempotent

      const done = (await call(a, 'GET', `/holders/bulk/jobs/${jobId}`)).json();
      expect(done).toMatchObject({ status: 'COMPLETED', counts: { pending: 0, done: 1, skipped: 2, failed: 0 } });
      expect(done.items.find((i: { holderId: string }) => i.holderId === noPhoto)).toMatchObject({ status: 'SKIPPED', reasonCode: 'PHOTO_REQUIRED', fullName: 'Bulk No Photo' });
      // the credential really is signed and verifies
      const cred = (await ownerQuery(`SELECT verification_token FROM credentials WHERE id = $1`, [r1.credentialId])).rows[0]!;
      expect((await app.inject({ method: 'GET', url: `/api/v1/verify/${cred.verification_token}` })).json().result).toBe('VERIFIED');
      // after finishing, new items are refused
      expect(await auditCount(INST_A, 'holders.bulk_issue_requested')).toBeGreaterThan(0);
      expect(await auditCount(INST_A, 'holders.bulk_completed')).toBeGreaterThan(0);
    });

    it('issues to every non-archived holder of a group (groupId form)', async () => {
      const g = await mkGroup(a, 'Bulk By Group');
      const h1 = await mkHolder(INST_A, 'BG 1', { group: g.id });
      await mkHolder(INST_A, 'BG archived', { group: g.id, archived: true });
      const res = await call(a, 'POST', '/holders/bulk/issue', { groupId: g.id, credentialTypeCode: 'CERT', attributes: { program: 'Bulk Program' } });
      expect(res.statusCode).toBe(202);
      expect(res.json().total).toBe(1);
      const jobId = res.json().jobId as string;
      expect((await internal(`/${jobId}/start`, { institutionId: INST_A })).json().items).toEqual([{ holderId: h1, status: 'PENDING', deliveryPending: false }]);
      const empty = await mkGroup(a, 'Bulk Empty');
      const none = await call(a, 'POST', '/holders/bulk/issue', { groupId: empty.id, credentialTypeCode: 'CERT', attributes: { program: 'x' } });
      expect(none.statusCode).toBe(400);
      expect(none.json().error.code).toBe('NO_HOLDERS');
    });

    it('validates before queueing: unknown type 404, bad attributes 400, selection, suspended institution', async () => {
      const h = await mkHolder(INST_A, 'Validate');
      const n = bulkQueue.jobs.length;
      expect((await call(a, 'POST', '/holders/bulk/issue', { holderIds: [h], credentialTypeCode: 'NOPE', attributes: {} })).statusCode).toBe(404);
      const badAttr = await call(a, 'POST', '/holders/bulk/issue', { holderIds: [h], credentialTypeCode: 'STUDENT_ID', attributes: {} });
      expect(badAttr.statusCode).toBe(400);
      expect(badAttr.json().error.code).toBe('MISSING_ATTRIBUTE');
      expect((await call(a, 'POST', '/holders/bulk/issue', { holderIds: [h], groupId: MISSING, credentialTypeCode: 'STUDENT_ID', attributes: { program: 'x' } })).statusCode).toBe(400);
      expect((await call(a, 'POST', '/holders/bulk/issue', { holderIds: [h], credentialTypeCode: 'STUDENT_ID', attributes: { program: 'x' }, institutionId: INST_B })).statusCode).toBe(400);
      expect(bulkQueue.jobs.length).toBe(n);
      await ownerQuery(`UPDATE institutions SET status = 'SUSPENDED' WHERE id = $1`, [INST_B]);
      const hb = await mkHolder(INST_B, 'Suspended Tenant');
      const sus = await call(b, 'POST', '/holders/bulk/issue', { holderIds: [hb], credentialTypeCode: 'STUDENT_ID', attributes: { program: 'x' } });
      expect(sus.statusCode).toBe(409);
      expect(sus.json().error.code).toBe('INSTITUTION_SUSPENDED');
      await ownerQuery(`UPDATE institutions SET status = 'ACTIVE' WHERE id = $1`, [INST_B]);
    });

    it('marks the job FAILED and answers 503 when the queue refuses it', async () => {
      const h = await mkHolder(INST_A, 'Queue Refuses');
      bulkQueue.fail = true;
      try {
        const res = await call(a, 'POST', '/holders/bulk/issue', { holderIds: [h], credentialTypeCode: 'STUDENT_ID', attributes: { program: 'x' } });
        expect(res.statusCode).toBe(503);
      } finally {
        bulkQueue.fail = false;
      }
      const row = (await ownerQuery(`SELECT status FROM bulk_jobs WHERE institution_id = $1 ORDER BY created_at DESC LIMIT 1`, [INST_A])).rows[0]!;
      expect(row.status).toBe('FAILED');
    });

    it('new-links job: sends a link per ACTIVE or SUSPENDED credential, skips the rest, respects the credential limit', async () => {
      const withCred = await mkHolder(INST_A, 'NL With', { email: 'nl1@h.test' });
      const c1 = await issue(a, withCred);
      const c2 = await issue(a, withCred);
      expect((await call(a, 'POST', `/credentials/${c2.id}/suspend`, { reason: 'r' })).statusCode).toBe(200);
      const revokedOnly = await mkHolder(INST_A, 'NL Revoked', { email: 'nl2@h.test' });
      const cr = await issue(a, revokedOnly);
      await call(a, 'POST', `/credentials/${cr.id}/revoke`, { reason: 'r' });
      const noMail = await mkHolder(INST_A, 'NL No Mail');
      await issue(a, noMail);
      const archived = await mkHolder(INST_A, 'NL Archived', { email: 'nl3@h.test' });
      await issue(a, archived);
      await call(a, 'POST', `/holders/${archived}/archive`, {});
      const limited = await mkHolder(INST_A, 'NL Limited', { email: 'nl4@h.test' });
      const cl = await issue(a, limited);
      for (let i = 0; i < 3; i++) expect((await call(a, 'POST', `/credentials/${cl.id}/holder-link`)).statusCode).toBe(202);

      bulkQueue.jobs.length = 0;
      delivery.jobs.length = 0;
      const res = await call(a, 'POST', '/holders/bulk/new-links', { holderIds: [withCred, revokedOnly, noMail, archived, limited] });
      expect(res.statusCode).toBe(202);
      const jobId = res.json().jobId as string;
      expect(bulkQueue.jobs).toEqual([{ kind: 'NEW_LINKS', institutionId: INST_A, jobId }]);
      await internal(`/${jobId}/start`, { institutionId: INST_A });
      const item = async (h: string) => (await internal(`/${jobId}/items/${h}`, { institutionId: INST_A })).json();
      expect(await item(withCred)).toMatchObject({ status: 'DONE', linksSent: 2 });
      expect(await item(revokedOnly)).toMatchObject({ status: 'SKIPPED', reasonCode: 'NO_ACTIVE_CREDENTIAL' });
      expect(await item(noMail)).toMatchObject({ status: 'SKIPPED', reasonCode: 'HOLDER_EMAIL_REQUIRED' });
      expect(await item(archived)).toMatchObject({ status: 'SKIPPED', reasonCode: 'HOLDER_ARCHIVED' });
      expect(await item(limited)).toMatchObject({ status: 'SKIPPED', reasonCode: 'RATE_LIMITED' });
      expect(delivery.jobs.map((j) => j.credentialId).sort()).toEqual([c1.id, c2.id].sort());
      expect(delivery.jobs.every((j) => j.to === 'nl1@h.test')).toBe(true);
      // the old tokens are dead and the new ones are the stored hashes
      for (const j of delivery.jobs) {
        const r = (await ownerQuery(`SELECT holder_token_hash FROM credentials WHERE id = $1`, [j.credentialId])).rows[0]!;
        expect(r.holder_token_hash).toBe(sha(j.holderToken));
      }
      const fin = (await internal(`/${jobId}/finish`, { institutionId: INST_A })).json();
      expect(fin).toMatchObject({ status: 'COMPLETED', counts: { done: 1, skipped: 4, failed: 0 } });
      const status = (await call(a, 'GET', `/holders/bulk/jobs/${jobId}`)).json();
      expect(status.items.find((i: { holderId: string }) => i.holderId === withCred)).toMatchObject({ status: 'DONE', linksSent: 2 });
      expect(JSON.stringify(status)).not.toContain(delivery.jobs[0]!.holderToken);
      expect(logs.join('')).not.toContain(delivery.jobs[0]!.holderToken);
    });

    it('rejects more than 1000 holders and unknown properties', async () => {
      const many = Array.from({ length: 1001 }, (_, i) => `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`);
      expect((await call(a, 'POST', '/holders/bulk/new-links', { holderIds: many })).json().error.code).toBe('TOO_MANY_HOLDERS');
      expect((await call(a, 'POST', '/holders/bulk/move', { holderIds: many, groupId: null })).json().error.code).toBe('TOO_MANY_HOLDERS');
      expect((await call(a, 'POST', '/holders/bulk/new-links', { holderIds: [MISSING], extra: 1 })).statusCode).toBe(400);
    });

    it('limits the number of bulk jobs per institution', async () => {
      await ownerQuery(`DELETE FROM rate_limit_counters WHERE "key" LIKE 'holder-%'`);
      const lim = await buildApp({ config: { logLevel: 'silent', rateLimit, masterKey: master }, db, holderLimits: { bulkJobs: { max: 1, windowSeconds: 3600 } } });
      try {
        const login = await lim.inject({ method: 'POST', url: '/api/v1/auth/login', headers: json, payload: { email: 'a@example.test', password: PW } });
        const cookie = String(login.headers['set-cookie']).split(';')[0]!;
        const hdr = { cookie, 'x-csrf-token': csrfTokenFor(cookie.slice(cookie.indexOf('=') + 1)), ...json };
        const h = await mkHolder(INST_A, 'Bulk Limited', { email: 'bl@h.test' });
        await issue(a, h);
        const go = () => lim.inject({ method: 'POST', url: '/api/v1/holders/bulk/new-links', headers: hdr, payload: { holderIds: [h] } });
        expect((await go()).statusCode).toBe(202);
        const second = await go();
        expect(second.statusCode).toBe(429);
        expect(second.headers['retry-after']).toBeDefined();
      } finally {
        await lim.close();
      }
    });
  });

  // T-085 (ADR 0059): security follow-ups from the review of T-082..T-084.
  describe('follow-ups (T-085)', () => {
    const withKey = (c: Client, path: string, payload: unknown, key?: string) =>
      app.inject({ method: 'POST', url: `/api/v1${path}`, headers: { ...c.headers, ...json, ...(key ? { 'idempotency-key': key } : {}) }, payload: payload as Record<string, unknown> });
    const freshKey = () => `key-${randomBytes(8).toString('hex')}`;
    const startItems = async (jobId: string) => (await internal(`/${jobId}/start`, { institutionId: INST_A })).json().items as { holderId: string; status: string; deliveryPending: boolean }[];

    it('M1: an Idempotency-Key replays the same job, a different request with the same key is 422, only hashes are stored', async () => {
      const h = await mkHolder(INST_A, 'M1 Holder', { email: 'm1@h.test' });
      const key = freshKey();
      bulkQueue.jobs.length = 0;
      const first = await withKey(a, '/holders/bulk/new-links', { holderIds: [h] }, key);
      expect(first.statusCode).toBe(202);
      const again = await withKey(a, '/holders/bulk/new-links', { holderIds: [h] }, key);
      expect(again.statusCode).toBe(202);
      expect(again.json().jobId).toBe(first.json().jobId);
      expect(bulkQueue.jobs).toHaveLength(1); // not queued twice
      expect(Number((await ownerQuery(`SELECT count(*)::int AS n FROM bulk_jobs WHERE id = $1`, [first.json().jobId])).rows[0]!.n)).toBe(1);
      const other = await mkHolder(INST_A, 'M1 Other');
      const diff = await withKey(a, '/holders/bulk/new-links', { holderIds: [other] }, key);
      expect(diff.statusCode).toBe(422);
      expect(diff.json().error.code).toBe('IDEMPOTENCY_KEY_REUSED');
      const row = (await ownerQuery(`SELECT idempotency_key_hash, request_hash FROM bulk_jobs WHERE id = $1`, [first.json().jobId])).rows[0]!;
      expect(row.idempotency_key_hash).toBe(sha(`${INST_A}:${key}`));
      expect(JSON.stringify(row)).not.toContain(key);
      // The key is scoped to the institution: the same key in another tenant is its own job.
      const hb = await mkHolder(INST_B, 'M1 B Holder');
      expect((await withKey(b, '/holders/bulk/new-links', { holderIds: [hb] }, key)).statusCode).toBe(202);
      for (const bad of ['short', 'x'.repeat(129), 'has space in it']) {
        expect((await withKey(a, '/holders/bulk/new-links', { holderIds: [h] }, bad)).json().error.code).toBe('INVALID_IDEMPOTENCY_KEY');
      }
    });

    it('M1: an identical PENDING or RUNNING job is refused with 409 DUPLICATE_BULK_JOB and the existing job id; a finished one is not', async () => {
      const hs = [await mkHolder(INST_A, 'M1 Dup 1', { email: 'd1@h.test' }), await mkHolder(INST_A, 'M1 Dup 2')];
      const body = { holderIds: hs, credentialTypeCode: 'CERT', attributes: { program: 'Dup' } };
      const first = await withKey(a, '/holders/bulk/issue', body, freshKey());
      expect(first.statusCode).toBe(202);
      const jobId = first.json().jobId as string;
      // Different key, same work, holder order reversed: still the same job.
      const dup = await withKey(a, '/holders/bulk/issue', { ...body, holderIds: [...hs].reverse() }, freshKey());
      expect(dup.statusCode).toBe(409);
      expect(dup.json().error).toMatchObject({ code: 'DUPLICATE_BULK_JOB', jobId });
      // No key at all: same refusal. RUNNING counts too.
      await internal(`/${jobId}/start`, { institutionId: INST_A });
      expect((await withKey(a, '/holders/bulk/issue', body)).json().error).toMatchObject({ code: 'DUPLICATE_BULK_JOB', jobId });
      // Different params or holder set: allowed.
      expect((await withKey(a, '/holders/bulk/issue', { ...body, attributes: { program: 'Other' } })).statusCode).toBe(202);
      expect((await withKey(a, '/holders/bulk/issue', { ...body, holderIds: [hs[0]] })).statusCode).toBe(202);
      // Once finished, the same request is a legitimate new job.
      await ownerQuery(`UPDATE bulk_jobs SET status = 'COMPLETED', completed_at = now() WHERE id = $1`, [jobId]);
      expect((await withKey(a, '/holders/bulk/issue', body)).statusCode).toBe(202);
      // new-links has the same guard.
      const nl = await withKey(a, '/holders/bulk/new-links', { holderIds: hs });
      expect(nl.statusCode).toBe(202);
      expect((await withKey(a, '/holders/bulk/new-links', { holderIds: hs })).json().error).toMatchObject({ code: 'DUPLICATE_BULK_JOB', jobId: nl.json().jobId });
      // A foreign holder in the set is still a 404, never a hint about the other tenant's jobs.
      const hb = await mkHolder(INST_B, 'M1 B Dup');
      expect((await withKey(a, '/holders/bulk/new-links', { holderIds: [hb] })).statusCode).toBe(404);
    });

    it('M1: concurrent identical requests create exactly one job', async () => {
      const h = await mkHolder(INST_A, 'M1 Race', { email: 'race@h.test' });
      const res = await Promise.all(Array.from({ length: 4 }, () => withKey(a, '/holders/bulk/new-links', { holderIds: [h] }, freshKey())));
      expect(res.filter((r) => r.statusCode === 202)).toHaveLength(1);
      expect(res.filter((r) => r.statusCode === 409)).toHaveLength(3);
    });

    it('L1: export is POST with the CSRF header; the old GET is 405 with a pointer and has no side effects', async () => {
      await mkHolder(INST_A, 'L1 Holder');
      const before = await auditCount(INST_A, 'holders.exported');
      const get = await call(a, 'GET', '/holders/export.csv?archived=all');
      expect(get.statusCode).toBe(405);
      expect(get.headers.allow).toBe('POST');
      expect(get.json().error.use).toBe('POST /api/v1/holders/export');
      expect(get.body).not.toContain('L1 Holder');
      const noCsrf = await app.inject({ method: 'POST', url: '/api/v1/holders/export', headers: { cookie: a.headers.cookie!, ...json }, payload: {} });
      expect(noCsrf.statusCode).toBe(403);
      expect(await auditCount(INST_A, 'holders.exported')).toBe(before);
      const ok = await call(a, 'POST', '/holders/export', { q: 'L1 Holder' });
      expect(ok.statusCode).toBe(200);
      expect(ok.body).toContain('L1 Holder');
      expect(await auditCount(INST_A, 'holders.exported')).toBe(before + 1);
      expect((await call(a, 'POST', '/holders/export', { evil: 1 })).statusCode).toBe(400);
      expect((await call(a, 'POST', '/holders/export', [1])).statusCode).toBe(400);
    });

    it('L2: a queue failure after the item commits leaves delivery_pending, blocks completion, and the replay queues the email', async () => {
      const h = await mkHolder(INST_A, 'L2 Links', { email: 'l2@h.test' });
      const c = await issue(a, h);
      const jobId = (await withKey(a, '/holders/bulk/new-links', { holderIds: [h] })).json().jobId as string;
      await internal(`/${jobId}/start`, { institutionId: INST_A });
      delivery.jobs.length = 0;
      delivery.fail = true;
      try {
        const bad = await internal(`/${jobId}/items/${h}`, { institutionId: INST_A });
        expect(bad.statusCode).toBe(503);
        expect(bad.json().error.code).toBe('QUEUE_UNAVAILABLE');
      } finally {
        delivery.fail = false;
      }
      const row = (await ownerQuery(`SELECT status, delivery_pending FROM bulk_job_items WHERE job_id = $1`, [jobId])).rows[0]!;
      expect(row).toMatchObject({ status: 'DONE', delivery_pending: true });
      expect(await startItems(jobId)).toEqual([{ holderId: h, status: 'DONE', deliveryPending: true }]);
      const early = await internal(`/${jobId}/finish`, { institutionId: INST_A });
      expect(early.statusCode).toBe(409);
      expect(early.json().error.code).toBe('JOB_NOT_FINISHED');
      // Replay: email queued with a token whose hash is the stored one; flag cleared; the job completes.
      const replay = await internal(`/${jobId}/items/${h}`, { institutionId: INST_A });
      expect(replay.statusCode).toBe(200);
      expect(replay.json()).toMatchObject({ status: 'DONE', replayed: true });
      expect(delivery.jobs).toHaveLength(1);
      expect(delivery.jobs[0]).toMatchObject({ credentialId: c.id, to: 'l2@h.test' });
      expect((await ownerQuery(`SELECT holder_token_hash FROM credentials WHERE id = $1`, [c.id])).rows[0]!.holder_token_hash).toBe(sha(delivery.jobs[0]!.holderToken));
      expect(await startItems(jobId)).toEqual([{ holderId: h, status: 'DONE', deliveryPending: false }]);
      // Nothing more to do on a third call.
      await internal(`/${jobId}/items/${h}`, { institutionId: INST_A });
      expect(delivery.jobs).toHaveLength(1);
      expect((await internal(`/${jobId}/finish`, { institutionId: INST_A })).json().status).toBe('COMPLETED');
      expect(logs.join('')).not.toContain(delivery.jobs[0]!.holderToken);
    });

    it('L2: a bulk issue item whose card render or email could not be queued is repaired on replay', async () => {
      const h = await mkHolder(INST_A, 'L2 Issue', { email: 'l2i@h.test' });
      const jobId = (await withKey(a, '/holders/bulk/issue', { holderIds: [h], credentialTypeCode: 'STUDENT_ID', attributes: { program: 'L2 Prog' } })).json().jobId as string;
      await internal(`/${jobId}/start`, { institutionId: INST_A });
      delivery.jobs.length = 0;
      cards.jobs.length = 0;
      cards.fail = true;
      try {
        expect((await internal(`/${jobId}/items/${h}`, { institutionId: INST_A })).statusCode).toBe(503);
      } finally {
        cards.fail = false;
      }
      expect(await credentialsOf(h)).toHaveLength(1); // the credential committed once
      expect(Number((await ownerQuery(`SELECT count(*)::int AS n FROM bulk_job_items WHERE job_id = $1 AND delivery_pending`, [jobId])).rows[0]!.n)).toBe(1);
      const replay = await internal(`/${jobId}/items/${h}`, { institutionId: INST_A });
      expect(replay.statusCode).toBe(200);
      expect(await credentialsOf(h)).toHaveLength(1); // never signed twice
      const credId = (await credentialsOf(h))[0]!;
      expect(cards.jobs).toContainEqual({ institutionId: INST_A, credentialId: credId });
      expect(delivery.jobs.filter((j) => j.credentialId === credId).length).toBeGreaterThanOrEqual(1);
      expect((await internal(`/${jobId}/finish`, { institutionId: INST_A })).json().status).toBe('COMPLETED');
    });

    it('L2: with the queues healthy the item is never left pending', async () => {
      const h = await mkHolder(INST_A, 'L2 Healthy', { email: 'l2h@h.test' });
      await issue(a, h);
      const jobId = (await withKey(a, '/holders/bulk/new-links', { holderIds: [h] })).json().jobId as string;
      await internal(`/${jobId}/start`, { institutionId: INST_A });
      expect((await internal(`/${jobId}/items/${h}`, { institutionId: INST_A })).statusCode).toBe(200);
      expect((await startItems(jobId))[0]!.deliveryPending).toBe(false);
    });

    const credentialsOf = async (holderId: string) =>
      (await ownerQuery(`SELECT id FROM credentials WHERE holder_id = $1 ORDER BY created_at`, [holderId])).rows.map((r: { id: string }) => r.id);

    it('L3: an item the worker cannot get accepted is recorded FAILED with a fixed reason and the job completes', async () => {
      const ok = await mkHolder(INST_A, 'L3 Ok', { email: 'l3@h.test' });
      const bad = await mkHolder(INST_A, 'L3 Bad');
      await issue(a, ok);
      const jobId = (await withKey(a, '/holders/bulk/new-links', { holderIds: [ok, bad] })).json().jobId as string;
      await internal(`/${jobId}/start`, { institutionId: INST_A });
      const api: HolderBulkApi = {
        start: async (j) => (await internal(`/${j.jobId}/start`, { institutionId: j.institutionId })).json(),
        // The API refuses `bad` with a 4xx the worker cannot retry.
        processItem: async (j, h) => {
          if (h === bad) throw new HolderBulkApiError(400);
          return (await internal(`/${j.jobId}/items/${h}`, { institutionId: j.institutionId })).json();
        },
        failItem: async (j, h) => {
          const r = await internal(`/${j.jobId}/items/${h}/fail`, { institutionId: j.institutionId });
          if (r.statusCode !== 200) throw new HolderBulkApiError(r.statusCode);
        },
        finish: async (j, failed) => {
          const r = await internal(`/${j.jobId}/finish`, { institutionId: j.institutionId, ...(failed ? { failed: true } : {}) });
          if (r.statusCode !== 200) throw new HolderBulkApiError(r.statusCode);
          return r.json();
        },
      };
      const wlog = Object.fromEntries(['info', 'warn', 'error', 'debug'].map((l) => [l, () => undefined])) as unknown as HolderBulkDeps['logger'];
      await expect(runHolderBulk({ api, logger: wlog, concurrency: 1 }, 'NEW_LINKS', { institutionId: INST_A, jobId })).resolves.toBe('completed');
      const s = (await call(a, 'GET', `/holders/bulk/jobs/${jobId}`)).json();
      expect(s).toMatchObject({ status: 'COMPLETED', counts: { pending: 0, done: 1, failed: 1 } });
      expect(s.items.find((i: { holderId: string }) => i.holderId === bad)).toMatchObject({ status: 'FAILED', reasonCode: 'ITEM_REJECTED' });
      // The fail route never overwrites a processed item, and a finished job refuses it.
      expect((await internal(`/${jobId}/items/${ok}/fail`, { institutionId: INST_A })).statusCode).toBe(409);
    });

    it('L3: the fail route does not touch a DONE item and is a 404 for a foreign job', async () => {
      const h = await mkHolder(INST_A, 'L3 Done', { email: 'l3d@h.test' });
      await issue(a, h);
      const jobId = (await withKey(a, '/holders/bulk/new-links', { holderIds: [h] })).json().jobId as string;
      await internal(`/${jobId}/start`, { institutionId: INST_A });
      await internal(`/${jobId}/items/${h}`, { institutionId: INST_A });
      const r = await internal(`/${jobId}/items/${h}/fail`, { institutionId: INST_A });
      expect(r.json()).toMatchObject({ status: 'DONE', reasonCode: null });
      expect((await internal(`/${jobId}/items/${h}/fail`, { institutionId: INST_B })).statusCode).toBe(404);
      expect((await internal(`/${jobId}/items/${h}/fail`, {}, {})).statusCode).toBe(401);
    });

    it('L4: deleting a group writes one holder.group_changed entry per affected holder (archived too), before the delete', async () => {
      const g = await mkGroup(a, 'L4 Doomed');
      const h1 = await mkHolder(INST_A, 'L4 One', { group: g.id });
      const h2 = await mkHolder(INST_A, 'L4 Two archived', { group: g.id, archived: true });
      const bystander = await mkHolder(INST_A, 'L4 Bystander');
      const before = await auditCount(INST_A, 'holder.group_changed');
      const del = await call(a, 'DELETE', `/holder-groups/${g.id}`);
      expect(del.json()).toMatchObject({ holdersUngrouped: 2 });
      expect(await auditCount(INST_A, 'holder.group_changed')).toBe(before + 2);
      const rows = (await ownerQuery(
        `SELECT target_id, metadata FROM audit_logs WHERE institution_id = $1 AND action = 'holder.group_changed' AND metadata->>'via' = 'group_deleted' ORDER BY seq DESC LIMIT 2`,
        [INST_A],
      )).rows as { target_id: string; metadata: Record<string, unknown> }[];
      expect(rows.map((r) => r.target_id).sort()).toEqual([h1, h2].sort());
      for (const r of rows) expect(r.metadata).toMatchObject({ fromGroupId: g.id, toGroupId: null, via: 'group_deleted' });
      // It shows in the holder's history, and the bystander has nothing.
      const hist = (await call(a, 'GET', `/holders/${h1}`)).json().history as { action: string }[];
      expect(hist.some((e) => e.action === 'holder.group_changed')).toBe(true);
      expect((await call(a, 'GET', `/holders/${bystander}`)).json().history.some((e: { action: string }) => e.action === 'holder.group_changed')).toBe(false);
      // Chain still verifies after the burst of entries.
      expect((await call(a, 'GET', '/audit-logs/verify-chain')).json()).toMatchObject({ valid: true });
    });

    it('L4: a holder with bulk records cannot be deleted (RESTRICT), so the records are never erased', async () => {
      const h = await mkHolder(INST_A, 'L4 Keep');
      await withKey(a, '/holders/bulk/new-links', { holderIds: [h] });
      await expect(ownerQuery(`DELETE FROM credential_holders WHERE id = $1`, [h])).rejects.toMatchObject({ code: expect.stringMatching(/^23(001|503)$/) });
      expect(Number((await ownerQuery(`SELECT count(*)::int AS n FROM bulk_job_items WHERE holder_id = $1`, [h])).rows[0]!.n)).toBe(1);
    });

    it('every mutating holders route needs the CSRF header (and changes nothing without it)', async () => {
      const g = await mkGroup(a, 'CSRF Group');
      const h = await mkHolder(INST_A, 'Csrf Holder', { email: 'csrf@h.test' });
      const c = await issue(a, h);
      const noCsrf = { cookie: a.headers.cookie!, ...json };
      const routes: ['POST' | 'PATCH' | 'PUT' | 'DELETE', string, unknown][] = [
        ['POST', '/holders', { fullName: 'X' }],
        ['PATCH', `/holders/${h}`, { fullName: 'Changed' }],
        ['DELETE', `/holders/${h}`, undefined],
        ['POST', `/holders/${h}/photo`, {}],
        ['POST', `/holders/${h}/archive`, {}],
        ['POST', `/holders/${h}/unarchive`, {}],
        ['POST', '/holders/export', {}],
        ['POST', '/holders/bulk/issue', { holderIds: [h], credentialTypeCode: 'CERT', attributes: { program: 'x' } }],
        ['POST', '/holders/bulk/move', { holderIds: [h], groupId: g.id }],
        ['POST', '/holders/bulk/new-links', { holderIds: [h] }],
        ['POST', `/credentials/${c.id}/holder-link`, undefined],
        ['POST', '/holder-groups', { name: 'No csrf' }],
        ['POST', '/holder-groups/suggested', { names: ['Nope'] }],
        ['PUT', '/holder-groups/order', { ids: [g.id] }],
        ['PATCH', `/holder-groups/${g.id}`, { name: 'Renamed' }],
        ['DELETE', `/holder-groups/${g.id}`, undefined],
      ];
      const jobsBefore = Number((await ownerQuery(`SELECT count(*)::int AS n FROM bulk_jobs WHERE institution_id = $1`, [INST_A])).rows[0]!.n);
      const exportsBefore = await auditCount(INST_A, 'holders.exported');
      delivery.jobs.length = 0;
      for (const [method, path, payload] of routes) {
        const res = await app.inject({
          method,
          url: `/api/v1${path}`,
          headers: payload === undefined ? { cookie: a.headers.cookie! } : noCsrf,
          ...(payload === undefined ? {} : { payload: payload as Record<string, unknown> }),
        });
        expect(res.statusCode, `${method} ${path}`).toBe(403);
      }
      expect(Number((await ownerQuery(`SELECT count(*)::int AS n FROM bulk_jobs WHERE institution_id = $1`, [INST_A])).rows[0]!.n)).toBe(jobsBefore);
      expect(await auditCount(INST_A, 'holders.exported')).toBe(exportsBefore);
      expect(delivery.jobs).toHaveLength(0);
      expect((await call(a, 'GET', `/holders/${h}`)).json()).toMatchObject({ fullName: 'Csrf Holder', archivedAt: null });
      expect((await call(a, 'GET', '/holder-groups')).json().items.some((i: { id: string; name: string }) => i.id === g.id && i.name === 'CSRF Group')).toBe(true);
    });
  });

  describe('export.csv', () => {
    it('exports the filtered list with the documented columns, audit-logs it and holds no tokens', async () => {
      const g = await mkGroup(a, '=Evil Group');
      const h1 = await mkHolder(INST_A, '=cmd|calc', { group: g.id, email: 'exp@h.test', ext: 'EXP-1' });
      const h2 = await mkHolder(INST_A, 'Export, "Quoted"', { group: g.id, photo: false });
      await mkHolder(INST_A, 'Export Archived', { group: g.id, archived: true });
      await mkHolder(INST_B, 'Other Tenant Export', { email: 'nope@h.test' });
      const c = await issue(a, h1);
      const before = await auditCount(INST_A, 'holders.exported');
      const res = await call(a, 'POST', '/holders/export', { group: g.id, sort: 'name', order: 'asc' });
      expect(res.statusCode).toBe(200);
      expect(res.headers['content-type']).toContain('text/csv');
      expect(res.headers['content-disposition']).toContain('attachment');
      expect(res.headers['cache-control']).toBe('no-store');
      expect(res.body.charCodeAt(0)).toBe(0xfeff); // UTF-8 BOM for spreadsheets
      const lines = res.body.slice(1).trimEnd().split('\r\n');
      expect(lines[0]).toBe('Name,External ID,Email,Group,Has photo,Credentials,Archived');
      expect(lines).toHaveLength(3); // header + 2 non-archived
      expect(lines).toContain(`'=cmd|calc,EXP-1,exp@h.test,'=Evil Group,yes,1,no`);
      expect(lines).toContain(`"Export, ""Quoted""",,,'=Evil Group,no,0,no`);
      expect(res.body).not.toContain('Other Tenant Export');
      expect(res.body).not.toContain(c.holderToken);
      expect(res.body).not.toContain(c.verificationToken);
      expect(await auditCount(INST_A, 'holders.exported')).toBe(before + 1);
      const arch = await call(a, 'POST', '/holders/export', { group: g.id, archived: 'true' });
      expect(arch.body).toContain('Export Archived');
      expect(arch.body).not.toContain('=cmd');
      expect((await call(a, 'POST', '/holders/export', { limit: '5' })).statusCode).toBe(400);
      expect(h2).toBeTruthy();
    });
  });

  describe('cross-tenant: another tenant is always 404, and nothing changes', () => {
    it('every endpoint answers 404 for the other tenant\'s ids', async () => {
      const g = await mkGroup(a, 'A Private Group');
      const hA = await mkHolder(INST_A, 'A Private Holder', { email: 'priv@h.test', group: g.id });
      const cA = await issue(a, hA);
      const jobA = (await call(a, 'POST', '/holders/bulk/new-links', { holderIds: [hA] })).json().jobId as string;
      const types = (await call(a, 'GET', '/credential-types')).json().items as { id: string }[];

      const cases: [string, 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE', string, unknown?][] = [
        ['group patch', 'PATCH', `/holder-groups/${g.id}`, { name: 'Hijack' }],
        ['group delete', 'DELETE', `/holder-groups/${g.id}`],
        ['group order', 'PUT', '/holder-groups/order', { ids: [g.id] }],
        ['holder profile', 'GET', `/holders/${hA}`],
        ['holder patch', 'PATCH', `/holders/${hA}`, { fullName: 'Hijack' }],
        ['holder archive', 'POST', `/holders/${hA}/archive`, {}],
        ['holder unarchive', 'POST', `/holders/${hA}/unarchive`, {}],
        ['holder create in foreign group', 'POST', '/holders', { fullName: 'X', groupId: g.id }],
        ['holder patch foreign group', 'PATCH', `/holders/${(await mkHolder(INST_B, 'B Own'))}`, { groupId: g.id }],
        ['holder-link', 'POST', `/credentials/${cA.id}/holder-link`],
        ['bulk issue foreign holders', 'POST', '/holders/bulk/issue', { holderIds: [hA], credentialTypeCode: 'STUDENT_ID', attributes: { program: 'x' } }],
        ['bulk issue foreign group', 'POST', '/holders/bulk/issue', { groupId: g.id, credentialTypeCode: 'STUDENT_ID', attributes: { program: 'x' } }],
        ['bulk new-links foreign holders', 'POST', '/holders/bulk/new-links', { holderIds: [hA] }],
        ['bulk move foreign holders', 'POST', '/holders/bulk/move', { holderIds: [hA], groupId: null }],
        ['bulk job status', 'GET', `/holders/bulk/jobs/${jobA}`],
        ['type default group foreign', 'PATCH', `/credential-types/${(await call(b, 'GET', '/credential-types')).json().items[0].id}`, { defaultGroupId: g.id }],
        ['type of other tenant', 'PATCH', `/credential-types/${types[0]!.id}`, { defaultGroupId: null }],
      ];
      for (const [name, m, p, body] of cases) {
        const res = await call(b, m, p, body);
        expect(res.statusCode, name).toBe(404);
        expect(res.json().error.code, name).toBe('NOT_FOUND');
      }
      // none of it changed anything
      expect((await call(a, 'GET', `/holders/${hA}`)).json()).toMatchObject({ fullName: 'A Private Holder', archivedAt: null, group: { id: g.id, name: 'A Private Group' } });
      // the other tenant's lists never contain it
      expect(JSON.stringify((await call(b, 'GET', '/holders?archived=all')).json())).not.toContain('A Private Holder');
      expect(JSON.stringify((await call(b, 'GET', '/holder-groups')).json())).not.toContain('A Private Group');
      expect((await call(b, 'POST', '/holders/export', {})).body).not.toContain('A Private Holder');
      // same body as an unknown id
      const known = await call(b, 'GET', `/holders/${hA}`);
      const unknown = await call(b, 'GET', `/holders/${MISSING}`);
      expect(known.body).toBe(unknown.body);
    });

    it('internal routes are scoped by institutionId: another institution cannot see or run the job', async () => {
      const hA = await mkHolder(INST_A, 'Internal Scope', { email: 'is@h.test' });
      await issue(a, hA);
      const jobA = (await call(a, 'POST', '/holders/bulk/new-links', { holderIds: [hA] })).json().jobId as string;
      for (const p of [`/${jobA}/start`, `/${jobA}/items/${hA}`, `/${jobA}/finish`]) {
        expect((await internal(p, { institutionId: INST_B })).statusCode, p).toBe(404);
      }
      expect((await internal(`/${jobA}/start`, { institutionId: INST_A, extra: 1 })).statusCode).toBe(400);
      expect((await internal(`/${jobA}/items/${MISSING}`, { institutionId: INST_A })).statusCode).toBe(404);
      expect((await call(a, 'GET', `/holders/bulk/jobs/${jobA}`)).json().counts.pending).toBe(1); // untouched
    });
  });

  describe('database backstops', () => {
    it('RLS hides another tenant\'s groups and jobs from igaro_app', async () => {
      const gA = await mkGroup(a, 'RLS Group');
      const c = await db.pool.connect();
      try {
        await c.query('BEGIN');
        await c.query(`SELECT set_config('app.institution_id', $1, true)`, [INST_B]);
        expect((await c.query(`SELECT 1 FROM holder_groups WHERE id = $1`, [gA.id])).rowCount).toBe(0);
        expect((await c.query(`SELECT 1 FROM bulk_jobs WHERE institution_id = $1`, [INST_A])).rowCount).toBe(0);
        await c.query('ROLLBACK');
      } finally {
        c.release();
      }
    });

    it('a holder cannot point at another tenant\'s group (composite foreign key)', async () => {
      const gA = await mkGroup(a, 'FK Group');
      const hB = await mkHolder(INST_B, 'FK Holder');
      await expect(ownerQuery(`UPDATE credential_holders SET group_id = $1 WHERE id = $2`, [gA.id, hB])).rejects.toMatchObject({ code: '23503' });
      const typeB = (await ownerQuery(`SELECT id FROM credential_types WHERE institution_id = $1 LIMIT 1`, [INST_B])).rows[0]!.id;
      await expect(ownerQuery(`UPDATE credential_types SET default_group_id = $1 WHERE id = $2`, [gA.id, typeB])).rejects.toMatchObject({ code: '23503' });
    });

    it('the app role cannot touch other holder columns and cannot delete jobs or items', async () => {
      const c = await db.pool.connect();
      try {
        await c.query('BEGIN');
        await c.query(`SELECT set_config('app.institution_id', $1, true)`, [INST_A]);
        await expect(c.query(`UPDATE bulk_jobs SET total = 5`)).rejects.toMatchObject({ code: '42501' });
        await c.query('ROLLBACK');
        await c.query('BEGIN');
        await c.query(`SELECT set_config('app.institution_id', $1, true)`, [INST_A]);
        await expect(c.query(`DELETE FROM bulk_job_items`)).rejects.toMatchObject({ code: '42501' });
        await c.query('ROLLBACK');
        await c.query('BEGIN');
        await c.query(`SELECT set_config('app.institution_id', $1, true)`, [INST_A]);
        await expect(c.query(`UPDATE holder_groups SET institution_id = institution_id`)).rejects.toMatchObject({ code: '42501' });
        await c.query('ROLLBACK');
      } finally {
        c.release();
      }
    });

    it('group changes never touch the signed payload or status', async () => {
      const g = await mkGroup(a, 'Payload Safe');
      const h = await mkHolder(INST_A, 'Payload Holder');
      const cr = await issue(a, h);
      const before = (await ownerQuery(`SELECT payload::text AS p, data_hash, signature, status::text AS s FROM credentials WHERE id = $1`, [cr.id])).rows[0];
      await call(a, 'PATCH', `/holders/${h}`, { groupId: g.id });
      await call(a, 'POST', `/holders/${h}/archive`, {});
      const after = (await ownerQuery(`SELECT payload::text AS p, data_hash, signature, status::text AS s FROM credentials WHERE id = $1`, [cr.id])).rows[0];
      expect(after).toEqual(before);
      expect(before.p).not.toContain(g.id);
    });
  });
});
