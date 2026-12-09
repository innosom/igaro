// Integration tests for the platform admin API (T-099, ADR 0067): stats, alerts, filtered institution list, detail and
// invite resend. Skipped when DATABASE_URL is unset. Migrations run in a scratch schema and the API connects as the
// restricted igaro_app role, so RLS and the function guards are enforced for real.
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { Writable } from 'node:stream';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import pg from 'pg';
import type { FastifyInstance } from 'fastify';
import { buildApp } from './app.js';
import { csrfTokenFor, hashPassword } from './auth.js';
import { Db } from './db.js';
import { MemoryAccountMailQueue } from './notifications.js';

const url = process.env.DATABASE_URL;
const migrationsDir = new URL('../../../packages/db/prisma/migrations/', import.meta.url);

const U_PA = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const EXISTING = '11111111-1111-4111-8111-111111111111';
const U_IA = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const PW = 'correct horse battery staple';
const MASTER = randomBytes(32);
const sha = (s: string) => createHash('sha256').update(s).digest('hex');
const json = { 'content-type': 'application/json' };
const BIG = { ipMax: 10000, accountMax: 10000, windowSeconds: 900 };
const rateLimit = { login: BIG, reset: BIG, token: { ipMax: 10000, windowSeconds: 900 } };

interface Client {
  headers: Record<string, string>;
}

