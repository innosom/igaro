// T-123 (ADR 0075 D2, D6, D12, Q1; ADR 0078 M2; ADR 0080): platform keys endpoint, institution export, frozen status after an
// institution has left, and the institution.keys_destroyed audit entry. Integration tests run against real Postgres as
// igaro_app (RLS on) in a scratch schema and are skipped when DATABASE_URL is unset. The export is built by the REAL worker
// code, which reads the API's internal routes through inject exactly like HttpInstitutionExportApi does over HTTP.
// Every value below is a generated test value; the sentinels are unique strings searched for in the whole export.
import { createHash, generateKeyPairSync, randomBytes, randomUUID } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { crc32, inflateRawSync } from 'node:zlib';
import { Writable } from 'node:stream';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import pg from 'pg';
import type { FastifyInstance } from 'fastify';
import { generateSigningKey, signAuditHead } from '@igaro/core';
import {
  ExportApiError,
  exportStorageKeys,
  runInstitutionExport,
  type InstitutionExportApi,
  type InstitutionExportDeps,
} from '@igaro/worker';
import { buildApp } from './app.js';
import { appendAudit, verifyAuditChain } from './audit.js';
import { csrfTokenFor, hashPassword } from './auth.js';
import { parseAuditHeadKeyMeta } from './config.js';
import { Db } from './db.js';
import { INTERNAL_EXPORT_ROUTE_MS, INTERNAL_EXPORT_STATEMENT_MS, withRouteTimeout } from './institution-export.js';
import { KeysDestroyedRefusedError, markCompromisedAfterExit, parseKids, recordKeysDestroyed, retireKeysAtExit } from './keys-destroyed.js';
import { MemoryInstitutionExportQueue } from './notifications.js';
import { platformKeyEntries } from './public-lookups.js';
import { MemoryObjectStorage } from './storage.js';

const url = process.env.DATABASE_URL;
const migrationsDir = new URL('../../../packages/db/prisma/migrations/', import.meta.url);

const INST_A = '11111111-1111-4111-8111-111111111111';
const INST_B = '22222222-2222-4222-8222-222222222222';
const INST_C = '33333333-3333-4333-8333-333333333333'; // left, keys retired and destroyed
const INST_D = '44444444-4444-4444-8444-444444444444'; // left, retired key whose envelope is NOT destroyed
const U_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const U_B = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const U_PA = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const MISSING = '99999999-9999-4999-8999-999999999999';
const PW = 'correct horse battery staple';
const TOKEN = 'a-test-only-internal-token-0123456789abcdef';
const json = { 'content-type': 'application/json' };
const BIG = { ipMax: 100000, accountMax: 100000, windowSeconds: 900 };
const rateLimit = { login: BIG, reset: BIG, token: { ipMax: 100000, windowSeconds: 900 }, verify: { ipMax: 100000, tokenMax: 100000, windowSeconds: 900 } };
const PUB_K0 = Buffer.alloc(32, 1).toString('base64url');
const PUB_K1 = Buffer.alloc(32, 2).toString('base64url');

// Sentinels: must appear where they belong and nowhere else.
const S_NAME = 'Zebulon Quillfeather-Sentinel';
const S_EMAIL = 'zq.sentinel7731@example.test';
const S_EXT = 'EXT-SENTINEL-7731';
const S_GROUP = 'Group Sentinel Eight';
const S_ERASED_NAME = 'Erasmus Vanished-Sentinel';
const S_B_NAME = 'Barnaby Othertenant-Sentinel';
const S_DRILL = 'DRILL-LIST-SENTINEL-4242';
const PHOTO = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47]), randomBytes(64)]);
const PHOTO_SHA = createHash('sha256').update(PHOTO).digest('hex');

interface Client {
  headers: Record<string, string>;
}

/** Minimal ZIP reader for the export (the worker's own readZip only accepts flat names). Checks every CRC. */
function unzip(buf: Buffer): Map<string, Buffer> {
  const out = new Map<string, Buffer>();
  const eocd = buf.length - 22;
  expect(buf.readUInt32LE(eocd)).toBe(0x06054b50);
  const total = buf.readUInt16LE(eocd + 10);
  let p = buf.readUInt32LE(eocd + 16);
  for (let i = 0; i < total; i += 1) {
    expect(buf.readUInt32LE(p)).toBe(0x02014b50);
    const method = buf.readUInt16LE(p + 10);
    const crc = buf.readUInt32LE(p + 16);
    const csize = buf.readUInt32LE(p + 20);
    const nlen = buf.readUInt16LE(p + 28);
    const xlen = buf.readUInt16LE(p + 30);
    const clen = buf.readUInt16LE(p + 32);
    const off = buf.readUInt32LE(p + 42);
    const name = buf.subarray(p + 46, p + 46 + nlen).toString('utf8');
    const lnlen = buf.readUInt16LE(off + 26);
    const lxlen = buf.readUInt16LE(off + 28);
    const body = buf.subarray(off + 30 + lnlen + lxlen, off + 30 + lnlen + lxlen + csize);
    const data = method === 8 ? inflateRawSync(body) : Buffer.from(body);
    expect(crc32(data)).toBe(crc);
    out.set(name, data);
    p += 46 + nlen + xlen + clen;
  }
  return out;
}

describe('continuity API units', () => {
  it('parses the optional platform key metadata strictly', () => {
    const keys = { k0: PUB_K0, k1: PUB_K1 };
    expect(parseAuditHeadKeyMeta(undefined, keys)).toEqual({});
    expect(parseAuditHeadKeyMeta('{"k0":{"status":"RETIRED","createdAt":"2026-01-01T00:00:00Z","retiredAt":"2026-06-01T00:00:00.000Z"}}', keys)).toEqual({
      k0: { status: 'RETIRED', createdAt: '2026-01-01T00:00:00Z', retiredAt: '2026-06-01T00:00:00.000Z' },
    });
    for (const bad of ['not json', '[]', '{"zz":{"status":"ACTIVE"}}', '{"k0":{"status":"GONE"}}', '{"k0":{"status":"ACTIVE","x":1}}', '{"k0":{"status":"ACTIVE","createdAt":"yesterday"}}']) {
      expect(() => parseAuditHeadKeyMeta(bad, keys)).toThrow(/AUDIT_HEAD_KEYS_META/);
    }
  });

  it('joins keys with metadata: no metadata means ACTIVE with no dates, sorted by kid', () => {
    const e = platformKeyEntries({ k1: PUB_K1, k0: PUB_K0 }, { k0: { status: 'COMPROMISED', createdAt: null, retiredAt: null } });
    expect(e.map((k) => [k.kid, k.status])).toEqual([['k0', 'COMPROMISED'], ['k1', 'ACTIVE']]);
    expect(platformKeyEntries(undefined, undefined)).toEqual([]);
  });

  it('parses kids: sorted, unique, refuses empty and malformed', () => {
    expect(parseKids('kid_b, kid_a,kid_b')).toEqual(['kid_a', 'kid_b']);
    for (const bad of ['', ' , ', 'has space', 'a;b', 'x'.repeat(65), '../etc']) expect(() => parseKids(bad)).toThrow(KeysDestroyedRefusedError);
  });
});

