// T-125 (ADR 0075 build task 6, ADR 0077 to 0080): the continuity promise end to end. Skipped when DATABASE_URL is unset.
//
// Scenario, all through the REAL pieces: the API (issue, suspend, revoke, reissue, erase), the worker job `continuity.snapshot`
// (a DRILL as igaro_worker, the FINAL as igaro_continuity, a faked OpenTimestamps calendar), the worker's institution export,
// and then, with the API and the database pool shut down and fetch throwing, the verify CLI reading only files.
//
// White paper s15 / ADR 0075 map:
//   C1 snapshot lists every non-draft credential with the right status, signed, timestamped, FINAL needs igaro_continuity
//   C2 CLI exit codes 0 VALID, 2 EXPIRED, 4 NOT FOUND, 6 REVOKED, 7 SUSPENDED, 8 SUPERSEDED, 0 VALID_WITH_WARNING, erased -> 6
//   C3 exit 1: tampered snapshot / signature, --expect-sha256 mismatch, DRILL without --allow-non-final, key mismatch,
//      a later COMPROMISED institution key, a COMPROMISED platform key, a credential file with one changed byte
//   C4 a second FINAL snapshot is refused (job and database); DRILLs stay possible
//   C5 a DRILL list never appears in an institution export; the FINAL files do
//   C6 sentinel scan: no personal data, token, salt, key or reason in the snapshot files, the proof, the API logs or worker logs
// Every value is a generated test value.
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { crc32, inflateRawSync } from 'node:zlib';
import { Writable } from 'node:stream';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import pg from 'pg';
import pino from 'pino';
import type { FastifyInstance } from 'fastify';
import {
  generateSalt,
  generateSigningKey,
  parseSnapshotSignatureBytes,
  parseStatusSnapshotBytes,
  signCredential,
  snapshotSha256,
  unwrapPrivateKey,
} from '@igaro/core';
import {
  CalendarTimestamper,
  ExportApiError,
  exportStorageKeys,
  headSignerFromEnvelope,
  isCompleteProof,
  runContinuitySnapshot,
  runInstitutionExport,
  type ContinuitySnapshotDeps,
  type InstitutionExportApi,
  type InstitutionExportDeps,
} from '@igaro/worker';
import { buildApp } from './app.js';
import { csrfTokenFor, hashPassword } from './auth.js';
import { Db } from './db.js';
import { MemoryErasureCleanupQueue, MemoryInstitutionExportQueue } from './notifications.js';
import { MemoryObjectStorage } from './storage.js';

const url = process.env.DATABASE_URL;
const migrationsDir = new URL('../../../packages/db/prisma/migrations/', import.meta.url);
type CliMain = (
  argv: readonly string[],
  io: { stdout: (s: string) => void; stderr: (s: string) => void; fetch?: typeof fetch },
) => Promise<number>;
const cliPath = fileURLToPath(new URL('../../../tools/verify-cli/src/cli.ts', import.meta.url));
let cliMainFn: CliMain | undefined;
const cliMain: CliMain = async (argv, io) => {
  cliMainFn ??= ((await import(/* @vite-ignore */ cliPath)) as { main: CliMain }).main;
  return cliMainFn(argv, io);
};

const INST = '51515151-5151-4151-8151-515151515151'; // the main institution
const INST_W = '52525252-5252-4252-8252-525252525252'; // an institution that is SUSPENDED when its snapshot is taken
const U = '53535353-5353-4353-8353-535353535353';
const U_W = '54545454-5454-4454-8454-545454545454';
const U_PA = '55555555-5555-4555-8555-555555555555';
const PW = 'correct horse battery staple';
const TOKEN = 'a-test-only-internal-token-0123456789abcdef';
const json = { 'content-type': 'application/json' };
const BIG = { ipMax: 100000, accountMax: 100000, windowSeconds: 900 };
const CAL = 'https://cal.test';

// Sentinels: none may appear anywhere in a snapshot, its signature, its proof or any log.
const S_NAME = 'Quentin Sentinelwhite-Continuity';
const S_EMAIL = 'qs.continuity9912@example.test';
const S_EXT = 'EXT-CONTINUITY-9912';
const S_PROGRAM = 'PROGRAM-SENTINEL-9912';
const S_REASONS = ['SUSPEND-REASON-SENTINEL-9912', 'REVOKE-REASON-SENTINEL-9912', 'REISSUE-REASON-SENTINEL-9912'];
const PHOTO_SHA = createHash('sha256').update('photo-continuity-e2e').digest('hex');

// A faked OpenTimestamps calendar (same wire shapes as the worker's own tests): a pending receipt, never confirmed here.
const varbytes = (b: Buffer) => Buffer.concat([Buffer.from([b.length]), b]);
const receipt = Buffer.concat([
  Buffer.from([0xf0]),
  varbytes(Buffer.from('nonce')),
  Buffer.from([0x08, 0x00]),
  Buffer.from('83dfe30d2ef90c8e', 'hex'),
  varbytes(varbytes(Buffer.from(CAL))),
]);
const calendarFetch = async (_u: string, init?: { method?: string }) => {
  const status = init?.method === 'POST' ? 200 : 404;
  const body = init?.method === 'POST' ? receipt : Buffer.alloc(0);
  return {
    status,
    ok: status < 300,
    arrayBuffer: async () => body.buffer.slice(body.byteOffset, body.byteOffset + body.length) as ArrayBuffer,
  };
};

