// T-093 (ADR 0064): GET /overview and POST /overview/getting-started/dismiss. Integration tests: skipped when
// DATABASE_URL is unset. They run as igaro_app (RLS on) in a scratch schema.
import { randomBytes } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { Writable } from 'node:stream';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import pg from 'pg';
import type { FastifyInstance } from 'fastify';
import { generateSigningKey } from '@igaro/core';
import { buildApp } from './app.js';
import { csrfTokenFor, hashPassword } from './auth.js';
import { Db } from './db.js';
import { recentText } from './overview.js';

const url = process.env.DATABASE_URL;
const migrationsDir = new URL('../../../packages/db/prisma/migrations/', import.meta.url);

const INST_A = '11111111-1111-4111-8111-111111111111';
const INST_B = '22222222-2222-4222-8222-222222222222';
const INST_E = '33333333-3333-4333-8333-333333333333'; // brand-new institution
const INST_P = '44444444-4444-4444-8444-444444444444'; // performance
const INST_K = '55555555-5555-4555-8555-555555555555'; // 340 day old signing key
const INST_Y = '66666666-6666-4666-8666-666666666666'; // 300 day old signing key
const U_K = '77777777-7777-4777-8777-777777777777';
const U_Y = '88888888-8888-4888-8888-888888888888';
const U_PA = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const U_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const U_B = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const U_E = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const U_P = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
const PW = 'correct horse battery staple';
const json = { 'content-type': 'application/json' };
const BIG = { ipMax: 10000, accountMax: 10000, windowSeconds: 900 };
const rateLimit = { login: BIG, reset: BIG, token: { ipMax: 10000, windowSeconds: 900 } };

describe('recentText', () => {
  it('reads as a plain sentence and falls back for unknown actions', () => {
    expect(recentText('Ada', 'credential.issued', 'SID-1')).toBe('Ada issued SID-1');
    expect(recentText(null, 'holder.created', 'Bo')).toBe('Someone added Bo');
    expect(recentText('Ada', 'some.new_thing', null)).toBe('Ada some new thing');
  });
});

interface Client {
  headers: Record<string, string>;
}

