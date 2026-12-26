// Integration tests for holder erasure (T-108, ADR 0069, docs/acceptance/holder-erasure.md): E1-E5, E7, E9-E11b, E14b,
// E24, E25 plus the HOLDER_ERASED write paths. Skipped when DATABASE_URL is unset. Runs as igaro_app (RLS on) in a scratch
// schema. Every value below is a generated test value; the sentinels are unique strings searched for in a full dump.
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { Writable } from 'node:stream';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import pg from 'pg';
import type { FastifyInstance } from 'fastify';
import { buildCredentialTombstone, canonicalTombstone, generateSigningKey, tombstoneSha256, type CredentialPayloadV1 } from '@igaro/core';
import { verifyAuditChain } from './audit.js';
import { buildApp } from './app.js';
import { csrfTokenFor, hashPassword } from './auth.js';
import { Db } from './db.js';
import { normaliseConfirmName, parseErasureBody } from './holder-erasure.js';
import { MemoryErasureCleanupQueue, MemoryHolderDeliveryQueue, MemoryOpsAlertQueue } from './notifications.js';
import { MemoryObjectStorage } from './storage.js';
import { PNG } from './test-images.js';

const url = process.env.DATABASE_URL;
const migrationsDir = new URL('../../../packages/db/prisma/migrations/', import.meta.url);

const INST_A = '11111111-1111-4111-8111-111111111111';
const INST_B = '22222222-2222-4222-8222-222222222222';
const U_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const U_A2 = 'a2a2a2a2-a2a2-4a2a-8a2a-a2a2a2a2a2a2';
const U_B = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const U_PA = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const MISSING = '99999999-9999-4999-8999-999999999999';
const PW = 'correct horse battery staple';
const WRONG = 'definitely the wrong passphrase';
const json = { 'content-type': 'application/json' };
const BIG = { ipMax: 100000, accountMax: 100000, windowSeconds: 900 };
const rateLimit = { login: BIG, reset: BIG, token: { ipMax: 100000, windowSeconds: 900 }, verify: { ipMax: 100000, tokenMax: 100000, windowSeconds: 900 } };
const PHOTO_SHA = createHash('sha256').update('photo-erasure-test').digest('hex');

// Sentinels (T-096 rule): unique values that must not occur anywhere after the erasure.
const S_NAME = 'Zebulon Quillfeather-Sentinel';
const S_EMAIL = 'zq.sentinel7731@example.test';
const S_EXT = 'EXT-SENTINEL-7731';
const S_ATTR = 'Sentinel Astrophysics Programme';
const TYPED = '  ZEBULON   quillfeather-SENTINEL ';

interface Client {
  headers: Record<string, string>;
}

describe('erasure body parsing (unit)', () => {
  it('accepts exactly password, confirmName and a fixed reason code', () => {
    const ok = { password: 'x', confirmName: 'n', reasonCode: 'HOLDER_REQUEST' };
    expect(parseErasureBody(ok)).toEqual(ok);
    expect(() => parseErasureBody({ ...ok, extra: 1 })).toThrow();
    expect(() => parseErasureBody({ ...ok, reasonCode: 'because' })).toThrow();
    expect(() => parseErasureBody({ ...ok, reasonCode: undefined })).toThrow();
    expect(() => parseErasureBody({ ...ok, password: '' })).toThrow();
    expect(() => parseErasureBody({ ...ok, confirmName: 5 })).toThrow();
    expect(() => parseErasureBody(null)).toThrow();
    expect(normaliseConfirmName('  ÉLodie   DUPONT ')).toBe(normaliseConfirmName('Élodie Dupont'));
    expect(normaliseConfirmName('é')).toBe(normaliseConfirmName('é'));
  });
});

