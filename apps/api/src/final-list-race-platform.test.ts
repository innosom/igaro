// T-140 (ADR 0088 decision 2): lock order between the writers that take `institutions ... FOR UPDATE` and the FINAL status list.
// The worker's FINAL insert holds the per-institution exit lock EXCLUSIVE, and the foreign-key check of continuity_snapshots ->
// institutions then needs FOR KEY SHARE on the institution row. FOR UPDATE conflicts with that. So a writer must take the SHARED exit
// lock FIRST and only then the row lock; the other order is a deadlock (Postgres 40P01, a 500 or a failed list).
//
// Same arrangement as final-list-race.test.ts (INSERT case), real Postgres, real API calls (Fastify inject) and the real worker job:
// an uncommitted row with the job's own id makes the FINAL INSERT wait on the unique index while it holds the exclusive lock. Then the
// write starts and parks on the shared exit lock. While it is parked it must NOT hold the institution row lock (checked with
// FOR KEY SHARE NOWAIT from another connection: refused with 55P03 under the old order). The unique-index wait is released, the insert
// goes on to its FK check and must finish; so must the write. Skipped when DATABASE_URL is unset.
//   Writers: PATCH /institutions/:id/status, PATCH /institutions/:id (Platform Admin), POST /institution/keys/rotate,
//   POST /institution/keys/:kid/compromise (Institution Admin).
import { randomBytes, randomUUID } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import pg from 'pg';
import pino from 'pino';
import type { FastifyInstance } from 'fastify';
import { generateSigningKey } from '@igaro/core';
import { CalendarTimestamper, headSignerFromEnvelope, runContinuitySnapshot, type ContinuitySnapshotDeps } from '@igaro/worker';
import { buildApp } from './app.js';
import { csrfTokenFor, hashPassword } from './auth.js';
import { Db, type TenantSession } from './db.js';
import { AppError } from './errors.js';
import { SigningKeyService } from './signing-keys.js';
import { exitLockKey } from './institution-guard.js';
import { MemoryErasureCleanupQueue } from './notifications.js';
import { MemoryObjectStorage } from './storage.js';

const url = process.env.DATABASE_URL;
const migrationsDir = new URL('../../../packages/db/prisma/migrations/', import.meta.url);

const PW = 'correct horse battery staple';
const json = { 'content-type': 'application/json' };
const BIG = { ipMax: 1000000, accountMax: 1000000, windowSeconds: 900 };
const CAL = 'https://cal.test';