describe.skipIf(!url)('overview (needs Postgres)', () => {
  const schema = `t093_${randomBytes(4).toString('hex')}`;
  const master = randomBytes(32);
  let owner: pg.Client;
  let db: Db;
  let app: FastifyInstance;
  let cached: FastifyInstance;
  let pa: Client;
  let a: Client;
  let b: Client;
  let e: Client;
  let p: Client;
  let k: Client;
  let young: Client;
  const logs: string[] = [];

  const ownerQuery = async (sql: string, params: unknown[] = []) => {
    await owner.query('BEGIN');
    await owner.query(`SELECT set_config('app.is_platform_admin','true',true)`);
    try {
      const r = await owner.query(sql, params);
      await owner.query('COMMIT');
      return r;
    } catch (err) {
      await owner.query('ROLLBACK');
      throw err;
    }
  };

  const loginAs = async (a0: FastifyInstance, email: string): Promise<Client> => {
    const res = await a0.inject({ method: 'POST', url: '/api/v1/auth/login', headers: json, payload: { email, password: PW } });
    expect(res.statusCode).toBe(200);
    const cookie = String(res.headers['set-cookie']).split(';')[0]!;
    return { headers: { cookie, 'x-csrf-token': csrfTokenFor(cookie.slice(cookie.indexOf('=') + 1)) } };
  };
  const call = (c: Client | null, method: 'GET' | 'POST', path: string, payload?: unknown, a0: FastifyInstance = app) =>
    a0.inject({
      method,
      url: `/api/v1${path}`,
      headers: { ...(c?.headers ?? {}), ...(payload === undefined ? {} : json) },
      ...(payload === undefined ? {} : { payload: payload as Record<string, unknown> }),
    });
  const overview = async (c: Client, a0: FastifyInstance = app) => {
    const res = await call(c, 'GET', '/overview', undefined, a0);
    expect(res.statusCode).toBe(200);
    return res.json();
  };

  const mkHolder = async (inst: string, name: string, photo: boolean, archived = false): Promise<string> => {
    const id = crypto.randomUUID();
    await ownerQuery(
      `INSERT INTO credential_holders (id, institution_id, full_name, photo_key, photo_sha256, archived_at, updated_at)
       VALUES ($1,$2,$3,$4,$5,$6,now())`,
      [id, inst, name, photo ? `institutions/${inst}/holders/${id}/photo/x.png` : null, photo ? 'a'.repeat(64) : null, archived ? new Date() : null],
    );
    return id;
  };
  const issue = async (c: Client, holderId: string, code: string) => {
    const res = await call(c, 'POST', '/credentials', { holderId, credentialTypeCode: code, attributes: { program: 'Law' } });
    expect(res.statusCode).toBe(201);
    return res.json() as { id: string; credentialNumber: string; verificationToken: string; holderToken: string };
  };
  const scan = (inst: string, result: string, daysAgo: number, n = 1) =>
    ownerQuery(
      `INSERT INTO verification_logs (id, institution_id, result, ip_hash, user_agent, created_at)
       SELECT gen_random_uuid(), $1, $2::verification_result, 'iphash-secret', 'UA-secret', now() - make_interval(days => $3::int) - make_interval(secs => g)
         FROM generate_series(1, $4) g`,
      [inst, result, daysAgo, n],
    );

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
    for (const [id, slug] of [[INST_A, 'inst-a'], [INST_B, 'inst-b'], [INST_E, 'inst-e'], [INST_P, 'inst-p']] as const) {
      await ownerQuery(`INSERT INTO institutions (id, name, slug, updated_at) VALUES ($1,$2,$3,now())`, [id, `Inst ${slug}`, slug]);
      const k = generateSigningKey(master);
      await ownerQuery(
        `INSERT INTO institution_keys (id, institution_id, kid, algorithm, public_key, encrypted_private_key, status)
         VALUES (gen_random_uuid(), $1, $2, 'Ed25519', $3, $4, 'ACTIVE')`,
        [id, k.kid, k.publicKey, k.encryptedPrivateKey],
      );
    }
    for (const [id, slug, days] of [[INST_K, 'inst-k', 340], [INST_Y, 'inst-y', 300]] as const) {
      await ownerQuery(`INSERT INTO institutions (id, name, slug, updated_at) VALUES ($1,$2,$3,now())`, [id, `Inst ${slug}`, slug]);
      const key = generateSigningKey(master);
      await ownerQuery(
        `INSERT INTO institution_keys (id, institution_id, kid, algorithm, public_key, encrypted_private_key, status, created_at)
         VALUES (gen_random_uuid(), $1, $2, 'Ed25519', $3, $4, 'ACTIVE', now() - make_interval(days => $5::int))`,
        [id, key.kid, key.publicKey, key.encryptedPrivateKey, days],
      );
    }
    for (const id of [INST_A, INST_B]) {
      await ownerQuery(
        `INSERT INTO credential_types (id, institution_id, code, name, kind, attribute_schema, validity_days, updated_at)
         VALUES (gen_random_uuid(), $1, 'LONG', 'Long', 'ID_CARD', $2::jsonb, 365, now()),
                (gen_random_uuid(), $1, 'SHORT', 'Short', 'ID_CARD', $2::jsonb, 10, now()),
                (gen_random_uuid(), $1, 'CERT', 'Certificate', 'CERTIFICATE', $2::jsonb, NULL, now())`,
        [id, JSON.stringify([{ key: 'program', label: 'Programme', type: 'string', required: true }])],
      );
    }
    for (const [id, inst, email, role, name] of [
      [U_PA, null, 'pa@example.test', 'PLATFORM_ADMIN', 'Plat Admin'],
      [U_A, INST_A, 'a@example.test', 'INSTITUTION_ADMIN', 'Ada Admin'],
      [U_B, INST_B, 'b@example.test', 'INSTITUTION_ADMIN', 'Bob Admin'],
      [U_E, INST_E, 'e@example.test', 'INSTITUTION_ADMIN', 'Eve Admin'],
      [U_P, INST_P, 'p@example.test', 'INSTITUTION_ADMIN', 'Pat Admin'],
      [U_K, INST_K, 'k@example.test', 'INSTITUTION_ADMIN', 'Kim Admin'],
      [U_Y, INST_Y, 'y@example.test', 'INSTITUTION_ADMIN', 'Yan Admin'],
    ] as const) {
      await ownerQuery(
        `INSERT INTO users (id, institution_id, email, name, password_hash, role, status, updated_at)
         VALUES ($1,$2,$3,$4,$5,$6,'ACTIVE',now())`,
        [id, inst, email, name, pwHash, role],
      );
    }

    db = new Db({ connectionString: url!, max: 8, poolConfig: { options: `-c search_path=${schema} -c role=igaro_app` } });
    const base = {
      config: { logLevel: 'debug' as const, rateLimit, masterKey: master },
      db,
      logStream: new Writable({
        write(c, _e, cb) {
          logs.push(String(c));
          cb();
        },
      }),
    };
    app = await buildApp({ ...base, overviewCacheMs: 0 });
    cached = await buildApp(base);
    pa = await loginAs(app, 'pa@example.test');
    a = await loginAs(app, 'a@example.test');
    b = await loginAs(app, 'b@example.test');
    e = await loginAs(app, 'e@example.test');
    p = await loginAs(app, 'p@example.test');
    k = await loginAs(app, 'k@example.test');
    young = await loginAs(app, 'y@example.test');
  });

  afterAll(async () => {
    await app?.close();
    await cached?.close();
    await db?.close();
    if (!owner) return;
    await owner.query('ROLLBACK').catch(() => undefined);
    await owner.query('RESET search_path');
    await owner.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    await owner.end();
  });

  it('401 without a session, 403 for a platform admin, CSRF on dismiss', async () => {
    for (const [m, path] of [['GET', '/overview'], ['POST', '/overview/getting-started/dismiss']] as const) {
      expect((await call(null, m, path, m === 'POST' ? {} : undefined)).statusCode).toBe(401);
      expect((await call(pa, m, path, m === 'POST' ? {} : undefined)).statusCode).toBe(403);
    }
    const res = await app.inject({ method: 'POST', url: '/api/v1/overview/getting-started/dismiss', headers: { cookie: a.headers.cookie!, ...json }, payload: {} });
    expect(res.statusCode).toBe(403);
  });

  it('a brand-new institution: zero counts, no attention items, 30 zero days, nothing recent, nothing done', async () => {
    const o = await overview(e);
    expect(o.counts).toEqual({ total: 0, byStatus: { DRAFT: 0, ACTIVE: 0, SUSPENDED: 0, REVOKED: 0, SUPERSEDED: 0, EXPIRED: 0 } });
    expect(o.attention).toEqual({});
    expect(o.scans.daily).toHaveLength(30);
    expect(o.scans.daily.every((d: { count: number }) => d.count === 0)).toBe(true);
    expect(o.scans).toMatchObject({ last7Days: 0, last30Days: 0, revokedSuspendedOrExpired: 0, verificationFailed: 0 });
    expect(o.recent).toEqual([]);
    expect(o.gettingStarted).toEqual({
      logoUploaded: false, themeChanged: false, credentialType: false, holder: false, publishedCardDesign: false, credentialIssued: false, dismissed: false,
    });
  });

  describe('seeded institution A', () => {
    let longCred: { id: string; credentialNumber: string };
    let shortCred: { id: string };
    let revokedId: string;

    beforeAll(async () => {
      const h1 = await mkHolder(INST_A, 'Holder One', true);
      const h2 = await mkHolder(INST_A, 'Holder Two', true);
      const h3 = await mkHolder(INST_A, 'Holder Three', true);
      await mkHolder(INST_A, 'No Photo', false);
      await mkHolder(INST_A, 'Archived No Photo', false, true); // archived: not counted
      await mkHolder(INST_B, 'B No Photo', false);
      longCred = await issue(a, h1, 'LONG');
      shortCred = await issue(a, h2, 'SHORT');
      const toRevoke = await issue(a, h3, 'CERT');
      revokedId = toRevoke.id;
      const rv = await call(a, 'POST', `/credentials/${revokedId}/revoke`, { reason: 'Issued in error' });
      expect(rv.statusCode).toBe(200);
      await issue(b, await mkHolder(INST_B, 'B Holder', true), 'LONG');
      // Failures: one open email (recent), one old email (outside 14 days), one resolved card, one open card.
      await ownerQuery(`INSERT INTO credential_job_failures (id, institution_id, credential_id, kind) VALUES (gen_random_uuid(), $1, $2, 'EMAIL')`, [INST_A, longCred.id]);
      await ownerQuery(
        `INSERT INTO credential_job_failures (id, institution_id, credential_id, kind, created_at) VALUES (gen_random_uuid(), $1, $2, 'EMAIL', now() - interval '20 days')`,
        [INST_A, shortCred.id],
      );
      await ownerQuery(`INSERT INTO credential_job_failures (id, institution_id, credential_id, kind, resolved_at) VALUES (gen_random_uuid(), $1, $2, 'CARD', now())`, [INST_A, longCred.id]);
      await ownerQuery(`INSERT INTO credential_job_failures (id, institution_id, credential_id, kind) VALUES (gen_random_uuid(), $1, $2, 'CARD')`, [INST_A, shortCred.id]);
      // Import batch with an ERROR row, and one fully imported batch.
      const batch = crypto.randomUUID();
      await ownerQuery(`INSERT INTO import_batches (id, institution_id, status, total_rows) VALUES ($1,$2,'COMPLETED',2)`, [batch, INST_A]);
      await ownerQuery(
        `INSERT INTO import_rows (id, institution_id, batch_id, row_number, status, data) VALUES (gen_random_uuid(),$1,$2,1,'ERROR','{}'), (gen_random_uuid(),$1,$2,2,'IMPORTED','{}')`,
        [INST_A, batch],
      );
      // Scans: A has today 3 (verified), 2 days ago 2 revoked + 1 failed, 10 days ago 4 suspended, 40 days ago 5 (outside), plus B noise.
      await scan(INST_A, 'VERIFIED', 0, 3);
      await scan(INST_A, 'REVOKED', 2, 2);
      await scan(INST_A, 'VERIFICATION_FAILED', 2, 1);
      await scan(INST_A, 'SUSPENDED', 10, 4);
      await scan(INST_A, 'EXPIRED', 40, 5);
      await scan(INST_B, 'VERIFIED', 0, 50);
      await ownerQuery(`INSERT INTO verification_logs (id, institution_id, result) VALUES (gen_random_uuid(), NULL, 'NOT_FOUND')`);
      await ownerQuery(`INSERT INTO verification_logs (id, institution_id, result) VALUES (gen_random_uuid(), $1, 'NOT_FOUND')`, [INST_A]);
    });

    it('counts by status with the computed EXPIRED key', async () => {
      const o = await overview(a);
      expect(o.counts.total).toBe(3);
      expect(o.counts.byStatus).toMatchObject({ ACTIVE: 2, REVOKED: 1, EXPIRED: 0, DRAFT: 0 });
      const stats = await call(a, 'GET', '/dashboard/stats');
      expect(o.counts).toEqual(stats.json());
    });

    it('attention lists only non-zero items with the right counts', async () => {
      const o = await overview(a);
      expect(o.attention.expiringSoon).toEqual({ count: 1, days: 30 }); // SHORT (10 days); LONG is a year, CERT never
      expect(o.attention.holdersWithoutPhoto).toEqual({ count: 1 }); // archived and other tenant excluded
      expect(o.attention.failedEmails).toEqual({ count: 1, days: 14, credentialId: longCred.id });
      expect(o.attention.failedCards).toEqual({ count: 1, credentialId: shortCred.id });
      expect(o.attention.importsToFix.count).toBe(1);
      expect(o.attention.signingKeyAge).toBeUndefined(); // fresh key
      expect(Object.keys(o.attention).sort()).toEqual(['expiringSoon', 'failedCards', 'failedEmails', 'holdersWithoutPhoto', 'importsToFix']);
    });

    it('flags a signing key from 11 months', async () => {
      const o = await overview(k);
      expect(o.attention.signingKeyAge.ageDays).toBeGreaterThanOrEqual(340);
      expect(o.attention.signingKeyAge.ageDays).toBeLessThan(342);
      expect(Object.keys(o.attention)).toEqual(['signingKeyAge']);
      const y = await overview(young);
      expect(y.attention.signingKeyAge).toBeUndefined(); // 300 days: below the 11 month flag
    });

    it('scans: this institution only, UTC zero-filled days, NOT_FOUND excluded, 30-day cap', async () => {
      const o = await overview(a);
      expect(o.scans.daily).toHaveLength(30);
      const total = o.scans.daily.reduce((s: number, d: { count: number }) => s + d.count, 0);
      expect(o.scans.last30Days).toBe(total);
      // 40 days ago is outside; 10 days ago is inside the 30 day window but outside 7.
      expect(o.scans.last30Days).toBe(3 + 3 + 4);
      expect(o.scans.last7Days).toBe(3 + 3);
      expect(o.scans.revokedSuspendedOrExpired).toBe(2 + 4);
      expect(o.scans.verificationFailed).toBe(1);
      const days = o.scans.daily.map((d: { day: string }) => d.day);
      expect([...days].sort()).toEqual(days);
      expect(new Set(days).size).toBe(30);
      expect(days[29]).toBe(new Date().toISOString().slice(0, 10));
    });

    it('recent: last 8 own entries in plain language, whitelisted details, no secrets', async () => {
      let o = await overview(a);
      expect(o.recent).toHaveLength(4); // three issues and one revoke so far
      const first = o.recent[0];
      expect(first.text).toBe(`Ada Admin revoked ${first.target.label}`);
      expect(first.details).toEqual({ reason: 'Issued in error', credentialNumber: first.target.label, previousStatus: 'ACTIVE', status: 'REVOKED' });
      expect(first.actorName).toBe('Ada Admin');
      for (let i = 0; i < 6; i++) expect((await call(a, 'POST', '/holders', { fullName: `Extra ${i}` })).statusCode).toBe(201);
      o = await overview(a);
      expect(o.recent).toHaveLength(8);
      expect(o.recent[0].text).toBe('Ada Admin added Extra 5');
      for (const r of o.recent) {
        expect(Object.keys(r).sort()).toEqual(['action', 'actorName', 'at', 'details', 'target', 'text']);
        for (const k of Object.keys(r.details)) expect(['reason', 'credentialNumber', 'credentialType', 'previousStatus', 'status', 'newCredentialNumber', 'fromGroupId', 'toGroupId', 'fields', 'via']).toContain(k);
      }
      const bText = JSON.stringify((await overview(b)).recent);
      expect(bText).not.toContain('Ada Admin');
    });

    it('response and logs carry no tokens, hashes, user agents, salts or ids from the scan log', async () => {
      const res = await call(a, 'GET', '/overview');
      const text = res.body;
      const tokens = (await ownerQuery(`SELECT verification_token FROM credentials WHERE institution_id = $1`, [INST_A])).rows.map((r) => r.verification_token as string);
      expect(tokens.length).toBeGreaterThan(0);
      for (const t of tokens) expect(text).not.toContain(t);
      for (const bad of ['iphash-secret', 'UA-secret', 'ip_hash', 'ipHash', 'userAgent', 'user_agent', 'salt', 'holderToken', 'verificationToken', 'signature', 'dataHash']) {
        expect(text, bad).not.toContain(bad);
      }
      const logVerificationIds = (await ownerQuery(`SELECT id FROM verification_logs WHERE institution_id = $1 LIMIT 5`, [INST_A])).rows.map((r) => r.id as string);
      for (const id of logVerificationIds) expect(text).not.toContain(id);
      expect(res.headers['cache-control']).toBe('no-store');
      expect(logs.join('')).not.toContain('iphash-secret');
    });

    it('tenant isolation: B sees only B, and nothing of A leaks', async () => {
      const ob = await overview(b);
      expect(ob.counts.total).toBe(1);
      expect(ob.scans.last30Days).toBe(50);
      expect(ob.attention.failedEmails).toBeUndefined();
      expect(ob.attention.failedCards).toBeUndefined();
      expect(ob.attention.importsToFix).toBeUndefined();
      expect(ob.attention.holdersWithoutPhoto).toEqual({ count: 1 });
      const text = JSON.stringify(ob);
      expect(text).not.toContain(longCred.id);
      expect(text).not.toContain('Holder One');
      // dismissing as B does not touch A
      expect((await call(b, 'POST', '/overview/getting-started/dismiss', {})).statusCode).toBe(200);
      expect((await overview(a)).gettingStarted.dismissed).toBe(false);
      expect((await overview(b)).gettingStarted.dismissed).toBe(true);
    });

    it('getting started flags follow the data and dismiss is idempotent with one audit entry', async () => {
      let g = (await overview(a)).gettingStarted;
      expect(g).toMatchObject({ logoUploaded: false, themeChanged: false, credentialType: true, holder: true, publishedCardDesign: false, credentialIssued: true, dismissed: false });
      await ownerQuery(`UPDATE institutions SET logo_key = 'institutions/x/logo.png', accent_color = '#aa0000' WHERE id = $1`, [INST_A]);
      await ownerQuery(
        `INSERT INTO card_designs (id, institution_id, kind, version, status, template, template_sha256, published_at)
         VALUES (gen_random_uuid(), $1, 'ID_CARD', 1, 'PUBLISHED', '{}', repeat('a',64), now())`,
        [INST_A],
      );
      g = (await overview(a)).gettingStarted;
      expect(g).toMatchObject({ logoUploaded: true, themeChanged: true, publishedCardDesign: true });
      for (let i = 0; i < 2; i++) expect((await call(a, 'POST', '/overview/getting-started/dismiss', {})).json()).toEqual({ dismissed: true });
      expect((await overview(a)).gettingStarted.dismissed).toBe(true);
      const n = await ownerQuery(`SELECT count(*)::int AS n FROM audit_logs WHERE institution_id = $1 AND action = 'overview.getting_started_dismissed'`, [INST_A]);
      expect(n.rows[0].n).toBe(1);
    });
  });

  it('is cached per institution for at most 60 s and dismiss clears the cache', async () => {
    const c = await loginAs(cached, 'e@example.test');
    const first = await overview(c, cached);
    await mkHolder(INST_E, 'Cached Holder', true);
    const second = await overview(c, cached);
    expect(second.generatedAt).toBe(first.generatedAt);
    expect(second.gettingStarted.holder).toBe(false);
    expect((await call(c, 'POST', '/overview/getting-started/dismiss', {}, cached)).statusCode).toBe(200);
    const third = await overview(c, cached);
    expect(third.gettingStarted).toMatchObject({ holder: true, dismissed: true });
    expect((await overview(e)).gettingStarted.holder).toBe(true); // uncached app sees live data
  });

  it('scan query on 100k log rows stays fast', async () => {
    await ownerQuery(
      `INSERT INTO verification_logs (id, institution_id, result, ip_hash, created_at)
       SELECT gen_random_uuid(), $1,
              (ARRAY['VERIFIED','REVOKED','SUSPENDED','EXPIRED','VERIFICATION_FAILED','VALID_WITH_WARNING'])[1 + g % 6]::verification_result,
              'h', now() - make_interval(secs => (g::double precision / 100000) * 60 * 86400)
         FROM generate_series(1, 100000) g`,
      [INST_P],
    );
    await ownerQuery(`INSERT INTO verification_logs (id, institution_id, result, created_at) SELECT gen_random_uuid(), $1, 'VERIFIED', now() - interval '1 hour' FROM generate_series(1, 20000)`, [INST_A]);
    await owner.query('ANALYZE verification_logs');
    const t0 = performance.now();
    const o = await overview(p);
    const ms = performance.now() - t0;
    console.info(`overview with 100k scan rows: ${ms.toFixed(0)} ms`);
    expect(o.scans.last30Days).toBeGreaterThan(40000);
    expect(o.scans.last30Days).toBeLessThanOrEqual(50000);
    // Bound with headroom for shared CI (measured about 70 ms); the query is a single index range scan and aggregate.
    expect(ms).toBeLessThan(500);
    const t1 = performance.now();
    await overview(p);
    expect(performance.now() - t1).toBeLessThan(500);
  }, 60_000);
});