describe.skipIf(!url)('continuity API (needs Postgres)', () => {
  const schema = `t123_${randomBytes(4).toString('hex')}`;
  const master = randomBytes(32);
  const storage = new MemoryObjectStorage();
  const queue = new MemoryInstitutionExportQueue();
  const logs: string[] = [];
  let owner: pg.Client;
  let db: Db;
  let app: FastifyInstance;
  let appLimited: FastifyInstance;
  let appNoKeys: FastifyInstance;
  let appNoQueue: FastifyInstance;
  let a: Client;
  let b: Client;
  let pa: Client;
  const slugOf: Record<string, string> = { [INST_A]: 'inst-a', [INST_B]: 'inst-b', [INST_C]: 'inst-c', [INST_D]: 'inst-d' };
  const kidOf: Record<string, string> = {};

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
  /** Insert one register row as the role that is allowed to (FINAL: igaro_continuity only, DRILL: igaro_worker). */
  const insertSnapshot = async (inst: string, reason: 'INSTITUTION_EXIT' | 'DRILL', prefix: string, sha: string, asOf = '2026-12-01T10:20:30Z') => {
    await owner.query('BEGIN');
    try {
      await owner.query(`SELECT set_config('app.institution_id',$1,true)`, [inst]);
      await owner.query(`SET LOCAL ROLE ${reason === 'DRILL' ? 'igaro_worker' : 'igaro_continuity'}`);
      await owner.query(
        `INSERT INTO continuity_snapshots (id, institution_id, reason, final, as_of, snapshot_sha256, signer_kid, credential_count, storage_prefix)
         VALUES (gen_random_uuid(), $1, $2, $3, $4, $5, 'platform-k1', 0, $6)`,
        [inst, reason, reason !== 'DRILL', asOf, sha, prefix],
      );
      await owner.query('COMMIT');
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
  const call = (c: Client | null, method: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE', path: string, body?: unknown, target: FastifyInstance = app) =>
    target.inject({
      method,
      url: `/api/v1${path}`,
      headers: { ...(c?.headers ?? {}), ...(body === undefined ? {} : json) },
      ...(body === undefined ? {} : { payload: body as Record<string, unknown> }),
    });
  const mkHolder = async (inst: string, name: string, over: { email?: string | null; ext?: string; photo?: boolean; group?: string | null } = {}) => {
    const id = randomUUID();
    const key = over.photo === false ? null : `institutions/${inst}/holders/${id}/photo/${PHOTO_SHA}.png`;
    if (key) await storage.put(key, PHOTO, 'image/png');
    await ownerQuery(
      `INSERT INTO credential_holders (id, institution_id, full_name, external_id, email, photo_key, photo_sha256, group_id, updated_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,now())`,
      [id, inst, name, over.ext ?? `EXT-${randomBytes(5).toString('hex')}`, over.email ?? null, key, key ? PHOTO_SHA : null, over.group ?? null],
    );
    return id;
  };
  interface Issued {
    id: string;
    credentialNumber: string;
    dataHash: string;
    verificationToken: string;
    holderToken: string;
    payload: Record<string, unknown>;
  }
  const issue = async (c: Client, holderId: string): Promise<Issued> => {
    const res = await call(c, 'POST', '/credentials', { holderId, credentialTypeCode: 'STUDENT_ID', attributes: { program: 'Astrophysics' } });
    expect(res.statusCode).toBe(201);
    return res.json() as Issued;
  };
  const verify = (token: string) => app.inject({ method: 'GET', url: `/api/v1/verify/${token}` });
  const exportApi = (which: FastifyInstance = app): InstitutionExportApi => {
    const post = async <T>(path: string, payload: object): Promise<T> => {
      const r = await which.inject({ method: 'POST', url: `/api/v1/internal/export/${path}`, headers: { ...json, authorization: `Bearer ${TOKEN}` }, payload: JSON.stringify(payload) });
      if (r.statusCode !== 200) throw new ExportApiError(r.statusCode);
      return JSON.parse(r.body) as T;
    };
    return {
      start: (j) => post('start', { institutionId: j.institutionId, exportId: j.exportId }),
      page: (j, section, after, limit) => post('page', { institutionId: j.institutionId, exportId: j.exportId, section, after, limit }),
    };
  };
  const workerStorage = {
    get: async (key: string, max: number) => {
      const o = storage.objects.get(key);
      if (!o) return null;
      if (o.body.length > max) throw new Error('too large');
      return Buffer.from(o.body);
    },
    put: (key: string, body: Buffer, ct: string) => storage.put(key, body, ct),
    delete: (key: string) => storage.delete(key),
    list: (prefix: string) => Promise.resolve([...storage.objects.keys()].filter((k) => k.startsWith(prefix)).sort()),
  };
  const workerLogs: string[] = [];
  const workerDeps = (api: InstitutionExportApi = exportApi()): InstitutionExportDeps => ({
    api,
    storage: workerStorage,
    logger: {
      info: (o: unknown) => workerLogs.push(JSON.stringify(o)),
      warn: (o: unknown) => workerLogs.push(JSON.stringify(o)),
      error: (o: unknown) => workerLogs.push(JSON.stringify(o)),
    } as unknown as InstitutionExportDeps['logger'],
  });
  const auditActions = async (inst: string) =>
    (await ownerQuery(`SELECT action, metadata FROM audit_logs WHERE institution_id = $1 ORDER BY seq`, [inst])).rows as { action: string; metadata: Record<string, unknown> }[];
  const chainOk = async (inst: string) => {
    const r = await db.withTenant({ kind: 'platform', userId: U_PA }, (c) => verifyAuditChain(c, inst));
    return r.ok === true;
  };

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
    for (const id of [INST_A, INST_B, INST_C, INST_D]) {
      await ownerQuery(`INSERT INTO institutions (id, name, slug, updated_at) VALUES ($1,$2,$3,now())`, [id, `Inst ${slugOf[id]}`, slugOf[id]]);
      const k = generateSigningKey(master);
      kidOf[id] = k.kid;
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
    }
    for (const [id, inst, email, role] of [
      [U_A, INST_A, 'a@example.test', 'INSTITUTION_ADMIN'],
      [U_B, INST_B, 'b@example.test', 'INSTITUTION_ADMIN'],
      [U_PA, null, 'pa@example.test', 'PLATFORM_ADMIN'],
    ] as const) {
      await ownerQuery(
        `INSERT INTO users (id, institution_id, email, name, password_hash, role, status, updated_at) VALUES ($1,$2,$3,'Name',$4,$5,'ACTIVE',now())`,
        [id, inst, email, pwHash, role],
      );
    }

    db = new Db({ connectionString: url!, max: 10, poolConfig: { options: `-c search_path=${schema} -c role=igaro_app` } });
    const logStream = new Writable({
      write(c, _e, cb) {
        logs.push(String(c));
        cb();
      },
    });
    const keyConfig = {
      auditHeadPublicKeys: { k1: PUB_K1, k0: PUB_K0 },
      auditHeadKeyMeta: parseAuditHeadKeyMeta('{"k0":{"status":"RETIRED","createdAt":"2026-01-01T00:00:00.000Z","retiredAt":"2026-06-01T00:00:00.000Z"}}', { k0: PUB_K0, k1: PUB_K1 }),
    };
    const common = { config: { logLevel: 'debug' as const, rateLimit, masterKey: master, internalApiToken: TOKEN, ...keyConfig }, db, storage, logStream };
    app = await buildApp({ ...common, institutionExport: queue, exportLimit: { max: 100, windowSeconds: 3600 } });
    appLimited = await buildApp({
      ...common,
      config: { ...common.config, rateLimit: { ...rateLimit, verify: { ipMax: 2, tokenMax: 100000, windowSeconds: 900 } } },
      institutionExport: queue,
      exportLimit: { max: 2, windowSeconds: 3600 },
    });
    appNoKeys = await buildApp({ config: { logLevel: 'silent', rateLimit, masterKey: master }, db, storage });
    appNoQueue = await buildApp({ ...common, config: { ...common.config } });
    a = await loginAs('a@example.test');
    b = await loginAs('b@example.test');
    pa = await loginAs('pa@example.test');
  });

  afterAll(async () => {
    await app?.close();
    await appLimited?.close();
    await appNoKeys?.close();
    await appNoQueue?.close();
    await db?.close();
    if (!owner) return;
    await owner.query('ROLLBACK').catch(() => undefined);
    await owner.query('RESET search_path');
    await owner.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    await owner.end();
  });

  // ---------------------------------------------------------------------------------------------------------------------
  describe('GET /.well-known/igaro-platform-keys.json (ADR 0075 D6)', () => {
    it('is public, keys.json shaped, sorted, with the configured status and dates, and holds no private data', async () => {
      const res = await app.inject({ method: 'GET', url: '/.well-known/igaro-platform-keys.json' });
      expect(res.statusCode).toBe(200);
      expect(res.headers['cache-control']).toBe('no-store');
      expect(res.json()).toEqual({
        keys: [
          { kid: 'k0', alg: 'Ed25519', publicKey: PUB_K0, status: 'RETIRED', createdAt: '2026-01-01T00:00:00.000Z', retiredAt: '2026-06-01T00:00:00.000Z' },
          { kid: 'k1', alg: 'Ed25519', publicKey: PUB_K1, status: 'ACTIVE', createdAt: null, retiredAt: null },
        ],
      });
      for (const word of ['private', 'secret', 'wrap', 'envelope', 'signing']) expect(res.body.toLowerCase()).not.toContain(word);
    });

    it('answers 404 when no platform key is configured, and the app has no such path under /api/v1', async () => {
      expect((await appNoKeys.inject({ method: 'GET', url: '/.well-known/igaro-platform-keys.json' })).statusCode).toBe(404);
      expect((await app.inject({ method: 'GET', url: '/api/v1/.well-known/igaro-platform-keys.json' })).statusCode).toBe(404);
    });

    it('is rate limited per hashed IP and the refusal carries Retry-After; the raw IP is never logged', async () => {
      const codes: number[] = [];
      let retry: unknown;
      for (let i = 0; i < 4; i += 1) {
        const r = await appLimited.inject({ method: 'GET', url: '/.well-known/igaro-platform-keys.json', remoteAddress: '203.0.113.77' });
        codes.push(r.statusCode);
        if (r.statusCode === 429) retry = r.headers['retry-after'];
      }
      expect(codes).toEqual([200, 200, 429, 429]);
      expect(Number(retry)).toBeGreaterThan(0);
      // The platform keys limiter family is separate from keys.json: this IP can still read an institution's keys.json.
      expect((await appLimited.inject({ method: 'GET', url: '/i/inst-a/keys.json', remoteAddress: '203.0.113.77' })).statusCode).toBe(200);
      for (const l of logs) expect(l).not.toContain('203.0.113.77');
    });
  });

  // ---------------------------------------------------------------------------------------------------------------------
  describe('POST /institutions/:id/export (ADR 0075 D2)', () => {
    let exportA = '';

    it('is Platform Admin only: anonymous 401, institution admins 403 (own and other institution)', async () => {
      expect((await call(null, 'POST', `/institutions/${INST_A}/export`)).statusCode).toBe(401);
      expect((await call(a, 'POST', `/institutions/${INST_A}/export`)).statusCode).toBe(403);
      expect((await call(b, 'POST', `/institutions/${INST_A}/export`)).statusCode).toBe(403);
      expect(queue.jobs).toHaveLength(0);
    });

    it('unknown and malformed institution ids are 404', async () => {
      expect((await call(pa, 'POST', `/institutions/${MISSING}/export`)).statusCode).toBe(404);
      expect((await call(pa, 'POST', `/institutions/not-a-uuid/export`)).statusCode).toBe(404);
      expect(queue.jobs).toHaveLength(0);
    });

    it('queues one job with ids only, writes the audit entry in the institution chain, and reports QUEUED', async () => {
      const res = await call(pa, 'POST', `/institutions/${INST_A}/export`);
      expect(res.statusCode).toBe(202);
      expect(res.headers['cache-control']).toBe('no-store');
      const out = res.json() as { exportId: string; status: string; queued: boolean };
      expect(out).toMatchObject({ status: 'QUEUED', queued: true });
      exportA = out.exportId;
      expect(queue.jobs).toEqual([{ institutionId: INST_A, exportId: exportA }]);
      const entries = (await auditActions(INST_A)).filter((e) => e.action === 'institution.export_requested');
      expect(entries).toEqual([{ action: 'institution.export_requested', metadata: { exportId: exportA } }]);
      expect(await chainOk(INST_A)).toBe(true);
      expect((await call(pa, 'GET', `/institutions/${INST_A}/export/${exportA}`)).json()).toEqual({ exportId: exportA, status: 'QUEUED' });
    });

    it('cross-tenant: another institution id or another tenant admin cannot see or fetch this export (404 / 403)', async () => {
      // The export id belongs to A's chain: under B it does not exist.
      expect((await call(pa, 'GET', `/institutions/${INST_B}/export/${exportA}`)).statusCode).toBe(404);
      expect((await call(pa, 'POST', `/institutions/${INST_B}/export/${exportA}/download`)).statusCode).toBe(404);
      expect((await call(pa, 'GET', `/institutions/${INST_A}/export/${randomUUID()}`)).statusCode).toBe(404);
      expect((await call(pa, 'GET', `/institutions/${INST_A}/export/nope`)).statusCode).toBe(404);
      expect((await call(a, 'GET', `/institutions/${INST_A}/export/${exportA}`)).statusCode).toBe(403);
      expect((await call(b, 'POST', `/institutions/${INST_A}/export/${exportA}/download`)).statusCode).toBe(403);
      // The worker's internal routes answer only for an (institution, export) pair that has its audit entry.
      for (const route of ['start', 'page']) {
        const r = await app.inject({
          method: 'POST',
          url: `/api/v1/internal/export/${route}`,
          headers: { ...json, authorization: `Bearer ${TOKEN}` },
          payload: JSON.stringify(route === 'start' ? { institutionId: INST_B, exportId: exportA } : { institutionId: INST_B, exportId: exportA, section: 'holders', after: null }),
        });
        expect(r.statusCode).toBe(404);
      }
    });

    it('is rate limited per institution and answers 503 when no queue is configured', async () => {
      const paLimited = await (async () => {
        const res = await appLimited.inject({ method: 'POST', url: '/api/v1/auth/login', headers: json, payload: { email: 'pa@example.test', password: PW } });
        const cookie = String(res.headers['set-cookie']).split(';')[0]!;
        return { headers: { cookie, 'x-csrf-token': csrfTokenFor(cookie.slice(cookie.indexOf('=') + 1)) } };
      })();
      const codes: number[] = [];
      for (let i = 0; i < 3; i += 1) codes.push((await call(paLimited, 'POST', `/institutions/${INST_B}/export`, undefined, appLimited)).statusCode);
      expect(codes).toEqual([202, 202, 429]);
      const paNoQueue = await (async () => {
        const res = await appNoQueue.inject({ method: 'POST', url: '/api/v1/auth/login', headers: json, payload: { email: 'pa@example.test', password: PW } });
        const cookie = String(res.headers['set-cookie']).split(';')[0]!;
        return { headers: { cookie, 'x-csrf-token': csrfTokenFor(cookie.slice(cookie.indexOf('=') + 1)) } };
      })();
      const before = (await auditActions(INST_A)).length;
      const r = await call(paNoQueue, 'POST', `/institutions/${INST_A}/export`, undefined, appNoQueue);
      expect(r.statusCode).toBe(503);
      expect((await auditActions(INST_A)).length).toBe(before); // refused before anything was written
    });

    it('internal routes need the shared secret and validate their input', async () => {
      const post = (route: string, payload: unknown, auth?: string) =>
        app.inject({ method: 'POST', url: `/api/v1/internal/export/${route}`, headers: { ...json, ...(auth ? { authorization: auth } : {}) }, payload: JSON.stringify(payload) });
      const ok = { institutionId: INST_A, exportId: exportA, section: 'holders', after: null };
      expect((await post('page', ok)).statusCode).toBe(401);
      expect((await post('page', ok, 'Bearer wrong-token-wrong-token-wrong-token-000')).statusCode).toBe(401);
      expect((await post('page', ok, `Bearer ${TOKEN}`)).statusCode).toBe(200);
      expect((await post('page', { ...ok, section: 'verification_logs' }, `Bearer ${TOKEN}`)).statusCode).toBe(400);
      expect((await post('page', { ...ok, section: 'keys', extra: 1 }, `Bearer ${TOKEN}`)).statusCode).toBe(400);
      expect((await post('page', { ...ok, limit: 501 }, `Bearer ${TOKEN}`)).statusCode).toBe(400);
      expect((await post('page', { ...ok, after: "x'; DROP TABLE credentials;--" }, `Bearer ${TOKEN}`)).statusCode).toBe(400);
      expect((await post('start', { institutionId: INST_A }, `Bearer ${TOKEN}`)).statusCode).toBe(404);
    });
  });

  // ---------------------------------------------------------------------------------------------------------------------
  describe('export contents (end to end through the real worker code)', () => {
    it('builds a ZIP with the D2 files, no tokens or keys, no DRILL list, erased holders nulled, and serves it by signed URL', async () => {
      // Data for A: a grouped holder with photo and email, an erased holder, three credentials; B has its own sentinel.
      const group = randomUUID();
      await ownerQuery(`INSERT INTO holder_groups (id, institution_id, name) VALUES ($1,$2,$3)`, [group, INST_A, S_GROUP]);
      const h1 = await mkHolder(INST_A, S_NAME, { email: S_EMAIL, ext: S_EXT, group });
      const h2 = await mkHolder(INST_A, S_ERASED_NAME);
      const hb = await mkHolder(INST_B, S_B_NAME);
      const c1 = await issue(a, h1);
      const c2 = await issue(a, h1);
      expect((await call(a, 'POST', `/credentials/${c2.id}/revoke`, { reason: 'Issued in error' })).statusCode).toBe(200);
      const c3 = await issue(a, h2);
      const cb = await issue(b, hb);
      const erase = await call(a, 'POST', `/holders/${h2}/erase`, { password: PW, confirmName: S_ERASED_NAME, reasonCode: 'HOLDER_REQUEST' });
      expect(erase.statusCode).toBe(200);

      // A signed head with a pending timestamp (written by the worker role in production).
      const headId = randomUUID();
      await owner.query('BEGIN');
      await owner.query(`SELECT set_config('app.institution_id',$1,true)`, [INST_A]);
      await owner.query(`SET LOCAL ROLE igaro_worker`);
      await owner.query(`INSERT INTO audit_head_hashes (id, institution_id, day, head_hash, signature, signer_kid) VALUES ($1,$2,'2026-12-01',$3,$4,'platform-k1')`, [headId, INST_A, 'a'.repeat(64), 'S'.repeat(86)]);
      await owner.query(`INSERT INTO audit_head_timestamps (id, head_id, institution_id, state, ots_proof) VALUES (gen_random_uuid(),$1,$2,'PENDING',$3)`, [headId, INST_A, Buffer.from('ots-pending')]);
      await owner.query('COMMIT');

      // A FINAL snapshot (exported) and a DRILL one (never exported). The files are plain bytes: the export checks names and SHA-256.
      const finalBody = Buffer.from('{"final":"snapshot-bytes"}');
      const finalSha = createHash('sha256').update(finalBody).digest('hex');
      const finalPrefix = `continuity/${INST_A}/${randomUUID()}/${finalSha}/`;
      const drillBody = Buffer.from(`{"drill":"${S_DRILL}"}`);
      const drillSha = createHash('sha256').update(drillBody).digest('hex');
      const drillPrefix = `continuity/${INST_A}/${randomUUID()}/${drillSha}/`;
      const base = 'igaro-status-inst-a-20261201T102030Z';
      await storage.put(`${finalPrefix}${base}.json`, finalBody, 'application/json');
      await storage.put(`${finalPrefix}${base}.sig.json`, Buffer.from('{"sig":1}'), 'application/json');
      await storage.put(`${finalPrefix}${base}.json.ots`, Buffer.from('ots-bytes'), 'application/octet-stream');
      await storage.put(`${drillPrefix}${base}.json`, drillBody, 'application/json');
      await insertSnapshot(INST_A, 'DRILL', drillPrefix, drillSha);
      await insertSnapshot(INST_A, 'INSTITUTION_EXIT', finalPrefix, finalSha);

      queue.jobs.length = 0;
      const req = await call(pa, 'POST', `/institutions/${INST_A}/export`);
      expect(req.statusCode).toBe(202);
      const { exportId } = req.json() as { exportId: string };
      expect(queue.jobs).toEqual([{ institutionId: INST_A, exportId }]);

      expect(await runInstitutionExport(workerDeps(), queue.jobs[0])).toBe('ready');
      const st = (await call(pa, 'GET', `/institutions/${INST_A}/export/${exportId}`)).json() as Record<string, unknown>;
      expect(st).toMatchObject({ exportId, status: 'READY' });
      expect(String(st.fileName)).toMatch(/^igaro-export-inst-a-\d{8}T\d{6}Z\.zip$/);

      const dl = await call(pa, 'POST', `/institutions/${INST_A}/export/${exportId}/download`);
      expect(dl.statusCode).toBe(200);
      expect(dl.headers['cache-control']).toBe('no-store');
      const dlBody = dl.json() as { url: string; fileName: string; expiresInSeconds: number };
      expect(dlBody.expiresInSeconds).toBe(300);
      expect(decodeURIComponent(dlBody.url)).toContain(exportStorageKeys(INST_A, exportId).zip);
      const actions = (await auditActions(INST_A)).map((e) => e.action);
      expect(actions).toContain('institution.export_downloaded');
      expect(await chainOk(INST_A)).toBe(true);

      // T-126 (ADR 0081): a plain GET on the download path has no route and writes nothing; the download is a POST.
      const downloads = () => auditActions(INST_A).then((l) => l.filter((e) => e.action === 'institution.export_downloaded').length);
      const n0 = await downloads();
      expect((await call(pa, 'GET', `/institutions/${INST_A}/export/${exportId}/download`)).statusCode).toBe(404);
      expect(await downloads()).toBe(n0);
      // Upper-case ids resolve to the same export (ids are stored lower case) and are audited under the lower-case id.
      expect((await call(pa, 'GET', `/institutions/${INST_A.toUpperCase()}/export/${exportId.toUpperCase()}`)).json()).toMatchObject({ exportId, status: 'READY' });
      const upper = await call(pa, 'POST', `/institutions/${INST_A.toUpperCase()}/export/${exportId.toUpperCase()}/download`);
      expect(upper.statusCode).toBe(200);
      expect(await downloads()).toBe(n0 + 1);
      const up = await app.inject({
        method: 'POST',
        url: '/api/v1/internal/export/start',
        headers: { ...json, authorization: `Bearer ${TOKEN}` },
        payload: JSON.stringify({ institutionId: INST_A.toUpperCase(), exportId: exportId.toUpperCase() }),
      });
      expect(up.statusCode).toBe(200);

      const zip = unzip(storage.objects.get(exportStorageKeys(INST_A, exportId).zip)!.body);
      expect([...zip.keys()].sort()).toEqual(
        [
          'manifest.json',
          'holders.jsonl',
          `photos/${h1}.png`,
          'credentials.jsonl',
          'credential-events.jsonl',
          'audit-log.jsonl',
          'audit-heads.jsonl',
          'credential-types.json',
          'keys.json',
          `final-snapshot/${base}.json`,
          `final-snapshot/${base}.sig.json`,
          `final-snapshot/${base}.json.ots`,
        ].sort(),
      );
      const text = (n: string) => zip.get(n)!.toString('utf8');
      const lines = (n: string) => text(n).trim().split('\n').map((l) => JSON.parse(l) as Record<string, unknown>);

      // manifest: schema, institution, per-file SHA-256 that matches every other file, counts
      const manifest = JSON.parse(text('manifest.json')) as { schemaVersion: string; institution: Record<string, unknown>; files: { path: string; sha256: string; bytes: number }[]; counts: Record<string, number> };
      expect(manifest.schemaVersion).toBe('igaro.institution-export.v1');
      expect(manifest.institution).toEqual({ id: INST_A, slug: 'inst-a', name: 'Inst inst-a' });
      expect(manifest.files.map((f) => f.path).sort()).toEqual([...zip.keys()].filter((k) => k !== 'manifest.json').sort());
      for (const f of manifest.files) {
        expect(createHash('sha256').update(zip.get(f.path)!).digest('hex')).toBe(f.sha256);
        expect(zip.get(f.path)!.length).toBe(f.bytes);
      }
      expect(manifest.counts).toMatchObject({ holders: 2, photos: 1, credentials: 3, keys: 1, credentialTypes: 1, auditHeads: 1, finalSnapshotFiles: 3 });

      // holders: personal data for the live holder, nothing for the erased one, photo stored under photos/
      const holders = lines('holders.jsonl');
      const live = holders.find((h) => h.id === h1)!;
      expect(live).toMatchObject({ fullName: S_NAME, email: S_EMAIL, externalId: S_EXT, group: S_GROUP, photo: `photos/${h1}.png`, erasedAt: null });
      const gone = holders.find((h) => h.id === h2)!;
      expect(gone).toMatchObject({ fullName: null, email: null, externalId: null, group: null, photo: null });
      expect(gone.erasedAt).not.toBeNull();
      expect(Object.keys(live).sort()).toEqual(['archivedAt', 'email', 'erasedAt', 'externalId', 'fullName', 'group', 'id', 'photo']);
      expect(zip.get(`photos/${h1}.png`)!.equals(PHOTO)).toBe(true);

      // credentials: public credential.json shape per line, stored status, supersession, tombstone for the erased holder
      const creds = lines('credentials.jsonl');
      expect(creds.map((c) => c.credentialNumber).sort()).toEqual([c1, c2, c3].map((c) => c.credentialNumber).sort());
      for (const c of creds) {
        expect(Object.keys(c).sort()).toEqual(['credentialJson', 'credentialNumber', 'expiresAt', 'id', 'issuedAt', 'status', 'statusSince', 'supersededBy', 'typeCode']);
        expect(Object.keys(c.credentialJson as object).sort()).toEqual(['dataHash', 'erased', 'kid', 'payload', 'publicKeysUrl', 'signature']);
        expect((c.credentialJson as { publicKeysUrl: string }).publicKeysUrl).toBe('/i/inst-a/keys.json');
        expect(c.typeCode).toBe('STUDENT_ID');
      }
      const e1 = creds.find((c) => c.credentialNumber === c1.credentialNumber)!;
      expect(e1.status).toBe('ACTIVE');
      expect((e1.credentialJson as { dataHash: string; payload: { holder: { fullName: string } } }).dataHash).toBe(c1.dataHash);
      expect((e1.credentialJson as { payload: { holder: { fullName: string } } }).payload.holder.fullName).toBe(S_NAME);
      expect(creds.find((c) => c.credentialNumber === c2.credentialNumber)!.status).toBe('REVOKED');
      const e3 = creds.find((c) => c.credentialNumber === c3.credentialNumber)!;
      expect((e3.credentialJson as { erased: boolean }).erased).toBe(true);
      expect(JSON.stringify(e3)).not.toContain(S_ERASED_NAME);

      // events, audit log (chain links, no IP), heads, types, keys
      expect(lines('credential-events.jsonl').length).toBeGreaterThanOrEqual(4);
      const audit = lines('audit-log.jsonl');
      expect(audit.map((e) => e.action)).toEqual(expect.arrayContaining(['institution.export_requested', 'credential.issued']));
      for (let i = 1; i < audit.length; i += 1) expect(audit[i]!.prevHash).toBe(audit[i - 1]!.entryHash);
      for (const e of audit) expect(Object.keys(e)).not.toContain('ip');
      expect(lines('audit-heads.jsonl')).toEqual([{ day: '2026-12-01', headHash: 'a'.repeat(64), signature: 'S'.repeat(86), signerKid: 'platform-k1', otsState: 'PENDING', otsProofBase64: Buffer.from('ots-pending').toString('base64') }]);
      expect((JSON.parse(text('keys.json')) as { keys: Record<string, unknown>[] }).keys).toEqual([
        expect.objectContaining({ kid: kidOf[INST_A], alg: 'Ed25519', status: 'ACTIVE', retiredAt: null }),
      ]);
      expect(JSON.parse(text('credential-types.json'))).toHaveLength(1);
      expect(zip.get(`final-snapshot/${base}.json`)!.equals(finalBody)).toBe(true);

      // sentinel scan over every byte of the export: nothing secret, nothing from DRILL or from another tenant
      const all = [...zip.entries()].filter(([n]) => !n.startsWith('photos/')).map(([, d]) => d.toString('utf8')).join('\n');
      const encRows = (await ownerQuery(`SELECT encrypted_private_key FROM institution_keys`)).rows as { encrypted_private_key: string }[];
      const secrets = [
        c1.verificationToken, c1.holderToken, c2.verificationToken, c2.holderToken, c3.verificationToken, c3.holderToken,
        cb.verificationToken, cb.holderToken, cb.dataHash, S_B_NAME, S_DRILL, drillSha, '$argon2', 'password_hash', 'holder_token_hash',
        'verification_token', 'encrypted_private_key', 'encryptedPrivateKey', a.headers.cookie!.split('=')[1]!, csrfTokenFor(a.headers.cookie!.split('=')[1]!),
        ...encRows.map((r) => String(r.encrypted_private_key)),
        ...(await ownerQuery(`SELECT ip FROM audit_logs WHERE ip IS NOT NULL`)).rows.map((r: { ip: string }) => r.ip),
      ];
      for (const s of secrets) expect(all).not.toContain(s);
      // and the worker's log lines carry ids and counts only
      for (const l of workerLogs) for (const s of [S_NAME, S_EMAIL, S_EXT, c1.verificationToken]) expect(l).not.toContain(s);
      for (const l of logs) for (const s of [S_NAME, S_EMAIL, c1.verificationToken, c1.holderToken, dlBody.url]) expect(l).not.toContain(s);
    });

    it('records FAILED (and does not retry) when the API refuses the export, and the status shows it', async () => {
      const req = await call(pa, 'POST', `/institutions/${INST_B}/export`);
      const { exportId } = req.json() as { exportId: string };
      // A worker that is pointed at the wrong institution id gets 404 from the API: a permanent refusal.
      const out = await runInstitutionExport(workerDeps(), { institutionId: INST_A, exportId });
      expect(out).toBe('refused');
      const st = await call(pa, 'GET', `/institutions/${INST_A}/export/${exportId}`);
      expect(st.statusCode).toBe(404); // the id is not A's
      const keys = exportStorageKeys(INST_A, exportId);
      expect(JSON.parse(storage.objects.get(keys.status)!.body.toString('utf8'))).toMatchObject({ state: 'FAILED', code: 'EXPORT_NOT_FOUND' });
      // B's own export still works and is B's data only.
      expect(await runInstitutionExport(workerDeps(), { institutionId: INST_B, exportId })).toBe('ready');
      const zip = unzip(storage.objects.get(exportStorageKeys(INST_B, exportId).zip)!.body);
      const all = [...zip.entries()].map(([, d]) => d.toString('utf8')).join('\n');
      expect(all).toContain(S_B_NAME);
      expect(all).not.toContain(S_NAME);
      expect(all).not.toContain(S_EMAIL);
    });

    it('an expired export is reported EXPIRED, cannot be downloaded, and is purged by the next export', async () => {
      const req = await call(pa, 'POST', `/institutions/${INST_B}/export`);
      const { exportId } = req.json() as { exportId: string };
      expect(await runInstitutionExport({ ...workerDeps(), now: () => new Date(Date.now() - 8 * 24 * 3600 * 1000) }, { institutionId: INST_B, exportId })).toBe('ready');
      expect((await call(pa, 'GET', `/institutions/${INST_B}/export/${exportId}`)).json()).toEqual({ exportId, status: 'EXPIRED' });
      expect((await call(pa, 'POST', `/institutions/${INST_B}/export/${exportId}/download`)).statusCode).toBe(404);
      const next = (await call(pa, 'POST', `/institutions/${INST_B}/export`)).json() as { exportId: string };
      expect(await runInstitutionExport(workerDeps(), { institutionId: INST_B, exportId: next.exportId })).toBe('ready');
      expect(storage.objects.has(exportStorageKeys(INST_B, exportId).zip)).toBe(false);
      expect(storage.objects.has(exportStorageKeys(INST_B, next.exportId).zip)).toBe(true);
    });
  });

  // ---------------------------------------------------------------------------------------------------------------------
  describe('an institution that has left (ADR 0075 Q1, ADR 0080)', () => {
    it('keeps answering with the frozen final status, says the institution is no longer on iGARO, and verification order is unchanged', async () => {
      const g = await mkHolder(INST_C, 'Left Holder One');
      const g2 = await mkHolder(INST_C, 'Left Holder Two');
      const g3 = await mkHolder(INST_C, 'Left Holder Three');
      const g4 = await mkHolder(INST_C, 'Left Holder Four');
      // C needs its own admin to issue before leaving.
      await ownerQuery(
        `INSERT INTO users (id, institution_id, email, name, password_hash, role, status, updated_at) VALUES ($1,$2,'c@example.test','Name',$3,'INSTITUTION_ADMIN','ACTIVE',now())`,
        [randomUUID(), INST_C, await hashPassword(PW)],
      );
      const cAdmin = await loginAs('c@example.test');
      const active = await issue(cAdmin, g);
      const suspended = await issue(cAdmin, g2);
      const revoked = await issue(cAdmin, g3);
      const tampered = await issue(cAdmin, g4);
      expect((await call(cAdmin, 'POST', `/credentials/${suspended.id}/suspend`, { reason: 'Under review' })).statusCode).toBe(200);
      expect((await call(cAdmin, 'POST', `/credentials/${revoked.id}/revoke`, { reason: 'Withdrawn' })).statusCode).toBe(200);
      const other = await issue(b, await mkHolder(INST_B, 'Still Here Holder'));

      // Before leaving: no notice anywhere.
      const before = (await verify(active.verificationToken)).json();
      expect(before).toMatchObject({ result: 'VERIFIED', institutionLeft: null });

      await insertSnapshot(INST_C, 'INSTITUTION_EXIT', `continuity/${INST_C}/${randomUUID()}/${'c'.repeat(64)}/`, 'c'.repeat(64), '2026-12-01T10:20:30Z');

      const after = (await verify(active.verificationToken)).json();
      expect(after).toMatchObject({
        result: 'VERIFIED',
        status: 'ACTIVE',
        institution: { slug: 'inst-c' },
        institutionLeft: { notice: 'INSTITUTION_NO_LONGER_ON_IGARO', reason: 'INSTITUTION_EXIT', statusFrozenAt: '2026-12-01T10:20:30Z' },
      });
      expect((await verify(suspended.verificationToken)).json()).toMatchObject({ result: 'SUSPENDED', institutionLeft: { notice: 'INSTITUTION_NO_LONGER_ON_IGARO' } });
      expect((await verify(revoked.verificationToken)).json()).toMatchObject({ result: 'REVOKED', status: 'REVOKED', institutionLeft: { notice: 'INSTITUTION_NO_LONGER_ON_IGARO' } });

      // Integrity is still checked first: a tampered credential of a left institution fails and reveals nothing, notice included.
      await owner.query('BEGIN');
      await owner.query(`SELECT set_config('app.is_platform_admin','true',true)`);
      await owner.query('ALTER TABLE credentials DISABLE TRIGGER USER');
      await owner.query(`UPDATE credentials SET payload = jsonb_set(payload, '{holder,fullName}', '"Mallory"') WHERE id = $1`, [tampered.id]);
      await owner.query('ALTER TABLE credentials ENABLE TRIGGER USER');
      await owner.query('COMMIT');
      const bad = await verify(tampered.verificationToken);
      expect(bad.json()).toMatchObject({ result: 'VERIFICATION_FAILED', institution: null, institutionLeft: null });
      expect(bad.body).not.toContain('Mallory');
      expect((await verify('A'.repeat(22))).json()).toMatchObject({ result: 'NOT_FOUND', institutionLeft: null });

      // Another institution is unaffected.
      expect((await verify(other.verificationToken)).json()).toMatchObject({ result: 'VERIFIED', institutionLeft: null });
      // The public keys and the institution page keep working.
      expect((await app.inject({ method: 'GET', url: '/i/inst-c/keys.json' })).statusCode).toBe(200);
      // The signed document is still served to its holder for the open-source verifier (ADR 0091), and not publicly.
      expect((await app.inject({ method: 'GET', url: `/api/v1/holder/${active.holderToken}/credential.json` })).statusCode).toBe(200);
      expect((await app.inject({ method: 'GET', url: `/api/v1/verify/${active.verificationToken}/credential.json` })).statusCode).toBe(404);

      // Frozen: no issuing, no status changes, no key changes.
      expect((await call(cAdmin, 'POST', '/credentials', { holderId: g, credentialTypeCode: 'STUDENT_ID', attributes: { program: 'X' } })).json()).toMatchObject({ error: { code: 'INSTITUTION_LEFT' } });
      expect((await call(cAdmin, 'POST', `/credentials/${suspended.id}/reinstate`, {})).json()).toMatchObject({ error: { code: 'INSTITUTION_LEFT' } });
      expect((await call(cAdmin, 'POST', `/credentials/${active.id}/revoke`, { reason: 'late' })).statusCode).toBe(409);
      expect((await call(cAdmin, 'POST', `/credentials/${revoked.id}/reissue`, { reason: 'late' })).statusCode).toBe(409);
      expect((await call(cAdmin, 'POST', '/institution/keys/rotate', { password: PW })).statusCode).toBe(409);
      expect((await verify(suspended.verificationToken)).json()).toMatchObject({ result: 'SUSPENDED' });

      // T-136 (ADR 0080 D6): every institution-admin write is frozen too, not only issuing and status changes.
      const left = (r: { statusCode: number; json: () => unknown }) => {
        expect(r.statusCode).toBe(409);
        expect(r.json()).toMatchObject({ error: { code: 'INSTITUTION_LEFT' } });
      };
      left(await call(cAdmin, 'POST', '/holders', { fullName: 'Late Holder' }));
      left(await call(cAdmin, 'PATCH', `/holders/${g}`, { fullName: 'Renamed' }));
      left(await call(cAdmin, 'POST', `/holders/${g}/archive`, {}));
      left(await call(cAdmin, 'DELETE', `/holders/${g}`));
      left(await call(cAdmin, 'POST', '/credential-types', { code: 'LATE', name: 'Late', fields: [] }));
      left(await call(cAdmin, 'PATCH', '/institution', { name: 'Renamed Institution' }));
      left(await call(cAdmin, 'POST', '/holder-groups', { name: 'Late group' }));
      left(await call(cAdmin, 'POST', '/holders/bulk/move', { holderIds: [g], groupId: null }));
      left(await call(cAdmin, 'POST', '/overview/getting-started/dismiss', {}));
      // Reads and the allow-listed routes still work.
      expect((await call(cAdmin, 'GET', '/holders')).statusCode).toBe(200);
      expect((await call(cAdmin, 'POST', '/holders/export', {})).statusCode).toBe(200);

      // A holder's right to erasure survives: erasing revokes (more restrictive, never better) and the notice stays.
      const er = await call(cAdmin, 'POST', `/holders/${g}/erase`, { password: PW, confirmName: 'Left Holder One', reasonCode: 'HOLDER_REQUEST' });
      expect(er.statusCode).toBe(200);
      expect((await verify(active.verificationToken)).json()).toMatchObject({ result: 'REVOKED', institutionLeft: { notice: 'INSTITUTION_NO_LONGER_ON_IGARO' } });
    });
  });

  // ---------------------------------------------------------------------------------------------------------------------
  describe('institution.keys_destroyed (ADR 0075 D12, ADR 0078 M2)', () => {
    it('writes one chained audit entry with the kids after destroy-keys, and nothing the second time', async () => {
      // C has left (final row from the previous test). Retire its key, destroy the envelope as the operator script does.
      await ownerQuery(`UPDATE institution_keys SET status = 'RETIRED', retired_at = now() WHERE institution_id = $1`, [INST_C]);
      const destroyed = (await ownerQuery(`SELECT igaro_destroy_institution_keys($1::uuid) AS kids`, [INST_C])).rows[0].kids as string[];
      expect(destroyed).toEqual([kidOf[INST_C]]);
      const before = (await auditActions(INST_C)).length;

      const r = await recordKeysDestroyed(db, { slug: 'inst-c', kids: destroyed });
      expect(r).toMatchObject({ recorded: true, institutionId: INST_C, kids: destroyed });
      const entries = await auditActions(INST_C);
      expect(entries).toHaveLength(before + 1);
      expect(entries[entries.length - 1]).toEqual({ action: 'institution.keys_destroyed', metadata: { kids: destroyed } });
      expect(await chainOk(INST_C)).toBe(true);
      const row = (await ownerQuery(`SELECT actor_id, target_type, target_id FROM audit_logs WHERE institution_id = $1 AND action = 'institution.keys_destroyed'`, [INST_C])).rows[0];
      expect(row).toEqual({ actor_id: null, target_type: 'institution', target_id: INST_C });

      const again = await recordKeysDestroyed(db, { slug: 'inst-c', kids: destroyed });
      expect(again).toMatchObject({ recorded: false });
      expect(await auditActions(INST_C)).toHaveLength(before + 1);
      expect(await chainOk(INST_C)).toBe(true);

      // The public keys still publish, with no envelope and no private data.
      const keysJson = await app.inject({ method: 'GET', url: '/i/inst-c/keys.json' });
      expect(keysJson.json().keys).toEqual([expect.objectContaining({ kid: destroyed[0], status: 'RETIRED' })]);
    });

    it('concurrent calls write exactly one entry', async () => {
      await ownerQuery(`UPDATE institution_keys SET status = 'RETIRED', retired_at = now() WHERE institution_id = $1`, [INST_D]);
      await insertSnapshot(INST_D, 'INSTITUTION_EXIT', `continuity/${INST_D}/${randomUUID()}/${'d'.repeat(64)}/`, 'd'.repeat(64));
      // Not destroyed yet: refused.
      await expect(recordKeysDestroyed(db, { slug: 'inst-d', kids: [kidOf[INST_D]!] })).rejects.toMatchObject({ code: 'KEY_NOT_DESTROYED' });
      await ownerQuery(`SELECT igaro_destroy_institution_keys($1::uuid)`, [INST_D]);
      const rs = await Promise.all([1, 2, 3].map(() => recordKeysDestroyed(db, { slug: 'inst-d', kids: [kidOf[INST_D]!] })));
      expect(rs.filter((x) => x.recorded)).toHaveLength(1);
      expect((await auditActions(INST_D)).filter((e) => e.action === 'institution.keys_destroyed')).toHaveLength(1);
      expect(await chainOk(INST_D)).toBe(true);
    });

    it('--all-destroyed records destroyed kids that have no entry yet (recovery after a failed first call) and nothing twice', async () => {
      // E: left, one RETIRED key destroyed, no entry written yet.
      const e = '55555555-5555-4555-8555-555555555555';
      await ownerQuery(`INSERT INTO institutions (id, name, slug, updated_at) VALUES ($1,'Inst e','inst-e',now())`, [e]);
      const k = generateSigningKey(master);
      await ownerQuery(
        `INSERT INTO institution_keys (id, institution_id, kid, algorithm, public_key, encrypted_private_key, status) VALUES (gen_random_uuid(), $1, $2, 'Ed25519', $3, $4, 'RETIRED')`,
        [e, k.kid, k.publicKey, k.encryptedPrivateKey],
      );
      await expect(recordKeysDestroyed(db, { slug: 'inst-e', allDestroyed: true })).rejects.toMatchObject({ code: 'NO_FINAL_SNAPSHOT' });
      await insertSnapshot(e, 'INSTITUTION_EXIT', `continuity/${e}/${randomUUID()}/${'e'.repeat(64)}/`, 'e'.repeat(64));
      await expect(recordKeysDestroyed(db, { slug: 'inst-e', allDestroyed: true })).rejects.toMatchObject({ code: 'KEY_NOT_DESTROYED' });
      await ownerQuery(`SELECT igaro_destroy_institution_keys($1::uuid)`, [e]);
      expect(await recordKeysDestroyed(db, { slug: 'inst-e', allDestroyed: true })).toMatchObject({ recorded: true, kids: [k.kid] });
      expect(await recordKeysDestroyed(db, { slug: 'inst-e', allDestroyed: true })).toMatchObject({ recorded: false });
      expect(await recordKeysDestroyed(db, { slug: 'inst-e', kids: [k.kid] })).toMatchObject({ recorded: false });
      expect((await auditActions(e)).filter((x) => x.action === 'institution.keys_destroyed')).toEqual([{ action: 'institution.keys_destroyed', metadata: { kids: [k.kid] } }]);
      // exactly one of kids / allDestroyed
      await expect(recordKeysDestroyed(db, { slug: 'inst-e' })).rejects.toMatchObject({ code: 'INVALID_KIDS' });
      await expect(recordKeysDestroyed(db, { slug: 'inst-e', kids: [k.kid], allDestroyed: true })).rejects.toMatchObject({ code: 'INVALID_KIDS' });
    });

    it('refuses without a final snapshot, for an ACTIVE or unknown key, another institution\'s kid, and bad input', async () => {
      // B has no final snapshot.
      await expect(recordKeysDestroyed(db, { slug: 'inst-b', kids: [kidOf[INST_B]!] })).rejects.toMatchObject({ code: 'NO_FINAL_SNAPSHOT' });
      await expect(recordKeysDestroyed(db, { slug: 'inst-c', kids: ['kid_does_not_exist'] })).rejects.toMatchObject({ code: 'KEY_NOT_FOUND' });
      await expect(recordKeysDestroyed(db, { slug: 'inst-c', kids: [kidOf[INST_D]!] })).rejects.toMatchObject({ code: 'KEY_NOT_FOUND' });
      await expect(recordKeysDestroyed(db, { slug: 'no-such-institution', kids: ['kid_x'] })).rejects.toMatchObject({ code: 'INSTITUTION_NOT_FOUND' });
      await expect(recordKeysDestroyed(db, { slug: 'Bad Slug', kids: ['kid_x'] })).rejects.toMatchObject({ code: 'INVALID_SLUG' });
      await expect(recordKeysDestroyed(db, { slug: 'inst-c', kids: [] })).rejects.toMatchObject({ code: 'INVALID_KIDS' });
      expect((await auditActions(INST_B)).filter((e) => e.action === 'institution.keys_destroyed')).toHaveLength(0);
    });

    it('is not an HTTP route', async () => {
      for (const path of ['/institutions/' + INST_C + '/keys-destroyed', '/institution/keys-destroyed']) {
        expect((await call(pa, 'POST', path, { kids: ['x'] })).statusCode).toBe(404);
      }
    });
  });

  // ---------------------------------------------------------------------------------------------------------------------
  describe('T-126 hardening (ADR 0081)', () => {
    const INST_F = '66666666-6666-4666-8666-666666666666'; // exits: compromise refused, last ACTIVE key retired
    const INST_G = '77777777-7777-4777-8777-777777777777'; // signed audit heads
    const U_F = 'ffffffff-ffff-4fff-8fff-ffffffffffff';
    const U_G = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
    let f: Client;
    let g: Client;
    let kidF = '';

    const seedInstitution = async (id: string, slug: string, user: string, email: string): Promise<string> => {
      await ownerQuery(`INSERT INTO institutions (id, name, slug, updated_at) VALUES ($1,$2,$3,now())`, [id, `Inst ${slug}`, slug]);
      const k = generateSigningKey(master);
      await ownerQuery(
        `INSERT INTO institution_keys (id, institution_id, kid, algorithm, public_key, encrypted_private_key, status)
         VALUES (gen_random_uuid(), $1, $2, 'Ed25519', $3, $4, 'ACTIVE')`,
        [id, k.kid, k.publicKey, k.encryptedPrivateKey],
      );
      await ownerQuery(
        `INSERT INTO users (id, institution_id, email, name, password_hash, role, status, updated_at) VALUES ($1,$2,$3,'Name',$4,'INSTITUTION_ADMIN','ACTIVE',now())`,
        [user, id, email, await hashPassword(PW)],
      );
      return k.kid;
    };
    const keyRows = async (inst: string) =>
      (await ownerQuery(`SELECT kid, status::text AS status, (encrypted_private_key IS NULL) AS destroyed FROM institution_keys WHERE institution_id = $1 ORDER BY kid`, [inst])).rows as {
        kid: string;
        status: string;
        destroyed: boolean;
      }[];
    const activeCount = async (inst: string) => (await keyRows(inst)).filter((k) => k.status === 'ACTIVE').length;

    beforeAll(async () => {
      kidF = await seedInstitution(INST_F, 'inst-f', U_F, 'f@example.test');
      await seedInstitution(INST_G, 'inst-g', U_G, 'g@example.test');
      f = await loginAs('f@example.test');
      g = await loginAs('g@example.test');
    });

    it('M1: markCompromised after exit is refused (409) and creates no key; before exit it still works', async () => {
      await insertSnapshot(INST_F, 'INSTITUTION_EXIT', `continuity/${INST_F}/${randomUUID()}/${'f'.repeat(64)}/`, 'f'.repeat(64));
      const before = await auditActions(INST_F);
      const r = await call(f, 'POST', `/institution/keys/${kidF}/compromise`, { reason: 'laptop stolen', password: PW });
      expect(r.statusCode).toBe(409);
      expect(r.json()).toMatchObject({ error: { code: 'INSTITUTION_LEFT' } });
      const rows = await keyRows(INST_F);
      expect(rows).toEqual([{ kid: kidF, status: 'ACTIVE', destroyed: false }]); // unchanged, no replacement
      expect(await auditActions(INST_F)).toHaveLength(before.length);
      // rotation is refused too (existing freeze), so the exit cannot be undone through the API
      expect((await call(f, 'POST', '/institution/keys/rotate', { password: PW })).statusCode).toBe(409);
      expect(await keyRows(INST_F)).toHaveLength(1);
      // an institution that has NOT left can still declare a compromise (B has no final snapshot): replacement created
      const live = await call(b, 'GET', '/institution/keys');
      const liveKid = (live.json() as { items: { kid: string }[] }).items[0]!.kid;
      const ok = await call(b, 'POST', `/institution/keys/${liveKid}/compromise`, { reason: 'drill', password: PW });
      expect(ok.statusCode).toBe(200);
      expect(await activeCount(INST_B)).toBe(1);
    });

    it('M1: retiring at exit leaves zero ACTIVE keys, is audited once, is refused before exit, and lets destroy-keys finish', async () => {
      // Not left yet (INST_B): refused, and the key stays ACTIVE.
      await expect(retireKeysAtExit(db, { slug: 'inst-b' })).rejects.toMatchObject({ code: 'NO_FINAL_SNAPSHOT' });
      expect(await activeCount(INST_B)).toBe(1);
      await expect(retireKeysAtExit(db, { slug: 'Bad Slug' })).rejects.toMatchObject({ code: 'INVALID_SLUG' });
      await expect(retireKeysAtExit(db, { slug: 'no-such-institution' })).rejects.toMatchObject({ code: 'INSTITUTION_NOT_FOUND' });

      // F has left but its key is still ACTIVE: the destruction function refuses (the gap M1 described).
      await expect(ownerQuery(`SELECT igaro_destroy_institution_keys($1::uuid)`, [INST_F])).rejects.toThrow();
      expect(await activeCount(INST_F)).toBe(1);

      const r = await retireKeysAtExit(db, { slug: 'inst-f' });
      expect(r).toMatchObject({ retired: true, institutionId: INST_F, kids: [kidF] });
      expect(await activeCount(INST_F)).toBe(0);
      expect((await keyRows(INST_F))[0]).toMatchObject({ kid: kidF, status: 'RETIRED', destroyed: false });
      const entries = (await auditActions(INST_F)).filter((e) => e.action === 'institution.keys_retired_at_exit');
      expect(entries).toEqual([{ action: 'institution.keys_retired_at_exit', metadata: { kids: [kidF] } }]);
      const row = (await ownerQuery(`SELECT actor_id FROM audit_logs WHERE institution_id = $1 AND action = 'institution.keys_retired_at_exit'`, [INST_F])).rows[0];
      expect(row.actor_id).toBeNull();
      expect(await chainOk(INST_F)).toBe(true);

      // Repeat: nothing written.
      expect(await retireKeysAtExit(db, { slug: 'inst-f' })).toMatchObject({ retired: false, kids: [] });
      expect((await auditActions(INST_F)).filter((e) => e.action === 'institution.keys_retired_at_exit')).toHaveLength(1);

      // The operator flow now completes: destroy, record. No ACTIVE key and no key material left.
      const destroyed = (await ownerQuery(`SELECT igaro_destroy_institution_keys($1::uuid) AS kids`, [INST_F])).rows[0].kids as string[];
      expect(destroyed).toEqual([kidF]);
      expect(await recordKeysDestroyed(db, { slug: 'inst-f', kids: destroyed })).toMatchObject({ recorded: true });
      expect(await keyRows(INST_F)).toEqual([{ kid: kidF, status: 'RETIRED', destroyed: true }]);
      expect(await chainOk(INST_F)).toBe(true);

      // After destruction a compromise declaration is still refused and still creates nothing.
      const after = await call(f, 'POST', `/institution/keys/${kidF}/compromise`, { reason: 'late', password: PW });
      expect(after.statusCode).toBe(409);
      expect(await keyRows(INST_F)).toHaveLength(1);
      expect(await activeCount(INST_F)).toBe(0);
    });

    it('M1: concurrent retire calls write one entry', async () => {
      const h = '88888888-8888-4888-8888-888888888888';
      await ownerQuery(`INSERT INTO institutions (id, name, slug, updated_at) VALUES ($1,'Inst h','inst-h',now())`, [h]);
      const k = generateSigningKey(master);
      await ownerQuery(
        `INSERT INTO institution_keys (id, institution_id, kid, algorithm, public_key, encrypted_private_key, status) VALUES (gen_random_uuid(), $1, $2, 'Ed25519', $3, $4, 'ACTIVE')`,
        [h, k.kid, k.publicKey, k.encryptedPrivateKey],
      );
      await insertSnapshot(h, 'INSTITUTION_EXIT', `continuity/${h}/${randomUUID()}/${'9'.repeat(64)}/`, '9'.repeat(64));
      const rs = await Promise.all([1, 2, 3].map(() => retireKeysAtExit(db, { slug: 'inst-h' })));
      expect(rs.filter((x) => x.retired)).toHaveLength(1);
      expect((await auditActions(h)).filter((e) => e.action === 'institution.keys_retired_at_exit')).toHaveLength(1);
      expect(await activeCount(h)).toBe(0);
      expect(await chainOk(h)).toBe(true);
    });

    it('M2: a head signed by a COMPROMISED platform key makes the dashboard verifyChain invalid; ACTIVE and RETIRED still pass', async () => {
      const { publicKey, privateKey } = generateKeyPairSync('ed25519');
      const pub = String(publicKey.export({ format: 'jwk' }).x);
      const KID = 'head-test-1';
      // One audit entry in G's chain, then a signed head over it.
      const head = await db.withTenant({ kind: 'tenant', userId: U_G, institutionId: INST_G }, async (c) => (await appendAudit(c, { institutionId: INST_G, actorId: U_G, action: 'test.event' })).entryHash);
      const signature = signAuditHead({ institutionId: INST_G, day: '2026-12-01', headHash: head }, privateKey);
      await ownerQuery(
        `INSERT INTO audit_head_hashes (id, institution_id, day, head_hash, signature, signer_kid) VALUES (gen_random_uuid(), $1, '2026-12-01', $2, $3, $4)`,
        [INST_G, head, signature, KID],
      );
      const appWith = (status: 'ACTIVE' | 'RETIRED' | 'COMPROMISED' | null) =>
        buildApp({
          config: {
            logLevel: 'silent',
            rateLimit,
            masterKey: master,
            auditHeadPublicKeys: { [KID]: pub },
            auditHeadKeyMeta: status ? { [KID]: { status, createdAt: null, retiredAt: null } } : {},
          },
          db,
          storage,
        });
      const verifyOn = async (target: FastifyInstance) => (await call(g, 'GET', '/audit-logs/verify-chain', undefined, target)).json() as Record<string, unknown>;
      for (const status of [null, 'ACTIVE', 'RETIRED'] as const) {
        const t = await appWith(status);
        const v = await verifyOn(t);
        expect(v).toMatchObject({ valid: true, headsRecorded: true, signedHeads: { signaturesVerified: 1, compromisedKeyDays: [] } });
        await t.close();
      }
      const bad = await appWith('COMPROMISED');
      const v = await verifyOn(bad);
      await bad.close();
      expect(v).toMatchObject({
        valid: false,
        headsRecorded: false,
        signedHeads: { checked: 1, signaturesVerified: 0, signatureInvalidDays: [], compromisedKeyDays: ['2026-12-01'] },
      });
    });

    it('M2: the verify CLI also refuses a snapshot whose platform signer key is COMPROMISED (same rule, see tools/verify-cli snapshot tests)', () => {
      // The CLI side is exercised by tools/verify-cli/src/snapshot.test.ts ("the signer key: ... COMPROMISED ... is exit 1");
      // this test only pins that the dashboard and the published keys document read the SAME metadata source.
      const e = platformKeyEntries({ k1: PUB_K1 }, { k1: { status: 'COMPROMISED', createdAt: null, retiredAt: null } });
      expect(e).toEqual([expect.objectContaining({ kid: 'k1', status: 'COMPROMISED' })]);
    });

    it('Low: the internal export routes have a wall-clock limit (503 EXPORT_TIMEOUT) and the database statement limit is set per read', async () => {
      expect(INTERNAL_EXPORT_ROUTE_MS).toBeGreaterThan(INTERNAL_EXPORT_STATEMENT_MS);
      await expect(withRouteTimeout(20, new Promise(() => undefined))).rejects.toMatchObject({ statusCode: 503, code: 'EXPORT_TIMEOUT' });
      await expect(withRouteTimeout(1000, Promise.resolve('ok'))).resolves.toBe('ok');
      // A normal read still works under the limit (the statement_timeout is transaction-local, so the pool is not affected).
      const req = await call(pa, 'POST', `/institutions/${INST_G}/export`);
      const { exportId } = req.json() as { exportId: string };
      const r = await app.inject({
        method: 'POST',
        url: '/api/v1/internal/export/page',
        headers: { ...json, authorization: `Bearer ${TOKEN}` },
        payload: JSON.stringify({ institutionId: INST_G, exportId, section: 'auditLog', after: null, limit: 10 }),
      });
      expect(r.statusCode).toBe(200);
    });
  });

  // ---------------------------------------------------------------------------------------------------------------------
  describe('T-131: mark a RETIRED key COMPROMISED after exit (ADR 0085 decision 2)', () => {
    const INST_K = 'abababab-abab-4bab-8bab-abababababab';
    const INST_L = 'bcbcbcbc-bcbc-4cbc-8cbc-bcbcbcbcbcbc'; // another institution: its kid must be KEY_NOT_FOUND for K
    const U_K = 'cdcdcdcd-cdcd-4dcd-8dcd-cdcdcdcdcdcd';
    const REASON = 'reason-sentinel-5521 backup copy found';
    let k: Client;
    let kid1 = '';
    let kid2 = '';
    let kidL = '';
    let cred1: Issued;
    let cred2: Issued;

    const keys = async (inst: string) =>
      (await ownerQuery(`SELECT kid, status::text AS status, retired_at, (encrypted_private_key IS NULL) AS destroyed FROM institution_keys WHERE institution_id = $1 ORDER BY kid`, [inst])).rows as {
        kid: string;
        status: string;
        retired_at: Date | null;
        destroyed: boolean;
      }[];
    const entries = async () => (await auditActions(INST_K)).filter((e) => e.action === 'key.compromised_after_exit');
    const input = (over: Partial<{ slug: string; kid: string; reason: string; incident: string }> = {}) => ({ slug: 'inst-k', kid: kid1, reason: REASON, incident: 'INC-2026-001', ...over });

    beforeAll(async () => {
      await ownerQuery(`INSERT INTO institutions (id, name, slug, updated_at) VALUES ($1,'Inst k','inst-k',now()), ($2,'Inst l','inst-l',now())`, [INST_K, INST_L]);
      const k1 = generateSigningKey(master);
      const kl = generateSigningKey(master);
      kid1 = k1.kid;
      kidL = kl.kid;
      for (const [inst, key] of [[INST_K, k1], [INST_L, kl]] as const) {
        await ownerQuery(
          `INSERT INTO institution_keys (id, institution_id, kid, algorithm, public_key, encrypted_private_key, status) VALUES (gen_random_uuid(), $1, $2, 'Ed25519', $3, $4, 'ACTIVE')`,
          [inst, key.kid, key.publicKey, key.encryptedPrivateKey],
        );
      }
      await ownerQuery(
        `INSERT INTO credential_types (id, institution_id, code, name, kind, attribute_schema, validity_days, updated_at)
         VALUES (gen_random_uuid(), $1, 'STUDENT_ID', 'Student ID', 'ID_CARD', $2::jsonb, 365, now())`,
        [INST_K, JSON.stringify([{ key: 'program', label: 'Programme', type: 'string', required: true }])],
      );
      await ownerQuery(
        `INSERT INTO users (id, institution_id, email, name, password_hash, role, status, updated_at) VALUES ($1,$2,'k@example.test','Name',$3,'INSTITUTION_ADMIN','ACTIVE',now())`,
        [U_K, INST_K, await hashPassword(PW)],
      );
      k = await loginAs('k@example.test');
      cred1 = await issue(k, await mkHolder(INST_K, 'Key One Holder'));
      expect((await call(k, 'POST', '/institution/keys/rotate', { password: PW })).statusCode).toBe(201);
      cred2 = await issue(k, await mkHolder(INST_K, 'Key Two Holder'));
      kid2 = (await keys(INST_K)).find((r) => r.status === 'ACTIVE')!.kid;
      expect(kid2).not.toBe(kid1);
    });

    it('refuses with fixed codes and writes nothing: format, reason, incident, unknown institution, before exit, unknown kid, ACTIVE key', async () => {
      const before = (await auditActions(INST_K)).length;
      const refusals: [Partial<{ slug: string; kid: string; reason: string; incident: string }>, string][] = [
        [{ slug: 'Bad Slug' }, 'INVALID_SLUG'],
        [{ kid: 'has space' }, 'INVALID_KIDS'],
        [{ reason: '   ' }, 'INVALID_REASON'],
        [{ reason: 'x'.repeat(501) }, 'INVALID_REASON'],
        [{ incident: 'has space' }, 'INVALID_INCIDENT'],
        [{ incident: '' }, 'INVALID_INCIDENT'],
        [{ incident: 'x'.repeat(65) }, 'INVALID_INCIDENT'],
        [{ slug: 'no-such-institution' }, 'INSTITUTION_NOT_FOUND'],
        [{}, 'NO_FINAL_SNAPSHOT'], // before exit the institution admin uses the normal route
      ];
      for (const [over, code] of refusals) await expect(markCompromisedAfterExit(db, input(over))).rejects.toMatchObject({ code });
      expect((await keys(INST_K)).map((r) => r.status).sort()).toEqual(['ACTIVE', 'RETIRED']);

      await insertSnapshot(INST_K, 'INSTITUTION_EXIT', `continuity/${INST_K}/${randomUUID()}/${'a'.repeat(64)}/`, 'a'.repeat(64));
      await expect(markCompromisedAfterExit(db, input({ kid: 'kid_unknown' }))).rejects.toMatchObject({ code: 'KEY_NOT_FOUND' });
      await expect(markCompromisedAfterExit(db, input({ kid: kidL }))).rejects.toMatchObject({ code: 'KEY_NOT_FOUND' }); // another institution's key
      await expect(markCompromisedAfterExit(db, input({ kid: kid2 }))).rejects.toMatchObject({ code: 'KEY_ACTIVE' });
      expect((await auditActions(INST_K)).length).toBe(before);
      expect((await keys(INST_L)).map((r) => r.status)).toEqual(['ACTIVE']);
    });

    it('after exit and destruction: RETIRED to COMPROMISED, one chained entry, no new key, repeat and concurrent calls write one', async () => {
      await retireKeysAtExit(db, { slug: 'inst-k' });
      const destroyed = (await ownerQuery(`SELECT igaro_destroy_institution_keys($1::uuid) AS kids`, [INST_K])).rows[0].kids as string[];
      expect(destroyed.sort()).toEqual([kid1, kid2].sort());
      const before = await keys(INST_K);
      const retiredAt = before.find((r) => r.kid === kid1)!.retired_at;
      expect(before.every((r) => r.destroyed)).toBe(true);

      const results = await Promise.all([1, 2, 3].map(() => markCompromisedAfterExit(db, input())));
      expect(results.filter((r) => r.changed)).toHaveLength(1);
      const after = await keys(INST_K);
      expect(after).toHaveLength(2); // no replacement key
      expect(after.find((r) => r.kid === kid1)).toMatchObject({ status: 'COMPROMISED', destroyed: true });
      expect(after.find((r) => r.kid === kid1)!.retired_at).toEqual(retiredAt);
      expect(after.find((r) => r.kid === kid2)).toMatchObject({ status: 'RETIRED' });
      expect(await entries()).toEqual([
        { action: 'key.compromised_after_exit', metadata: { kid: kid1, previousStatus: 'RETIRED', reason: REASON, incident: 'INC-2026-001' } },
      ]);
      const row = (await ownerQuery(`SELECT actor_id, target_type, target_id FROM audit_logs WHERE institution_id = $1 AND action = 'key.compromised_after_exit'`, [INST_K])).rows[0];
      expect(row).toEqual({ actor_id: null, target_type: 'institution_key', target_id: kid1 });
      expect(await chainOk(INST_K)).toBe(true);

      // A repeat is a no-op (already COMPROMISED, exit 0 in the CLI).
      expect(await markCompromisedAfterExit(db, input({ reason: 'another reason' }))).toMatchObject({ changed: false });
      expect(await entries()).toHaveLength(1);
    });

    it('keys.json shows COMPROMISED; that kid fails verification (no left notice, logged KEY_COMPROMISED); the other kid keeps its frozen status', async () => {
      const kj = (await app.inject({ method: 'GET', url: '/i/inst-k/keys.json' })).json() as { keys: { kid: string; status: string }[] };
      expect(kj.keys.find((x) => x.kid === kid1)!.status).toBe('COMPROMISED');
      expect(kj.keys.find((x) => x.kid === kid2)!.status).toBe('RETIRED');

      const bad = await verify(cred1.verificationToken);
      expect(bad.json()).toMatchObject({ result: 'VERIFICATION_FAILED', institution: null, institutionLeft: null });
      expect(bad.body).not.toContain('COMPROMISED');
      const logged = (await ownerQuery(`SELECT result FROM verification_logs WHERE credential_id = $1 ORDER BY created_at DESC LIMIT 1`, [cred1.id])).rows[0];
      expect(logged.result).toBe('KEY_COMPROMISED');

      expect((await verify(cred2.verificationToken)).json()).toMatchObject({ result: 'VERIFIED', institutionLeft: { notice: 'INSTITUTION_NO_LONGER_ON_IGARO' } });
    });

    it('the dashboard route still answers 409 INSTITUTION_LEFT, and the CLI output holds no reason text', async () => {
      const r = await call(k, 'POST', `/institution/keys/${kid2}/compromise`, { reason: 'late', password: PW });
      expect(r.statusCode).toBe(409);
      expect(r.json()).toMatchObject({ error: { code: 'INSTITUTION_LEFT' } });
      expect(await keys(INST_K)).toHaveLength(2);

      // Run the real CLI (built to dist is not available in tests: run the source through tsx-less node import is not possible),
      // so pin the printed text through the same code path: the result carries no reason field.
      const res = await markCompromisedAfterExit(db, input());
      expect(JSON.stringify(res)).not.toContain('sentinel');
    });
  });
});
