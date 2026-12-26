// T-138 (ADR 0080 D6, ADR 0088): route inventory for the exit freeze. The routes come from the running Fastify app (onRoute hook),
// never from a hand-written list. Every registered non-GET route needs ONE decision:
//   (a) proven here to answer 409 INSTITUTION_LEFT with nothing written for an institution that has left,
//   (b) listed in ALLOWED_AFTER_EXIT (left-guard.ts), or
//   (c) on the short exemption lists below, each with a reason (sign-in/account, Platform Admin, internal).
// A new route without a decision fails, and so does a list entry that matches no route.
// Needs Postgres (DATABASE_URL), like the other API integration tests.
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import pg from 'pg';
import type { FastifyInstance } from 'fastify';
import { generateSigningKey } from '@igaro/core';
import { API_PREFIX, buildApp } from './app.js';
import { csrfTokenFor, hashPassword } from './auth.js';
import { Db } from './db.js';
import { ALLOWED_AFTER_EXIT } from './left-guard.js';
import {
  MemoryCardRenderQueue,
  MemoryErasureCleanupQueue,
  MemoryHolderBulkQueue,
  MemoryHolderDeliveryQueue,
  MemoryImportBatchQueue,
  MemoryInstitutionExportQueue,
} from './notifications.js';
import { MemoryObjectStorage } from './storage.js';

const url = process.env.DATABASE_URL;
const migrationsDir = new URL('../../../packages/db/prisma/migrations/', import.meta.url);

interface Decision {
  method: string;
  url: string;
  reason: string;
}

/** (c) Not institution-admin routes: they are not frozen by the exit and say why. Platform routes are also checked below. */
const EXEMPT_ACCOUNT: Decision[] = [
  { method: 'POST', url: '/auth/login', reason: 'Sign in: no session yet, and an admin of a left institution may still read' },
  { method: 'POST', url: '/auth/invites/accept', reason: 'Account action by an invited user, no institution data' },
  { method: 'POST', url: '/auth/password-reset', reason: 'Account action by the user, no institution data' },
  { method: 'POST', url: '/auth/logout', reason: "The user's own session action" },
  { method: 'POST', url: '/auth/terms/accept', reason: "The user's own account action (accept the Terms), ADR 0080 D6" },
];
const EXEMPT_PLATFORM: Decision[] = [
  { method: 'POST', url: '/institutions', reason: 'Platform Admin only; creates another institution' },
  { method: 'PATCH', url: '/institutions/:id', reason: 'Platform Admin only; unchanged by the exit freeze (ADR 0080 D6)' },
  { method: 'PATCH', url: '/institutions/:id/status', reason: 'Platform Admin only; unchanged by the exit freeze' },
  { method: 'POST', url: '/institutions/:id/admins/:userId/resend-invite', reason: 'Platform Admin only; an invite mail, no credential data' },
  { method: 'POST', url: '/institutions/:id/export', reason: 'Platform Admin only; the full export is a read that is a POST for CSRF (ADR 0075 D2)' },
  { method: 'POST', url: '/institutions/:id/export/:exportId/download', reason: 'Platform Admin only; a read that is a POST for CSRF' },
  { method: 'POST', url: '/users/:id/sessions/revoke', reason: 'Platform Admin only; ends sessions, changes no institution data' },
];
const EXEMPT_INTERNAL_READS: Decision[] = [
  { method: 'POST', url: '/internal/export/start', reason: 'Internal, token-authenticated; reads for the export (it must still work after exit, ADR 0075)' },
  { method: 'POST', url: '/internal/export/page', reason: 'Internal, token-authenticated; reads for the export' },
];
/**
 * Internal import and bulk routes. They write, so they are not exempt: the job tests below call every one of them for a left
 * institution and show that the only thing written is the record that the row, item or job ended.
 */
const INTERNAL_JOBS: Decision[] = [
  { method: 'POST', url: '/internal/import/batches/:id/start', reason: 'Only marks the batch as being processed' },
  { method: 'POST', url: '/internal/import/batches/:id/rows/:row', reason: 'Refuses with INSTITUTION_LEFT; only the row is recorded as ERROR' },
  { method: 'POST', url: '/internal/import/batches/:id/finish', reason: 'Only records that the batch ended (and its audit entry)' },
  { method: 'POST', url: '/internal/holders/bulk/jobs/:id/start', reason: 'Only marks the job as running' },
  { method: 'POST', url: '/internal/holders/bulk/jobs/:id/items/:holderId', reason: 'Refuses with INSTITUTION_LEFT; only the item is recorded as FAILED' },
  { method: 'POST', url: '/internal/holders/bulk/jobs/:id/items/:holderId/fail', reason: 'Only records that the item ended' },
  { method: 'POST', url: '/internal/holders/bulk/jobs/:id/finish', reason: 'Only records that the job ended (and its audit entry)' },
];

