// Integration tests for "sign out everywhere" (T-069). Skipped without DATABASE_URL.
// Runs as the restricted igaro_app role in a scratch schema, so RLS is enforced for real.
import { randomBytes } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { Writable } from 'node:stream';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import pg from 'pg';
import type { FastifyInstance } from 'fastify';
import { buildApp } from './app.js';
import { csrfTokenFor, hashPassword } from './auth.js';
import { Db } from './db.js';

const url = process.env.DATABASE_URL;
const migrationsDir = new URL('../../../packages/db/prisma/migrations/', import.meta.url);
const INST_A = '11111111-1111-4111-8111-111111111111';
const INST_B = '22222222-2222-4222-8222-222222222222';
const U_PA = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const U_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const U_B = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const PW = 'correct horse battery staple';
const json = { 'content-type': 'application/json' };
const BIG = { ipMax: 10000, accountMax: 10000, windowSeconds: 900 };
const rateLimit = { login: BIG, reset: BIG, token: { ipMax: 10000, windowSeconds: 900 } };

interface Client {
  headers: Record<string, string>;
}

describe.skipIf(!url)('sign out everywhere (needs Postgres)', () => {
  const schema = `t069_${randomBytes(4).toString('hex')}`;
  let owner: pg.Client;
  let db: Db;
  let app: FastifyInstance;
  const logs: string[] = [];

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
    return { headers: { cookie, 'x-csrf-token': csrfTokenFor(cookie.slice(cookie.indexOf('=') + 1)) } };
  };

  const revokeAll = (c: Client | null, payload?: unknown) =>
    app.inject({
      method: 'POST',
      url: '/api/v1/auth/sessions/revoke-all',
      headers: { ...(c?.headers ?? {}), ...json },
      payload: (payload ?? {}) as Record<string, unknown>,
    });
  const platformRevoke = (c: Client | null, id: string) =>
    app.inject({ method: 'POST', url: `/api/v1/users/${id}/sessions/revoke`, headers: { ...(c?.headers ?? {}), ...json }, payload: {} });
  const me = (c: Client) => app.inject({ method: 'GET', url: '/api/v1/auth/me', headers: c.headers });
  const sessionCount = async (u: string) => (await ownerQuery(`SELECT 1 FROM sessions WHERE user_id = $1`, [u])).rowCount;
  const audits = async (inst: string, action: string) =>
    (await ownerQuery(`SELECT * FROM audit_logs WHERE institution_id = $1 AND action = $2 ORDER BY seq`, [inst, action])).rows;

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
    }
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
    db = new Db({ connectionString: url!, max: 6, poolConfig: { options: `-c search_path=${schema} -c role=igaro_app` } });
    app = await buildApp({
      config: { logLevel: 'debug', rateLimit },
      db,
      logStream: new Writable({
        write(c, _e, cb) {
          logs.push(String(c));
          cb();
        },
      }),
    });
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

  it('requires authentication, the IA role and a CSRF header', async () => {
    const a = await loginAs('a@example.test');
    const pa = await loginAs('pa@example.test');
    expect((await revokeAll(null, { password: PW })).statusCode).toBe(401);
    expect((await revokeAll(pa, { password: PW })).statusCode).toBe(403);
    expect((await revokeAll({ headers: { cookie: a.headers.cookie! } }, { password: PW })).statusCode).toBe(403);
    expect(await sessionCount(U_A)).toBeGreaterThan(0);
  });

  it('rejects a missing or wrong password and keeps the sessions', async () => {
    const a = await loginAs('a@example.test');
    const before = await sessionCount(U_A);
    expect((await revokeAll(a, {})).statusCode).toBe(400);
    const wrong = await revokeAll(a, { password: 'not the password' });
    expect(wrong.statusCode).toBe(403);
    expect(wrong.json().error.code).toBe('PASSWORD_INVALID');
    expect(await sessionCount(U_A)).toBe(before);
    expect((await me(a)).statusCode).toBe(200);
  });

  it('ends all of the caller own sessions, clears the cookie, audits, and spares others', async () => {
    const a1 = await loginAs('a@example.test');
    const a2 = await loginAs('a@example.test');
    const b = await loginAs('b@example.test');
    const n = await sessionCount(U_A);
    const prior = (await audits(INST_A, 'sessions.revoked_all')).length;

    const res = await revokeAll(a1, { password: PW });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ revoked: n });
    expect(String(res.headers['set-cookie'])).toMatch(/Max-Age=0|Expires=Thu, 01 Jan 1970/i);
    expect((await me(a1)).statusCode).toBe(401);
    expect((await me(a2)).statusCode).toBe(401);
    expect((await me(b)).statusCode).toBe(200);
    expect(await sessionCount(U_A)).toBe(0);

    const rows = await audits(INST_A, 'sessions.revoked_all');
    expect(rows).toHaveLength(prior + 1);
    const last = rows.at(-1)!;
    expect(last.actor_id).toBe(U_A);
    expect(last.metadata).toEqual({ count: n, targetUserId: U_A });
    expect(JSON.stringify(last)).not.toContain(a1.headers.cookie!.split('=')[1]);
    expect(logs.join('')).not.toContain(a1.headers.cookie!.split('=')[1]);
  });

  it('platform admin ends all sessions of an institution admin, audited on that institution chain', async () => {
    const pa = await loginAs('pa@example.test');
    const a1 = await loginAs('a@example.test');
    const a2 = await loginAs('a@example.test');
    const n = await sessionCount(U_A);
    const res = await platformRevoke(pa, U_A);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ revoked: n });
    expect((await me(a1)).statusCode).toBe(401);
    expect((await me(a2)).statusCode).toBe(401);
    expect((await me(pa)).statusCode).toBe(200);

    const last = (await audits(INST_A, 'sessions.revoked_by_platform')).at(-1)!;
    expect(last.actor_id).toBe(U_PA);
    expect(last.target_id).toBe(U_A);
    expect(last.metadata).toEqual({ count: n, targetUserId: U_A });
  });

  it('platform revoke: unknown id, platform user target and non-uuid are 404; IAs may not call it', async () => {
    const pa = await loginAs('pa@example.test');
    const a = await loginAs('a@example.test');
    const b = await loginAs('b@example.test');
    expect((await platformRevoke(pa, 'dddddddd-dddd-4ddd-8ddd-dddddddddddd')).statusCode).toBe(404);
    expect((await platformRevoke(pa, U_PA)).statusCode).toBe(404);
    expect((await platformRevoke(pa, 'not-a-uuid')).statusCode).toBe(404);
    expect((await me(pa)).statusCode).toBe(200);
    // Cross-tenant: an institution admin cannot target another tenant's admin (role gate), and nothing changed.
    expect((await platformRevoke(a, U_B)).statusCode).toBe(403);
    expect((await platformRevoke(null, U_B)).statusCode).toBe(401);
    expect((await me(b)).statusCode).toBe(200);
  });

  it('the tenant scope cannot delete another tenant sessions (RLS)', async () => {
    await loginAs('b@example.test');
    const before = await sessionCount(U_B);
    const c = await db.pool.connect();
    try {
      await c.query('BEGIN');
      await c.query(`SELECT set_config('app.institution_id', $1, true)`, [INST_A]);
      const r = await c.query(`DELETE FROM sessions WHERE user_id = $1`, [U_B]);
      await c.query('ROLLBACK');
      expect(r.rowCount).toBe(0);
    } finally {
      c.release();
    }
    expect(await sessionCount(U_B)).toBe(before);
  });
});
