// Integration tests for PATCH /institutions/:id (T-113, rename). Skipped when DATABASE_URL is unset.
// Runs as igaro_app (RLS on) in a scratch schema. Test values only.
import { createHash, randomBytes } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import pg from 'pg';
import type { FastifyInstance } from 'fastify';
import { generateSigningKey } from '@igaro/core';
import { buildApp } from './app.js';
import { csrfTokenFor, hashPassword } from './auth.js';
import { Db } from './db.js';
import { MemoryCardRerenderQueue } from './notifications.js';
import { MemoryObjectStorage } from './storage.js';

const url = process.env.DATABASE_URL;
const migrationsDir = new URL('../../../packages/db/prisma/migrations/', import.meta.url);

const INST_A = '11111111-1111-4111-8111-111111111111';
const INST_B = '22222222-2222-4222-8222-222222222222';
const U_PA = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const U_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const U_B = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const H_A = 'a0000000-0000-4000-8000-000000000001';
const MISSING = '99999999-9999-4999-8999-999999999999';
const PW = 'correct horse battery staple';
const PHOTO_SHA = createHash('sha256').update('photo-a').digest('hex');
const json = { 'content-type': 'application/json' };
const BIG = { ipMax: 10000, accountMax: 10000, windowSeconds: 900 };
const rateLimit = { login: BIG, reset: BIG, token: { ipMax: 10000, windowSeconds: 900 } };

interface Client {
  headers: Record<string, string>;
}