describe.skipIf(!url)('platform admin API (needs Postgres)', () => {
  const schema = `t099_${randomBytes(4).toString('hex')}`;
  let owner: pg.Client;
  let db: Db;
  let app: FastifyInstance;
  let pa: Client;
  let ia: Client;
  const logs: string[] = [];
  const queue = new MemoryAccountMailQueue();
  let n = 0;
  const slug = () => `p99-${randomBytes(3).toString('hex')}-${n++}`;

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

  const login = async (email: string): Promise<Client> => {
    const res = await app.inject({ method: 'POST', url: '/api/v1/auth/login', headers: json, payload: { email, password: PW } });
    expect(res.statusCode).toBe(200);
    const cookie = String(res.headers['set-cookie']).split(';')[0]!;
    return { headers: { cookie, 'x-csrf-token': csrfTokenFor(cookie.slice(cookie.indexOf('=') + 1)), ...json } };
  };

  const call = (c: Client | null, method: 'GET' | 'POST' | 'PATCH', path: string, payload?: unknown) =>
    app.inject({
      method,
      url: `/api/v1${path}`,
      headers: c?.headers ?? json,
      ...(payload === undefined ? {} : { payload: payload as Record<string, unknown> }),
    });

  const lastInvite = () => queue.jobs[queue.jobs.length - 1] as { kind: string; to: string; token: string };
  const accept = (token: string) =>
    app.inject({ method: 'POST', url: '/api/v1/auth/invites/accept', headers: json, payload: { token, password: PW } });

  const createInst = async (name: string, s = slug()) => {
    const email = `admin-${s}@example.test`;
    const res = await call(pa, 'POST', '/institutions', { name, slug: s, adminEmail: email });
    expect(res.statusCode).toBe(201);
    return { id: res.json().institution.id as string, slug: s, email, token: lastInvite().token };
  };
  const detail = async (id: string) => {
    const r = await call(pa, 'GET', `/institutions/${id}`);
    expect(r.statusCode).toBe(200);
    return r.json();
  };
  const scan = (inst: string | null, result: string, daysAgo: number, count = 1, credentialId: string | null = null) =>
    ownerQuery(
      `INSERT INTO verification_logs (id, institution_id, credential_id, result, ip_hash, user_agent, created_at)
       SELECT gen_random_uuid(), $1, $5, $2::verification_result, 'iphash-secret', 'UA-secret',
              now() - make_interval(days => $3::int) - make_interval(secs => g)
         FROM generate_series(1, $4) g`,
      [inst, result, daysAgo, count, credentialId],
    );

  beforeAll(async () => {
    owner = new pg.Client({ connectionString: url });
    await owner.connect();
    await owner.query(`CREATE SCHEMA "${schema}"`);
    await owner.query(`SET search_path TO "${schema}"`);
    const dirs = readdirSync(migrationsDir, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name).sort();
    for (const d of dirs) await owner.query(readFileSync(new URL(`${d}/migration.sql`, migrationsDir), 'utf8'));
    await owner.query(`GRANT USAGE ON SCHEMA "${schema}" TO igaro_app`);

    const pwHash = await hashPassword(PW);
    await ownerQuery(`INSERT INTO institutions (id, name, slug, updated_at) VALUES ($1,'Existing','existing',now())`, [EXISTING]);
    for (const [id, inst, email, role] of [
      [U_PA, null, 'pa@example.test', 'PLATFORM_ADMIN'],
      [U_IA, EXISTING, 'ia@example.test', 'INSTITUTION_ADMIN'],
    ] as const) {
      await ownerQuery(
        `INSERT INTO users (id, institution_id, email, name, password_hash, role, status, updated_at)
         VALUES ($1,$2,$3,'Name',$4,$5,'ACTIVE',now())`,
        [id, inst, email, pwHash, role],
      );
    }
    db = new Db({ connectionString: url!, max: 6, poolConfig: { options: `-c search_path=${schema} -c role=igaro_app` } });
    const logStream = new Writable({
      write(chunk, _enc, cb) {
        logs.push(String(chunk));
        cb();
      },
    });
    app = await buildApp({
      config: { logLevel: 'debug', rateLimit, masterKey: MASTER },
      db,
      logStream,
      accountMail: queue,
      inviteResendRateLimit: { perTarget: 4, perActor: 1000, windowSeconds: 3600 },
    });
    pa = await login('pa@example.test');
    ia = await login('ia@example.test');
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

  describe('roles', () => {
    const routes: [('GET' | 'POST'), string][] = [
      ['GET', '/platform/stats'],
      ['GET', '/platform/alerts'],
      ['GET', `/institutions/${EXISTING}`],
      ['POST', `/institutions/${EXISTING}/admins/${U_IA}/resend-invite`],
    ];

    it('401 without a session', async () => {
      for (const [m, p] of routes) expect((await call(null, m, p, m === 'POST' ? {} : undefined)).statusCode, p).toBe(401);
    });

    it('403 for an institution admin, with nothing sent or written', async () => {
      const jobs = queue.jobs.length;
      for (const [m, p] of routes) {
        const r = await call(ia, m, p, m === 'POST' ? {} : undefined);
        expect(r.statusCode, p).toBe(403);
        expect(r.json().error.code).toBe('FORBIDDEN');
      }
      expect((await call(ia, 'GET', '/institutions?q=x&status=ACTIVE')).statusCode).toBe(403);
      expect(queue.jobs.length).toBe(jobs);
    });

    it('resend needs the CSRF header', async () => {
      const noCsrf: Client = { headers: { cookie: pa.headers.cookie!, ...json } };
      const r = await call(noCsrf, 'POST', `/institutions/${EXISTING}/admins/${U_IA}/resend-invite`, {});
      expect(r.statusCode).toBe(403);
      expect(r.json().error.code).toBe('CSRF_REQUIRED');
    });

    it('the database functions refuse a tenant session and an unscoped one', async () => {
      await expect(
        db.withTenant({ kind: 'tenant', userId: U_IA, institutionId: EXISTING }, (c) => c.query(`SELECT platform_stats()`)),
      ).rejects.toMatchObject({ code: '42501' });
      await expect(
        db.withTenant({ kind: 'tenant', userId: U_IA, institutionId: EXISTING }, (c) => c.query(`SELECT * FROM platform_alerts(5)`)),
      ).rejects.toMatchObject({ code: '42501' });
      await expect(
        db.withTenant({ kind: 'tenant', userId: U_IA, institutionId: EXISTING }, (c) =>
          c.query(`SELECT * FROM platform_institutions(NULL, NULL, NULL, NULL, 10)`),
        ),
      ).rejects.toMatchObject({ code: '42501' });
      await expect(
        db.withLookup({}, (c) => c.query(`SELECT * FROM platform_institution_admins($1)`, [EXISTING])),
      ).rejects.toMatchObject({ code: '42501' });
    });
  });

  describe('stats and alerts', () => {
    it('stats are counts that match the database and the new scans', async () => {
      const a = await createInst('Stats A');
      const b = await createInst('Stats B');
      const before = (await call(pa, 'GET', '/platform/stats')).json();
      await scan(a.id, 'VERIFIED', 1, 3);
      await scan(a.id, 'VERIFIED', 20, 2);
      await scan(b.id, 'REVOKED', 40, 4); // outside 30 days
      await scan(a.id, 'VERIFICATION_FAILED', 2, 2);
      await scan(b.id, 'KEY_COMPROMISED', 10, 1);
      await scan(b.id, 'VERIFICATION_FAILED', 45, 5); // outside 30 days
      await scan(b.id, 'REVOKED', 3, 1); // not a failure
      const after = (await call(pa, 'GET', '/platform/stats')).json();
      expect(after.verifications.last7Days - before.verifications.last7Days).toBe(3 + 2 + 1);
      expect(after.verifications.last30Days - before.verifications.last30Days).toBe(3 + 2 + 2 + 1 + 1);
      expect(after.failedVerifications.last30Days - before.failedVerifications.last30Days).toBe(3);
      expect(after.institutions.total - before.institutions.total).toBe(0);

      const sql = (await ownerQuery(`SELECT count(*)::int AS t, count(*) FILTER (WHERE status='ACTIVE')::int AS a,
                                            count(*) FILTER (WHERE status='SUSPENDED')::int AS s FROM institutions`)).rows[0];
      expect(after.institutions).toEqual({ total: sql.t, active: sql.a, suspended: sql.s });
      const cr = (await ownerQuery(`SELECT count(*)::int AS t FROM credentials`)).rows[0];
      expect(after.credentials.total).toBe(cr.t);
      expect(Object.keys(after.credentials).sort()).toEqual(
        ['active', 'draft', 'expired', 'revoked', 'superseded', 'suspended', 'total'],
      );
      // Suspending moves one institution between the two buckets.
      await call(pa, 'PATCH', `/institutions/${b.id}/status`, { status: 'SUSPENDED', reason: 'stats test' });
      const susp = (await call(pa, 'GET', '/platform/stats')).json();
      expect(susp.institutions.suspended).toBe(sql.s + 1);
      expect(susp.institutions.active).toBe(sql.a - 1);
    });

    it('alerts list only failures, newest first, with no IP, user agent, token or holder data', async () => {
      const a = await createInst('Alert Inst', slug());
      await scan(a.id, 'VERIFICATION_FAILED', 0, 1);
      await scan(a.id, 'KEY_COMPROMISED', 0, 1);
      await scan(a.id, 'VERIFIED', 0, 3);
      await scan(a.id, 'NOT_FOUND', 0, 1);
      await scan(null, 'NOT_FOUND', 0, 2);
      const res = await call(pa, 'GET', '/platform/alerts?limit=50');
      expect(res.statusCode).toBe(200);
      const body = res.json();
      const mine = body.items.filter((i: { institutionSlug: string }) => i.institutionSlug === a.slug);
      expect(mine.map((i: { result: string }) => i.result).sort()).toEqual(['KEY_COMPROMISED', 'VERIFICATION_FAILED']);
      for (const it of body.items) {
        expect(Object.keys(it).sort()).toEqual(['credentialNumber', 'institutionName', 'institutionSlug', 'result', 'time']);
        expect(['VERIFICATION_FAILED', 'KEY_COMPROMISED']).toContain(it.result);
      }
      const times = body.items.map((i: { time: string }) => Date.parse(i.time));
      expect([...times].sort((x, y) => y - x)).toEqual(times);
      const raw = res.body;
      for (const bad of ['iphash-secret', 'UA-secret', 'ip', 'userAgent', 'token', 'holder']) {
        expect(raw.toLowerCase(), bad).not.toContain(bad.toLowerCase());
      }
      expect(mine[0].institutionName).toBe('Alert Inst');
    });

    it('limit is honoured and validated', async () => {
      expect((await call(pa, 'GET', '/platform/alerts?limit=1')).json().items).toHaveLength(1);
      for (const l of ['0', '101', 'abc', '-1', '1.5']) {
        expect((await call(pa, 'GET', `/platform/alerts?limit=${l}`)).statusCode, l).toBe(400);
      }
      expect((await call(pa, 'GET', '/platform/alerts?foo=1')).statusCode).toBe(400);
      expect((await call(pa, 'GET', '/platform/alerts')).json().items.length).toBeLessThanOrEqual(10);
    });
  });

  describe('institution list', () => {
    it('filters by q (name or slug, case-insensitive, wildcards literal) and status', async () => {
      const tag = randomBytes(3).toString('hex');
      const a = await createInst(`Zeta ${tag} College`, `zeta-${tag}`);
      const b = await createInst(`Other ${tag}`, `quux-${tag}`);
      const ids = async (qs: string) =>
        ((await call(pa, 'GET', `/institutions?${qs}`)).json().items as { id: string }[]).map((i) => i.id);
      expect(await ids(`q=ZETA ${tag}`.replace(' ', '%20'))).toEqual([a.id]);
      expect(await ids(`q=QUUX-${tag.toUpperCase()}`)).toEqual([b.id]);
      expect((await ids(`q=${tag}`)).sort()).toEqual([a.id, b.id].sort());
      expect(await ids('q=%25')).toEqual([]); // "%" matches a literal percent sign only
      expect(await ids('q=_')).toEqual([]);
      expect(await ids('q=zzzz-no-such')).toEqual([]);
      await call(pa, 'PATCH', `/institutions/${b.id}/status`, { status: 'SUSPENDED', reason: 'list filter' });
      expect(await ids(`q=${tag}&status=SUSPENDED`)).toEqual([b.id]);
      expect(await ids(`q=${tag}&status=ACTIVE`)).toEqual([a.id]);
      expect((await call(pa, 'GET', '/institutions?status=BOGUS')).statusCode).toBe(400);
      expect((await call(pa, 'GET', `/institutions?q=${'x'.repeat(101)}`)).statusCode).toBe(400);
    });

    it('reports credentialCount, firstAdminInvite state and lastSuspensionReason per row', async () => {
      const tag = randomBytes(3).toString('hex');
      const a = await createInst(`Row ${tag}`, `row-${tag}`);
      const row = async () =>
        ((await call(pa, 'GET', `/institutions?q=row-${tag}`)).json().items as Record<string, unknown>[])[0]!;
      expect(await row()).toMatchObject({ id: a.id, credentialCount: 0, firstAdminInvite: 'PENDING', lastSuspensionReason: null });

      // Expire the pending invite.
      await ownerQuery(`UPDATE invites SET expires_at = now() - interval '1 hour' WHERE institution_id = $1`, [a.id]);
      expect((await row()).firstAdminInvite).toBe('EXPIRED');

      // Resend and accept.
      const adminId = (await detail(a.id)).admins[0].id as string;
      expect((await call(pa, 'POST', `/institutions/${a.id}/admins/${adminId}/resend-invite`, {})).statusCode).toBe(200);
      expect((await row()).firstAdminInvite).toBe('PENDING');
      expect((await accept(lastInvite().token)).statusCode).toBe(204);
      expect((await row()).firstAdminInvite).toBe('ACCEPTED');

      // Credentials: issue two and revoke nothing; count follows.
      const admin = await login(a.email);
      await ownerQuery(
        `INSERT INTO credential_types (id, institution_id, code, name, kind, attribute_schema, validity_days, updated_at)
         VALUES (gen_random_uuid(), $1, 'CERT', 'Certificate', 'CERTIFICATE', '[]'::jsonb, NULL, now())`,
        [a.id],
      );
      const holder = randomUUID();
      await ownerQuery(
        `INSERT INTO credential_holders (id, institution_id, full_name, photo_key, photo_sha256, updated_at)
         VALUES ($1,$2,'H One',$3,$4,now())`,
        [holder, a.id, `institutions/${a.id}/holders/${holder}/photo/x.png`, 'a'.repeat(64)],
      );
      for (let i = 0; i < 2; i++) {
        const r = await call(admin, 'POST', '/credentials', { holderId: holder, credentialTypeCode: 'CERT', attributes: {} });
        expect(r.statusCode, r.body).toBe(201);
      }
      expect((await row()).credentialCount).toBe(2);

      // Two suspensions: the newest reason wins, and it survives reactivation.
      await call(pa, 'PATCH', `/institutions/${a.id}/status`, { status: 'SUSPENDED', reason: 'first reason' });
      await call(pa, 'PATCH', `/institutions/${a.id}/status`, { status: 'ACTIVE' });
      await call(pa, 'PATCH', `/institutions/${a.id}/status`, { status: 'SUSPENDED', reason: 'second reason' });
      expect((await row()).lastSuspensionReason).toBe('second reason');
      await call(pa, 'PATCH', `/institutions/${a.id}/status`, { status: 'ACTIVE' });
      expect((await row()).lastSuspensionReason).toBe('second reason');
    });

    it('does not leak another tenant through counts: each row counts only its own credentials', async () => {
      const items = (await call(pa, 'GET', '/institutions?limit=200')).json().items as { id: string; credentialCount: number }[];
      for (const it of items) {
        const sql = (await ownerQuery(`SELECT count(*)::int AS n FROM credentials WHERE institution_id = $1 AND status <> 'DRAFT'`, [it.id])).rows[0];
        expect(it.credentialCount, it.id).toBe(sql.n);
      }
    });
  });

  describe('institution detail', () => {
    it('returns admins, keys, counts, dates and the last suspension reason, and nothing secret', async () => {
      const a = await createInst('Detail Inst');
      await call(pa, 'PATCH', `/institutions/${a.id}/status`, { status: 'SUSPENDED', reason: 'detail reason' });
      await call(pa, 'PATCH', `/institutions/${a.id}/status`, { status: 'ACTIVE' });
      const res = await call(pa, 'GET', `/institutions/${a.id}`);
      expect(res.statusCode).toBe(200);
      const d = res.json();
      expect(d).toMatchObject({
        id: a.id,
        name: 'Detail Inst',
        slug: a.slug,
        status: 'ACTIVE',
        lastSuspensionReason: 'detail reason',
        counts: { credentials: 0, holders: 0, credentialTypes: 0, admins: 1 },
      });
      expect(Date.parse(d.createdAt)).not.toBeNaN();
      expect(Date.parse(d.suspendedAt)).not.toBeNaN();
      expect(Date.parse(d.reactivatedAt)).not.toBeNaN();
      expect(d.admins).toHaveLength(1);
      expect(d.admins[0]).toMatchObject({ email: a.email, inviteState: 'PENDING', acceptedAt: null });
      expect(Date.parse(d.admins[0].invitedAt)).not.toBeNaN();
      expect(d.keys).toHaveLength(1);
      expect(d.keys[0]).toMatchObject({ status: 'ACTIVE' });
      expect(Object.keys(d.keys[0]).sort()).toEqual(['createdAt', 'kid', 'status']);

      const k = (await ownerQuery(`SELECT encrypted_private_key, public_key FROM institution_keys WHERE institution_id = $1`, [a.id])).rows[0];
      const th = (await ownerQuery(`SELECT token_hash FROM invites WHERE institution_id = $1`, [a.id])).rows[0].token_hash as string;
      for (const secret of [k.encrypted_private_key, k.public_key, th, a.token]) expect(res.body).not.toContain(secret);
      expect(res.body).not.toMatch(/passwordHash|password_hash|tokenHash|token_hash|ipHash|ip_hash/);
    });

    it('never-suspended institution has null reason and dates', async () => {
      const a = await createInst('Quiet Inst');
      const d = await detail(a.id);
      expect(d).toMatchObject({ lastSuspensionReason: null, suspendedAt: null, reactivatedAt: null });
    });

    it('404 for unknown and malformed ids', async () => {
      for (const id of ['99999999-9999-4999-8999-999999999999', 'not-a-uuid']) {
        const r = await call(pa, 'GET', `/institutions/${id}`);
        expect(r.statusCode, id).toBe(404);
        expect(r.json().error.code).toBe('NOT_FOUND');
      }
    });

    it('shows an accepted first admin and seeded users as ACCEPTED', async () => {
      const d = await detail(EXISTING);
      expect(d.admins).toHaveLength(1);
      expect(d.admins[0]).toMatchObject({ id: U_IA, email: 'ia@example.test', inviteState: 'ACCEPTED' });
    });
  });

  describe('resend invite', () => {
    it('cancels the old link, issues a hashed new one, queues mail and audits', async () => {
      const a = await createInst('Resend Inst');
      const oldToken = a.token;
      const adminId = (await detail(a.id)).admins[0].id as string;
      const jobs = queue.jobs.length;

      const res = await call(pa, 'POST', `/institutions/${a.id}/admins/${adminId}/resend-invite`, {});
      expect(res.statusCode).toBe(200);
      const out = res.json();
      expect(out.inviteQueued).toBe(true);
      expect(out.admin).toMatchObject({ email: a.email, inviteState: 'PENDING' });
      expect(queue.jobs.length).toBe(jobs + 1);
      const job = lastInvite();
      expect(job).toMatchObject({ kind: 'INVITE', to: a.email });
      expect(job.token).not.toBe(oldToken);
      // The response never carries the token or its hash.
      expect(res.body).not.toContain(job.token);
      expect(res.body).not.toContain(sha(job.token));

      // Only hashes are stored; the old row is cancelled, the new one is live.
      const rows = (await ownerQuery(`SELECT token_hash, expires_at > now() AS live FROM invites WHERE institution_id = $1 ORDER BY created_at, id`, [a.id])).rows;
      expect(rows).toHaveLength(2);
      expect(rows.map((r) => r.token_hash)).toEqual(expect.arrayContaining([sha(oldToken), sha(job.token)]));
      expect(rows.some((r) => r.token_hash === oldToken || r.token_hash === job.token)).toBe(false);
      expect(rows.filter((r) => r.live)).toHaveLength(1);

      // Old token no longer works; the new one does, exactly once.
      const bad = await accept(oldToken);
      expect(bad.statusCode).toBe(400);
      expect(bad.json().error.code).toBe('INVALID_TOKEN');
      expect((await accept(job.token)).statusCode).toBe(204);
      expect((await accept(job.token)).statusCode).toBe(400);

      // Audit entry on the institution's chain; no email or token inside.
      const audit = (await ownerQuery(`SELECT actor_id, target_type, target_id, metadata FROM audit_logs WHERE institution_id = $1 AND action = 'institution.admin_invite_resent'`, [a.id])).rows;
      expect(audit).toHaveLength(1);
      expect(audit[0].actor_id).toBe(U_PA);
      expect(audit[0].target_type).toBe('invite');
      expect(audit[0].target_id).toBe(out.admin.id);
      expect(JSON.stringify(audit[0])).not.toContain(a.email);
    });

    it('works for an EXPIRED invite', async () => {
      const a = await createInst('Expired Inst');
      await ownerQuery(`UPDATE invites SET expires_at = now() - interval '2 days' WHERE institution_id = $1`, [a.id]);
      const d = await detail(a.id);
      expect(d.admins[0].inviteState).toBe('EXPIRED');
      const res = await call(pa, 'POST', `/institutions/${a.id}/admins/${d.admins[0].id}/resend-invite`, {});
      expect(res.statusCode).toBe(200);
      expect((await detail(a.id)).admins[0].inviteState).toBe('PENDING');
      expect((await accept(a.token)).statusCode).toBe(400);
      expect((await accept(lastInvite().token)).statusCode).toBe(204);
    });

    it('409 once the invite was accepted, and nothing is sent', async () => {
      const a = await createInst('Accepted Inst');
      expect((await accept(a.token)).statusCode).toBe(204);
      const d = await detail(a.id);
      expect(d.admins[0].inviteState).toBe('ACCEPTED');
      const jobs = queue.jobs.length;
      const res = await call(pa, 'POST', `/institutions/${a.id}/admins/${d.admins[0].id}/resend-invite`, {});
      expect(res.statusCode).toBe(409);
      expect(res.json().error.code).toBe('INVITE_ALREADY_ACCEPTED');
      expect(queue.jobs.length).toBe(jobs);
    });

    it('404 for unknown ids and for an admin of another institution', async () => {
      const a = await createInst('Iso A');
      const b = await createInst('Iso B');
      const adminOfB = (await detail(b.id)).admins[0].id as string;
      const jobs = queue.jobs.length;
      for (const [inst, admin] of [
        [a.id, adminOfB],
        [a.id, '99999999-9999-4999-8999-999999999999'],
        ['99999999-9999-4999-8999-999999999999', adminOfB],
        ['nope', adminOfB],
        [a.id, 'nope'],
      ] as const) {
        const r = await call(pa, 'POST', `/institutions/${inst}/admins/${admin}/resend-invite`, {});
        expect(r.statusCode, `${inst} ${admin}`).toBe(404);
      }
      expect(queue.jobs.length).toBe(jobs);
      // B's invite is untouched.
      expect((await detail(b.id)).admins[0].inviteState).toBe('PENDING');
      expect((await accept(b.token)).statusCode).toBe(204);
    });

    it('is rate limited per admin', async () => {
      const a = await createInst('Limited Inst');
      const adminId = (await detail(a.id)).admins[0].id as string;
      let last = 0;
      let id = adminId;
      for (let i = 0; i < 6; i++) {
        const r = await call(pa, 'POST', `/institutions/${a.id}/admins/${id}/resend-invite`, {});
        last = r.statusCode;
        if (last === 429) {
          expect(r.headers['retry-after']).toBeDefined();
          break;
        }
        id = r.json().admin.id; // the id of a pending admin follows the newest invite
      }
      expect(last).toBe(429);
    });
  });

  describe('no secrets in logs', () => {
    it('log lines carry no token, hash, email, IP hash or key material from the platform routes', async () => {
      const a = await createInst('Log Inst');
      await scan(a.id, 'VERIFICATION_FAILED', 0, 1);
      const adminId = (await detail(a.id)).admins[0].id as string;
      const oldToken = a.token;
      await call(pa, 'POST', `/institutions/${a.id}/admins/${adminId}/resend-invite`, {});
      const fresh = lastInvite().token;
      await call(pa, 'GET', '/platform/stats');
      await call(pa, 'GET', '/platform/alerts');
      await call(pa, 'GET', `/institutions?q=${a.slug}`);
      const wrapped = (await ownerQuery(`SELECT encrypted_private_key FROM institution_keys WHERE institution_id = $1`, [a.id])).rows[0].encrypted_private_key as string;
      const all = logs.join('\n');
      for (const secret of [oldToken, fresh, sha(oldToken), sha(fresh), a.email, 'iphash-secret', 'UA-secret', wrapped, MASTER.toString('base64'), MASTER.toString('hex'), PW]) {
        expect(all).not.toContain(secret);
      }
    });
  });
});
