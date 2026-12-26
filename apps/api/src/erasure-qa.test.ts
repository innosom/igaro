// QA tests for holder erasure (T-110, ADR 0069, docs/acceptance/holder-erasure.md). Skipped when DATABASE_URL is unset.
// Adds what holder-erasure.test.ts (E1-E5, E7, E9-E11b, E14b, E24, E25), packages/db/src/holder-erasure.test.ts (E15-E19)
// and apps/worker/src/erasure-cleanup.integration.test.ts (E6, E8) do not cover:
//   E12 tombstone member edited (superuser)            -> VERIFICATION_FAILED + ops alert (white paper s15 tamper)
//   E13 tombstone/erased_at/status mismatches          -> VERIFICATION_FAILED + ops alert, never VERIFIED
//   E14 key marked COMPROMISED after erasure           -> VERIFICATION_FAILED
//   E20 downloaded erased credential.json + keys.json  -> igaro-verify offline: ERASED, exit 5; COMPROMISED -> exit 1
//   E25 the erasure run's logs                          -> no password, typed name, holder data, salt, token
// Runs as igaro_app (RLS on) in a scratch schema. Every value is a generated test value.
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Writable } from 'node:stream';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import pg from 'pg';
import type { FastifyInstance } from 'fastify';
import { generateSigningKey } from '@igaro/core';
import { buildApp } from './app.js';
import { csrfTokenFor, hashPassword } from './auth.js';
import { Db } from './db.js';
import { MemoryErasureCleanupQueue, MemoryOpsAlertQueue } from './notifications.js';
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

const INST = '31313131-3131-4131-8131-313131313131';
const USER = '32323232-3232-4232-8232-323232323232';
const PW = 'correct horse battery staple';
const json = { 'content-type': 'application/json' };
const BIG = { ipMax: 100000, accountMax: 100000, windowSeconds: 900 };
const S_NAME = 'Perpetua Wrenfield-QaSentinel';
const S_EMAIL = 'pw.qasentinel4419@example.test';
const S_EXT = 'EXT-QASENTINEL-4419';
const PHOTO_SHA = createHash('sha256').update('photo-erasure-qa').digest('hex');
const TYPED = '  PERPETUA   wrenfield-qasentinel ';

type Body = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
interface Issued { id: string; verificationToken: string; holderToken: string; dataHash: string; payload: { salt: string } }