const varbytes = (b: Buffer) => Buffer.concat([Buffer.from([b.length]), b]);
const receipt = Buffer.concat([
  Buffer.from([0xf0]),
  varbytes(Buffer.from('nonce')),
  Buffer.from([0x08, 0x00]),
  Buffer.from('83dfe30d2ef90c8e', 'hex'),
  varbytes(varbytes(Buffer.from(CAL))),
]);

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until<T>(what: string, fn: () => Promise<T | false | undefined | null>, ms = 15000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for: ${what}`);
    await sleep(25);
  }
}

type Body = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
interface Client { headers: Record<string, string> }
interface World { id: string; slug: string; kid: string; session: TenantSession }

describe.skipIf(!url)('final list vs institution row lock order (needs Postgres)', () => {
  const master = randomBytes(32);
  const wrap = randomBytes(32);
  const head = generateSigningKey(wrap);
  const logger = pino({ level: 'debug' }, { write: () => undefined });
  const schema = `t140_${randomBytes(3).toString('hex')}`;
  let owner: pg.Client;
  let mon: pg.Client;
  let blocker: pg.Client;
  let db: Db;
  let pool: pg.Pool;
  let app: FastifyInstance;
  let storage: MemoryObjectStorage;
  let platform: Client;
  let keys: SigningKeyService;
  let pwHash = '';

  const ownerQuery = async (sql: string, params: unknown[] = []) => {
    await owner.query('BEGIN');
    try {
      await owner.query(`SELECT set_config('app.is_platform_admin','true',true)`);
      const r = await owner.query(sql, params);
      await owner.query('COMMIT');
      return r;
    } catch (e) {
      await owner.query('ROLLBACK');
      throw e;
    }
  };
  const call = (c: Client, method: 'POST' | 'PATCH', path: string, body: unknown) =>
    app.inject({ method, url: `/api/v1${path}`, headers: { ...c.headers, ...json }, payload: body as Record<string, unknown> });
  const loginAs = async (email: string): Promise<Client> => {
    const res = await app.inject({ method: 'POST', url: '/api/v1/auth/login', headers: json, payload: { email, password: PW } });
    expect(res.statusCode).toBe(200);
    const cookie = String(res.headers['set-cookie']).split(';')[0]!;
    return { headers: { cookie, 'x-csrf-token': csrfTokenFor(cookie.slice(cookie.indexOf('=') + 1)) } };
  };
  const side = async () => {
    const c = new pg.Client({ connectionString: url });
    await c.connect();
    await c.query(`SET search_path TO "${schema}"`);
    return c;
  };

  beforeAll(async () => {
    pwHash = await hashPassword(PW);
    owner = new pg.Client({ connectionString: url });
    await owner.connect();
    await owner.query(`CREATE SCHEMA "${schema}"`);
    await owner.query(`SET search_path TO "${schema}"`);
    const dirs = readdirSync(migrationsDir, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name).sort();
    for (const d of dirs) await owner.query(readFileSync(new URL(`${d}/migration.sql`, migrationsDir), 'utf8'));
    await owner.query(`GRANT USAGE ON SCHEMA "${schema}" TO igaro_app`);
    mon = await side();
    blocker = await side();
    storage = new MemoryObjectStorage();
    db = new Db({ connectionString: url!, max: 12, poolConfig: { options: `-c search_path=${schema} -c role=igaro_app` } });
    pool = new pg.Pool({ connectionString: url, options: `-c search_path=${schema}`, max: 6 });
    app = await buildApp({
      config: {
        logLevel: 'silent',
        masterKey: master,
        rateLimit: { login: BIG, reset: BIG, token: { ipMax: 1000000, windowSeconds: 900 }, verify: { ipMax: 1000000, tokenMax: 1000000, windowSeconds: 900 } },
      },
      db,
      storage,
      erasureCleanup: new MemoryErasureCleanupQueue(),
    });
    await app.ready();
    await ownerQuery(
      `INSERT INTO users (id, institution_id, email, name, password_hash, role, status, updated_at) VALUES ($1,NULL,$2,'Platform',$3,'PLATFORM_ADMIN','ACTIVE',now())`,
      [randomUUID(), 'pa@platform.example.test', pwHash],
    );
    platform = await loginAs('pa@platform.example.test');
    keys = new SigningKeyService(db, master, { rateLimit: { max: 100000, windowSeconds: 3600 } });
  }, 120000);

  afterAll(async () => {
    await app?.close();
    await db?.close();
    await pool?.end().catch(() => undefined);
    await blocker?.query('ROLLBACK').catch(() => undefined);
    await blocker?.end().catch(() => undefined);
    await mon?.end().catch(() => undefined);
    if (owner) {
      await owner.query('ROLLBACK').catch(() => undefined);
      await owner.query('RESET search_path');
      await owner.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
      await owner.end();
    }
  });

  async function world(slug: string): Promise<World> {
    const id = randomUUID();
    await ownerQuery(`INSERT INTO institutions (id, name, slug, updated_at) VALUES ($1,$2,$3,now())`, [id, `College ${slug}`, slug]);
    const k = generateSigningKey(master);
    await ownerQuery(
      `INSERT INTO institution_keys (id, institution_id, kid, algorithm, public_key, encrypted_private_key, status)
       VALUES (gen_random_uuid(), $1, $2, 'Ed25519', $3, $4, 'ACTIVE')`,
      [id, k.kid, k.publicKey, k.encryptedPrivateKey],
    );
    const userId = randomUUID();
    await ownerQuery(
      `INSERT INTO users (id, institution_id, email, name, password_hash, role, status, updated_at) VALUES ($1,$2,$3,'Name',$4,'INSTITUTION_ADMIN','ACTIVE',now())`,
      [userId, id, `${slug}@admin.example.test`, pwHash],
    );
    return { id, slug, kid: k.kid, session: { kind: 'tenant', userId, institutionId: id } };
  }

  const timestamper = () =>
    new CalendarTimestamper({
      calendars: [CAL],
      fetch: async (_u, init) => {
        const post = init?.method === 'POST';
        const body = post ? receipt : Buffer.alloc(0);
        const status = post ? 200 : 404;
        return { status, ok: status < 300, arrayBuffer: async () => body.buffer.slice(body.byteOffset, body.byteOffset + body.length) as ArrayBuffer };
      },
    });
  const deps = (): ContinuitySnapshotDeps => ({
    pool,
    signer: headSignerFromEnvelope(head.encryptedPrivateKey, wrap.toString('base64'), head.kid),
    timestamper: timestamper(),
    storage: {
      get: async (key, max) => {
        const o = storage.objects.get(key);
        if (!o) return null;
        if (o.body.length > max) throw new Error('too large');
        return Buffer.from(o.body);
      },
      put: (key, body, ct) => storage.put(key, body, ct),
      delete: (key) => storage.delete(key),
      list: (prefix) => Promise.resolve([...storage.objects.keys()].filter((k) => k.startsWith(prefix)).sort()),
    },
    logger: logger as unknown as ContinuitySnapshotDeps['logger'],
    assumeRole: 'igaro_continuity',
  });
  const locksOn = async (text: string) =>
    (
      await mon.query<{ mode: string; granted: boolean }>(
        `SELECT mode, granted FROM pg_locks
          WHERE locktype = 'advisory' AND ((classid::bigint << 32) | objid::bigint) = hashtextextended($1, 0)`,
        [text],
      )
    ).rows;
  /** True when nobody holds a conflicting row lock: FOR KEY SHARE (what the FK check takes) is granted at once. */
  const rowFreeForFk = async (inst: string): Promise<boolean> => {
    await mon.query('BEGIN');
    try {
      await mon.query(`SELECT 1 FROM institutions WHERE id = $1 FOR KEY SHARE NOWAIT`, [inst]);
      return true;
    } catch (e) {
      if ((e as { code?: string }).code === '55P03') return false;
      throw e;
    } finally {
      await mon.query('ROLLBACK');
    }
  };

  interface Outcome { statusCode: number; body: string; code?: string | undefined }
  interface Case {
    name: string;
    /** 200 for a change the exit does not refuse (Platform Admin), 409 INSTITUTION_LEFT for tenant key writes. */
    expected: number;
    run(w: World): Promise<Outcome>;
  }
  const viaHttp = async (p: Promise<{ statusCode: number; body: string; json(): unknown }>): Promise<Outcome> => {
    const r = await p;
    const b = r.json() as Body;
    return { statusCode: r.statusCode, body: r.body, code: b.code ?? b.error?.code };
  };
  // Tenant key writes go through the service, not HTTP: over HTTP the central exit check (requireRole, own transaction) already
  // waits for the exclusive lock before the handler runs, so the in-handler lock could not be reached while the insert holds it.
  const viaService = async (run: () => Promise<unknown>): Promise<Outcome> => {
    try {
      await run();
      return { statusCode: 200, body: 'ok' };
    } catch (e) {
      if (e instanceof AppError) return { statusCode: e.statusCode, body: e.message, code: e.code };
      throw e; // anything else (for example a 40P01 deadlock) fails the test
    }
  };
  const CASES: Case[] = [
    { name: 'setStatus (PATCH /institutions/:id/status)', expected: 200, run: (w) => viaHttp(call(platform, 'PATCH', `/institutions/${w.id}/status`, { status: 'SUSPENDED', reason: 'race' })) },
    { name: 'rename (PATCH /institutions/:id)', expected: 200, run: (w) => viaHttp(call(platform, 'PATCH', `/institutions/${w.id}`, { name: `Renamed ${w.slug}` })) },
    { name: 'key rotate', expected: 409, run: (w) => viaService(() => keys.rotate(w.session, PW)) },
    { name: 'key compromise', expected: 409, run: (w) => viaService(() => keys.markCompromised(w.session, w.kid, 'race', PW)) },
  ];

  for (const c of CASES) {
    it(`${c.name}: parks on the shared exit lock without the row lock; FINAL insert finishes (no 40P01, no 500); write finishes`, async () => {
      const w = await world(`t140-${c.name.split(' ')[0]!.replace(/[^a-z]/gi, '').toLowerCase()}-${randomBytes(2).toString('hex')}`);
      const exitKey = exitLockKey(w.id);
      const job = { institutionId: w.id, reason: 'INSTITUTION_EXIT', snapshotId: randomUUID() };
      // An uncommitted row with the job's own id: the FINAL INSERT, which runs under the exclusive exit lock, waits on the unique index.
      await blocker.query('BEGIN');
      await blocker.query(`SELECT set_config('app.is_platform_admin','true',true)`);
      await blocker.query(
        `INSERT INTO continuity_snapshots (id, institution_id, reason, final, as_of, snapshot_sha256, signer_kid, credential_count, storage_prefix)
         VALUES ($1, $2, 'DRILL', false, now(), $3, 'k', 0, $4)`,
        [job.snapshotId, w.id, 'c'.repeat(64), `continuity/${w.id}/${randomUUID()}/${'c'.repeat(64)}/`],
      );
      let insertError: unknown;
      const p = runContinuitySnapshot(deps(), job).catch((e: unknown) => { insertError = e; throw e; });
      p.catch(() => undefined);
      await until('insert holds the exclusive exit lock', async () => (await locksOn(exitKey)).some((l) => l.granted && l.mode === 'ExclusiveLock'));
      await sleep(150); // let the insert reach the unique-index wait

      let done = false;
      const write = c.run(w);
      void write.then(() => { done = true; });
      await until('write waiting for the shared exit lock', async () => (await locksOn(exitKey)).some((l) => !l.granted && l.mode === 'ShareLock'));
      await sleep(100);
      expect(done).toBe(false); // really waiting
      // The crux: parked on the exit lock, the write must not already hold FOR UPDATE on the institution row.
      expect(await rowFreeForFk(w.id), 'write holds the institution row lock while waiting for the exit lock (lock order)').toBe(true);

      await blocker.query('ROLLBACK'); // the insert goes on to its FK check
      const settled = await Promise.race([
        Promise.allSettled([p, write]),
        sleep(30000).then(() => { throw new Error('deadlock or hang: nothing finished in 30 s'); }),
      ]);
      const [ins, res] = settled;
      expect(ins.status, `FINAL insert failed: ${String((insertError as Error | undefined)?.message ?? '')}`).toBe('fulfilled');
      expect((ins as PromiseFulfilledResult<{ outcome: string }>).value.outcome).toBe('created');
      expect(res.status).toBe('fulfilled');
      const r = (res as PromiseFulfilledResult<Awaited<typeof write>>).value;
      expect(r.statusCode, r.body).toBe(c.expected);
      expect(r.body).not.toContain('40P01');
      if (c.expected === 409) expect(r.code).toBe('INSTITUTION_LEFT');
      const finals = await ownerQuery(`SELECT 1 FROM continuity_snapshots WHERE institution_id = $1 AND final`, [w.id]);
      expect(finals.rowCount).toBe(1);
    }, 90000);
  }
});