/** Minimal ZIP reader for the export (checks every CRC). */
function unzip(buf: Buffer): Map<string, Buffer> {
  const out = new Map<string, Buffer>();
  const eocd = buf.length - 22;
  expect(buf.readUInt32LE(eocd)).toBe(0x06054b50);
  const total = buf.readUInt16LE(eocd + 10);
  let p = buf.readUInt32LE(eocd + 16);
  for (let i = 0; i < total; i += 1) {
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

type Body = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
interface Client {
  headers: Record<string, string>;
}
interface Issued {
  id: string;
  credentialNumber: string;
  verificationToken: string;
  holderToken: string;
  dataHash: string;
  payload: { salt: string };
}

describe.skipIf(!url)('continuity snapshot end to end (needs Postgres)', () => {
  const schema = `t125_${randomBytes(4).toString('hex')}`;
  const master = randomBytes(32);
  const wrap = randomBytes(32);
  const head = generateSigningKey(wrap); // the platform audit-head key (the worker holds it, never an institution key)
  const storage = new MemoryObjectStorage();
  const exportQueue = new MemoryInstitutionExportQueue();
  const apiLogs: string[] = [];
  const workerLines: string[] = [];
  const tmp = mkdtempSync(join(tmpdir(), 'igaro-t125-'));
  const filesDir = join(tmp, 'files'); // everything the offline phase reads
  let owner: pg.Client;
  let pool: pg.Pool;
  let db: Db;
  let app: FastifyInstance;
  let closed = false;
  let a: Client;
  let w: Client;
  let pa: Client;
  let kid = '';

  const logger = pino({ level: 'debug' }, { write: (s: string) => void workerLines.push(s) });
  const deps = (over: Partial<ContinuitySnapshotDeps> = {}): ContinuitySnapshotDeps => ({
    pool,
    signer: headSignerFromEnvelope(head.encryptedPrivateKey, wrap.toString('base64'), head.kid),
    timestamper: new CalendarTimestamper({ calendars: [CAL], fetch: calendarFetch }),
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
    ...over,
  });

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
  const loginAs = async (email: string): Promise<Client> => {
    const res = await app.inject({ method: 'POST', url: '/api/v1/auth/login', headers: json, payload: { email, password: PW } });
    expect(res.statusCode).toBe(200);
    const cookie = String(res.headers['set-cookie']).split(';')[0]!;
    return { headers: { cookie, 'x-csrf-token': csrfTokenFor(cookie.slice(cookie.indexOf('=') + 1)) } };
  };
  const call = (c: Client, method: 'GET' | 'POST', path: string, body?: unknown) =>
    app.inject({
      method,
      url: `/api/v1${path}`,
      headers: { ...c.headers, ...(body === undefined ? {} : json) },
      ...(body === undefined ? {} : { payload: body as Record<string, unknown> }),
    });
  const mkHolder = async (inst: string, name: string, email: string, ext: string) => {
    const id = randomUUID();
    await ownerQuery(
      `INSERT INTO credential_holders (id, institution_id, full_name, external_id, email, photo_key, photo_sha256, updated_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,now())`,
      [id, inst, name, ext, email, `institutions/${inst}/holders/${id}/photo/${PHOTO_SHA}.png`, PHOTO_SHA],
    );
    return id;
  };
  const issue = async (c: Client, holderId: string): Promise<Issued> => {
    const res = await call(c, 'POST', '/credentials', { holderId, credentialTypeCode: 'STUDENT_ID', attributes: { program: S_PROGRAM } });
    expect(res.statusCode, res.body).toBe(201);
    return res.json() as Issued;
  };
  /** The credential.json a holder downloads (holder-token endpoint, ADR 0091), saved for the offline phase. */
  const saveCredential = async (label: string, c: { id: string; holderToken: string }) => {
    const res = await app.inject({ method: 'GET', url: `/api/v1/holder/${c.holderToken}/credential.json` });
    if (res.statusCode === 404) {
      // An erased credential has no holder link any more (uniform 404): its tombstone is what the export carries, read from the DB.
      const row = (await ownerQuery(`SELECT payload, data_hash, signature, issuer_kid, erased_at FROM credentials WHERE id = $1`, [c.id])).rows[0] as
        | { payload: unknown; data_hash: string; signature: string; issuer_kid: string; erased_at: Date | null }
        | undefined;
      expect(row?.erased_at ?? null).not.toBeNull();
      writeFileSync(
        join(filesDir, `${label}.credential.json`),
        JSON.stringify({ payload: row!.payload, dataHash: row!.data_hash, signature: row!.signature, kid: row!.issuer_kid, publicKeysUrl: '/i/cont-e2e/keys.json', erased: true }),
      );
      return;
    }
    expect(res.statusCode).toBe(200);
    writeFileSync(join(filesDir, `${label}.credential.json`), res.body);
  };
  const keysJsonOf = async (slug: string) => (await app.inject({ method: 'GET', url: `/i/${slug}/keys.json` })).body;
  const snapshotRows = async (inst: string) =>
    (
      await ownerQuery(
        `SELECT id, reason, final, snapshot_sha256, credential_count, storage_prefix FROM continuity_snapshots WHERE institution_id = $1 ORDER BY created_at`,
        [inst],
      )
    ).rows as { id: string; reason: string; final: boolean; snapshot_sha256: string; credential_count: number; storage_prefix: string }[];
  const job = (inst: string, reason: string) => ({ institutionId: inst, reason, snapshotId: randomUUID() });
  /** Copy one stored snapshot (three files) into the offline directory and return the snapshot file's path. */
  const downloadSnapshot = (dir: string, prefix: string) => {
    mkdirSync(join(filesDir, dir), { recursive: true });
    let main = '';
    for (const key of [...storage.objects.keys()].filter((k) => k.startsWith(prefix))) {
      const name = key.slice(prefix.length);
      writeFileSync(join(filesDir, dir, name), storage.objects.get(key)!.body);
      if (/\.json$/.test(name) && !/\.sig\.json$/.test(name)) main = join(filesDir, dir, name);
    }
    return main;
  };

  /** The CLI, files only: fetch throws, so any network use is a failure. */
  const runCli = async (cred: string, snap: string, extra: string[] = [], opts: { platformKeys?: string; noExpect?: boolean } = {}) => {
    let out = '';
    const expectArgs = opts.noExpect ? [] : ['--expect-sha256', snapshotSha256(readFileSync(snap))];
    const code = await cliMain(
      [
        join(filesDir, `${cred}.credential.json`),
        '--status-snapshot',
        snap,
        '--platform-keys',
        opts.platformKeys ?? join(filesDir, 'platform-keys.json'),
        ...expectArgs,
        '--json',
        ...extra,
      ],
      {
        stdout: (s) => { out += s; },
        stderr: (s) => { out += s; },
        fetch: (() => { throw new Error('network disabled'); }) as unknown as typeof fetch,
      },
    );
    let parsed: Body = {};
    try { parsed = JSON.parse(out) as Body; } catch { parsed = { raw: out }; }
    return { code, parsed, out };
  };

  // Scenario state.
  const c: Record<string, Issued> = {};
  let finalPrefix = '';
  let drillPrefix = '';
  let wPrefix = '';
  let finalSnap = '';
  let drillSnap = '';
  let wSnap = '';
  let finalSha = '';
  let drillSha = '';

  beforeAll(async () => {
    mkdirSync(filesDir, { recursive: true });
    owner = new pg.Client({ connectionString: url });
    await owner.connect();
    await owner.query(`CREATE SCHEMA "${schema}"`);
    await owner.query(`SET search_path TO "${schema}"`);
    const dirs = readdirSync(migrationsDir, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name).sort();
    for (const d of dirs) await owner.query(readFileSync(new URL(`${d}/migration.sql`, migrationsDir), 'utf8'));
    await owner.query(`GRANT USAGE ON SCHEMA "${schema}" TO igaro_app`);

    for (const [id, slug] of [[INST, 'cont-e2e'], [INST_W, 'cont-warn']] as const) {
      await ownerQuery(`INSERT INTO institutions (id, name, slug, updated_at) VALUES ($1,$2,$3,now())`, [id, `College ${slug}`, slug]);
      const k = generateSigningKey(master);
      if (id === INST) kid = k.kid;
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
    const pwHash = await hashPassword(PW);
    for (const [id, inst, email, role] of [
      [U, INST, 'a@e2e.example.test', 'INSTITUTION_ADMIN'],
      [U_W, INST_W, 'w@e2e.example.test', 'INSTITUTION_ADMIN'],
      [U_PA, null, 'pa@e2e.example.test', 'PLATFORM_ADMIN'],
    ] as const) {
      await ownerQuery(
        `INSERT INTO users (id, institution_id, email, name, password_hash, role, status, updated_at) VALUES ($1,$2,$3,'Name',$4,$5,'ACTIVE',now())`,
        [id, inst, email, pwHash, role],
      );
    }

    db = new Db({ connectionString: url!, max: 8, poolConfig: { options: `-c search_path=${schema} -c role=igaro_app` } });
    pool = new pg.Pool({ connectionString: url, options: `-c search_path=${schema}`, max: 3 });
    const logStream = new Writable({ write(chunk, _e, cb) { apiLogs.push(String(chunk)); cb(); } });
    app = await buildApp({
      config: {
        logLevel: 'debug',
        masterKey: master,
        internalApiToken: TOKEN,
        rateLimit: { login: BIG, reset: BIG, token: { ipMax: 100000, windowSeconds: 900 }, verify: { ipMax: 100000, tokenMax: 100000, windowSeconds: 900 } },
      },
      db,
      logStream,
      storage,
      erasureCleanup: new MemoryErasureCleanupQueue(),
      erasureLimits: { perAdmin: { max: 1000, windowSeconds: 3600 }, perInstitution: { max: 1000, windowSeconds: 86400 } },
      institutionExport: exportQueue,
      exportLimit: { max: 100, windowSeconds: 3600 },
    });
    a = await loginAs('a@e2e.example.test');
    w = await loginAs('w@e2e.example.test');
    pa = await loginAs('pa@e2e.example.test');
  }, 60000);

  afterAll(async () => {
    if (!closed) await app?.close();
    if (!closed) await db?.close();
    await pool?.end().catch(() => undefined);
    rmSync(tmp, { recursive: true, force: true });
    if (!owner) return;
    await owner.query('ROLLBACK').catch(() => undefined);
    await owner.query('RESET search_path');
    await owner.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    await owner.end();
  });

  // ---------------------------------------------------------------------------------------------------------------------
  it('C1: issue, suspend, revoke, reissue and erase through the API', async () => {
    const hActive = await mkHolder(INST, S_NAME, S_EMAIL, S_EXT);
    const h2 = await mkHolder(INST, `${S_NAME} Two`, 'two.' + S_EMAIL, `${S_EXT}-2`);
    const h3 = await mkHolder(INST, `${S_NAME} Three`, 'three.' + S_EMAIL, `${S_EXT}-3`);
    const h4 = await mkHolder(INST, `${S_NAME} Four`, 'four.' + S_EMAIL, `${S_EXT}-4`);
    const h5 = await mkHolder(INST, `${S_NAME} Five`, 'five.' + S_EMAIL, `${S_EXT}-5`);

    c.active = await issue(a, hActive);
    c.suspended = await issue(a, h2);
    c.revoked = await issue(a, h3);
    c.old = await issue(a, h4);
    c.erased = await issue(a, h5);
    expect((await call(a, 'POST', `/credentials/${c.suspended.id}/suspend`, { reason: S_REASONS[0] })).statusCode).toBe(200);
    expect((await call(a, 'POST', `/credentials/${c.revoked.id}/revoke`, { reason: S_REASONS[1] })).statusCode).toBe(200);
    const re = await call(a, 'POST', `/credentials/${c.old.id}/reissue`, { reason: S_REASONS[2], attributes: { program: S_PROGRAM } });
    expect(re.statusCode).toBe(201);
    c.new = (re.json() as { credential: Issued }).credential;
    const er = await call(a, 'POST', `/holders/${h5}/erase`, { password: PW, confirmName: `${S_NAME} Five`, reasonCode: 'HOLDER_REQUEST' });
    expect(er.statusCode).toBe(200);

    for (const [label, cr] of Object.entries(c)) await saveCredential(label, cr);

    // The institution that will be SUSPENDED at snapshot time: one credential, issued while it was fine.
    const hw = await mkHolder(INST_W, `${S_NAME} Warn`, 'warn.' + S_EMAIL, `${S_EXT}-W`);
    c.warn = await issue(w, hw);
    await saveCredential('warn', c.warn);
    await ownerQuery(`UPDATE institutions SET status = 'SUSPENDED' WHERE id = $1`, [INST_W]);
    writeFileSync(join(filesDir, 'keys-main.json'), await keysJsonOf('cont-e2e'));
  });

  it('C1: a DRILL (igaro_worker) and the FINAL (igaro_continuity) are produced; the FINAL needs the continuity login', async () => {
    // Before the drill: platform keys file, as published at /.well-known and in continuity/platform-keys.json.
    writeFileSync(
      join(filesDir, 'platform-keys.json'),
      JSON.stringify({ keys: [{ kid: head.kid, alg: 'Ed25519', publicKey: head.publicKey, status: 'ACTIVE', createdAt: '2026-01-01T00:00:00.000Z', retiredAt: null }] }),
    );

    const dj = job(INST, 'DRILL');
    const d = await runContinuitySnapshot(deps({ assumeRole: 'igaro_worker' }), dj);
    expect(d).toMatchObject({ outcome: 'created', credentialCount: 6 });

    // The worker login cannot write a FINAL row: refused, nothing written.
    const refused = job(INST, 'INSTITUTION_EXIT');
    await expect(runContinuitySnapshot(deps({ assumeRole: 'igaro_worker' }), refused)).rejects.toMatchObject({ code: 'NOT_FINAL_ROLE' });
    expect((await snapshotRows(INST)).filter((r) => r.final)).toHaveLength(0);

    const f = await runContinuitySnapshot(deps(), job(INST, 'INSTITUTION_EXIT'));
    expect(f).toMatchObject({ outcome: 'created', credentialCount: 6 });
    const wf = await runContinuitySnapshot(deps(), job(INST_W, 'INSTITUTION_EXIT'));
    expect(wf.credentialCount).toBe(1);

    const rows = await snapshotRows(INST);
    expect(rows.map((r) => [r.reason, r.final])).toEqual([['DRILL', false], ['INSTITUTION_EXIT', true]]);
    drillPrefix = rows[0]!.storage_prefix;
    finalPrefix = rows[1]!.storage_prefix;
    wPrefix = (await snapshotRows(INST_W))[0]!.storage_prefix;
    drillSha = d.snapshotSha256;
    finalSha = f.snapshotSha256;
    drillSnap = downloadSnapshot('drill', drillPrefix);
    finalSnap = downloadSnapshot('final', finalPrefix);
    wSnap = downloadSnapshot('warn', wPrefix);

    // The FINAL is exactly what the register says, signed by the platform key, with a pending proof.
    const bytes = readFileSync(finalSnap);
    expect(snapshotSha256(bytes)).toBe(finalSha);
    const body = parseStatusSnapshotBytes(bytes);
    expect(body).toMatchObject({ reason: 'INSTITUTION_EXIT', final: true, credentialCount: 6, institution: { id: INST, slug: 'cont-e2e', status: 'ACTIVE' } });
    const statusOf = (n: string) => body.credentials.find((e) => e.credentialNumber === n);
    expect(statusOf(c.active!.credentialNumber)).toMatchObject({ status: 'ACTIVE', erased: false, supersededBy: null });
    expect(statusOf(c.suspended!.credentialNumber)).toMatchObject({ status: 'SUSPENDED' });
    expect(statusOf(c.revoked!.credentialNumber)).toMatchObject({ status: 'REVOKED' });
    expect(statusOf(c.old!.credentialNumber)).toMatchObject({ status: 'SUPERSEDED', supersededBy: c.new!.credentialNumber });
    expect(statusOf(c.new!.credentialNumber)).toMatchObject({ status: 'ACTIVE' });
    expect(statusOf(c.erased!.credentialNumber)).toMatchObject({ status: 'REVOKED', erased: true });
    expect(statusOf(c.active!.credentialNumber)?.dataHash).toBe(c.active!.dataHash);
    expect(parseSnapshotSignatureBytes(readFileSync(finalSnap.replace(/\.json$/, '.sig.json'))).signerKid).toBe(head.kid);
    const ots = readFileSync(`${finalSnap}.ots`);
    expect(isCompleteProof(ots)).toBe(false); // pending: Bitcoin has not confirmed it yet
    expect(body.keys.map((k) => k.kid)).toEqual([kid]);
    const wBody = parseStatusSnapshotBytes(readFileSync(wSnap));
    expect(wBody.institution.status).toBe('SUSPENDED');
  });

  it('C4: a second FINAL snapshot is refused by the job and by the database; DRILLs stay possible', async () => {
    const before = storage.objects.size;
    for (const reason of ['INSTITUTION_EXIT', 'PLATFORM_SHUTDOWN']) {
      const j = job(INST, reason);
      await expect(runContinuitySnapshot(deps(), j)).rejects.toMatchObject({ name: 'ContinuitySnapshotRefusedError', code: 'FINAL_EXISTS' });
      expect([...storage.objects.keys()].some((k) => k.includes(j.snapshotId))).toBe(false);
    }
    expect(storage.objects.size).toBe(before);
    await owner.query('BEGIN');
    await owner.query(`SELECT set_config('app.institution_id',$1,true)`, [INST]);
    await owner.query('SET LOCAL ROLE igaro_continuity');
    await expect(
      owner.query(
        `INSERT INTO continuity_snapshots (id, institution_id, reason, final, as_of, snapshot_sha256, signer_kid, credential_count, storage_prefix)
         VALUES (gen_random_uuid(), $1, 'PLATFORM_SHUTDOWN', true, now(), $2, 'k', 0, 'continuity/x/')`,
        [INST, 'a'.repeat(64)],
      ),
    ).rejects.toMatchObject({ code: '23505' });
    await owner.query('ROLLBACK');
    expect((await snapshotRows(INST)).filter((r) => r.final)).toHaveLength(1);
    expect((await runContinuitySnapshot(deps({ assumeRole: 'igaro_worker' }), job(INST, 'DRILL'))).outcome).toBe('created');
  });

  it('C5: the institution export carries the FINAL snapshot files and never a DRILL list', async () => {
    const req = await call(pa, 'POST', `/institutions/${INST}/export`);
    expect(req.statusCode).toBe(202);
    const post = async <T>(path: string, payload: object): Promise<T> => {
      const r = await app.inject({ method: 'POST', url: `/api/v1/internal/export/${path}`, headers: { ...json, authorization: `Bearer ${TOKEN}` }, payload: JSON.stringify(payload) });
      if (r.statusCode !== 200) throw new ExportApiError(r.statusCode);
      return JSON.parse(r.body) as T;
    };
    const api: InstitutionExportApi = {
      start: (j) => post('start', { institutionId: j.institutionId, exportId: j.exportId }),
      page: (j, section, after, limit) => post('page', { institutionId: j.institutionId, exportId: j.exportId, section, after, limit }),
    };
    const d = deps();
    const exportDeps: InstitutionExportDeps = {
      api,
      storage: d.storage,
      logger: { info: () => undefined, warn: () => undefined, error: () => undefined } as unknown as InstitutionExportDeps['logger'],
    };
    expect(await runInstitutionExport(exportDeps, exportQueue.jobs[exportQueue.jobs.length - 1])).toBe('ready');
    const zip = unzip(storage.objects.get(exportStorageKeys(INST, (req.json() as { exportId: string }).exportId).zip)!.body);
    const snapFiles = [...zip.keys()].filter((k) => k.startsWith('final-snapshot/'));
    expect(snapFiles).toHaveLength(3);
    const exportedJson = zip.get(snapFiles.find((k) => /\.json$/.test(k) && !/\.sig\.json$/.test(k))!)!;
    expect(snapshotSha256(exportedJson)).toBe(finalSha);
    // The DRILL file, its sha, its id and its prefix appear nowhere in the ZIP.
    const drills = (await snapshotRows(INST)).filter((r) => r.reason === 'DRILL');
    expect(drills.length).toBeGreaterThanOrEqual(2);
    const drillBytes = readFileSync(drillSnap);
    for (const [name, data] of zip) {
      expect(data.equals(drillBytes), name).toBe(false);
      const text = data.toString('latin1');
      for (const r of drills) {
        for (const s of [r.snapshot_sha256, r.id, r.storage_prefix]) expect(text, `${name} mentions a DRILL list`).not.toContain(s);
      }
      expect(text).not.toContain(drillSha);
    }
  });

  it('C6: sentinel scan: the snapshot files, the proof and every log hold no personal data, token, salt, key or reason', async () => {
    const all = Object.values(c);
    const secrets = [
      S_NAME, S_EMAIL, S_EXT, S_PROGRAM, PHOTO_SHA, ...S_REASONS,
      ...all.flatMap((x) => [x.payload.salt, x.verificationToken, x.holderToken]),
      head.encryptedPrivateKey, wrap.toString('base64'), master.toString('base64'),
    ];
    const files = [...storage.objects.entries()].filter(([k]) => k.startsWith('continuity/'));
    expect(files.length).toBeGreaterThanOrEqual(9);
    for (const [key, o] of files) {
      for (const text of [o.body.toString('utf8'), o.body.toString('latin1')]) {
        // Credential UUIDs are forbidden in the files (D5); they are fine in logs, which carry ids.
        for (const s of [...secrets, ...all.map((x) => x.id)]) expect(text.includes(s), `${key} leaks a sentinel`).toBe(false);
      }
    }
    const log = [...workerLines, ...apiLogs].join('\n');
    expect(workerLines.join('\n')).toContain('continuity snapshot created');
    for (const s of secrets) expect(log.includes(s), 'log leaks a sentinel').toBe(false);
    const sig = parseSnapshotSignatureBytes(readFileSync(finalSnap.replace(/\.json$/, '.sig.json'))).signature;
    expect(log.includes(sig), 'log leaks the signature').toBe(false);
    // Members of an entry are the allow-list only.
    const body = JSON.parse(readFileSync(finalSnap, 'utf8')) as { credentials: Body[] };
    for (const e of body.credentials) {
      expect(Object.keys(e).sort()).toEqual(['credentialNumber', 'dataHash', 'erased', 'expiresAt', 'issuerKeyId', 'status', 'statusSince', 'supersededBy']);
    }
  });

  it('C3 setup: a key marked COMPROMISED after the snapshot is captured from keys.json; then the whole stack is stopped', async () => {
    // A genuine credential signed by the institution key AFTER the snapshot, so the snapshot does not list it. The API now
    // refuses to issue for an institution that has left (INSTITUTION_LEFT, ADR 0080), so it is inserted as the owner.
    const refused = await call(a, 'POST', '/credentials', { holderId: await mkHolder(INST, `${S_NAME} Late`, 'late.' + S_EMAIL, `${S_EXT}-L`), credentialTypeCode: 'STUDENT_ID', attributes: { program: S_PROGRAM } });
    expect(refused.statusCode).toBe(409);
    expect(refused.json().error.code).toBe('INSTITUTION_LEFT');
    const hl = (await ownerQuery(`SELECT id FROM credential_holders WHERE external_id = $1`, [`${S_EXT}-L`])).rows[0].id as string;
    const typeId = (await ownerQuery(`SELECT id FROM credential_types WHERE institution_id = $1`, [INST])).rows[0].id as string;
    const keyRow = (await ownerQuery(`SELECT encrypted_private_key FROM institution_keys WHERE institution_id = $1`, [INST])).rows[0] as { encrypted_private_key: string };
    const lateId = randomUUID();
    const latePayload = {
      schemaVersion: 'igaro.credential.v1' as const,
      credentialId: lateId,
      credentialNumber: '2026-999001',
      institutionId: INST,
      issuerKeyId: kid,
      credentialType: 'STUDENT_ID',
      holder: { fullName: `${S_NAME} Late`, externalId: `${S_EXT}-L`, photoSha256: PHOTO_SHA },
      attributes: { program: S_PROGRAM },
      issuedAt: '2026-12-22T00:00:00Z',
      expiresAt: '2099-01-01T00:00:00Z',
      salt: generateSalt(),
    };
    const signed = signCredential(latePayload, unwrapPrivateKey(keyRow.encrypted_private_key, master, kid));
    const lateToken = randomBytes(16).toString('base64url');
    const lateHolderToken = randomBytes(16).toString('base64url');
    await owner.query('BEGIN');
    await owner.query(`SELECT set_config('app.is_platform_admin','true',true)`);
    await owner.query(`SELECT set_config('app.institution_id',$1,true)`, [INST]);
    await owner.query(
      `INSERT INTO credentials (id, institution_id, holder_id, type_id, credential_number, status, payload, data_hash, issuer_kid, signature,
         issued_at, expires_at, verification_token, holder_token_hash, updated_at)
       VALUES ($1,$2,$3,$4,'2026-999001','ACTIVE',$5,$6,$7,$8,'2026-12-22T00:00:00Z','2099-01-01T00:00:00Z',$9,$10,now())`,
      [lateId, INST, hl, typeId, JSON.stringify(latePayload), signed.dataHash, kid, signed.signature, lateToken, createHash('sha256').update(lateHolderToken).digest('hex')],
    );
    await owner.query(`INSERT INTO credential_events (id, institution_id, credential_id, type) VALUES (gen_random_uuid(),$1,$2,'ISSUED')`, [INST, lateId]);
    await owner.query('COMMIT');
    await saveCredential('late', { id: lateId, holderToken: lateHolderToken });

    await ownerQuery(`UPDATE institution_keys SET status = 'COMPROMISED', retired_at = now() WHERE institution_id = $1`, [INST]);
    const compromised = await keysJsonOf('cont-e2e');
    expect(JSON.parse(compromised).keys[0].status).toBe('COMPROMISED');
    writeFileSync(join(filesDir, 'keys-compromised.json'), compromised);

    // Stop everything: API and database. From here on only files and the CLI.
    await app.close();
    await db.close();
    await pool.end();
    closed = true;
  });

  // ---------------------------------------------------------------------------------------------------------------------
  describe('C2: offline CLI exit codes against the FINAL snapshot (no API, no database)', () => {
    it.each([
      ['active', 0, 'VALID'],
      ['new', 0, 'VALID'],
      ['revoked', 6, 'REVOKED'],
      ['erased', 6, 'REVOKED'], // erased tombstone file: status of step 6, not ERASED
      ['suspended', 7, 'SUSPENDED'],
      ['old', 8, 'SUPERSEDED'],
    ])('%s -> exit %i (%s)', async (label, code, result) => {
      const r = await runCli(label, finalSnap);
      expect(r.code).toBe(code);
      expect(r.parsed.result).toBe(result);
      expect(r.parsed.snapshot.final).toBe(true);
      expect(r.parsed.snapshot.ots).toBe('COMMITS');
    });

    it('a superseded credential names its replacement in the output', async () => {
      const r = await runCli('old', finalSnap);
      expect(r.out).toContain(c.new!.credentialNumber);
    });

    it('EXPIRED (exit 2): an ACTIVE credential read after its signed expiry; status still wins for a revoked one', async () => {
      const r = await runCli('active', finalSnap, ['--now', '2099-01-01T00:00:00Z']);
      expect(r.code).toBe(2);
      expect(r.parsed.result).toBe('EXPIRED');
      expect((await runCli('revoked', finalSnap, ['--now', '2099-01-01T00:00:00Z'])).code).toBe(6);
    });

    it('NOT FOUND (exit 4): a validly signed credential issued after the snapshot is not in the final list', async () => {
      const r = await runCli('late', finalSnap);
      expect(r.code).toBe(4);
      expect(r.parsed.result).toBe('NOT_FOUND');
      expect(r.parsed.reason).toBe('NOT_IN_SNAPSHOT');
    });

    it("WRONG SNAPSHOT (exit 3): another institution's credential against this snapshot", async () => {
      expect((await runCli('warn', finalSnap)).code).toBe(3);
    });

    it('VALID_WITH_WARNING (exit 0) when the institution was SUSPENDED at the snapshot', async () => {
      const r = await runCli('warn', wSnap);
      expect(r.code).toBe(0);
      expect(r.parsed.result).toBe('VALID_WITH_WARNING');
      expect(r.parsed.reason).toBe('INSTITUTION_SUSPENDED');
    });

    it('--snapshot-sig may name the signature file explicitly; --keys equal to the snapshot keys is accepted', async () => {
      const r = await runCli('active', finalSnap, ['--snapshot-sig', finalSnap.replace(/\.json$/, '.sig.json'), '--keys', join(filesDir, 'keys-main.json')]);
      expect(r.code).toBe(0);
    });

    it('the CLI asks for nothing from the network and prints the snapshot SHA-256 to compare', async () => {
      const r = await runCli('active', finalSnap);
      expect(r.out).toContain(finalSha);
    });
  });

  describe('C3: everything that must give exit 1', () => {
    const tamper = (path: string, mutate: (b: Buffer) => Buffer, name: string) => {
      const dir = mkdtempSync(join(tmp, 'tamper-'));
      const snap = join(dir, name);
      writeFileSync(snap, mutate(readFileSync(path)));
      return snap;
    };
    const base = () => finalSnap.slice(finalSnap.lastIndexOf('/') + 1);
    const copySig = (snap: string) => writeFileSync(snap.replace(/\.json$/, '.sig.json'), readFileSync(finalSnap.replace(/\.json$/, '.sig.json')));

    it('a snapshot with one byte changed (a status flipped REVOKED -> ACTIVE style edit)', async () => {
      const edited = tamper(finalSnap, (b) => Buffer.from(b.toString('utf8').replace('"status":"REVOKED"', '"status":"ACTIVE"')), base());
      copySig(edited);
      // No --expect-sha256 here (it would hash the edited file); since T-133 that needs --trust-platform-key-only.
      const r = await runCli('revoked', edited, ['--trust-platform-key-only'], { noExpect: true });
      expect(r.code).toBe(1);
      expect(r.parsed.reason).toBe('SNAPSHOT_INVALID');
      const flipped = tamper(finalSnap, (b) => { const x = Buffer.from(b); x[x.length - 5] = (x[x.length - 5] as number) ^ 1; return x; }, base());
      copySig(flipped);
      expect((await runCli('active', flipped, ['--trust-platform-key-only'], { noExpect: true })).code).toBe(1);
      // Without the flag or the fingerprint the check is refused (exit 3, T-133).
      expect((await runCli('revoked', edited, [], { noExpect: true })).code).toBe(3);
    });

    it('a tampered signature file, and a signature from another key (not the published platform key)', async () => {
      const dir = mkdtempSync(join(tmp, 'sig-'));
      const snap = join(dir, base());
      writeFileSync(snap, readFileSync(finalSnap));
      const sig = JSON.parse(readFileSync(finalSnap.replace(/\.json$/, '.sig.json'), 'utf8')) as { signature: string };
      sig.signature = (sig.signature[0] === 'A' ? 'B' : 'A') + sig.signature.slice(1);
      writeFileSync(snap.replace(/\.json$/, '.sig.json'), JSON.stringify(sig));
      expect((await runCli('active', snap)).code).toBe(1);

      const other = generateSigningKey(randomBytes(32));
      writeFileSync(
        join(dir, 'other-platform-keys.json'),
        JSON.stringify({ keys: [{ kid: head.kid, alg: 'Ed25519', publicKey: other.publicKey, status: 'ACTIVE', createdAt: null, retiredAt: null }] }),
      );
      expect((await runCli('active', finalSnap, [], { platformKeys: join(dir, 'other-platform-keys.json') })).code).toBe(1);
    });

    it('--expect-sha256 that does not match the file', async () => {
      const r = await cliMainRun(['active'], finalSnap, ['--expect-sha256', 'f'.repeat(64)]);
      expect(r.code).toBe(1);
      expect(r.parsed.reason).toBe('SNAPSHOT_INVALID');
    });

    it('a DRILL list without --allow-non-final; with it the answer is labelled a practice list', async () => {
      const refused = await runCli('active', drillSnap);
      expect(refused.code).toBe(1);
      expect(refused.parsed.reason).toBe('SNAPSHOT_NOT_FINAL');
      const allowed = await runCli('revoked', drillSnap, ['--allow-non-final']);
      expect(allowed.code).toBe(6);
      expect(allowed.parsed.snapshot.final).toBe(false);
      expect(allowed.parsed.snapshot.practiceList).toBe(true);
      let human = '';
      await cliMain(
        [join(filesDir, 'active.credential.json'), '--status-snapshot', drillSnap, '--platform-keys', join(filesDir, 'platform-keys.json'), '--expect-sha256', snapshotSha256(readFileSync(drillSnap)), '--allow-non-final'],
        { stdout: (s) => { human += s; }, stderr: () => undefined, fetch: (() => { throw new Error('network disabled'); }) as unknown as typeof fetch },
      );
      expect(human).toContain('practice list');
    });

    it('a key mismatch: --keys that gives the same kid another public key', async () => {
      const doc = JSON.parse(readFileSync(join(filesDir, 'keys-main.json'), 'utf8')) as { keys: Body[] };
      doc.keys[0]!.publicKey = generateSigningKey(master).publicKey;
      const p = join(filesDir, 'keys-mismatch.json');
      writeFileSync(p, JSON.stringify(doc));
      const r = await runCli('active', finalSnap, ['--keys', p]);
      expect(r.code).toBe(1);
      expect(r.parsed.reason).toBe('KEY_MISMATCH');
    });

    it('a key that was marked COMPROMISED after the snapshot (current keys.json) beats the snapshot', async () => {
      for (const label of ['active', 'revoked']) {
        const r = await runCli(label, finalSnap, ['--keys', join(filesDir, 'keys-compromised.json')]);
        expect(r.code, label).toBe(1);
        expect(r.parsed.result).toBe('VERIFICATION_FAILED');
      }
    });

    it('a platform key later marked COMPROMISED', async () => {
      const p = join(filesDir, 'platform-keys-compromised.json');
      writeFileSync(p, JSON.stringify({ keys: [{ kid: head.kid, alg: 'Ed25519', publicKey: head.publicKey, status: 'COMPROMISED', createdAt: '2026-01-01T00:00:00.000Z', retiredAt: '2026-12-21T00:00:00.000Z' }] }));
      const r = await runCli('active', finalSnap, [], { platformKeys: p });
      expect(r.code).toBe(1);
      expect(r.parsed.reason).toBe('SNAPSHOT_INVALID');
    });

    it('a credential file with one changed byte (integrity is checked before status)', async () => {
      const d = JSON.parse(readFileSync(join(filesDir, 'revoked.credential.json'), 'utf8')) as Body;
      d.dataHash = (d.dataHash[0] === 'a' ? 'b' : 'a') + d.dataHash.slice(1);
      writeFileSync(join(filesDir, 'flipped.credential.json'), JSON.stringify(d));
      const r = await runCli('flipped', finalSnap);
      expect(r.code).toBe(1);
      expect(r.parsed.result).toBe('VERIFICATION_FAILED');
    });
  });

  // Helper kept at the bottom so the test bodies read top-down.
  async function cliMainRun(creds: string[], snap: string, args: string[]) {
    let out = '';
    const code = await cliMain(
      [join(filesDir, `${creds[0]}.credential.json`), '--status-snapshot', snap, '--platform-keys', join(filesDir, 'platform-keys.json'), '--json', ...args],
      { stdout: (s) => { out += s; }, stderr: (s) => { out += s; }, fetch: (() => { throw new Error('network disabled'); }) as unknown as typeof fetch },
    );
    return { code, parsed: JSON.parse(out) as Body };
  }
});