describe.skipIf(!url)('holder erasure (needs Postgres)', () => {
  const schema = `t108_${randomBytes(4).toString('hex')}`;
  const master = randomBytes(32);
  let owner: pg.Client;
  let db: Db;
  let app: FastifyInstance;
  let appLimited: FastifyInstance;
  let a: Client;
  let a2: Client;
  let b: Client;
  let pa: Client;
  const logs: string[] = [];
  const queue = new MemoryErasureCleanupQueue();
  const opsAlerts = new MemoryOpsAlertQueue();
  const storage = new MemoryObjectStorage();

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
  const loginAs = async (target: FastifyInstance, email: string): Promise<Client> => {
    const res = await target.inject({ method: 'POST', url: '/api/v1/auth/login', headers: json, payload: { email, password: PW } });
    expect(res.statusCode).toBe(200);
    const cookie = String(res.headers['set-cookie']).split(';')[0]!;
    return { headers: { cookie, 'x-csrf-token': csrfTokenFor(cookie.slice(cookie.indexOf('=') + 1)) } };
  };
  const call = (c: Client | null, method: 'GET' | 'POST' | 'PATCH' | 'DELETE', path: string, body?: unknown, target: FastifyInstance = app) =>
    target.inject({
      method,
      url: `/api/v1${path}`,
      headers: { ...(c?.headers ?? {}), ...(body === undefined ? {} : json) },
      ...(body === undefined ? {} : { payload: body as Record<string, unknown> }),
    });
  const erase = (c: Client | null, id: string, over: Record<string, unknown> = {}, target: FastifyInstance = app) =>
    call(c, 'POST', `/holders/${id}/erase`, { password: PW, confirmName: typedName(id), reasonCode: 'HOLDER_REQUEST', ...over }, target);
  /** The holder's name typed with different case and extra spaces (the match is case and whitespace insensitive). */
  const names = new Map<string, string>();
  const typedName = (id: string): string => {
    const n = names.get(id) ?? 'unknown';
    return n === S_NAME ? TYPED : `  ${n.toUpperCase().split(' ').join('   ')} `;
  };

  const mkHolder = async (inst = INST_A, over: { name?: string; ext?: string | null; email?: string | null } = {}) => {
    const id = randomUUID();
    const name = over.name ?? `Holder ${randomBytes(4).toString('hex')}`;
    names.set(id, name);
    await ownerQuery(
      `INSERT INTO credential_holders (id, institution_id, full_name, external_id, email, photo_key, photo_sha256, updated_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,now())`,
      [
        id,
        inst,
        name,
        over.ext === undefined ? `EXT-${randomBytes(5).toString('hex')}` : over.ext,
        over.email === undefined ? null : over.email,
        `institutions/${inst}/holders/${id}/photo/${PHOTO_SHA}.png`,
        PHOTO_SHA,
      ],
    );
    return id;
  };
  interface Issued {
    id: string;
    credentialNumber: string;
    dataHash: string;
    payload: CredentialPayloadV1;
    verificationToken: string;
    holderToken: string;
  }
  const issue = async (c: Client, holderId: string, program = 'Computer Science'): Promise<Issued> => {
    const res = await call(c, 'POST', '/credentials', { holderId, credentialTypeCode: 'STUDENT_ID', attributes: { program } });
    expect(res.statusCode).toBe(201);
    return res.json() as Issued;
  };
  const holderRow = async (id: string) => (await ownerQuery(`SELECT * FROM credential_holders WHERE id = $1`, [id])).rows[0] as Record<string, unknown>;
  const credRow = async (id: string) => (await ownerQuery(`SELECT * FROM credentials WHERE id = $1`, [id])).rows[0] as Record<string, unknown>;
  const events = async (id: string) =>
    (await ownerQuery(`SELECT type, payload FROM credential_events WHERE credential_id = $1 ORDER BY seq`, [id])).rows as { type: string; payload: Record<string, unknown> }[];
  const auditsFor = async (action: string, target: string) =>
    (await ownerQuery(`SELECT metadata FROM audit_logs WHERE action = $1 AND target_id = $2 ORDER BY seq`, [action, target])).rows as { metadata: Record<string, unknown> }[];
  const verify = (token: string) => app.inject({ method: 'GET', url: `/api/v1/verify/${token}` });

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
    for (const [id, slug] of [
      [INST_A, 'inst-a'],
      [INST_B, 'inst-b'],
    ] as const) {
      await ownerQuery(`INSERT INTO institutions (id, name, slug, updated_at) VALUES ($1,$2,$3,now())`, [id, `Inst ${slug}`, slug]);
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
    }
    for (const [id, inst, email, role] of [
      [U_A, INST_A, 'a@example.test', 'INSTITUTION_ADMIN'],
      [U_A2, INST_A, 'a2@example.test', 'INSTITUTION_ADMIN'],
      [U_B, INST_B, 'b@example.test', 'INSTITUTION_ADMIN'],
      [U_PA, null, 'pa@example.test', 'PLATFORM_ADMIN'],
    ] as const) {
      await ownerQuery(
        `INSERT INTO users (id, institution_id, email, name, password_hash, role, status, updated_at)
         VALUES ($1,$2,$3,'Name',$4,$5,'ACTIVE',now())`,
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
    const common = { config: { logLevel: 'debug' as const, rateLimit, masterKey: master }, db, storage, logStream, opsAlerts, erasureCleanup: queue, holderDelivery: new MemoryHolderDeliveryQueue() };
    app = await buildApp({ ...common, erasureLimits: { perAdmin: { max: 1000, windowSeconds: 3600 }, perInstitution: { max: 1000, windowSeconds: 86400 } } });
    appLimited = await buildApp({ ...common, erasureLimits: { perAdmin: { max: 2, windowSeconds: 3600 }, perInstitution: { max: 1000, windowSeconds: 86400 } } });
    a = await loginAs(app, 'a@example.test');
    a2 = await loginAs(appLimited, 'a2@example.test');
    b = await loginAs(app, 'b@example.test');
    pa = await loginAs(app, 'pa@example.test');
  });

  afterAll(async () => {
    await app?.close();
    await appLimited?.close();
    await db?.close();
    if (!owner) return;
    await owner.query('ROLLBACK').catch(() => undefined);
    await owner.query('RESET search_path');
    await owner.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    await owner.end();
  });

  it('E1/E3/E4/E9/E10/E11/E14b: erases an ACTIVE and a REVOKED credential; tombstones, audit, verify, holder view', async () => {
    const h = await mkHolder(INST_A, { name: S_NAME, email: S_EMAIL, ext: S_EXT });
    const c1 =await issue(a, h, S_ATTR); // stays ACTIVE until the erasure revokes it
    const c2 = await issue(a, h, S_ATTR);
    expect((await call(a, 'POST', `/credentials/${c2.id}/revoke`, { reason: 'Issued in error' })).statusCode).toBe(200);
    const before = { c1: await credRow(c1.id), c2: await credRow(c2.id) };
    const eventsBefore = { c1: await events(c1.id), c2: await events(c2.id) };
    queue.jobs.length = 0;
    opsAlerts.jobs.length = 0;

    const res = await erase(a, h);
    expect(res.statusCode).toBe(200);
    expect(res.headers['cache-control']).toBe('no-store');
    const out = res.json();
    expect(out).toMatchObject({ id: h, credentials: { revoked: 1, erased: 2 }, storageCleanupQueued: true });
    expect(Date.parse(out.erasedAt)).not.toBeNaN();
    expect(queue.jobs).toHaveLength(1);
    expect(queue.jobs[0]).toMatchObject({ institutionId: INST_A, holderId: h });
    expect([...queue.jobs[0]!.credentialIds].sort()).toEqual([c1.id, c2.id].sort());

    // E3: the holder row.
    const hr = await holderRow(h);
    for (const col of ['full_name', 'external_id', 'email', 'photo_key', 'photo_sha256', 'group_id']) expect(hr[col]).toBeNull();
    expect(hr.archived_at).not.toBeNull();
    expect(hr.erased_at).not.toBeNull();

    // E4: payload is exactly the tombstone; every other column and event row is unchanged, plus one ERASED event.
    for (const [c, key] of [[c1, 'c1'], [c2, 'c2']] as const) {
      const row = await credRow(c.id);
      const old = before[key]!;
      const tomb = buildCredentialTombstone(c.payload, c.dataHash, row.erased_at as Date);
      expect(row.payload).toEqual(tomb);
      const p = row.payload as Record<string, unknown>;
      for (const gone of ['holder', 'attributes', 'salt']) expect(p).not.toHaveProperty(gone);
      for (const col of ['data_hash', 'signature', 'issuer_kid', 'credential_number', 'verification_token', 'issued_at', 'expires_at', 'type_id', 'holder_token_hash']) {
        expect(row[col]).toEqual(old[col]);
      }
      expect(row.status).toBe('REVOKED');
      const ev = await events(c.id);
      expect(ev.slice(0, eventsBefore[key]!.length).map((e) => e.type)).toEqual(eventsBefore[key]!.map((e) => e.type).concat(key === 'c1' ? ['REVOKED'] : []).slice(0, eventsBefore[key]!.length));
      expect(ev.map((e) => e.type)).toEqual(key === 'c1' ? ['ISSUED', 'REVOKED', 'ERASED'] : ['ISSUED', 'REVOKED', 'ERASED']);
      const erasedEv = ev[ev.length - 1]!;
      expect(erasedEv.payload).toEqual({ dataHash: c.dataHash, tombstoneSha256: tombstoneSha256(tomb) });

      // E9/E10: audit entries and their hash of the stored tombstone.
      const ae = (await auditsFor('credential.erased', c.id))[0]!.metadata;
      expect(ae).toEqual({ credentialNumber: c.credentialNumber, dataHash: c.dataHash, tombstoneSha256: createHash('sha256').update(canonicalTombstone(tomb), 'utf8').digest('hex'), reasonCode: 'HOLDER_REQUEST', afterExit: false });
    }
    const rev = await auditsFor('credential.revoked', c1.id);
    expect(rev.at(-1)!.metadata).toMatchObject({ reason: 'Holder data erased (HOLDER_REQUEST)', previousStatus: 'ACTIVE', status: 'REVOKED' });
    // c2 keeps its own earlier, admin-typed reason (not touched).
    expect((await auditsFor('credential.revoked', c2.id)).map((x) => x.metadata.reason)).toEqual(['Issued in error']);
    expect((await auditsFor('holder.erased', h))[0]!.metadata).toEqual({ reasonCode: 'HOLDER_REQUEST', credentialCount: 2, revokedCount: 1, afterExit: false });
    const allAudit = JSON.stringify((await ownerQuery(`SELECT metadata FROM audit_logs WHERE target_id = ANY($1::text[])`, [[h, c1.id, c2.id]])).rows);
    for (const s of [S_NAME, S_EMAIL, S_EXT, TYPED.trim(), PW, S_ATTR]) expect(allAudit).not.toContain(s);
    const chain = await call(a, 'GET', '/audit-logs/verify-chain');
    expect(chain.json().valid).toBe(true);
    await db.withTenant({ kind: 'tenant', userId: U_A, institutionId: INST_A }, async (c) => {
      expect((await verifyAuditChain(c, INST_A)).ok).toBe(true);
    });

    // E10: an edited tombstone (superuser, triggers disabled) no longer matches the audited hash.
    const stored = (await credRow(c1.id)).payload as Record<string, unknown>;
    const audited = (await auditsFor('credential.erased', c1.id))[0]!.metadata.tombstoneSha256;
    expect(createHash('sha256').update(canonicalTombstone(stored as never), 'utf8').digest('hex')).toBe(audited);
    await owner.query('ALTER TABLE credentials DISABLE TRIGGER USER');
    try {
      await ownerQuery(`UPDATE credentials SET payload = jsonb_set(payload, '{credentialType}', '"OTHER"') WHERE id = $1`, [c1.id]);
      const edited = (await credRow(c1.id)).payload as never;
      expect(tombstoneSha256(edited)).not.toBe(audited);
      await ownerQuery(`UPDATE credentials SET payload = $2::jsonb WHERE id = $1`, [c1.id, JSON.stringify(stored)]);
    } finally {
      await owner.query('ALTER TABLE credentials ENABLE TRIGGER USER');
    }

    // E11: verify shows REVOKED, no holder, erasedAt, proof.payloadErased; nothing alerts.
    for (const c of [c1, c2]) {
      const v = await verify(c.verificationToken);
      expect(v.statusCode).toBe(200);
      const body = v.json();
      expect(body).toMatchObject({ result: 'REVOKED', holder: null, status: 'REVOKED', type: { code: 'STUDENT_ID' }, supersededBy: null, proof: { payloadErased: true } });
      expect(body.erasedAt).toBe(((await credRow(c.id)).erased_at as Date).toISOString());
      expect(body.issuedAt).toBe(c.payload.issuedAt);
      expect(body.expiresAt).toBe(c.payload.expiresAt);
      expect(JSON.stringify(body)).not.toContain(S_NAME);
      // ADR 0091: no public file, and the holder route is the uniform 404 for an erased credential; the tombstone is read from the DB.
      expect((await app.inject({ method: 'GET', url: `/api/v1/verify/${c.verificationToken}/credential.json` })).statusCode).toBe(404);
      expect((await app.inject({ method: 'GET', url: `/api/v1/holder/${c.holderToken}/credential.json` })).statusCode).toBe(404);
      const tomb = (await credRow(c.id)) as { payload: unknown; data_hash: string };
      expect(tomb.data_hash).toBe(c.dataHash);
      expect(tomb.payload).toMatchObject({ schemaVersion: 'igaro.credential.erased.v1', credentialId: c.id });
      expect(JSON.stringify(tomb.payload)).not.toContain(c.payload.salt);
      expect(JSON.stringify(tomb.payload)).not.toContain(S_NAME);
    }
    const lastLogs = (await ownerQuery(`SELECT result FROM verification_logs WHERE credential_id = $1`, [c1.id])).rows as { result: string }[];
    expect(lastLogs.map((r) => r.result)).toEqual(['REVOKED']);
    expect(opsAlerts.jobs).toHaveLength(0);

    // A not-erased credential still verifies and reports erasedAt null.
    const h2 = await mkHolder();
    const live = await issue(a, h2);
    expect((await verify(live.verificationToken)).json()).toMatchObject({ result: 'VERIFIED', erasedAt: null, proof: { payloadErased: false } });
    expect((await app.inject({ method: 'GET', url: `/api/v1/holder/${live.holderToken}/credential.json` })).json().erased).toBe(false);

    // E14b: holder view and both card downloads (holder and admin) are the uniform 404, with no integrity alert.
    for (const c of [c1, c2]) {
      for (const path of [`/holder/${c.holderToken}`, `/holder/${c.holderToken}/card.png`, `/holder/${c.holderToken}/card.pdf`]) {
        const r = await call(null, 'GET', path);
        expect(r.statusCode).toBe(404);
        expect(r.json().error.code).toBe('NOT_FOUND');
      }
      for (const ext of ['png', 'pdf']) expect((await call(a, 'GET', `/credentials/${c.id}/card.${ext}`)).statusCode).toBe(404);
    }
    expect(opsAlerts.jobs).toHaveLength(0);
    expect((await call(null, 'GET', `/holder/${live.holderToken}`)).statusCode).toBe(200);
  });

  it('E2: wrong password, wrong name, bad reason code or an extra property change nothing', async () => {
    const h = await mkHolder();
    const c = await issue(a, h);
    queue.jobs.length = 0;
    const cases: [Record<string, unknown>, number, string][] = [
      [{ password: WRONG }, 403, 'PASSWORD_INVALID'],
      [{ confirmName: 'Somebody Else' }, 400, 'CONFIRMATION_MISMATCH'],
      [{ confirmName: undefined }, 400, 'CONFIRMATION_MISMATCH'],
      [{ reasonCode: 'BECAUSE' }, 400, 'INVALID_REASON_CODE'],
      [{ reasonCode: undefined }, 400, 'INVALID_REASON_CODE'],
      [{ password: undefined }, 400, 'PASSWORD_REQUIRED'],
      [{ extra: true }, 400, 'UNKNOWN_PROPERTY'],
    ];
    for (const [over, status, code] of cases) {
      const r = await erase(a, h, over);
      expect(r.statusCode).toBe(status);
      expect(r.json().error.code).toBe(code);
      expect(r.body).not.toContain(PW);
      expect(r.body).not.toContain(WRONG);
    }
    const hr = await holderRow(h);
    expect(hr.full_name).toBe(names.get(h));
    expect(hr.erased_at).toBeNull();
    expect((await credRow(c.id)).status).toBe('ACTIVE');
    expect((await credRow(c.id)).erased_at).toBeNull();
    expect((await events(c.id)).map((e) => e.type)).toEqual(['ISSUED']);
    expect((await auditsFor('holder.erased', h))).toHaveLength(0);
    expect(queue.jobs).toHaveLength(0);
    // Not signed in: 401. Without the CSRF header: refused.
    expect((await erase(null, h)).statusCode).toBe(401);
    expect((await app.inject({ method: 'POST', url: `/api/v1/holders/${h}/erase`, headers: { cookie: a.headers.cookie!, ...json }, payload: { password: PW, confirmName: S_NAME, reasonCode: 'HOLDER_REQUEST' } })).statusCode).toBe(403);
  });

  it('E2b: a SUSPENDED credential blocks the erasure; after reinstating it is revoked and erased', async () => {
    const h = await mkHolder();
    const c = await issue(a, h);
    const keep = await issue(a, h);
    expect((await call(a, 'POST', `/credentials/${c.id}/suspend`, { reason: 'Under review' })).statusCode).toBe(200);
    const r = await erase(a, h);
    expect(r.statusCode).toBe(409);
    expect(r.json().error).toMatchObject({ code: 'HOLDER_HAS_SUSPENDED_CREDENTIALS', credentialNumbers: [c.credentialNumber] });
    expect((await holderRow(h)).erased_at).toBeNull();
    expect((await credRow(keep.id)).status).toBe('ACTIVE'); // the revoke of the other credential rolled back too
    expect((await events(keep.id)).map((e) => e.type)).toEqual(['ISSUED']);
    expect((await call(a, 'POST', `/credentials/${c.id}/reinstate`)).statusCode).toBe(200);
    const ok = await erase(a, h, { reasonCode: 'RETENTION_PERIOD_ENDED' });
    expect(ok.statusCode).toBe(200);
    expect(ok.json().credentials).toEqual({ revoked: 2, erased: 2 });
    expect((await credRow(c.id)).status).toBe('REVOKED');
    expect((await auditsFor('credential.revoked', c.id)).at(-1)!.metadata.reason).toBe('Holder data erased (RETENTION_PERIOD_ENDED)');
  });

  it('E2c: the per-admin limit answers 429 with Retry-After, and an unreachable counter store fails closed with 503', async () => {
    const holders: string[] = [];
    for (let i = 0; i < 4; i += 1) holders.push(await mkHolder());
    expect((await erase(a2, holders[0]!, {}, appLimited)).statusCode).toBe(200);
    expect((await erase(a2, holders[1]!, {}, appLimited)).statusCode).toBe(200);
    const limited = await erase(a2, holders[2]!, {}, appLimited);
    expect(limited.statusCode).toBe(429);
    expect(limited.json().error.code).toBe('RATE_LIMITED');
    expect(Number(limited.headers['retry-after'])).toBeGreaterThan(0);
    expect((await holderRow(holders[2]!)).erased_at).toBeNull();

    // Counters unreachable: another admin (own counter) is refused with 503 before anything changes.
    const spy = vi.spyOn(db.limiterPool, 'query').mockRejectedValue(new Error('counters down'));
    try {
      const r = await erase(a, holders[3]!);
      expect(r.statusCode).toBe(503);
      expect(r.json().error.code).toBe('RATE_LIMIT_UNAVAILABLE');
    } finally {
      spy.mockRestore();
    }
    expect((await holderRow(holders[3]!)).erased_at).toBeNull();
    expect((await erase(a, holders[3]!)).statusCode).toBe(200);
  });

  it('E2d: erasing twice is 409 HOLDER_ERASED; a Platform Admin is 403', async () => {
    const h = await mkHolder();
    expect((await erase(a, h)).statusCode).toBe(200);
    const again = await erase(a, h);
    expect(again.statusCode).toBe(409);
    expect(again.json().error.code).toBe('HOLDER_ERASED');
    const other = await mkHolder();
    expect((await erase(pa, other)).statusCode).toBe(403);
    expect((await holderRow(other)).erased_at).toBeNull();
  });

  it('works without key custody (nothing is signed), and a refusing queue is reported, not fatal', async () => {
    const h = await mkHolder();
    await issue(a, h);
    // A second API instance without the master key: issuing would be KEY_CUSTODY_UNAVAILABLE, erasing needs no key.
    const noKey = await buildApp({ config: { logLevel: 'debug', rateLimit }, db, storage, erasureCleanup: queue, holderDelivery: new MemoryHolderDeliveryQueue() });
    try {
      const h2 = await mkHolder();
      const issueRes = await call(a, 'POST', '/credentials', { holderId: h2, credentialTypeCode: 'STUDENT_ID', attributes: { program: 'X' } }, noKey);
      expect(issueRes.statusCode).toBe(503);
      queue.fail = true;
      const r = await erase(a, h, {}, noKey);
      expect(r.statusCode).toBe(200);
      expect(r.json()).toMatchObject({ credentials: { revoked: 1, erased: 1 }, storageCleanupQueued: false });
    } finally {
      queue.fail = false;
      await noKey.close();
    }
    expect((await holderRow(h)).erased_at).not.toBeNull();
  });

  it('E11b: an erased SUPERSEDED credential verifies as SUPERSEDED and links to its (erased, REVOKED) replacement', async () => {
    const h = await mkHolder();
    const old = await issue(a, h);
    const re = await call(a, 'POST', `/credentials/${old.id}/reissue`, { reason: 'Name corrected' });
    expect(re.statusCode).toBe(201);
    const fresh = re.json().credential as Issued;
    expect((await erase(a, h)).statusCode).toBe(200);
    expect((await credRow(old.id)).status).toBe('SUPERSEDED');
    expect((await credRow(old.id)).erased_at).not.toBeNull();
    const v = (await verify(old.verificationToken)).json();
    expect(v).toMatchObject({ result: 'SUPERSEDED', holder: null, supersededBy: fresh.verificationToken, proof: { payloadErased: true } });
    expect(v.erasedAt).not.toBeNull();
    expect((await verify(fresh.verificationToken)).json()).toMatchObject({ result: 'REVOKED', holder: null, proof: { payloadErased: true } });
    expect(opsAlerts.jobs).toHaveLength(0);
  });

  it('E5/E7: nothing of the holder remains in any table; exports, lists and problems.csv leave the holder out', async () => {
    const h = await mkHolder(INST_A, { name: S_NAME, email: S_EMAIL, ext: S_EXT });
    const other =await mkHolder(INST_A, { name: 'Unrelated Person', ext: 'EXT-OTHER-1' });
    const c = await issue(a, h, S_ATTR);
    const oc = await issue(a, other, 'Mathematics');
    // An import batch that touched both holders, plus a pending and a failed row carrying the sentinel external id.
    const batch = randomUUID();
    await ownerQuery(
      `INSERT INTO import_batches (id, institution_id, filename, status, total_rows, columns) VALUES ($1,$2,'people.csv','COMPLETED',5,$3::jsonb)`,
      [batch, INST_A, JSON.stringify(['Name', 'ID'])],
    );
    const rows: [number, string, Record<string, unknown>, string | null, string[] | null, string | null][] = [
      [1, 'IMPORTED', { fullName: S_NAME, externalId: S_EXT, email: S_EMAIL, attributes: { program: S_ATTR } }, null, null, c.id],
      // Refused at upload: data = {} and only the raw cells in `original` (review H1); cells differ in case and spacing.
      [2, 'ERROR', {}, 'PHOTO_REQUIRED', [S_NAME, ` ${S_EXT.toLowerCase()} `, S_EMAIL.toUpperCase()], null],
      [3, 'PENDING', { fullName: S_NAME, externalId: S_EXT }, null, [S_NAME, S_EXT], null],
      [4, 'SKIPPED', { fullName: 'Unrelated Person', externalId: 'EXT-OTHER-1' }, 'DUPLICATE_EXTERNAL_ID', ['Unrelated Person', 'EXT-OTHER-1'], null],
      [5, 'IMPORTED', { fullName: 'Unrelated Person', externalId: 'EXT-OTHER-1', attributes: { program: 'Mathematics' } }, null, null, oc.id],
    ];
    for (const [n, status, data, error, original, credId] of rows) {
      await ownerQuery(
        `INSERT INTO import_rows (id, institution_id, batch_id, row_number, status, data, error, original, credential_id)
         VALUES (gen_random_uuid(), $1, $2, $3, $4::import_row_status, $5::jsonb, $6, $7::jsonb, $8)`,
        [INST_A, batch, n, status, JSON.stringify(data), error, original ? JSON.stringify(original) : null, credId],
      );
    }
    const secrets: [string, string][] = [
      ['name', S_NAME], ['email', S_EMAIL], ['external id', S_EXT], ['attribute', S_ATTR],
      ['salt', c.payload.salt], ['holder token', c.holderToken], ['typed name', TYPED.trim()], ['password', PW],
    ];
    const dump = async (): Promise<string> => {
      const tables = (await owner.query(`SELECT tablename FROM pg_tables WHERE schemaname = $1`, [schema])).rows as { tablename: string }[];
      await owner.query('BEGIN');
      await owner.query(`SELECT set_config('app.is_platform_admin','true',true)`);
      try {
        let all = '';
        for (const t of tables) all += (await owner.query(`SELECT t::text AS r FROM "${schema}"."${t.tablename}" t`)).rows.map((r) => r.r as string).join('\n');
        return all;
      } finally {
        await owner.query('ROLLBACK');
      }
    };
    // Sanity: the dump does see the sentinels before the erasure.
    const pre = await dump();
    for (const [label, s] of secrets.slice(0, 5)) expect(pre.includes(s), `${label} present before`).toBe(true);

    expect((await erase(a, h)).statusCode).toBe(200);
    const post = await dump();
    expect(secrets.filter(([, s]) => post.includes(s)).map(([l]) => l)).toEqual([]);

    // Import rows: scrubbed as specified; the pending one can no longer be issued; the other holder's rows are untouched.
    const ir = (await ownerQuery(`SELECT row_number, status, data, error, original FROM import_rows WHERE batch_id = $1 ORDER BY row_number`, [batch])).rows as {
      row_number: number; status: string; data: unknown; error: string | null; original: unknown;
    }[];
    for (const r of ir.slice(0, 3)) {
      expect(r.data).toEqual({ erased: true });
      expect(r.original).toBeNull();
      expect(r.error).toBe('Holder data erased');
    }
    expect(ir.map((r) => r.status)).toEqual(['IMPORTED', 'ERROR', 'ERROR', 'SKIPPED', 'IMPORTED']);
    expect(ir[3]!.error).toBe('DUPLICATE_EXTERNAL_ID');
    expect(ir[4]!.data).toMatchObject({ externalId: 'EXT-OTHER-1' });

    // E7: export with archived=all, the lists and the problems file.
    const ex = await call(a, 'POST', '/holders/export', { archived: 'all' });
    expect(ex.statusCode).toBe(200);
    expect(ex.body).toContain('Unrelated Person');
    expect(ex.body).not.toContain(S_NAME);
    expect(ex.body).not.toContain(S_EXT);
    const pr = await call(a, 'POST', `/credentials/import/${batch}/problems.csv`);
    expect(pr.statusCode).toBe(200);
    expect(pr.body).toContain('Unrelated Person');
    expect(pr.body).not.toContain(S_NAME);
    expect(pr.body).not.toContain('Holder data erased');
    const def = (await call(a, 'GET', '/holders?limit=200')).json();
    expect(def.items.map((x: { id: string }) => x.id)).not.toContain(h);
    const all = (await call(a, 'GET', '/holders?archived=all&limit=200')).json();
    const shown = all.items.find((x: { id: string }) => x.id === h);
    expect(shown).toMatchObject({ fullName: null, externalId: null, email: null, hasPhoto: false, photoSha256: null, groupId: null, group: null, credentialCount: 1 });
    expect(shown.erasedAt).not.toBeNull();
    expect(shown.archivedAt).not.toBeNull();
    expect((await call(a, 'GET', '/holders?archived=all&q=Sentinel')).json().items).toHaveLength(0);
    const prof = (await call(a, 'GET', `/holders/${h}`)).json();
    expect(prof).toMatchObject({ fullName: null, erasedAt: expect.any(String), credentials: [{ id: c.id, status: 'REVOKED' }] });
    expect(prof.photoUrl).toBeUndefined();
    const list = (await call(a, 'GET', '/credentials?limit=200')).json();
    expect(list.items.find((x: { id: string }) => x.id === c.id).holder).toEqual({ id: h, fullName: null, erased: true });
    expect(list.items.find((x: { id: string }) => x.id === oc.id).holder).toEqual({ id: other, fullName: 'Unrelated Person', erased: false });
    const detail = (await call(a, 'GET', `/credentials/${c.id}`)).json();
    expect(detail).toMatchObject({ erasedAt: expect.any(String), attributes: null, status: 'REVOKED' });
    expect(detail.events.map((e: { type: string }) => e.type)).toEqual(['ISSUED', 'REVOKED', 'ERASED']);
    const ov = await call(a, 'GET', '/overview');
    if (ov.statusCode === 200) expect(ov.body).not.toContain(S_NAME);
  });

  it('every write path refuses an erased holder with 409 HOLDER_ERASED', async () => {
    const h = await mkHolder();
    const c = await issue(a, h);
    expect((await erase(a, h)).statusCode).toBe(200);
    const expectErased = (r: { statusCode: number; json: () => { error: { code: string } } }) => {
      expect(r.statusCode).toBe(409);
      expect(r.json().error.code).toBe('HOLDER_ERASED');
    };
    expectErased(await call(a, 'PATCH', `/holders/${h}`, { fullName: 'New Name' }));
    expectErased(await call(a, 'PATCH', `/holders/${h}`, { email: 'new@example.test' }));
    expectErased(await call(a, 'POST', `/holders/${h}/archive`));
    expectErased(await call(a, 'POST', `/holders/${h}/unarchive`));
    expectErased(await call(a, 'DELETE', `/holders/${h}`));
    expectErased(await call(a, 'POST', '/credentials', { holderId: h, credentialTypeCode: 'STUDENT_ID', attributes: { program: 'X' } }));
    expectErased(await call(a, 'POST', `/credentials/${c.id}/reissue`, { reason: 'again' }));
    expectErased(await call(a, 'POST', `/credentials/${c.id}/holder-link`));
    // Lifecycle actions on an erased (REVOKED) credential stay INVALID_TRANSITION.
    for (const [path, body] of [['suspend', { reason: 'x' }], ['reinstate', undefined], ['revoke', { reason: 'x' }]] as const) {
      const r = await call(a, 'POST', `/credentials/${c.id}/${path}`, body);
      expect(r.statusCode).toBe(409);
      expect(r.json().error.code).toBe('INVALID_TRANSITION');
    }
    // Photo upload: refused before the body is read; nothing is stored.
    const boundary = `----t108${randomBytes(6).toString('hex')}`;
    const payload = Buffer.concat([
      Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="p.png"\r\nContent-Type: image/png\r\n\r\n`),
      PNG(),
      Buffer.from(`\r\n--${boundary}--\r\n`),
    ]);
    const up = await app.inject({ method: 'POST', url: `/api/v1/holders/${h}/photo`, headers: { ...a.headers, 'content-type': `multipart/form-data; boundary=${boundary}` }, payload });
    expectErased(up);
    expect([...storage.objects.keys()].filter((k) => k.includes(`/holders/${h}/`))).toEqual([]);
    // Bulk "move" names the holder explicitly: refused as a whole.
    expectErased(await call(a, 'POST', '/holders/bulk/move', { holderIds: [h], groupId: null }));
    // The row is unchanged by all of the above.
    expect((await holderRow(h)).full_name).toBeNull();
  });

  it('E24: another institution gets the same 404 for a foreign, unknown or malformed holder id; nothing changes', async () => {
    const h = await mkHolder(INST_A);
    const c = await issue(a, h);
    const foreign = await erase(b, h);
    const unknown = await erase(b, MISSING);
    const malformed = await erase(b, 'not-a-uuid');
    for (const r of [foreign, unknown, malformed]) {
      expect(r.statusCode).toBe(404);
      expect(r.json().error.code).toBe('NOT_FOUND');
    }
    expect(foreign.body).toBe(unknown.body);
    expect(foreign.body).toBe(malformed.body);
    // Even with the wrong password the foreign holder is not distinguishable from an unknown one by status of existence.
    expect((await erase(b, h, { password: WRONG })).statusCode).toBe(403);
    const hr = await holderRow(h);
    expect(hr.full_name).toBe(names.get(h));
    expect(hr.erased_at).toBeNull();
    expect((await credRow(c.id)).status).toBe('ACTIVE');
    expect((await events(c.id)).map((e) => e.type)).toEqual(['ISSUED']);
    expect((await auditsFor('holder.erased', h))).toHaveLength(0);
  });

  it('E25: no password, typed name, holder data, salt or token reached any log', async () => {
    const text = logs.join('\n');
    expect(text.length).toBeGreaterThan(0);
    expect(text).toContain('holder erased'); // the run did log, with ids only
    const bad = [PW, WRONG, TYPED.trim(), TYPED, S_NAME, S_EMAIL, S_EXT, S_ATTR].filter((s) => text.includes(s));
    expect(bad).toEqual([]);
    const rows = (await ownerQuery(`SELECT payload FROM credential_events WHERE type = 'ISSUED'`)).rows;
    expect(rows.length).toBeGreaterThan(0);
    const tokens = (await ownerQuery(`SELECT verification_token FROM credentials`)).rows.map((r) => r.verification_token as string);
    expect(tokens.filter((t) => text.includes(t))).toEqual([]);
  });
});