describe.skipIf(!url)('institution rename (needs Postgres)', () => {
  const schema = `t113_${randomBytes(4).toString('hex')}`;
  const master = randomBytes(32);
  const rerender = new MemoryCardRerenderQueue();
  let owner: pg.Client;
  let db: Db;
  let app: FastifyInstance;
  let pa: Client;
  let a: Client;
  let b: Client;
  let token: string;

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
    return { headers: { cookie, 'x-csrf-token': csrfTokenFor(cookie.slice(cookie.indexOf('=') + 1)), ...json } };
  };
  const patch = (c: Client | null, id: string, payload: unknown) =>
    app.inject({ method: 'PATCH', url: `/api/v1/institutions/${id}`, headers: c?.headers ?? json, payload: payload as Record<string, unknown> });
  const verifyResult = async () => {
    const res = await app.inject({ method: 'GET', url: `/api/v1/verify/${token}` });
    expect(res.statusCode).toBe(200);
    return res.json() as { result: string };
  };
  const nameOf = async (id: string) => (await ownerQuery(`SELECT name, slug FROM institutions WHERE id = $1`, [id])).rows[0] as { name: string; slug: string };
  const renamedEntries = async (id: string) =>
    (await ownerQuery(`SELECT metadata, actor_id FROM audit_logs WHERE institution_id = $1 AND action = 'institution.renamed' ORDER BY seq`, [id])).rows as { metadata: { from: string; to: string }; actor_id: string }[];

  beforeAll(async () => {
    owner = new pg.Client({ connectionString: url });
    await owner.connect();
    await owner.query(`CREATE SCHEMA "${schema}"`);
    await owner.query(`SET search_path TO "${schema}"`);
    const dirs = readdirSync(migrationsDir, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name).sort();
    for (const d of dirs) await owner.query(readFileSync(new URL(`${d}/migration.sql`, migrationsDir), 'utf8'));
    await owner.query(`GRANT USAGE ON SCHEMA "${schema}" TO igaro_app`);

    const pwHash = await hashPassword(PW);
    for (const [id, name, slug] of [[INST_A, 'Tolmo Society', 'tolmo'], [INST_B, 'Other Institute', 'other']] as const) {
      await ownerQuery(`INSERT INTO institutions (id, name, slug, updated_at) VALUES ($1,$2,$3,now())`, [id, name, slug]);
      const k = generateSigningKey(master);
      await ownerQuery(
        `INSERT INTO institution_keys (id, institution_id, kid, algorithm, public_key, encrypted_private_key, status)
         VALUES (gen_random_uuid(), $1, $2, 'Ed25519', $3, $4, 'ACTIVE')`,
        [id, k.kid, k.publicKey, k.encryptedPrivateKey],
      );
    }
    await ownerQuery(
      `INSERT INTO credential_types (id, institution_id, code, name, kind, attribute_schema, validity_days, updated_at)
       VALUES (gen_random_uuid(), $1, 'STUDENT_ID', 'Student ID', 'ID_CARD'::credential_kind, $2::jsonb, 365, now())`,
      [INST_A, JSON.stringify([{ key: 'program', label: 'Programme', type: 'string', required: true }])],
    );
    for (const [id, inst, email, role] of [
      [U_PA, null, 'pa@example.test', 'PLATFORM_ADMIN'],
      [U_A, INST_A, 'a@example.test', 'INSTITUTION_ADMIN'],
      [U_B, INST_B, 'b@example.test', 'INSTITUTION_ADMIN'],
    ] as const) {
      await ownerQuery(
        `INSERT INTO users (id, institution_id, email, name, password_hash, role, status, updated_at)
         VALUES ($1,$2,$3,'Name',$4,$5,'ACTIVE',now())`,
        [id, inst, email, pwHash, role],
      );
    }
    await ownerQuery(
      `INSERT INTO credential_holders (id, institution_id, full_name, external_id, photo_key, photo_sha256, updated_at)
       VALUES ($1,$2,'Ada Lovelace','ext-1',$3,$4,now())`,
      [H_A, INST_A, `institutions/${INST_A}/holders/${H_A}/photo/${PHOTO_SHA}.png`, PHOTO_SHA],
    );

    db = new Db({ connectionString: url!, max: 6, poolConfig: { options: `-c search_path=${schema} -c role=igaro_app` } });
    app = await buildApp({
      config: { logLevel: 'silent', rateLimit, masterKey: master },
      db,
      storage: new MemoryObjectStorage(),
      cardRerender: rerender,
    });
    pa = await loginAs('pa@example.test');
    a = await loginAs('a@example.test');
    b = await loginAs('b@example.test');

    const issued = await app.inject({
      method: 'POST',
      url: '/api/v1/credentials',
      headers: a.headers,
      payload: { holderId: H_A, credentialTypeCode: 'STUDENT_ID', attributes: { program: 'Computer Science' } },
    });
    expect(issued.statusCode).toBe(201);
    token = (issued.json() as { verificationToken: string }).verificationToken;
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

  it('refuses anonymous callers (401) and institution admins (403) and changes nothing', async () => {
    expect((await patch(null, INST_A, { name: 'Nope' })).statusCode).toBe(401);
    expect((await patch(a, INST_A, { name: 'Nope' })).statusCode).toBe(403);
    expect((await patch(b, INST_A, { name: 'Nope' })).statusCode).toBe(403);
    expect((await nameOf(INST_A)).name).toBe('Tolmo Society');
    expect(await renamedEntries(INST_A)).toHaveLength(0);
    expect(rerender.jobs).toHaveLength(0);
  });

  it('unknown or malformed ids are 404 and write nothing', async () => {
    expect((await patch(pa, MISSING, { name: 'Ghost' })).statusCode).toBe(404);
    expect((await patch(pa, 'not-a-uuid', { name: 'Ghost' })).statusCode).toBe(404);
    expect(rerender.jobs).toHaveLength(0);
  });

  it('validates the name and refuses other fields (the slug cannot change)', async () => {
    const bad: unknown[] = [
      {}, { name: '' }, { name: '   ' }, { name: 5 }, { name: null }, { name: 'x'.repeat(121) },
      { name: 'Tol\u0000mo' }, { name: 'Tol\nmo' }, { name: 'Tol\u007fmo' }, { name: '\ud800' },
      { name: 'Fine', slug: 'new-slug' }, { slug: 'new-slug' },
    ];
    for (const payload of bad) expect((await patch(pa, INST_A, payload)).statusCode, JSON.stringify(payload)).toBe(400);
    expect(await nameOf(INST_A)).toEqual({ name: 'Tolmo Society', slug: 'tolmo' });
    expect(await renamedEntries(INST_A)).toHaveLength(0);
    expect(rerender.jobs).toHaveLength(0);
  });

  it('renames with accents, trimmed, keeps the slug, audits old and new name, queues one re-render', async () => {
    expect((await verifyResult()).result).toBe('VERIFIED');
    const res = await patch(pa, INST_A, { name: '  Tolmô Society  ' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ id: INST_A, name: 'Tolmô Society', slug: 'tolmo' });
    expect(await nameOf(INST_A)).toEqual({ name: 'Tolmô Society', slug: 'tolmo' });

    const entries = await renamedEntries(INST_A);
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ metadata: { from: 'Tolmo Society', to: 'Tolmô Society' }, actor_id: U_PA });
    expect(rerender.jobs).toEqual([{ institutionId: INST_A, kind: null, credentialTypeId: null }]);
  });

  it('keeps the institution chain valid and existing credentials verify after the rename', async () => {
    const chain = await app.inject({ method: 'GET', url: '/api/v1/audit-logs/verify-chain', headers: a.headers });
    expect(chain.statusCode).toBe(200);
    expect(chain.json()).toMatchObject({ valid: true });
    expect((await verifyResult()).result).toBe('VERIFIED');
    const keys = await app.inject({ method: 'GET', url: '/i/tolmo/keys.json' });
    expect(keys.statusCode).toBe(200);
  });

  it('the detail endpoint lists renames newest first, with old and new name', async () => {
    const res = await app.inject({ method: 'GET', url: `/api/v1/institutions/${INST_A}`, headers: pa.headers });
    expect(res.statusCode).toBe(200);
    const body = res.json() as { renames: { from: string; to: string; at: string }[] };
    expect(body.renames.map((r) => [r.from, r.to])).toEqual([['Tolmo Society', 'Tolmô Society']]);
    expect(Number.isNaN(Date.parse(body.renames[0]!.at))).toBe(false);
    const other = await app.inject({ method: 'GET', url: `/api/v1/institutions/${INST_B}`, headers: pa.headers });
    expect((other.json() as { renames: unknown[] }).renames).toEqual([]);
  });

  it('does not touch another institution', async () => {
    expect(await nameOf(INST_B)).toEqual({ name: 'Other Institute', slug: 'other' });
    expect(await renamedEntries(INST_B)).toHaveLength(0);
    const chainB = await app.inject({ method: 'GET', url: '/api/v1/audit-logs/verify-chain', headers: b.headers });
    expect(chainB.json()).toMatchObject({ valid: true });
  });

  it('same name again is a no-op: no audit entry, no re-render', async () => {
    const res = await patch(pa, INST_A, { name: 'Tolmô Society' });
    expect(res.statusCode).toBe(200);
    expect(await renamedEntries(INST_A)).toHaveLength(1);
    expect(rerender.jobs).toHaveLength(1);
  });

  it('a queue failure does not undo the rename', async () => {
    rerender.fail = true;
    try {
      const res = await patch(pa, INST_A, { name: 'Tolmô Society of Arts' });
      expect(res.statusCode).toBe(200);
    } finally {
      rerender.fail = false;
    }
    expect((await nameOf(INST_A)).name).toBe('Tolmô Society of Arts');
    expect(await renamedEntries(INST_A)).toHaveLength(2);
    expect((await verifyResult()).result).toBe('VERIFIED');
  });
});