describe.skipIf(!url)('holder erasure QA (needs Postgres)', () => {
  const schema = `t110_${randomBytes(4).toString('hex')}`;
  const master = randomBytes(32);
  const logs: string[] = [];
  const tmp = mkdtempSync(join(tmpdir(), 'igaro-t110-'));
  const opsAlerts = new MemoryOpsAlertQueue();
  let owner: pg.Client;
  let db: Db;
  let app: FastifyInstance;
  let cookieHeaders: Record<string, string>;

  const ownerQuery = async (sql: string, params: unknown[] = [], bypass = false) => {
    await owner.query('BEGIN');
    try {
      await owner.query(`SELECT set_config('app.is_platform_admin','true',true)`);
      if (bypass) await owner.query('ALTER TABLE credentials DISABLE TRIGGER USER');
      const r = await owner.query(sql, params);
      if (bypass) await owner.query('ALTER TABLE credentials ENABLE TRIGGER USER');
      await owner.query('COMMIT');
      return r;
    } catch (e) {
      await owner.query('ROLLBACK');
      throw e;
    }
  };
  const post = (path: string, body: unknown) =>
    app.inject({ method: 'POST', url: `/api/v1${path}`, headers: { ...cookieHeaders, ...json }, payload: body as Record<string, unknown> });
  const mkHolder = async () => {
    const id = randomUUID();
    await ownerQuery(
      `INSERT INTO credential_holders (id, institution_id, full_name, external_id, email, photo_key, photo_sha256, updated_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,now())`,
      [id, INST, S_NAME, `${S_EXT}-${id.slice(0, 8)}`, S_EMAIL, `institutions/${INST}/holders/${id}/photo/${PHOTO_SHA}.png`, PHOTO_SHA],
    );
    return id;
  };
  const issue = async (holderId: string) => {
    const res = await post('/credentials', { holderId, credentialTypeCode: 'STUDENT_ID', attributes: { program: 'Astrophysics' } });
    expect(res.statusCode).toBe(201);
    return res.json() as Issued;
  };
  /** Issue for a fresh holder and erase it through the API (the credential ends REVOKED and erased). */
  const erased = async () => {
    const h = await mkHolder();
    const c = await issue(h);
    const res = await post(`/holders/${h}/erase`, { password: PW, confirmName: TYPED, reasonCode: 'HOLDER_REQUEST' });
    expect(res.statusCode).toBe(200);
    return { h, c };
  };
  const verify = async (token: string) => (await app.inject({ method: 'GET', url: `/api/v1/verify/${token}` })).json() as Body;
  const tamper = (sql: string, id: string) => ownerQuery(`UPDATE credentials SET ${sql} WHERE id = $1`, [id], true);
  const expectFailed = async (c: Issued) => {
    opsAlerts.jobs.length = 0;
    const b = await verify(c.verificationToken);
    expect(b.result).toBe('VERIFICATION_FAILED');
    expect(b.holder ?? null).toBeNull();
    expect(opsAlerts.jobs).toEqual([{ kind: 'VERIFICATION_FAILED', institutionId: INST, credentialId: c.id }]);
  };
  const keysJson = async () => (await app.inject({ method: 'GET', url: '/i/inst-qa/keys.json' })).body;
  const runCli = async (c: Issued) => {
    // Owner decision 8 (ADR 0091): the holder route 404s for an erased credential, so the file (the tombstone, as in the export)
    // is read from the DB. The old public address is gone.
    const row = (await ownerQuery(`SELECT payload, data_hash, signature, issuer_kid, erased_at FROM credentials WHERE id = $1`, [c.id])).rows[0];
    const cred = { body: JSON.stringify({ payload: row.payload, dataHash: row.data_hash, signature: row.signature, kid: row.issuer_kid, publicKeysUrl: '/i/inst-qa/keys.json', erased: row.erased_at !== null }) };
    expect((await app.inject({ method: 'GET', url: `/api/v1/verify/${c.verificationToken}/credential.json` })).statusCode).toBe(404);
    if (row.erased_at !== null) expect((await app.inject({ method: 'GET', url: `/api/v1/holder/${c.holderToken}/credential.json` })).statusCode).toBe(404);
    const dir = mkdtempSync(join(tmp, 'run-'));
    writeFileSync(join(dir, 'credential.json'), cred.body);
    writeFileSync(join(dir, 'keys.json'), await keysJson());
    let out = '';
    const code = await cliMain([join(dir, 'credential.json'), '--keys', join(dir, 'keys.json'), '--json'], {
      stdout: (s) => { out += s; },
      stderr: () => undefined,
      fetch: (() => { throw new Error('network disabled'); }) as unknown as typeof fetch,
    });
    return { code, parsed: JSON.parse(out) as Body, credText: cred.body };
  };

  beforeAll(async () => {
    owner = new pg.Client({ connectionString: url });
    await owner.connect();
    await owner.query(`CREATE SCHEMA "${schema}"`);
    await owner.query(`SET search_path TO "${schema}"`);
    const dirs = readdirSync(migrationsDir, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name).sort();
    for (const d of dirs) await owner.query(readFileSync(new URL(`${d}/migration.sql`, migrationsDir), 'utf8'));
    await owner.query(`GRANT USAGE ON SCHEMA "${schema}" TO igaro_app`);
    await ownerQuery(`INSERT INTO institutions (id, name, slug, updated_at) VALUES ($1,'Inst QA','inst-qa',now())`, [INST]);
    const k = generateSigningKey(master);
    await ownerQuery(
      `INSERT INTO institution_keys (id, institution_id, kid, algorithm, public_key, encrypted_private_key, status)
       VALUES (gen_random_uuid(), $1, $2, 'Ed25519', $3, $4, 'ACTIVE')`,
      [INST, k.kid, k.publicKey, k.encryptedPrivateKey],
    );
    await ownerQuery(
      `INSERT INTO credential_types (id, institution_id, code, name, kind, attribute_schema, validity_days, updated_at)
       VALUES (gen_random_uuid(), $1, 'STUDENT_ID', 'Student ID', 'ID_CARD', $2::jsonb, 365, now())`,
      [INST, JSON.stringify([{ key: 'program', label: 'Programme', type: 'string', required: true }])],
    );
    await ownerQuery(
      `INSERT INTO users (id, institution_id, email, name, password_hash, role, status, updated_at)
       VALUES ($1,$2,'qa@example.test','Name',$3,'INSTITUTION_ADMIN','ACTIVE',now())`,
      [USER, INST, await hashPassword(PW)],
    );
    db = new Db({ connectionString: url!, max: 8, poolConfig: { options: `-c search_path=${schema} -c role=igaro_app` } });
    const logStream = new Writable({ write(chunk, _e, cb) { logs.push(String(chunk)); cb(); } });
    app = await buildApp({
      config: { logLevel: 'debug', masterKey: master, rateLimit: { login: BIG, reset: BIG, token: { ipMax: 100000, windowSeconds: 900 }, verify: { ipMax: 100000, tokenMax: 100000, windowSeconds: 900 } } },
      db,
      logStream,
      storage: new MemoryObjectStorage(),
      opsAlerts,
      erasureCleanup: new MemoryErasureCleanupQueue(),
      erasureLimits: { perAdmin: { max: 1000, windowSeconds: 3600 }, perInstitution: { max: 1000, windowSeconds: 86400 } },
    });
    const res = await app.inject({ method: 'POST', url: '/api/v1/auth/login', headers: json, payload: { email: 'qa@example.test', password: PW } });
    expect(res.statusCode).toBe(200);
    const cookie = String(res.headers['set-cookie']).split(';')[0]!;
    cookieHeaders = { cookie, 'x-csrf-token': csrfTokenFor(cookie.slice(cookie.indexOf('=') + 1)) };
  });

  afterAll(async () => {
    await app?.close();
    await db?.close();
    rmSync(tmp, { recursive: true, force: true });
    if (!owner) return;
    await owner.query('ROLLBACK').catch(() => undefined);
    await owner.query('RESET search_path');
    await owner.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    await owner.end();
  });

  describe('E12: an edited tombstone member fails verification and alerts', () => {
    const cases: Array<[string, string]> = [
      ['dataHash', `payload = jsonb_set(payload, '{dataHash}', '"${'0'.repeat(64)}"')`],
      ['credentialId', `payload = jsonb_set(payload, '{credentialId}', '"${randomUUID()}"')`],
      ['issuerKeyId', `payload = jsonb_set(payload, '{issuerKeyId}', '"other-kid"')`],
      ['schemaVersion', `payload = jsonb_set(payload, '{schemaVersion}', '"igaro.credential.erased.v2"')`],
      ['an extra holder member', `payload = payload || '{"holder":{"fullName":"Mallory"}}'::jsonb`],
    ];
    it.each(cases)('%s', async (_n, sql) => {
      const { c } = await erased();
      expect((await verify(c.verificationToken)).result).toBe('REVOKED'); // sound before the edit
      await tamper(sql, c.id);
      await expectFailed(c);
    });
  });

  describe('E13: a tombstone and erased_at must agree, and never verify', () => {
    it('a tombstone on a row with erased_at NULL', async () => {
      const { c } = await erased();
      await tamper(`erased_at = NULL`, c.id);
      await expectFailed(c);
    });
    it('a v1 payload on a row with erased_at set', async () => {
      const c = await issue(await mkHolder());
      expect((await post(`/credentials/${c.id}/revoke`, { reason: 'qa' })).statusCode).toBe(200);
      await tamper(`erased_at = now()`, c.id);
      await expectFailed(c);
    });
    it('a tombstone on an ACTIVE row (status forced back by a superuser)', async () => {
      const { c } = await erased();
      await tamper(`status = 'ACTIVE'`, c.id);
      opsAlerts.jobs.length = 0;
      const b = await verify(c.verificationToken);
      expect(b.result).toBe('VERIFICATION_FAILED');
      expect(opsAlerts.jobs).toHaveLength(1);
    });
  });

  it('E20: igaro-verify on the downloaded erased credential.json, network disabled, gives ERASED exit 5; a one-byte change fails', async () => {
    const { c } = await erased();
    const r = await runCli(c);
    expect(r.code).toBe(5);
    expect(r.parsed.result).toBe('ERASED');
    expect(r.credText).not.toContain(S_NAME);
    expect(r.credText).not.toContain(c.payload.salt);
    const d = JSON.parse(r.credText) as Body;
    d.dataHash = (d.dataHash[0] === 'a' ? 'b' : 'a') + d.dataHash.slice(1);
    const dir = mkdtempSync(join(tmp, 'flip-'));
    writeFileSync(join(dir, 'credential.json'), JSON.stringify(d));
    writeFileSync(join(dir, 'keys.json'), await keysJson());
    let out = '';
    const code = await cliMain([join(dir, 'credential.json'), '--keys', join(dir, 'keys.json'), '--json'], { stdout: (s) => { out += s; }, stderr: () => undefined });
    expect(code).toBe(1);
    expect(JSON.parse(out).result).toBe('VERIFICATION_FAILED');
  });

  it('E25: the logs of the whole erasure run hold no password, typed name, holder data, salt or token', async () => {
    const { c } = await erased();
    await verify(c.verificationToken);
    const text = logs.join('\n');
    expect(text.length).toBeGreaterThan(0);
    const secrets = [PW, S_NAME, S_EMAIL, S_EXT, TYPED.trim(), 'qasentinel', c.payload.salt, c.verificationToken, c.holderToken, cookieHeaders.cookie!.split('=')[1]!, cookieHeaders['x-csrf-token']!];
    for (const [i, s] of secrets.entries()) expect(text, `log contains secret #${i}`).not.toContain(s);
    expect(text.toLowerCase()).not.toContain('privatekey');
  });

  // Last on purpose: COMPROMISED is final (a key cannot be reactivated), so it ends the usefulness of the institution's key.
  it('E14/E20: a key marked COMPROMISED after the erasure gives VERIFICATION_FAILED on the API and exit 1 offline', async () => {
    const { c } = await erased();
    expect((await runCli(c)).code).toBe(5);
    await ownerQuery(`UPDATE institution_keys SET status = 'COMPROMISED', retired_at = now() WHERE institution_id = $1`, [INST]);
    expect((await verify(c.verificationToken)).result).toBe('VERIFICATION_FAILED');
    expect((await runCli(c)).code).toBe(1);
  });
});
