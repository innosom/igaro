// T-139 part 1 (ADR 0088): race tests for the FINAL status list, on real Postgres, with real API writes (Fastify inject against the
// real app) and the real worker job `runContinuitySnapshot`. No mocked lock: every wait below is a real Postgres lock wait that the
// test observes in pg_locks. Lives in apps/api because the worker package cannot reach the API app (same arrangement as
// continuity-e2e.test.ts). Skipped when DATABASE_URL is unset.
//
// How the races are made without mocking anything:
//   HOLD     the OpenTimestamps calendar (the slowest step of a round) waits on a gate while the test calls the API.
//   PAST     the audit-chain advisory lock (taken by every writer AFTER its shared exit lock) is held by the test, so an API write
//            sits past its exit-lock check holding the shared lock; then the FINAL insert asks for the exclusive lock.
//   INSERT   an uncommitted row with the same id makes the FINAL INSERT wait on the unique index while it holds the exclusive lock.
//
// Invariant for every case: a change is either IN the final list, or refused 409 INSTITUTION_LEFT with nothing written. Never
// accepted and missing. The list is compared with GET /verify/:token and /i/:slug/keys.json after every case.
//   Criteria: ADR 0088 decisions 2-4; white paper s15 (status checks, revocation, key compromise); ADR 0075 D8; ADR 0080 D6.
import { randomBytes, randomUUID } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import pg from 'pg';
import pino from 'pino';
import type { FastifyInstance } from 'fastify';
import { generateSigningKey, parseStatusSnapshotBytes, snapshotSha256 } from '@igaro/core';
import { Writable } from 'node:stream';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  CalendarTimestamper,
  ContinuitySnapshotRefusedError,
  enqueueSnapshots,
  headSignerFromEnvelope,
  runContinuitySnapshot,
  type ContinuitySnapshotDeps,
} from '@igaro/worker';
import { buildApp } from './app.js';
import { csrfTokenFor, hashPassword } from './auth.js';
import { Db } from './db.js';
import { exitLockKey } from './institution-guard.js';
import { MemoryErasureCleanupQueue } from './notifications.js';
import { MemoryObjectStorage } from './storage.js';

const url = process.env.DATABASE_URL;
type CliMain = (argv: readonly string[], io: { stdout: (s: string) => void; stderr: (s: string) => void; fetch?: typeof fetch }) => Promise<number>;
const cliPath = fileURLToPath(new URL('../../../tools/verify-cli/src/cli.ts', import.meta.url));
let cliMainFn: CliMain | undefined;
const cliMain: CliMain = async (argv, io) => {
  cliMainFn ??= ((await import(/* @vite-ignore */ cliPath)) as { main: CliMain }).main;
  return cliMainFn(argv, io);
};
const migrationsDir = new URL('../../../packages/db/prisma/migrations/', import.meta.url);
const waitModulePath = fileURLToPath(new URL('../../worker/src/continuity-snapshot-wait.ts', import.meta.url));

const PW = 'correct horse battery staple';
const json = { 'content-type': 'application/json' };
const BIG = { ipMax: 1000000, accountMax: 1000000, windowSeconds: 900 };
const CAL = 'https://cal.test';
const PHOTO_SHA = 'ab'.repeat(32);

// A faked OpenTimestamps calendar (same wire shapes as the worker's own tests).
const varbytes = (b: Buffer) => Buffer.concat([Buffer.from([b.length]), b]);
const receipt = Buffer.concat([
  Buffer.from([0xf0]),
  varbytes(Buffer.from('nonce')),
  Buffer.from([0x08, 0x00]),
  Buffer.from('83dfe30d2ef90c8e', 'hex'),
  varbytes(varbytes(Buffer.from(CAL))),
]);

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
function deferred<T = void>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => { resolve = r; });
  return { promise, resolve };
}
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
interface World {
  id: string;
  slug: string;
  admin: Client;
  kid: string;
  holders: string[];
  c: Record<'revoke' | 'suspend' | 'reinstate' | 'erase' | 'reissue', { id: string; number: string; token: string; holderToken: string; holderId: string }>;
  spareHolders: string[];
}
type Snap = ReturnType<typeof parseStatusSnapshotBytes>;

