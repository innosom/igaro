// Terms acceptance (T-105, ADR 0070). Skipped when DATABASE_URL is unset.
import { randomBytes } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import pg from 'pg';
import type { FastifyInstance } from 'fastify';
import { buildApp } from './app.js';
import { hashPassword } from './auth.js';
import { Db } from './db.js';

const url = process.env.DATABASE_URL;
const migrationsDir = new URL('../../../packages/db/prisma/migrations/', import.meta.url);
const INST = '11111111-1111-4111-8111-111111111111';
const U_IA = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const U_PA = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const PW = 'correct horse battery staple';
const json = { 'content-type': 'application/json' };
const RL = {
  login: { ipMax: 10000, accountMax: 10000, windowSeconds: 900 },
  reset: { ipMax: 10000, accountMax: 10000, windowSeconds: 900 },
  token: { ipMax: 10000, windowSeconds: 900 },
};

type Sess = { cookie: string; csrf: string };

describe.skipIf(!url)('terms acceptance (needs Postgres at DATABASE_URL)', () => {
  const schema = `t105_${randomBytes(4).toString('hex')}`;
  let owner: pg.Client;
  let db: Db;
  const apps: FastifyInstance[] = [];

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

  const make = async (termsVersion: string) => {
    const app = await buildApp({
      config: {
        logLevel: 'silent',
        cookie: { name: 'igaro_session', secure: true, sameSite: 'lax', domain: undefined },
        session: { idleSeconds: 1800, maxSeconds: 8 * 3600 },
        rateLimit: RL,
        termsVersion,
      },
      db,
    });
    apps.push(app);
    return app;
  };

  const signIn = async (app: FastifyInstance, email: string) => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      headers: json,
      payload: { email, password: PW },
    });
    expect(res.statusCode).toBe(200);
    const sc = res.headers['set-cookie'];
    const cookie = (Array.isArray(sc) ? sc[0]! : (sc as string)).split(';')[0]!;
    return { cookie, csrf: res.json().csrfToken as string, body: res.json() };
  };
  const call = (app: FastifyInstance, method: 'GET' | 'POST', path: string, s: Sess) =>
    app.inject({
      method,
      url: `/api/v1${path}`,
      headers: { cookie: s.cookie, 'x-csrf-token': s.csrf, ...json },
      ...(method === 'POST' ? { payload: {} } : {}),
    });

  beforeAll(async () => {
    owner = new pg.Client({ connectionString: url });
    await owner.connect();
    await owner.query(`CREATE SCHEMA "${schema}"`);
    await owner.query(`SET search_path TO "${schema}"`);
    const dirs = readdirSync(migrationsDir, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => d.name)
      .sort();
    for (const d of dirs) {
      await owner.query(readFileSync(new URL(`${d}/migration.sql`, migrationsDir), 'utf8'));
    }
    await owner.query(`GRANT USAGE ON SCHEMA "${schema}" TO igaro_app`);
    const pwHash = await hashPassword(PW);
    await ownerQuery(
      `INSERT INTO institutions (id, name, slug, updated_at) VALUES ($1,'One','one',now())`,
      [INST],
    );
    await ownerQuery(
      `INSERT INTO users (id, institution_id, email, name, password_hash, role, updated_at)
       VALUES ($1,$2,'ia@example.test','Ia',$4,'INSTITUTION_ADMIN',now()),
              ($3,NULL,'pa@example.test','Pa',$4,'PLATFORM_ADMIN',now())`,
      [U_IA, INST, U_PA, pwHash],
    );
    db = new Db({
      connectionString: url!,
      max: 4,
      poolConfig: { options: `-c search_path=${schema} -c role=igaro_app` },
    });
  });

  afterAll(async () => {
    for (const a of apps) await a.close();
    await db?.close();
    if (!owner) return;
    await owner.query('ROLLBACK').catch(() => undefined);
    await owner.query('RESET search_path');
    await owner.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    await owner.end();
  });

  it('blocks an institution admin until the current version is accepted, then lets them in', async () => {
    const app = await make('v1');
    const s = await signIn(app, 'ia@example.test');
    expect(s.body.terms).toEqual({ version: 'v1', accepted: false });

    const me = await call(app, 'GET', '/auth/me', s);
    expect(me.statusCode).toBe(200);
    expect(me.json().terms).toEqual({ version: 'v1', accepted: false });

    const blocked = await call(app, 'GET', '/holders', s);
    expect(blocked.statusCode).toBe(403);
    expect(JSON.stringify(blocked.json())).toContain('TERMS_NOT_ACCEPTED');

    // CSRF is still required.
    const noCsrf = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/terms/accept',
      headers: { cookie: s.cookie, ...json },
      payload: {},
    });
    expect(noCsrf.statusCode).toBe(403);

    expect((await call(app, 'POST', '/auth/terms/accept', s)).statusCode).toBe(200);
    expect((await call(app, 'GET', '/auth/me', s)).json().terms).toEqual({
      version: 'v1',
      accepted: true,
    });
    expect((await call(app, 'GET', '/holders', s)).statusCode).toBe(200);

    // Idempotent: one row, one audit entry.
    expect((await call(app, 'POST', '/auth/terms/accept', s)).statusCode).toBe(200);
    const rows = (await ownerQuery(`SELECT user_id, version FROM terms_acceptances`)).rows;
    expect(rows).toEqual([{ user_id: U_IA, version: 'v1' }]);
    const audit = (
      await ownerQuery(`SELECT metadata, actor_id FROM audit_logs WHERE action = 'terms.accepted'`)
    ).rows;
    expect(audit).toHaveLength(1);
    expect(audit[0].actor_id).toBe(U_IA);
    expect(audit[0].metadata).toEqual({ version: 'v1' });

    expect((await call(app, 'POST', '/auth/logout', s)).statusCode).toBe(204);
  });

  it('asks again after a version bump and keeps the old acceptance', async () => {
    const app = await make('v2');
    const s = await signIn(app, 'ia@example.test');
    expect(s.body.terms).toEqual({ version: 'v2', accepted: false });
    expect((await call(app, 'GET', '/holders', s)).statusCode).toBe(403);
    expect((await call(app, 'POST', '/auth/terms/accept', s)).statusCode).toBe(200);
    expect((await call(app, 'GET', '/holders', s)).statusCode).toBe(200);
    const rows = (await ownerQuery(`SELECT version FROM terms_acceptances ORDER BY version`)).rows;
    expect(rows.map((r) => r.version)).toEqual(['v1', 'v2']);
  });

  it('does not ask platform admins', async () => {
    const app = await make('v3');
    const s = await signIn(app, 'pa@example.test');
    expect(s.body.terms).toBeUndefined();
    expect((await call(app, 'GET', '/auth/me', s)).json().terms).toBeUndefined();
    expect((await call(app, 'POST', '/auth/terms/accept', s)).statusCode).toBe(403);
  });

  it('is append-only at the database', async () => {
    await expect(ownerQuery(`UPDATE terms_acceptances SET version = 'x'`)).rejects.toThrow();
    await expect(ownerQuery(`DELETE FROM terms_acceptances`)).rejects.toThrow();
    await expect(ownerQuery(`TRUNCATE terms_acceptances`)).rejects.toThrow();
  });
});