const key = (d: { method: string; url: string }) => `${d.method} ${d.url}`;
const stripPrefix = (u: string) => (u.startsWith(API_PREFIX) ? u.slice(API_PREFIX.length) : u);

describe('left-guard route inventory: decision lists', () => {
  it('every entry has a reason and no route is decided twice', () => {
    const all = [...ALLOWED_AFTER_EXIT, ...EXEMPT_ACCOUNT, ...EXEMPT_PLATFORM, ...EXEMPT_INTERNAL_READS, ...INTERNAL_JOBS];
    for (const d of all) expect(d.reason.length, key(d)).toBeGreaterThan(10);
    const keys = all.map(key);
    expect(keys.filter((k, i) => keys.indexOf(k) !== i)).toEqual([]);
  });
});

describe.skipIf(!url)('left-guard route inventory (needs Postgres)', () => {
  const schema = `t138_${randomBytes(4).toString('hex')}`;
  const master = randomBytes(32);
  const TOKEN = 'a-test-only-internal-token-0123456789abcdef';
  const PW = 'correct horse battery staple';
  const json = { 'content-type': 'application/json' };
  const BIG = { ipMax: 100000, accountMax: 100000, windowSeconds: 900 };
  const rateLimit = { login: BIG, reset: BIG, token: { ipMax: 100000, windowSeconds: 900 }, verify: { ipMax: 100000, tokenMax: 100000, windowSeconds: 900 } };
  const INST_L = '55555555-5555-4555-8555-555555555555'; // has left
  const U_L = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
  const MISSING = '99999999-9999-4999-8999-999999999999';
  const PHOTO = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47]), randomBytes(64)]);
  const PHOTO_SHA = createHash('sha256').update(PHOTO).digest('hex');
  const storage = new MemoryObjectStorage();

  let owner: pg.Client;
  let db: Db;
  let app: FastifyInstance;
  let admin: { cookie: string; 'x-csrf-token': string };
  let holderId: string;
  const routes = new Map<string, { method: string; url: string }>();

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

  /** One hash per table that has an institution_id column, over every row of the left institution (and the institution row itself). */
  const fingerprint = async (skip: RegExp = /^$/): Promise<Record<string, string>> => {
    const t = await ownerQuery(
      `SELECT c.table_name FROM information_schema.columns c
         JOIN information_schema.tables t ON t.table_schema = c.table_schema AND t.table_name = c.table_name AND t.table_type = 'BASE TABLE'
        WHERE c.table_schema = $1 AND c.column_name = 'institution_id' ORDER BY c.table_name`,
      [schema],
    );
    const out: Record<string, string> = {};
    for (const { table_name: name } of t.rows as { table_name: string }[]) {
      if (/session|rate_limit/.test(name) || skip.test(name)) continue;
      const r = await ownerQuery(
        `SELECT md5(coalesce(string_agg(x::text, '|' ORDER BY x::text), '')) AS h, count(*)::int AS n FROM "${name}" x WHERE institution_id = $1`,
        [INST_L],
      );
      const row = r.rows[0] as { h: string; n: number };
      out[name] = `${row.n}:${row.h}`;
    }
    const inst = await ownerQuery(`SELECT md5(x::text) AS h FROM institutions x WHERE id = $1`, [INST_L]);
    out.institutions = (inst.rows[0] as { h: string }).h;
    return out;
  };
  const auditActions = async () =>
    ((await ownerQuery(`SELECT action FROM audit_logs WHERE institution_id = $1 ORDER BY seq`, [INST_L])).rows as { action: string }[]).map((r) => r.action);

  const concreteUrl = (u: string) => u.replace(/:([A-Za-z]+)/g, (_m, n: string) => (n === 'kid' ? 'kid_none' : MISSING));
  const asAdmin = (method: string, path: string) =>
    app.inject({ method: method as 'POST', url: `${API_PREFIX}${concreteUrl(path)}`, headers: { ...admin, ...json }, payload: '{}' });
  const internal = (path: string, payload: object) =>
    app.inject({ method: 'POST', url: `${API_PREFIX}${path}`, headers: { ...json, authorization: `Bearer ${TOKEN}` }, payload: JSON.stringify(payload) });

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

    await ownerQuery(`INSERT INTO institutions (id, name, slug, updated_at) VALUES ($1,'Inst L','inst-l',now())`, [INST_L]);
    const k = generateSigningKey(master);
    await ownerQuery(
      `INSERT INTO institution_keys (id, institution_id, kid, algorithm, public_key, encrypted_private_key, status)
       VALUES (gen_random_uuid(), $1, $2, 'Ed25519', $3, $4, 'ACTIVE')`,
      [INST_L, k.kid, k.publicKey, k.encryptedPrivateKey],
    );
    await ownerQuery(
      `INSERT INTO credential_types (id, institution_id, code, name, kind, attribute_schema, validity_days, updated_at)
       VALUES (gen_random_uuid(), $1, 'STUDENT_ID', 'Student ID', 'ID_CARD', $2::jsonb, 365, now())`,
      [INST_L, JSON.stringify([{ key: 'program', label: 'Programme', type: 'string', required: true }])],
    );
    await ownerQuery(
      `INSERT INTO users (id, institution_id, email, name, password_hash, role, status, updated_at) VALUES ($1,$2,'l@example.test','Name',$3,'INSTITUTION_ADMIN','ACTIVE',now())`,
      [U_L, INST_L, await hashPassword(PW)],
    );
    holderId = randomUUID();
    const photoKey = `institutions/${INST_L}/holders/${holderId}/photo/${PHOTO_SHA}.png`;
    await storage.put(photoKey, PHOTO, 'image/png');
    await ownerQuery(
      `INSERT INTO credential_holders (id, institution_id, full_name, external_id, email, photo_key, photo_sha256, updated_at)
       VALUES ($1,$2,'Lena Left','EXT-L-1','lena@example.test',$3,$4,now())`,
      [holderId, INST_L, photoKey, PHOTO_SHA],
    );

    db = new Db({ connectionString: url!, max: 10, poolConfig: { options: `-c search_path=${schema} -c role=igaro_app` } });
    app = await buildApp({
      // Every optional route and queue is switched on so that every route the product can register is in the inventory.
      config: { logLevel: 'silent', rateLimit, masterKey: master, internalApiToken: TOKEN },
      db,
      storage,
      cardRender: new MemoryCardRenderQueue(),
      holderDelivery: new MemoryHolderDeliveryQueue(),
      importBatch: new MemoryImportBatchQueue(),
      holderBulk: new MemoryHolderBulkQueue(),
      erasureCleanup: new MemoryErasureCleanupQueue(),
      institutionExport: new MemoryInstitutionExportQueue(),
      onRoute: (r) => {
        const methods = Array.isArray(r.method) ? r.method : [r.method];
        for (const m of methods) {
          if (m === 'GET' || m === 'HEAD' || m === 'OPTIONS') continue;
          const d = { method: m, url: stripPrefix(r.url) };
          routes.set(key(d), d);
        }
      },
    });
    await app.ready();

    // Sign in and issue one credential while the institution is still on iGARO.
    const login = await app.inject({ method: 'POST', url: `${API_PREFIX}/auth/login`, headers: json, payload: { email: 'l@example.test', password: PW } });
    expect(login.statusCode).toBe(200);
    const cookie = String(login.headers['set-cookie']).split(';')[0]!;
    admin = { cookie, 'x-csrf-token': csrfTokenFor(cookie.slice(cookie.indexOf('=') + 1)) };
    const issued = await app.inject({
      method: 'POST',
      url: `${API_PREFIX}/credentials`,
      headers: { ...admin, ...json },
      payload: { holderId, credentialTypeCode: 'STUDENT_ID', attributes: { program: 'Astrophysics' } },
    });
    expect(issued.statusCode).toBe(201);

    // Jobs queued BEFORE the exit (for the internal route tests).
    await ownerQuery(
      `INSERT INTO import_batches (id, institution_id, created_by, filename, status, total_rows) VALUES ($1,$2,$3,'people.csv','PROCESSING',1)`,
      [IMPORT_BATCH, INST_L, U_L],
    );
    await ownerQuery(`INSERT INTO import_rows (id, institution_id, batch_id, row_number, status, data) VALUES (gen_random_uuid(),$1,$2,1,'PENDING',$3::jsonb)`, [
      INST_L,
      IMPORT_BATCH,
      JSON.stringify({ externalId: 'EXT-NEW-1', fullName: 'Nia New', email: null, credentialType: 'STUDENT_ID', attributes: { program: 'Physics' } }),
    ]);
    for (const [id, kind] of [[JOB_ISSUE, 'ISSUE'], [JOB_LINKS, 'NEW_LINKS'], [JOB_FAIL, 'ISSUE']] as const) {
      await ownerQuery(`INSERT INTO bulk_jobs (id, institution_id, kind, status, params, total, created_by) VALUES ($1,$2,$3,'PENDING',$4::jsonb,1,$5)`, [
        id,
        INST_L,
        kind,
        JSON.stringify(kind === 'ISSUE' ? { credentialTypeCode: 'STUDENT_ID', attributes: { program: 'Physics' } } : {}),
        U_L,
      ]);
      await ownerQuery(`INSERT INTO bulk_job_items (job_id, institution_id, holder_id, position) VALUES ($1,$2,$3,1)`, [id, INST_L, holderId]);
    }

    // The exit: the FINAL continuity row, inserted as the only role that may (same as continuity-api.test.ts).
    await owner.query('BEGIN');
    try {
      await owner.query(`SELECT set_config('app.institution_id',$1,true)`, [INST_L]);
      await owner.query(`SET LOCAL ROLE igaro_continuity`);
      await owner.query(
        `INSERT INTO continuity_snapshots (id, institution_id, reason, final, as_of, snapshot_sha256, signer_kid, credential_count, storage_prefix)
         VALUES (gen_random_uuid(), $1, 'INSTITUTION_EXIT', true, '2026-12-01T10:20:30Z', $2, 'platform-k1', 1, $3)`,
        [INST_L, 'e'.repeat(64), `continuity/${INST_L}/${randomUUID()}/${'e'.repeat(64)}/`],
      );
      await owner.query('COMMIT');
    } catch (e) {
      await owner.query('ROLLBACK');
      throw e;
    }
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

  const IMPORT_BATCH = randomUUID();
  const JOB_ISSUE = randomUUID();
  const JOB_LINKS = randomUUID();
  const JOB_FAIL = randomUUID();

  const decided = () => new Set([...ALLOWED_AFTER_EXIT, ...EXEMPT_ACCOUNT, ...EXEMPT_PLATFORM, ...EXEMPT_INTERNAL_READS, ...INTERNAL_JOBS].map(key));
  const toFreeze = () => [...routes.values()].filter((r) => !decided().has(key(r))).sort((x, y) => key(x).localeCompare(key(y)));

  it('finds the routes from the running app (sanity)', () => {
    // If the hook were not wired, every check below would pass on an empty list.
    expect(routes.size).toBeGreaterThan(40);
    expect(routes.has('POST /credentials')).toBe(true);
    expect(routes.has('POST /internal/import/batches/:id/rows/:row')).toBe(true);
    expect(routes.has('POST /internal/holders/bulk/jobs/:id/items/:holderId')).toBe(true);
    expect([...routes.values()].some((r) => r.method === 'GET')).toBe(false);
  });

  it('every allow-list or exemption entry still matches a registered route (no stale entries)', () => {
    const stale = [...ALLOWED_AFTER_EXIT, ...EXEMPT_ACCOUNT, ...EXEMPT_PLATFORM, ...EXEMPT_INTERNAL_READS, ...INTERNAL_JOBS].map(key).filter((k) => !routes.has(k));
    expect(stale).toEqual([]);
  });

  it('every other mutating route answers 409 INSTITUTION_LEFT for a left institution and writes nothing', async () => {
    const list = toFreeze();
    expect(list.length).toBeGreaterThan(30);
    const failures: string[] = [];
    const before = await fingerprint();
    const auditBefore = await auditActions();
    for (const r of list) {
      const res = await asAdmin(r.method, r.url);
      let code: string | undefined;
      try {
        code = (res.json() as { error?: { code?: string } }).error?.code;
      } catch {
        code = undefined;
      }
      // A route with no decision lands here: it must be frozen (central check in requireRole), or be added to a list with a reason.
      if (res.statusCode !== 409 || code !== 'INSTITUTION_LEFT') failures.push(`${key(r)} answered ${res.statusCode} ${code ?? ''}: freeze it or add a decision with a reason`);
    }
    expect(failures).toEqual([]);
    expect(await fingerprint()).toEqual(before);
    expect(await auditActions()).toEqual(auditBefore);
  });

  it('Platform Admin routes are not institution-admin routes: an institution admin gets 403 and nothing is written', async () => {
    const before = await fingerprint();
    for (const r of EXEMPT_PLATFORM.filter((p) => !p.url.includes('/internal/'))) {
      const res = await asAdmin(r.method, r.url);
      expect(res.statusCode, key(r)).toBe(403);
    }
    expect(await fingerprint()).toEqual(before);
  });

  describe('internal import and bulk routes: a job queued before the exit does not write after it', () => {
    const hit = new Set<string>();
    const mark = (pattern: string) => hit.add(`POST ${pattern}`);
    // Only these may change: the job's own records, plus the audit entry that says it ended.
    const JOB_TABLES = /^(import_batches|import_rows|bulk_jobs|bulk_job_items|audit_logs)$/;

    it('import: the row is refused and recorded as an error, the batch end is recorded, no holder or credential is written', async () => {
      const before = await fingerprint(JOB_TABLES);
      const auditBefore = await auditActions();

      const start = await internal(`/internal/import/batches/${IMPORT_BATCH}/start`, { institutionId: INST_L });
      mark('/internal/import/batches/:id/start');
      expect(start.statusCode).toBe(200);

      const row = await internal(`/internal/import/batches/${IMPORT_BATCH}/rows/1`, { institutionId: INST_L });
      mark('/internal/import/batches/:id/rows/:row');
      expect(row.statusCode).toBe(200);
      expect(row.json()).toEqual({ outcome: 'ERROR', code: 'INSTITUTION_LEFT' });

      const finish = await internal(`/internal/import/batches/${IMPORT_BATCH}/finish`, { institutionId: INST_L, outcome: 'complete' });
      mark('/internal/import/batches/:id/finish');
      expect(finish.statusCode).toBe(200);
      expect(finish.json()).toMatchObject({ status: 'COMPLETED', imported: 0 });

      expect(await fingerprint(JOB_TABLES)).toEqual(before);
      expect((await ownerQuery(`SELECT status, error FROM import_rows WHERE batch_id = $1`, [IMPORT_BATCH])).rows).toEqual([{ status: 'ERROR', error: 'INSTITUTION_LEFT' }]);
      expect((await auditActions()).slice(auditBefore.length)).toEqual(['import.completed']);
    });

    it('bulk: items are recorded FAILED with INSTITUTION_LEFT (issue and new links), no credential, holder or link is written', async () => {
      const before = await fingerprint(JOB_TABLES);
      const auditBefore = await auditActions();
      const base = '/internal/holders/bulk/jobs';
      const body = { institutionId: INST_L };

      for (const job of [JOB_ISSUE, JOB_LINKS]) {
        expect((await internal(`${base}/${job}/start`, body)).statusCode).toBe(200);
        const item = await internal(`${base}/${job}/items/${holderId}`, body);
        expect(item.statusCode).toBe(200);
        expect(item.json()).toMatchObject({ status: 'FAILED', reasonCode: 'INSTITUTION_LEFT', credentialId: null, linksSent: 0 });
        // A repeated call is a replay of the stored result.
        const again = await internal(`${base}/${job}/items/${holderId}`, body);
        expect(again.json()).toMatchObject({ status: 'FAILED', reasonCode: 'INSTITUTION_LEFT', replayed: true });
        const finish = await internal(`${base}/${job}/finish`, body);
        expect(finish.statusCode).toBe(200);
        expect(finish.json()).toMatchObject({ status: 'COMPLETED' });
      }
      mark('/internal/holders/bulk/jobs/:id/start');
      mark('/internal/holders/bulk/jobs/:id/items/:holderId');
      mark('/internal/holders/bulk/jobs/:id/finish');

      // The worker giving up on an item only records that it ended.
      expect((await internal(`${base}/${JOB_FAIL}/start`, body)).statusCode).toBe(200);
      const fail = await internal(`${base}/${JOB_FAIL}/items/${holderId}/fail`, body);
      mark('/internal/holders/bulk/jobs/:id/items/:holderId/fail');
      expect(fail.statusCode).toBe(200);
      expect(fail.json()).toMatchObject({ status: 'FAILED' });
      expect((await internal(`${base}/${JOB_FAIL}/finish`, { ...body, failed: true })).statusCode).toBe(200);

      expect(await fingerprint(JOB_TABLES)).toEqual(before);
      expect((await auditActions()).slice(auditBefore.length)).toEqual(['holders.bulk_completed', 'holders.bulk_completed', 'holders.bulk_completed']);
    });

    it('every internal job route on the decision list was exercised above', () => {
      expect([...hit].sort()).toEqual(INTERNAL_JOBS.map(key).sort());
    });
  });
});