describe.skipIf(!url)('final list races (needs Postgres)', () => {
  const master = randomBytes(32);
  const wrap = randomBytes(32);
  const head = generateSigningKey(wrap);
  const logs: string[] = [];
  const appLogs: string[] = []; // the API's own log lines (T-141 log scan)
  const logger = pino({ level: 'debug' }, { write: (s: string) => void logs.push(s) });
  let pwHash = '';

  /** One scratch schema with every migration, the real app, a worker pool and the monitor connections. */
  async function makeEnv(label: string) {
    const schema = `t139_${label}_${randomBytes(3).toString('hex')}`;
    const owner = new pg.Client({ connectionString: url });
    await owner.connect();
    await owner.query(`CREATE SCHEMA "${schema}"`);
    await owner.query(`SET search_path TO "${schema}"`);
    const dirs = readdirSync(migrationsDir, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name).sort();
    for (const d of dirs) await owner.query(readFileSync(new URL(`${d}/migration.sql`, migrationsDir), 'utf8'));
    await owner.query(`GRANT USAGE ON SCHEMA "${schema}" TO igaro_app`);
    const side = async () => {
      const c = new pg.Client({ connectionString: url });
      await c.connect();
      await c.query(`SET search_path TO "${schema}"`);
      return c;
    };
    const mon = await side(); // watches pg_locks
    const blocker = await side(); // holds the locks the tests need

    const storage = new MemoryObjectStorage();
    const db = new Db({ connectionString: url!, max: 12, poolConfig: { options: `-c search_path=${schema} -c role=igaro_app` } });
    const pool = new pg.Pool({ connectionString: url, options: `-c search_path=${schema}`, max: 6 });
    const app: FastifyInstance = await buildApp({
      config: {
        logLevel: 'debug',
        masterKey: master,
        rateLimit: { login: BIG, reset: BIG, token: { ipMax: 1000000, windowSeconds: 900 }, verify: { ipMax: 1000000, tokenMax: 1000000, windowSeconds: 900 } },
      },
      db,
      storage,
      logStream: new Writable({ write(chunk, _e, cb) { appLogs.push(String(chunk)); cb(); } }),
      erasureCleanup: new MemoryErasureCleanupQueue(),
      erasureLimits: { perAdmin: { max: 100000, windowSeconds: 3600 }, perInstitution: { max: 100000, windowSeconds: 86400 } },
    });
    await app.ready();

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
    const call = (c: Client, method: 'GET' | 'POST', path: string, body?: unknown) =>
      app.inject({
        method,
        url: `/api/v1${path}`,
        headers: { ...c.headers, ...(body === undefined ? {} : json) },
        ...(body === undefined ? {} : { payload: body as Record<string, unknown> }),
      });
    const loginAs = async (email: string): Promise<Client> => {
      const res = await app.inject({ method: 'POST', url: '/api/v1/auth/login', headers: json, payload: { email, password: PW } });
      expect(res.statusCode).toBe(200);
      const cookie = String(res.headers['set-cookie']).split(';')[0]!;
      return { headers: { cookie, 'x-csrf-token': csrfTokenFor(cookie.slice(cookie.indexOf('=') + 1)) } };
    };
    const mkHolder = async (inst: string, name: string, ext: string) => {
      const id = randomUUID();
      await ownerQuery(
        `INSERT INTO credential_holders (id, institution_id, full_name, external_id, email, photo_key, photo_sha256, updated_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,now())`,
        [id, inst, name, ext, `${ext.toLowerCase()}@holders.example.test`, `institutions/${inst}/holders/${id}/photo/${PHOTO_SHA}.png`, PHOTO_SHA],
      );
      return id;
    };
    const issueBody = (holderId: string) => ({ holderId, credentialTypeCode: 'STUDENT_ID', attributes: { program: 'Physics' } });
    const issue = async (admin: Client, holderId: string) => {
      const res = await call(admin, 'POST', '/credentials', issueBody(holderId));
      expect(res.statusCode, res.body).toBe(201);
      const b = res.json() as Body;
      return { id: b.id as string, number: b.credentialNumber as string, token: b.verificationToken as string, holderToken: b.holderToken as string, holderId };
    };

    /** A fresh institution with its own admin, key, type, 5 credentials (one per action) and spare holders. */
    async function world(slug: string, spare = 4): Promise<World> {
      const id = randomUUID();
      await ownerQuery(`INSERT INTO institutions (id, name, slug, updated_at) VALUES ($1,$2,$3,now())`, [id, `College ${slug}`, slug]);
      const k = generateSigningKey(master);
      await ownerQuery(
        `INSERT INTO institution_keys (id, institution_id, kid, algorithm, public_key, encrypted_private_key, status)
         VALUES (gen_random_uuid(), $1, $2, 'Ed25519', $3, $4, 'ACTIVE')`,
        [id, k.kid, k.publicKey, k.encryptedPrivateKey],
      );
      await ownerQuery(
        `INSERT INTO credential_types (id, institution_id, code, name, kind, attribute_schema, validity_days, updated_at)
         VALUES (gen_random_uuid(), $1, 'STUDENT_ID', 'Student ID', 'ID_CARD', $2::jsonb, 365, now())`,
        [id, JSON.stringify([{ key: 'program', label: 'Programme', type: 'string', required: true }])],
      );
      const email = `${slug}@admin.example.test`;
      await ownerQuery(
        `INSERT INTO users (id, institution_id, email, name, password_hash, role, status, updated_at) VALUES ($1,$2,$3,'Name',$4,'INSTITUTION_ADMIN','ACTIVE',now())`,
        [randomUUID(), id, email, pwHash],
      );
      const admin = await loginAs(email);
      const names = ['revoke', 'suspend', 'reinstate', 'erase', 'reissue'] as const;
      const c = {} as World['c'];
      const holders: string[] = [];
      for (const n of names) {
        const h = await mkHolder(id, `Holder ${n} ${slug}`, `EXT-${n}-${slug}`);
        holders.push(h);
        c[n] = await issue(admin, h);
      }
      const spareHolders: string[] = [];
      for (let i = 0; i < spare; i += 1) spareHolders.push(await mkHolder(id, `Spare ${i} ${slug}`, `EXT-spare${i}-${slug}`));
      // reinstate target starts suspended
      const s = await call(admin, 'POST', `/credentials/${c.reinstate.id}/suspend`, { reason: 'setup' });
      expect(s.statusCode, s.body).toBe(200);
      return { id, slug, admin, kid: k.kid, holders, c, spareHolders };
    }

    const gated = (hook: (n: number) => Promise<void>) => {
      let n = 0;
      return new CalendarTimestamper({
        calendars: [CAL],
        fetch: async (_u, init) => {
          const post = init?.method === 'POST';
          if (post) await hook((n += 1));
          const body = post ? receipt : Buffer.alloc(0);
          const status = post ? 200 : 404;
          return { status, ok: status < 300, arrayBuffer: async () => body.buffer.slice(body.byteOffset, body.byteOffset + body.length) as ArrayBuffer };
        },
      });
    };
    const deps = (timestamper: ContinuitySnapshotDeps['timestamper']): ContinuitySnapshotDeps => ({
      pool,
      signer: headSignerFromEnvelope(head.encryptedPrivateKey, wrap.toString('base64'), head.kid),
      timestamper,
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
    const finalJob = (inst: string) => ({ institutionId: inst, reason: 'INSTITUTION_EXIT', snapshotId: randomUUID() });

    const locksOn = async (text: string) =>
      (
        await mon.query<{ mode: string; granted: boolean; pid: number }>(
          `SELECT mode, granted, pid FROM pg_locks
            WHERE locktype = 'advisory' AND ((classid::bigint << 32) | objid::bigint) = hashtextextended($1, 0)`,
          [text],
        )
      ).rows;

    const finalRows = async (inst: string) =>
      (await ownerQuery(`SELECT id, snapshot_sha256, credential_count, storage_prefix FROM continuity_snapshots WHERE institution_id = $1 AND final`, [inst]))
        .rows as { id: string; snapshot_sha256: string; credential_count: number; storage_prefix: string }[];
    const filesOf = (inst: string) => [...storage.objects.keys()].filter((k) => k.startsWith(`continuity/${inst}/`));
    const readFinal = async (inst: string): Promise<Snap> => {
      const rows = await finalRows(inst);
      expect(rows).toHaveLength(1);
      const key = [...storage.objects.keys()].find((k) => k.startsWith(rows[0]!.storage_prefix) && /\.json$/.test(k) && !/\.sig\.json$/.test(k));
      return parseStatusSnapshotBytes(storage.objects.get(key as string)!.body);
    };
    /** Hash of everything an institution-admin write could change (not the register of lists). */
    const dbFingerprint = async (inst: string) => {
      const out: string[] = [];
      for (const t of ['credentials', 'credential_events', 'institution_keys', 'audit_logs', 'credential_holders']) {
        const r = await ownerQuery(`SELECT md5(coalesce(string_agg(x::text, '|' ORDER BY x::text), '')) AS h FROM "${t}" x WHERE institution_id = $1`, [inst]);
        out.push(`${t}:${(r.rows[0] as { h: string }).h}`);
      }
      return out.join(',');
    };

    /** `afterExit` of every credential.erased audit entry of one credential number. */
    const afterExitFlags = async (inst: string, credentialNumber: string): Promise<unknown[]> =>
      (await ownerQuery(
        `SELECT metadata -> 'afterExit' AS f FROM audit_logs WHERE institution_id = $1 AND action = 'credential.erased' AND metadata ->> 'credentialNumber' = $2`,
        [inst, credentialNumber],
      )).rows.map((x: { f: unknown }) => x.f);

    /** The list against the live answers: every non-draft credential, same status, same erased flag, same keys. */
    const expectListMatchesLive = async (inst: string, slug: string, list: Snap, allow: { erasedAfterExit?: string[] } = {}) => {
      const rows = (await ownerQuery(
        `SELECT credential_number, verification_token, issuer_kid FROM credentials WHERE institution_id = $1 AND status <> 'DRAFT'`,
        [inst],
      )).rows as { credential_number: string; verification_token: string; issuer_kid: string }[];
      expect(list.credentials.map((x) => x.credentialNumber).sort()).toEqual(rows.map((r) => r.credential_number).sort());
      expect(list.credentialCount).toBe(rows.length);
      const keysJson = (await app.inject({ method: 'GET', url: `/i/${slug}/keys.json` })).json() as { keys: { kid: string; status: string }[] };
      const liveKeys = new Map(keysJson.keys.map((k) => [k.kid, k.status]));
      expect(new Map(list.keys.map((k) => [k.kid, k.status]))).toEqual(liveKeys);
      for (const r of rows) {
        const entry = list.credentials.find((x) => x.credentialNumber === r.credential_number)!;
        const v = (await app.inject({ method: 'GET', url: `/api/v1/verify/${r.verification_token}` })).json() as Body;
        if (allow.erasedAfterExit?.includes(r.credential_number)) {
          // ADR 0080 D6: erasure is allowed after the exit; the list keeps the earlier status and cannot say "erased".
          expect(v.erasedAt, 'erased after the exit').not.toBeNull();
          expect(entry.erased).toBe(false);
          // T-141 (ADR 0089 D3/D4): the API says plainly that the erasure came after the list; the record agrees.
          expect(v.result).toBe('REVOKED');
          expect(v.institutionLeft?.erasedAfterFreeze, 'erasedAfterFreeze').toBe(true);
          expect(await afterExitFlags(inst, r.credential_number)).toEqual([true]);
          continue;
        }
        if (entry.erased) {
          // Erased before the list: the list shows it, and nothing claims the list is older than the erasure.
          expect(v.institutionLeft?.erasedAfterFreeze, `${r.credential_number} erasedAfterFreeze`).toBe(false);
          expect(await afterExitFlags(inst, r.credential_number)).toEqual([false]);
        }
        if (v.result === 'VERIFICATION_FAILED') {
          // compromised signing key: the status comes from the key in the list
          expect(liveKeys.get(r.issuer_kid), r.credential_number).toBe('COMPROMISED');
          continue;
        }
        expect(entry.status, `${r.credential_number} list vs /verify`).toBe(v.status === 'EXPIRED' ? entry.status : v.status);
        expect(entry.erased, `${r.credential_number} erased`).toBe(v.erasedAt !== null);
        expect(entry.supersededBy !== null, `${r.credential_number} superseded link`).toBe(v.supersededBy !== null);
      }
    };

    const close = async () => {
      await app.close();
      await db.close();
      await pool.end().catch(() => undefined);
      await blocker.query('ROLLBACK').catch(() => undefined);
      await blocker.end().catch(() => undefined);
      await mon.end().catch(() => undefined);
      await owner.query('ROLLBACK').catch(() => undefined);
      await owner.query('RESET search_path');
      await owner.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
      await owner.end();
    };

    return { schema, owner, blocker, mon, app, storage, pool, ownerQuery, call, issue, issueBody, world, gated, deps, finalJob, locksOn, finalRows, filesOf, readFinal, dbFingerprint, expectListMatchesLive, close };
  }
  type Env = Awaited<ReturnType<typeof makeEnv>>;

  // The eight changes. `run` makes the real API call; `check` proves the change is in the list.
  interface Action {
    name: string;
    ok: number;
    run(e: Env, w: World): Promise<{ statusCode: number; body: string; json(): unknown }>;
    check(w: World, list: Snap, res: Body): void;
  }
  const status = (list: Snap, n: string) => list.credentials.find((x) => x.credentialNumber === n);
  const ACTIONS: Action[] = [
    {
      name: 'revoke', ok: 200,
      run: (e, w) => e.call(w.admin, 'POST', `/credentials/${w.c.revoke.id}/revoke`, { reason: 'race' }),
      check: (w, l) => expect(status(l, w.c.revoke.number)).toMatchObject({ status: 'REVOKED' }),
    },
    {
      name: 'suspend', ok: 200,
      run: (e, w) => e.call(w.admin, 'POST', `/credentials/${w.c.suspend.id}/suspend`, { reason: 'race' }),
      check: (w, l) => expect(status(l, w.c.suspend.number)).toMatchObject({ status: 'SUSPENDED' }),
    },
    {
      name: 'reinstate', ok: 200,
      run: (e, w) => e.call(w.admin, 'POST', `/credentials/${w.c.reinstate.id}/reinstate`, {}),
      check: (w, l) => expect(status(l, w.c.reinstate.number)).toMatchObject({ status: 'ACTIVE' }),
    },
    {
      name: 'reissue', ok: 201,
      run: (e, w) => e.call(w.admin, 'POST', `/credentials/${w.c.reissue.id}/reissue`, { reason: 'race', attributes: { program: 'Chemistry' } }),
      check: (w, l, res) => {
        const n = (res.credential as Body).credentialNumber as string;
        expect(status(l, n)).toMatchObject({ status: 'ACTIVE' });
        expect(status(l, w.c.reissue.number)).toMatchObject({ status: 'SUPERSEDED', supersededBy: n });
      },
    },
    {
      name: 'issue', ok: 201,
      run: (e, w) => e.call(w.admin, 'POST', '/credentials', e.issueBody(w.spareHolders[0]!)),
      check: (_w, l, res) => expect(status(l, res.credentialNumber as string)).toMatchObject({ status: 'ACTIVE' }),
    },
    {
      name: 'key rotate', ok: 201,
      run: (e, w) => e.call(w.admin, 'POST', '/institution/keys/rotate', { password: PW }),
      check: (w, l, res) => {
        const m = new Map(l.keys.map((k) => [k.kid, k.status]));
        expect(m.get((res.active as Body).kid as string)).toBe('ACTIVE');
        expect(m.get(w.kid)).toBe('RETIRED');
      },
    },
    {
      name: 'key compromise', ok: 200,
      run: (e, w) => e.call(w.admin, 'POST', `/institution/keys/${w.kid}/compromise`, { reason: 'race', password: PW }),
      check: (w, l) => expect(l.keys.find((k) => k.kid === w.kid)?.status).toBe('COMPROMISED'),
    },
    {
      name: 'holder erasure', ok: 200,
      run: (e, w) => e.call(w.admin, 'POST', `/holders/${w.c.erase.holderId}/erase`, { password: PW, confirmName: `Holder erase ${w.slug}`, reasonCode: 'HOLDER_REQUEST' }),
      check: (w, l) => expect(status(l, w.c.erase.number)).toMatchObject({ status: 'REVOKED', erased: true }),
    },
  ];

  beforeAll(async () => {
    pwHash = await hashPassword(PW);
  });

  // ------------------------------------------------------------------------------------------------------------------------
  describe('HOLD: the change is made through the API while the list is being made (timestamper held)', () => {
    let e: Env;
    beforeAll(async () => { e = await makeEnv('hold'); }, 120000);
    afterAll(async () => { await e?.close(); });

    for (const a of ACTIONS) {
      it(`${a.name}: ends in the list, second round succeeds, exactly one set of files remains, list equals /verify`, async () => {
        const w = await e.world(`hold-${a.name.replace(/\s/g, '')}`);
        const gate = deferred();
        const reached = deferred();
        let calls = 0;
        const ts = e.gated(async (n) => {
          calls = n;
          if (n === 1) {
            reached.resolve();
            await gate.promise;
          }
        });
        const p = runContinuitySnapshot(e.deps(ts), e.finalJob(w.id));
        await reached.promise;
        const res = await a.run(e, w);
        expect(res.statusCode, `${a.name}: ${res.body}`).toBe(a.ok); // no list exists yet, so the write is accepted
        gate.resolve();
        const r = await p;
        expect(r.outcome).toBe('created');
        expect(calls).toBe(2); // the first round was dropped and redone: that is what the re-check does
        const list = await e.readFinal(w.id);
        a.check(w, list, res.json() as Body);
        await e.expectListMatchesLive(w.id, w.slug, list);
        // one set of files only (snapshot, signature, proof), not one per round
        expect(e.filesOf(w.id)).toHaveLength(3);
        expect((await e.finalRows(w.id))[0]!.storage_prefix).toBe(e.filesOf(w.id)[0]!.replace(/[^/]+$/, ''));
      }, 60000);
    }
  });

  // ------------------------------------------------------------------------------------------------------------------------
  describe('PAST: a write already past its exit-lock check when the FINAL insert asks for the lock', () => {
    let e: Env;
    beforeAll(async () => { e = await makeEnv('past'); }, 120000);
    afterAll(async () => { await e?.close(); });

    for (const a of ACTIONS) {
      it(`${a.name}: the insert waits for the write, then starts a new round and the list has the change`, async () => {
        const w = await e.world(`past-${a.name.replace(/\s/g, '')}`);
        const exitKey = exitLockKey(w.id);
        const auditKey = `igaro.audit:${w.id}`;
        // The test holds the audit-chain lock: a writer takes it AFTER its shared exit lock, so it parks right there.
        await e.blocker.query('BEGIN');
        await e.blocker.query(`SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`, [auditKey]);

        const gate = deferred();
        const reached = deferred();
        let calls = 0;
        const ts = e.gated(async (n) => {
          calls = n;
          if (n === 1) {
            reached.resolve();
            await gate.promise;
          }
        });
        let settled = false;
        const p = runContinuitySnapshot(e.deps(ts), e.finalJob(w.id)).finally(() => { settled = true; });
        await reached.promise;

        const write = a.run(e, w);
        // The write is parked on the audit lock AND already holds the shared exit lock (it is past its check).
        await until('write parked on the audit lock', async () => (await e.locksOn(auditKey)).some((l) => !l.granted));
        const shared = await e.locksOn(exitKey);
        expect(shared.filter((l) => l.granted && l.mode === 'ShareLock')).toHaveLength(1);

        gate.resolve(); // round 1 now goes to insert and asks for the exclusive lock
        await until('insert waiting for the exclusive exit lock', async () => (await e.locksOn(exitKey)).some((l) => !l.granted && l.mode === 'ExclusiveLock'));
        expect(settled).toBe(false);
        expect(await e.finalRows(w.id)).toHaveLength(0); // nothing inserted while the write is in flight

        await e.blocker.query('COMMIT'); // release the audit lock: the write finishes and commits
        const res = await write;
        expect(res.statusCode, `${a.name}: ${res.body}`).toBe(a.ok);
        const r = await p;
        expect(r.outcome).toBe('created');
        expect(calls).toBe(2);
        const list = await e.readFinal(w.id);
        a.check(w, list, res.json() as Body);
        await e.expectListMatchesLive(w.id, w.slug, list);
        expect(e.filesOf(w.id)).toHaveLength(3);
      }, 60000);
    }
  });

  // ------------------------------------------------------------------------------------------------------------------------
  describe('INSERT: a write that starts while the FINAL insert holds the exclusive lock', () => {
    let e: Env;
    beforeAll(async () => { e = await makeEnv('insert'); }, 120000);
    afterAll(async () => { await e?.close(); });

    for (const a of ACTIONS) {
      it(`${a.name}: waits, then is refused 409 INSTITUTION_LEFT with nothing written (erasure is the documented exception)`, async () => {
        const w = await e.world(`ins-${a.name.replace(/\s/g, '')}`);
        const exitKey = exitLockKey(w.id);
        const job = e.finalJob(w.id);
        // An uncommitted row with the job's own id: the FINAL INSERT, which runs under the exclusive lock, waits on the unique index.
        await e.blocker.query('BEGIN');
        await e.blocker.query(`SELECT set_config('app.is_platform_admin','true',true)`);
        await e.blocker.query(
          `INSERT INTO continuity_snapshots (id, institution_id, reason, final, as_of, snapshot_sha256, signer_kid, credential_count, storage_prefix)
           VALUES ($1, $2, 'DRILL', false, now(), $3, 'k', 0, $4)`,
          [job.snapshotId, w.id, 'c'.repeat(64), `continuity/${w.id}/${randomUUID()}/${'c'.repeat(64)}/`],
        );
        let settled = false;
        const p = runContinuitySnapshot(e.deps(e.gated(async () => undefined)), job).finally(() => { settled = true; });
        await until('insert holds the exclusive lock', async () => (await e.locksOn(exitKey)).some((l) => l.granted && l.mode === 'ExclusiveLock'));
        await sleep(150); // let the insert reach the unique-index wait
        expect(settled).toBe(false);

        const before = await e.dbFingerprint(w.id);
        const write = a.run(e, w);
        await until('write waiting for the shared exit lock', async () => (await e.locksOn(exitKey)).some((l) => !l.granted && l.mode === 'ShareLock'));
        let writeDone = false;
        void write.then(() => { writeDone = true; });
        await sleep(100);
        expect(writeDone).toBe(false); // it really waits

        await e.blocker.query('ROLLBACK'); // the insert goes ahead and commits the FINAL row
        const r = await p;
        expect(r.outcome).toBe('created');
        const res = await write;
        const list = await e.readFinal(w.id);

        if (a.name === 'holder erasure') {
          // ADR 0069 / ADR 0080 D6: erasure survives exit. It waited, then ran after the list was made. The list keeps the earlier
          // status, which is the documented limit of erasure after exit (see the report: the list says ACTIVE, live says REVOKED).
          expect(res.statusCode, res.body).toBe(200);
          await e.expectListMatchesLive(w.id, w.slug, list, { erasedAfterExit: [w.c.erase.number] });
        } else {
          expect(res.statusCode, res.body).toBe(409);
          expect((res.json() as Body).code ?? (res.json() as Body).error?.code).toBe('INSTITUTION_LEFT');
          expect(await e.dbFingerprint(w.id)).toBe(before); // nothing written
          await e.expectListMatchesLive(w.id, w.slug, list);
        }
        expect(e.filesOf(w.id)).toHaveLength(3);
      }, 60000);
    }
  });

  // ------------------------------------------------------------------------------------------------------------------------
  describe('LOOP: concurrent issuing while a FINAL list is made', () => {
    let e: Env;
    beforeAll(async () => { e = await makeEnv('loop'); }, 120000);
    afterAll(async () => { await e?.close(); });

    it('no deadlock, no 500; every write is accepted-and-listed or refused 409 INSTITUTION_LEFT; list equals /verify', async () => {
      const LOOPS = 3;
      const PER = 12;
      const w = await e.world('loop', LOOPS * PER);
      const results: { status: number; code?: string; number?: string }[] = [];
      let accepted = 0;
      const looper = async (i: number) => {
        for (let k = 0; k < PER; k += 1) {
          const res = await e.call(w.admin, 'POST', '/credentials', e.issueBody(w.spareHolders[i * PER + k]!));
          const b = res.json() as Body;
          results.push({ status: res.statusCode, code: b.code ?? b.error?.code, number: b.credentialNumber });
          if (res.statusCode === 201) accepted += 1;
          if (res.statusCode === 409) return; // the institution has left
        }
      };
      const loops = Array.from({ length: LOOPS }, (_v, i) => looper(i));
      const snap = (async () => {
        await until('some issuing happened', async () => accepted >= 3);
        const ts = e.gated(async () => { await sleep(20); });
        for (let attempt = 0; attempt < 6; attempt += 1) {
          try {
            return await runContinuitySnapshot(e.deps(ts), e.finalJob(w.id));
          } catch (err) {
            if (!(err instanceof ContinuitySnapshotRefusedError) || err.code !== 'FINAL_CHANGED') throw err;
          }
        }
        throw new Error('still changing after the writers stopped');
      })();
      const [r] = await Promise.race([
        Promise.all([snap, ...loops]),
        sleep(45000).then(() => { throw new Error('deadlock or hang: nothing finished in 45 s'); }),
      ]);
      expect(r.outcome).toBe('created');
      for (const x of results) {
        if (x.status !== 201) {
          expect(x.status).toBe(409);
          expect(x.code).toBe('INSTITUTION_LEFT');
        }
      }
      const list = await e.readFinal(w.id);
      for (const x of results.filter((y) => y.status === 201)) {
        expect(list.credentials.some((c) => c.credentialNumber === x.number), `accepted ${x.number} is in the list`).toBe(true);
      }
      expect(list.credentialCount).toBe(5 + results.filter((y) => y.status === 201).length);
      await e.expectListMatchesLive(w.id, w.slug, list);
      expect(e.filesOf(w.id)).toHaveLength(3);
    }, 90000);
  });

  // ------------------------------------------------------------------------------------------------------------------------
  describe('ALL: `--all` with one busy institution', () => {
    let e: Env;
    beforeAll(async () => { e = await makeEnv('all'); }, 120000);
    afterAll(async () => { await e?.close(); });

    it('the others get their lists, the busy one is reported FINAL_CHANGED, exit code is non-zero, the busy one stays unfrozen', async () => {
      const wait = (await import(/* @vite-ignore */ waitModulePath)) as {
        waitForSnapshots(
          d: { getJob(id: string): Promise<{ state: string; output?: unknown } | null>; getSnapshotSha(i: string, s: string, f: boolean): Promise<string | null>; sleep(ms: number): Promise<void>; now(): number },
          results: unknown[],
          isFinal: boolean,
          waitSeconds: number,
          pollMs?: number,
        ): Promise<{ slug: string; status: string; code?: string; sha256?: string }[]>;
        waitExitCode(o: unknown[]): number;
        formatWaitOutcome(o: unknown): string;
      };
      const w1 = await e.world('all-a');
      const w2 = await e.world('all-b');
      const busy = await e.world('all-busy', 10);

      const sent: { id: string; data: { institutionId: string; reason: string; snapshotId: string } }[] = [];
      const sender = {
        send: async (_name: string, data: object) => {
          const id = `job-${sent.length + 1}`;
          sent.push({ id, data: data as (typeof sent)[number]['data'] });
          return id;
        },
      };
      const results = await enqueueSnapshots({ pool: e.pool, sender, assumeRole: 'igaro_worker' }, { all: true, reason: 'INSTITUTION_EXIT', wait: true, waitSeconds: 60 });
      expect(results.map((r) => r.outcome)).toEqual(['enqueued', 'enqueued', 'enqueued']);

      // What the worker does with each job: run it, and hand a refusal back as the job output (worker.ts).
      const outputs = new Map<string, unknown>();
      let busyIssued = 0;
      for (const j of sent) {
        const isBusy = j.data.institutionId === busy.id;
        // The busy institution changes during EVERY round (a real API issue inside the timestamper step).
        const ts = e.gated(async () => {
          if (isBusy) {
            const res = await e.call(busy.admin, 'POST', '/credentials', e.issueBody(busy.spareHolders[busyIssued]!));
            expect(res.statusCode, res.body).toBe(201);
            busyIssued += 1;
          }
        });
        try {
          const r = await runContinuitySnapshot(e.deps(ts), j.data);
          outputs.set(j.id, { outcome: r.outcome });
        } catch (err) {
          if (!(err instanceof ContinuitySnapshotRefusedError)) throw err;
          outputs.set(j.id, { refusal: err.code });
        }
      }
      const outcomes = await wait.waitForSnapshots(
        {
          getJob: async (id) => ({ state: 'completed', output: outputs.get(id) }),
          getSnapshotSha: async (inst, _snap, final) => {
            expect(final).toBe(true);
            return ((await e.finalRows(inst))[0]?.snapshot_sha256) ?? null;
          },
          sleep: async () => undefined,
          now: () => Date.now(),
        },
        results,
        true,
        60,
      );
      const by = new Map(outcomes.map((o) => [o.slug, o]));
      expect(by.get(w1.slug)).toMatchObject({ status: 'created' });
      expect(by.get(w2.slug)).toMatchObject({ status: 'created' });
      expect(by.get(busy.slug)).toEqual({ slug: busy.slug, status: 'refused', code: 'FINAL_CHANGED' });
      expect(wait.waitExitCode(outcomes)).not.toBe(0);
      expect(wait.formatWaitOutcome(by.get(busy.slug))).toContain('FINAL_CHANGED');
      expect(busyIssued).toBe(4); // MAX_FINAL_ATTEMPTS rounds, each one changed

      for (const w of [w1, w2]) {
        const list = await e.readFinal(w.id);
        await e.expectListMatchesLive(w.id, w.slug, list);
        expect(e.filesOf(w.id)).toHaveLength(3);
      }
      // The busy one: no row, no stray files, still unfrozen and working.
      expect(await e.finalRows(busy.id)).toHaveLength(0);
      expect(e.filesOf(busy.id)).toHaveLength(0);
      const again = await e.call(busy.admin, 'POST', '/credentials', e.issueBody(busy.spareHolders[9]!));
      expect(again.statusCode, again.body).toBe(201);
    }, 120000);
  });

  // ------------------------------------------------------------------------------------------------------------------------
  // T-141 (ADR 0089, acceptance E26-E31 API half): erasure after the FINAL list says so, in the audit record, /verify and /auth/me.
  describe('T-141: erasure after exit (afterExit, erasedAfterFreeze, statusFrozenAt)', () => {
    let e: Env;
    const work = mkdtempSync(join(tmpdir(), 'igaro-t141-'));
    beforeAll(async () => { e = await makeEnv('t141'); }, 120000);
    afterAll(async () => { await e?.close(); });

    const erase = (w: World, holderId: string, name: string) =>
      e.call(w.admin, 'POST', `/holders/${holderId}/erase`, { password: PW, confirmName: name, reasonCode: 'HOLDER_REQUEST' });
    const nameOf = (w: World, n: keyof World['c']) => `Holder ${n} ${w.slug}`;
    const verifyOf = async (token: string) => (await e.app.inject({ method: 'GET', url: `/api/v1/verify/${token}` })).json() as Body;
    const flagsOf = async (inst: string, action: string, targetId?: string) =>
      (await e.ownerQuery(
        `SELECT metadata -> 'afterExit' AS f FROM audit_logs WHERE institution_id = $1 AND action = $2 AND ($3::text IS NULL OR target_id = $3) ORDER BY seq`,
        [inst, action, targetId ?? null],
      )).rows.map((x: { f: unknown }) => x.f);
    const makeFinal = async (w: World) => {
      const r = await runContinuitySnapshot(e.deps(e.gated(async () => undefined)), e.finalJob(w.id));
      expect(r.outcome).toBe('created');
    };
    const download = (w: World, name: string) => {
      const row = e.finalRows(w.id);
      return row.then((rows) => {
        const prefix = rows[0]!.storage_prefix;
        const dir = join(work, name);
        mkdirSync(dir, { recursive: true });
        let main = '';
        for (const key of [...e.storage.objects.keys()].filter((k) => k.startsWith(prefix))) {
          const file = key.slice(prefix.length);
          writeFileSync(join(dir, file), e.storage.objects.get(key)!.body);
          if (/\.json$/.test(file) && !/\.sig\.json$/.test(file)) main = join(dir, file);
        }
        return main;
      });
    };
    const cli = async (args: string[]) => {
      let out = '';
      const code = await cliMain([...args, '--json'], {
        stdout: (s) => { out += s; },
        stderr: (s) => { out += s; },
        fetch: (() => { throw new Error('network disabled'); }) as unknown as typeof fetch,
      });
      let parsed: Body = {};
      try { parsed = JSON.parse(out) as Body; } catch { parsed = { raw: out }; }
      return { code, parsed, out };
    };

    it('E26/E28/E31 + auth/me + chain + cross-tenant + log scan: an erasure after the list says so everywhere', async () => {
      const w = await e.world('t141a');
      const other = await e.world('t141b'); // another tenant that never leaves
      // ADR 0091: the file comes from the holder token while the credential is not erased; the tombstone after erasure is read from the DB.
      const getText = async (c: { id: string; holderToken: string }) => {
        const res = await e.app.inject({ method: 'GET', url: `/api/v1/holder/${c.holderToken}/credential.json` });
        if (res.statusCode === 200) return res.body;
        expect(res.statusCode).toBe(404);
        const r = (await e.ownerQuery(`SELECT payload, data_hash, signature, issuer_kid, erased_at FROM credentials WHERE id = $1`, [c.id])).rows[0] as {
          payload: unknown; data_hash: string; signature: string; issuer_kid: string; erased_at: Date | null;
        };
        expect(r.erased_at).not.toBeNull();
        return JSON.stringify({ payload: r.payload, dataHash: r.data_hash, signature: r.signature, kid: r.issuer_kid, publicKeysUrl: `/i/${w.slug}/keys.json`, erased: true });
      };

      const meBefore = (await e.call(w.admin, 'GET', '/auth/me')).json() as Body;
      expect(meBefore.institution).toMatchObject({ left: false, statusFrozenAt: null });

      // Before the list: erasure with afterExit false. The original file of the "after" holder is saved now.
      expect((await erase(w, w.c.revoke.holderId, nameOf(w, 'revoke'))).statusCode).toBe(200);
      const original = await getText(w.c.erase);
      const keysJsonText = (await e.app.inject({ method: 'GET', url: `/i/${w.slug}/keys.json` })).body;

      await makeFinal(w);
      const list = await e.readFinal(w.id);
      const [finalRow] = await e.finalRows(w.id);
      const filesBefore = e.filesOf(w.id).sort().map((k) => `${k}:${e.storage.objects.get(k)!.body.length}`);
      const listPath = await download(w, 'before');
      const listSha = snapshotSha256(readFileSync(listPath));
      expect(listSha).toBe(finalRow!.snapshot_sha256);

      const me = (await e.call(w.admin, 'GET', '/auth/me')).json() as Body;
      expect(me.institution.left).toBe(true);
      expect(me.institution.statusFrozenAt).toBe(list.asOf); // whole-second UTC, the list's asOf
      expect(me.institution.statusFrozenAt).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/);
      expect((await e.call(other.admin, 'GET', '/auth/me')).json().institution).toMatchObject({ left: false, statusFrozenAt: null });

      // E28 before the second erasure: nothing erased after the list yet.
      expect((await verifyOf(w.c.erase.token)).institutionLeft).toMatchObject({ notice: 'INSTITUTION_NO_LONGER_ON_IGARO', erasedAfterFreeze: false });

      // E26: erasure after the list.
      const res = await erase(w, w.c.erase.holderId, `  ${nameOf(w, 'erase').toUpperCase()} `);
      expect(res.statusCode, res.body).toBe(200);
      expect(res.json()).toMatchObject({ id: w.c.erase.holderId, credentials: { revoked: 1, erased: 1 }, storageCleanupQueued: true });
      expect(Object.keys(res.json()).sort()).toEqual(['credentials', 'erasedAt', 'id', 'storageCleanupQueued']); // response unchanged
      expect(await e.finalRows(w.id)).toEqual([finalRow]);
      expect(e.filesOf(w.id).sort().map((k) => `${k}:${e.storage.objects.get(k)!.body.length}`)).toEqual(filesBefore);
      expect(snapshotSha256(readFileSync(listPath))).toBe(listSha);
      expect(await flagsOf(w.id, 'holder.erased', w.c.erase.holderId)).toEqual([true]);
      expect(await flagsOf(w.id, 'credential.erased', w.c.erase.id)).toEqual([true]);
      expect(await flagsOf(w.id, 'holder.erased', w.c.revoke.holderId)).toEqual([false]); // before the list
      expect(await flagsOf(w.id, 'credential.erased', w.c.revoke.id)).toEqual([false]);
      expect(list.credentials.find((x) => x.credentialNumber === w.c.revoke.number)).toMatchObject({ status: 'REVOKED', erased: true });
      expect(list.credentials.find((x) => x.credentialNumber === w.c.erase.number)).toMatchObject({ status: 'ACTIVE', erased: false });

      // E28
      const after = await verifyOf(w.c.erase.token);
      expect(after).toMatchObject({ result: 'REVOKED', holder: null, institutionLeft: { erasedAfterFreeze: true, statusFrozenAt: list.asOf } });
      expect(after.erasedAt).not.toBeNull();
      const before = await verifyOf(w.c.revoke.token);
      expect(before).toMatchObject({ result: 'REVOKED', holder: null, institutionLeft: { erasedAfterFreeze: false } });
      const plain = await verifyOf(w.c.reissue.token);
      expect(plain.erasedAt).toBeNull();
      expect(plain.institutionLeft.erasedAfterFreeze).toBe(false);
      // Not left: institutionLeft stays null, and an erasure there is afterExit false.
      expect((await erase(other, other.c.erase.holderId, nameOf(other, 'erase'))).statusCode).toBe(200);
      expect(await flagsOf(other.id, 'credential.erased')).toEqual([false]);
      const otherV = await verifyOf(other.c.erase.token);
      expect(otherV).toMatchObject({ result: 'REVOKED', institutionLeft: null });

      // The old entries without the member fall back to time: a legacy entry (member removed by the owner role, as before T-141)
      // gives true when erased_at >= asOf. Simulated by reading through the same rule on the stored values.
      const legacy = await e.ownerQuery(`SELECT erased_at FROM credentials WHERE id = $1`, [w.c.erase.id]);
      expect(Math.floor((legacy.rows[0] as { erased_at: Date }).erased_at.getTime() / 1000)).toBeGreaterThanOrEqual(Date.parse(list.asOf) / 1000);

      // Cross-tenant: another tenant's admin gets the same 404 as for an unknown id, and nothing changes.
      const fp = await e.dbFingerprint(w.id);
      const foreign = await erase(other, w.c.reissue.holderId, nameOf(w, 'reissue'));
      const unknown = await erase(other, randomUUID(), nameOf(w, 'reissue'));
      expect(foreign.statusCode).toBe(404);
      expect(foreign.json()).toEqual(unknown.json());
      expect(await e.dbFingerprint(w.id)).toBe(fp);

      // Audit chain still verifies.
      expect((await e.call(w.admin, 'GET', '/audit-logs/verify-chain')).json().valid).toBe(true);
      expect((await e.call(other.admin, 'GET', '/audit-logs/verify-chain')).json().valid).toBe(true);

      // E31: original file + list = exit 0; tombstone + list = exit 1; tombstone alone = exit 5 (documented residual).
      const platformKeys = join(work, 'platform-keys.json');
      writeFileSync(
        platformKeys,
        JSON.stringify({ keys: [{ kid: head.kid, alg: 'Ed25519', publicKey: head.publicKey, status: 'ACTIVE', createdAt: '2026-01-01T00:00:00.000Z', retiredAt: null }] }),
      );
      const keysFile = join(work, 'keys.json');
      writeFileSync(keysFile, keysJsonText);
      const origFile = join(work, 'original.credential.json');
      writeFileSync(origFile, original);
      const tombFile = join(work, 'tombstone.credential.json');
      writeFileSync(tombFile, await getText(w.c.erase));
      const listArgs = ['--status-snapshot', listPath, '--platform-keys', platformKeys, '--expect-sha256', listSha];
      const o = await cli([origFile, ...listArgs]);
      expect(o.code, o.out).toBe(0);
      const t = await cli([tombFile, ...listArgs]);
      expect(t.code, t.out).toBe(1);
      expect(t.out).toContain('TOMBSTONE_INCONSISTENT');
      const alone = await cli([tombFile, '--keys', keysFile]);
      expect(alone.code, alone.out).toBe(5);

      // Log scan: no token, name, email, password, typed name or reason text anywhere in the API log.
      const text = appLogs.join('\n');
      expect(text.length).toBeGreaterThan(0);
      const secrets = [
        PW, nameOf(w, 'erase'), nameOf(w, 'erase').toUpperCase(), nameOf(w, 'revoke'), `EXT-erase-${w.slug}`,
        `erase-${w.slug}`.toLowerCase() + '@holders.example.test', 'Holder data erased',
        w.c.erase.token, w.c.revoke.token, w.c.reissue.token, other.c.erase.token,
      ];
      for (const s of secrets) expect(text, `log contains ${s.slice(0, 6)}...`).not.toContain(s);
    }, 120000);

    it('E27 order: a FINAL insert still uncommitted while the erasure starts: the erasure sees it after the lock (afterExit true)', async () => {
      const w = await e.world('t141c');
      const exitKey = exitLockKey(w.id);
      const job = e.finalJob(w.id);
      await e.blocker.query('BEGIN');
      await e.blocker.query(`SELECT set_config('app.is_platform_admin','true',true)`);
      await e.blocker.query(
        `INSERT INTO continuity_snapshots (id, institution_id, reason, final, as_of, snapshot_sha256, signer_kid, credential_count, storage_prefix)
         VALUES ($1, $2, 'DRILL', false, now(), $3, 'k', 0, $4)`,
        [job.snapshotId, w.id, 'c'.repeat(64), `continuity/${w.id}/${randomUUID()}/${'c'.repeat(64)}/`],
      );
      const p = runContinuitySnapshot(e.deps(e.gated(async () => undefined)), job);
      await until('insert holds the exclusive lock', async () => (await e.locksOn(exitKey)).some((l) => l.granted && l.mode === 'ExclusiveLock'));
      await sleep(150);
      // The erasure must queue on the shared lock BEFORE it reads whether FINAL exists. Read before the lock -> afterExit false.
      const write = erase(w, w.c.erase.holderId, nameOf(w, 'erase'));
      await until('erasure waiting for the shared exit lock', async () => (await e.locksOn(exitKey)).some((l) => !l.granted && l.mode === 'ShareLock'));
      await e.blocker.query('ROLLBACK');
      expect((await p).outcome).toBe('created');
      expect((await write).statusCode).toBe(200);
      const list = await e.readFinal(w.id);
      expect(await flagsOf(w.id, 'holder.erased', w.c.erase.holderId)).toEqual([true]);
      expect(await flagsOf(w.id, 'credential.erased', w.c.erase.id)).toEqual([true]);
      expect(list.credentials.find((x) => x.credentialNumber === w.c.erase.number)).toMatchObject({ erased: false });
      expect((await verifyOf(w.c.erase.token)).institutionLeft.erasedAfterFreeze).toBe(true);
    }, 60000);

    it('E27 held: an erasure held on a row lock while the FINAL insert runs ends in the list with afterExit false', async () => {
      const w = await e.world('t141d');
      const exitKey = exitLockKey(w.id);
      await e.blocker.query('BEGIN');
      await e.blocker.query(`SELECT set_config('app.is_platform_admin','true',true)`);
      await e.blocker.query(`SELECT id FROM credentials WHERE id = $1 FOR UPDATE`, [w.c.erase.id]);
      const write = erase(w, w.c.erase.holderId, nameOf(w, 'erase'));
      // Parked on the credential row lock, already holding the shared exit lock (it is the first thing in the transaction).
      await until('erasure on the row lock', async () =>
        (await e.mon.query(`SELECT 1 FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND query LIKE '%FROM credentials WHERE holder_id%'`)).rowCount === 1);
      expect((await e.locksOn(exitKey)).filter((l) => l.granted && l.mode === 'ShareLock')).toHaveLength(1);

      let calls = 0;
      const p = runContinuitySnapshot(e.deps(e.gated(async (n) => { calls = n; })), e.finalJob(w.id));
      await until('FINAL insert waiting for the exclusive exit lock', async () => (await e.locksOn(exitKey)).some((l) => !l.granted && l.mode === 'ExclusiveLock'));
      expect(await e.finalRows(w.id)).toHaveLength(0);
      await e.blocker.query('COMMIT');
      expect((await write).statusCode).toBe(200);
      expect((await p).outcome).toBe('created');
      expect(calls).toBe(2); // the list was re-made with the erasure in it
      const list = await e.readFinal(w.id);
      expect(list.credentials.find((x) => x.credentialNumber === w.c.erase.number)).toMatchObject({ status: 'REVOKED', erased: true });
      expect(await flagsOf(w.id, 'holder.erased', w.c.erase.holderId)).toEqual([false]);
      expect(await flagsOf(w.id, 'credential.erased', w.c.erase.id)).toEqual([false]);
      expect((await verifyOf(w.c.erase.token)).institutionLeft.erasedAfterFreeze).toBe(false);
      await e.expectListMatchesLive(w.id, w.slug, list);
    }, 60000);

    it('E28 fallback: an old credential.erased entry without the member uses erasedAt (whole seconds) against statusFrozenAt', async () => {
      const w = await e.world('t141f');
      expect((await erase(w, w.c.revoke.holderId, nameOf(w, 'revoke'))).statusCode).toBe(200); // before the list
      await sleep(1100); // whole seconds: the fallback can over-warn inside the same second as asOf (ADR 0089 D3), so keep them apart
      await makeFinal(w);
      await sleep(1100); // erased_at is then at least one whole second after asOf
      expect((await erase(w, w.c.erase.holderId, nameOf(w, 'erase'))).statusCode).toBe(200);
      await e.owner.query('BEGIN');
      await e.owner.query(`SELECT set_config('app.is_platform_admin','true',true)`);
      await e.owner.query('ALTER TABLE audit_logs DISABLE TRIGGER USER'); // the test plays the pre-T-141 state: entries without the member
      await e.owner.query(`UPDATE audit_logs SET metadata = metadata - 'afterExit' WHERE institution_id = $1 AND action = 'credential.erased'`, [w.id]);
      await e.owner.query('ALTER TABLE audit_logs ENABLE TRIGGER USER');
      await e.owner.query('COMMIT');
      expect((await verifyOf(w.c.erase.token)).institutionLeft.erasedAfterFreeze).toBe(true);
      expect((await verifyOf(w.c.revoke.token)).institutionLeft.erasedAfterFreeze).toBe(false);
    }, 60000);

    it('no deadlock: erasures, issuing and the FINAL list at the same time; flag and list always agree', async () => {
      const w = await e.world('t141e', 24);
      const results: { status: number; code?: string }[] = [];
      const issuers = [0, 1, 2].map(async (i) => {
        for (let k = 0; k < 8; k += 1) {
          const res = await e.call(w.admin, 'POST', '/credentials', e.issueBody(w.spareHolders[i * 8 + k]!));
          const b = res.json() as Body;
          results.push({ status: res.statusCode, code: b.code ?? b.error?.code });
          if (res.statusCode === 409) return;
        }
      });
      const erasers = (['erase', 'revoke', 'reissue'] as const).map(async (n, i) => {
        await sleep(15 * i);
        const res = await erase(w, w.c[n].holderId, nameOf(w, n));
        results.push({ status: res.statusCode, code: (res.json() as Body).code });
      });
      const snap = (async () => {
        await sleep(30);
        for (let attempt = 0; attempt < 6; attempt += 1) {
          try { return await runContinuitySnapshot(e.deps(e.gated(async () => { await sleep(20); })), e.finalJob(w.id)); }
          catch (err) { if (!(err instanceof ContinuitySnapshotRefusedError) || err.code !== 'FINAL_CHANGED') throw err; }
        }
        throw new Error('still changing after the writers stopped');
      })();
      const [r] = await Promise.race([
        Promise.all([snap, ...issuers, ...erasers]),
        sleep(45000).then(() => { throw new Error('deadlock or hang: nothing finished in 45 s'); }),
      ]);
      expect(r.outcome).toBe('created');
      for (const x of results) expect([200, 201, 409], JSON.stringify(x)).toContain(x.status);
      expect(results.filter((x) => x.status === 409 && x.code !== 'INSTITUTION_LEFT')).toEqual([]);
      const list = await e.readFinal(w.id);
      for (const n of ['erase', 'revoke', 'reissue'] as const) {
        const [flag] = await flagsOf(w.id, 'credential.erased', w.c[n].id);
        const entry = list.credentials.find((x) => x.credentialNumber === w.c[n].number)!;
        const v = await verifyOf(w.c[n].token);
        // Never "afterExit false" with the list showing erased:false, and never the reverse.
        expect(entry.erased, `${n} list vs afterExit=${String(flag)}`).toBe(flag === false);
        expect(v.institutionLeft.erasedAfterFreeze).toBe(flag === true);
      }
    }, 120000);
  });
});
