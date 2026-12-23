// continuity-snapshot --resign against real Postgres at $DATABASE_URL (T-132, ADR 0085 decision 3, ADR 0075 D12): scratch schema
// with every migration, real FINAL and DRILL lists made by the snapshot job with the OLD platform key, in-memory storage, then
// re-signed with a NEW key. The result is checked with the core verifier and the real verify-cli. Skipped without DATABASE_URL.
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import pg from 'pg';
import {
  generateSalt,
  generateSigningKey,
  parseMasterKey,
  parseSnapshotSignatureBytes,
  publicKeyFromRaw,
  signCredential,
  unwrapPrivateKey,
  verifyStatusSnapshotSignature,
  type CredentialPayloadV1,
} from '@igaro/core';
import { main as verifyCli } from '@igaro/verify-cli';
import { createHarness, hasDatabase, type Harness } from '@igaro/db/testing';
import { headSignerFromEnvelope } from './audit-head.js';
import { MemoryWorkerStorage } from './card-storage.js';
import { resignFinalSnapshots, type ResignDeps } from './continuity-resign.js';
import { runContinuitySnapshot } from './continuity-snapshot.js';
import { createLogger } from './logger.js';
import { CalendarTimestamper, type FetchLike } from './ots.js';

const CAL = 'https://cal.test';
const varuint = (n: number) => Buffer.from([n]);
const varbytes = (b: Buffer) => Buffer.concat([varuint(b.length), b]);
const receipt = Buffer.concat([
  Buffer.from([0xf0]),
  varbytes(Buffer.from('nonce')),
  Buffer.from([0x08, 0x00]),
  Buffer.from('83dfe30d2ef90c8e', 'hex'),
  varbytes(varbytes(Buffer.from(CAL))),
]);
const calendarFetch: FetchLike = async (_u, init) => {
  const body = init?.method === 'POST' ? receipt : Buffer.alloc(0);
  return {
    status: init?.method === 'POST' ? 200 : 404,
    ok: init?.method === 'POST',
    arrayBuffer: async () => body.buffer.slice(body.byteOffset, body.byteOffset + body.length) as ArrayBuffer,
  };
};

describe.skipIf(!hasDatabase)('continuity-snapshot --resign against Postgres', () => {
  let h: Harness;
  let pool: pg.Pool;
  const master = randomBytes(32).toString('base64');
  const instKey = generateSigningKey(parseMasterKey(master));
  const wrapOld = randomBytes(32).toString('base64');
  const wrapNew = randomBytes(32).toString('base64');
  const oldHead = generateSigningKey(parseMasterKey(wrapOld));
  const newHead = generateSigningKey(parseMasterKey(wrapNew));
  const oldSigner = headSignerFromEnvelope(oldHead.encryptedPrivateKey, wrapOld, oldHead.kid);
  const newSigner = headSignerFromEnvelope(newHead.encryptedPrivateKey, wrapNew, newHead.kid);
  const lines: string[] = [];
  const logger = createLogger('debug', { write: (s: string) => void lines.push(s) });
  const storage = new MemoryWorkerStorage();
  const timestamper = new CalendarTimestamper({ calendars: [CAL], fetch: calendarFetch });

  const INST = 'dddddddd-dddd-4ddd-8ddd-000000000000';
  const SLUG = 'resign-test';
  const DRILL_ONLY = 'dddddddd-dddd-4ddd-8ddd-00000000dd00';
  const DRILL_ONLY_SLUG = 'drill-only';
  let credFile: Record<string, unknown>;
  let finalId = '';
  let finalSha = '';
  let finalPrefix = '';
  let drillPrefix = '';
  let otherDrillPrefix = '';

  const deps = (over: Partial<ResignDeps> = {}): ResignDeps => ({ pool, signer: newSigner, storage, logger, assumeRole: 'igaro_worker', ...over });
  const snapshotDeps = (assumeRole: string) => ({ pool, signer: oldSigner, timestamper, storage, logger, assumeRole });
  const rows = async () =>
    (await h.owner.query(`SELECT id, institution_id, reason, final, as_of, snapshot_sha256, signer_kid, credential_count, storage_prefix, created_at FROM continuity_snapshots ORDER BY id`)).rows;
  const everything = () => [...storage.objects.entries()].map(([k, o]) => [k, o.body.toString('base64')] as const).sort();
  const state = async () => JSON.stringify({ rows: await rows(), files: everything() });
  const file = (prefix: string, suffix: string) => {
    const k = [...storage.objects.keys()].find((x) => x.startsWith(prefix) && x.endsWith(suffix) && (suffix !== '.json' || /-\d{8}T\d{6}Z\.json$/.test(x)));
    return { key: k as string, body: storage.objects.get(k as string)?.body as Buffer };
  };

  beforeAll(async () => {
    h = await createHarness('t132');
    pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, options: `-c search_path=${h.schema}`, max: 3 });
    const c = h.owner;
    const L = (n: number) => `dddddddd-dddd-4ddd-8ddd-${String(n).padStart(12, '0')}`;
    await c.query('BEGIN');
    await c.query(`SELECT set_config('app.is_platform_admin','true',true)`);
    await c.query(`SELECT set_config('app.institution_id',$1,true)`, [INST]);
    await c.query(`INSERT INTO institutions (id, name, slug, updated_at) VALUES ($1,'Resign Test College',$2,now())`, [INST, SLUG]);
    await c.query(`INSERT INTO institution_keys (id, institution_id, kid, public_key, encrypted_private_key) VALUES ($1,$2,$3,$4,$5)`, [L(1), INST, instKey.kid, instKey.publicKey, instKey.encryptedPrivateKey]);
    await c.query(`INSERT INTO credential_types (id, institution_id, code, name, kind, updated_at) VALUES ($1,$2,'STUDENT_ID','Student ID','ID_CARD',now())`, [L(2), INST]);
    await c.query(`INSERT INTO credential_holders (id, institution_id, full_name, external_id, email, photo_sha256, updated_at) VALUES ($1,$2,'Holder R','EXT-R','r@example.test',$3,now())`, [L(3), INST, 'ab'.repeat(32)]);
    const payload: CredentialPayloadV1 = {
      schemaVersion: 'igaro.credential.v1',
      credentialId: L(11),
      credentialNumber: '2026-000001',
      institutionId: INST,
      issuerKeyId: instKey.kid,
      credentialType: 'STUDENT_ID',
      holder: { fullName: 'Holder R', externalId: 'EXT-R', photoSha256: 'ab'.repeat(32) },
      attributes: {},
      issuedAt: '2026-08-13T00:00:00Z',
      expiresAt: '2099-01-01T00:00:00Z',
      salt: generateSalt(),
    };
    const s = signCredential(payload, unwrapPrivateKey(instKey.encryptedPrivateKey, parseMasterKey(master), instKey.kid));
    await c.query(
      `INSERT INTO credentials (id, institution_id, holder_id, type_id, credential_number, status, payload, data_hash, issuer_kid, signature,
         issued_at, expires_at, verification_token, holder_token_hash, updated_at)
       VALUES ($1,$2,$3,$4,'2026-000001','ACTIVE',$5,$6,$7,$8,'2026-08-13T00:00:00Z','2099-01-01T00:00:00Z','RESIGN-VTOKEN','RESIGN-HTOKEN',now())`,
      [L(11), INST, L(3), L(2), JSON.stringify(payload), s.dataHash, instKey.kid, s.signature],
    );
    await c.query(`INSERT INTO credential_events (id, institution_id, credential_id, type) VALUES ($1,$2,$3,'ISSUED')`, [L(31), INST, L(11)]);
    await c.query('COMMIT');
    credFile = { payload, dataHash: s.dataHash, signature: s.signature, kid: instKey.kid, publicKeysUrl: `/i/${SLUG}/keys.json` };

    // Lists made with the OLD platform key: one DRILL and the FINAL of INST, and one DRILL of another institution.
    const drill = h.uid();
    await runContinuitySnapshot(snapshotDeps('igaro_worker'), { institutionId: INST, reason: 'DRILL', snapshotId: drill });
    finalId = h.uid();
    const fin = await runContinuitySnapshot(snapshotDeps('igaro_continuity'), { institutionId: INST, reason: 'INSTITUTION_EXIT', snapshotId: finalId });
    finalSha = fin.snapshotSha256;
    const other = h.uid();
    // A second institution that has only a DRILL list (no audit entries, no keys, no credentials).
    await c.query('BEGIN');
    await c.query(`SELECT set_config('app.is_platform_admin','true',true)`);
    await c.query(`SELECT set_config('app.institution_id',$1,true)`, [DRILL_ONLY]);
    await c.query(`INSERT INTO institutions (id, name, slug, updated_at) VALUES ($1,'Drill Only College',$2,now())`, [DRILL_ONLY, DRILL_ONLY_SLUG]);
    await c.query('COMMIT');
    await runContinuitySnapshot(snapshotDeps('igaro_worker'), { institutionId: DRILL_ONLY, reason: 'DRILL', snapshotId: other });
    const all = await rows();
    finalPrefix = all.find((r) => r.id === finalId).storage_prefix;
    drillPrefix = all.find((r) => r.id === drill).storage_prefix;
    otherDrillPrefix = all.find((r) => r.id === other).storage_prefix;
  }, 60000);
  afterAll(async () => {
    await pool?.end();
    await h?.close();
  });

  it('refuses without writing anything: wrong previous signer, same key, unknown institution, no FINAL (only a DRILL), unknown slug', async () => {
    const before = await state();
    expect(await resignFinalSnapshots(deps(), { institution: SLUG, all: false, previousSigner: 'some-other-kid' })).toMatchObject([
      { outcome: 'refused', refusal: 'PREVIOUS_SIGNER_MISMATCH', snapshotId: finalId },
    ]);
    // The current key equals --previous-signer.
    expect(await resignFinalSnapshots(deps({ signer: oldSigner }), { institution: SLUG, all: false, previousSigner: oldHead.kid })).toMatchObject([
      { outcome: 'refused', refusal: 'SAME_KEY' },
    ]);
    // DRILL refused: the other institution has only a DRILL list, which is signed by the old key and must stay so.
    expect(await resignFinalSnapshots(deps(), { institution: DRILL_ONLY_SLUG, all: false, previousSigner: oldHead.kid })).toMatchObject([
      { outcome: 'refused', refusal: 'NO_FINAL' },
    ]);
    // An institution with no snapshot at all is the same refusal.
    expect(await resignFinalSnapshots(deps(), { institution: h.A.slug, all: false, previousSigner: oldHead.kid })).toMatchObject([
      { outcome: 'refused', refusal: 'NO_FINAL' },
    ]);
    expect(await resignFinalSnapshots(deps(), { institution: 'no-such-college', all: false, previousSigner: oldHead.kid })).toMatchObject([
      { outcome: 'refused', refusal: 'NOT_FOUND' },
    ]);
    expect(await state()).toBe(before);
    expect(parseSnapshotSignatureBytes(file(drillPrefix, '.sig.json').body).signerKid).toBe(oldHead.kid);
    expect(parseSnapshotSignatureBytes(file(otherDrillPrefix, '.sig.json').body).signerKid).toBe(oldHead.kid);
  });

  it('refuses a damaged stored file (hash, bytes, signature file, missing file, conflicting backup) and writes nothing', async () => {
    const snap = file(finalPrefix, '.json');
    const sig = file(finalPrefix, '.sig.json');
    const args = { institution: SLUG, all: false, previousSigner: oldHead.kid };
    const refusal = async () => (await resignFinalSnapshots(deps(), args))[0]?.refusal;
    const keep = async (mutate: () => void, restore: () => void, expected: string) => {
      const before = await state();
      mutate();
      const during = await state();
      expect(await refusal()).toBe(expected);
      expect(await state()).toBe(during);
      restore();
      expect(await state()).toBe(before);
    };
    const put = (k: string, b: Buffer) => void storage.objects.set(k, { body: b, contentType: 'application/json' });

    // The bytes no longer hash to the register's value.
    await keep(
      () => put(snap.key, Buffer.concat([snap.body, Buffer.from(' ')])),
      () => put(snap.key, snap.body),
      'SHA_MISMATCH',
    );
    // The signature file is not a signature file.
    await keep(
      () => put(sig.key, Buffer.from('{"nope":true}')),
      () => put(sig.key, sig.body),
      'BAD_SIGNATURE_FILE',
    );
    // The signature file is missing.
    await keep(
      () => void storage.objects.delete(sig.key),
      () => put(sig.key, sig.body),
      'FILES_MISSING',
    );
    // The snapshot file is missing.
    await keep(
      () => void storage.objects.delete(snap.key),
      () => put(snap.key, snap.body),
      'FILES_MISSING',
    );
    // A different file already sits where the old signature would be copied: never overwritten.
    const backupKey = sig.key.replace(/\.sig\.json$/, `.sig.${oldHead.kid}.json`);
    await keep(
      () => put(backupKey, Buffer.from('something else')),
      () => void storage.objects.delete(backupKey),
      'BACKUP_CONFLICT',
    );
  });

  it('re-signs the FINAL list: snapshot, .ots and row unchanged byte for byte; old signature kept; DRILL lists untouched', async () => {
    const snapBefore = file(finalPrefix, '.json');
    const otsBefore = file(finalPrefix, '.json.ots');
    const sigBefore = file(finalPrefix, '.sig.json');
    const rowsBefore = JSON.stringify(await rows());
    const drillBefore = JSON.stringify([...storage.objects.entries()].filter(([k]) => k.startsWith(drillPrefix) || k.startsWith(otherDrillPrefix)).map(([k, o]) => [k, o.body.toString('base64')]));
    const countBefore = storage.objects.size;

    const out = await resignFinalSnapshots(deps(), { institution: SLUG, all: false, previousSigner: oldHead.kid });
    expect(out).toMatchObject([{ slug: SLUG, outcome: 'resigned', snapshotId: finalId, snapshotSha256: finalSha }]);

    expect(file(finalPrefix, '.json').body.equals(snapBefore.body)).toBe(true);
    expect(file(finalPrefix, '.json.ots').body.equals(otsBefore.body)).toBe(true);
    expect(JSON.stringify(await rows())).toBe(rowsBefore); // signer_kid in the row stays the original signer
    expect(storage.objects.size).toBe(countBefore + 1); // exactly one new object: the copy of the old signature
    const backup = storage.objects.get(sigBefore.key.replace(/\.sig\.json$/, `.sig.${oldHead.kid}.json`));
    expect(backup?.body.equals(sigBefore.body)).toBe(true);
    const drillAfter = JSON.stringify([...storage.objects.entries()].filter(([k]) => k.startsWith(drillPrefix) || k.startsWith(otherDrillPrefix)).map(([k, o]) => [k, o.body.toString('base64')]));
    expect(drillAfter).toBe(drillBefore);

    const sigAfter = file(finalPrefix, '.sig.json');
    const parsed = parseSnapshotSignatureBytes(sigAfter.body);
    expect(parsed).toMatchObject({ signerKid: newHead.kid, snapshotSha256: finalSha });
    expect(verifyStatusSnapshotSignature(snapBefore.body, parsed, publicKeyFromRaw(newHead.publicKey))).toBe(true);
    expect(verifyStatusSnapshotSignature(snapBefore.body, parsed, publicKeyFromRaw(oldHead.publicKey))).toBe(false);
  });

  it('the re-signed list passes the verify CLI with the same --expect-sha256 once the old key is COMPROMISED; the old signature then fails (exit 1)', async () => {
    const snap = file(finalPrefix, '.json');
    const ots = file(finalPrefix, '.json.ots');
    const newSig = file(finalPrefix, '.sig.json');
    const oldSig = storage.objects.get(newSig.key.replace(/\.sig\.json$/, `.sig.${oldHead.kid}.json`))?.body as Buffer;
    const keysFile = JSON.stringify({
      keys: [
        { kid: oldHead.kid, alg: 'Ed25519', publicKey: oldHead.publicKey, status: 'COMPROMISED', createdAt: '2026-01-01T00:00:00.000Z', retiredAt: '2026-12-01T00:00:00.000Z' },
        { kid: newHead.kid, alg: 'Ed25519', publicKey: newHead.publicKey, status: 'ACTIVE', createdAt: '2026-12-01T00:00:00.000Z', retiredAt: null },
      ],
    });
    const run = async (sig: Buffer) => {
      const files: Record<string, Buffer | string> = { 'snap.json': snap.body, 'snap.sig.json': sig, 'snap.json.ots': ots.body, 'platform-keys.json': keysFile, 'cred.json': JSON.stringify(credFile) };
      let out = '';
      const code = await verifyCli(['cred.json', '--status-snapshot', 'snap.json', '--platform-keys', 'platform-keys.json', '--expect-sha256', finalSha, '--now', '2027-01-01T00:00:00Z'], {
        stdout: (s) => { out += s; },
        stderr: (s) => { out += s; },
        readFile: async (p: string) => {
          const v = files[p];
          if (v === undefined) throw new Error('ENOENT');
          return Buffer.isBuffer(v) ? v : Buffer.from(v);
        },
        fetch: (async () => { throw new TypeError('offline'); }) as typeof fetch,
      });
      return { code, out };
    };
    expect((await run(newSig.body)).code).toBe(0);
    const old = await run(oldSig);
    expect(old.code).toBe(1);
    expect(old.out).toContain('COMPROMISED');
  });

  it('a repeat and --all write nothing: already re-signed, institutions without a FINAL list are skipped', async () => {
    const before = await state();
    expect(await resignFinalSnapshots(deps(), { institution: SLUG, all: false, previousSigner: oldHead.kid })).toMatchObject([{ outcome: 'already_resigned' }]);
    const all = await resignFinalSnapshots(deps(), { all: true, previousSigner: oldHead.kid });
    expect(all.find((r) => r.slug === SLUG)?.outcome).toBe('already_resigned');
    expect(all.filter((r) => r.slug !== SLUG).every((r) => r.outcome === 'skipped_no_final')).toBe(true);
    expect(all.some((r) => r.outcome === 'refused')).toBe(false);
    expect(await state()).toBe(before);
  });

  it('--all re-signs a FINAL list that still names the previous signer, in one pass', async () => {
    // Put the old signature back (as if this institution had not been re-signed yet) and run --all.
    const sig = file(finalPrefix, '.sig.json');
    const backupKey = sig.key.replace(/\.sig\.json$/, `.sig.${oldHead.kid}.json`);
    const oldBytes = storage.objects.get(backupKey)?.body as Buffer;
    storage.objects.set(sig.key, { body: oldBytes, contentType: 'application/json' });
    const all = await resignFinalSnapshots(deps(), { all: true, previousSigner: oldHead.kid });
    expect(all.find((r) => r.slug === SLUG)?.outcome).toBe('resigned');
    expect(parseSnapshotSignatureBytes(file(finalPrefix, '.sig.json').body).signerKid).toBe(newHead.kid);
    expect(storage.objects.get(backupKey)?.body.equals(oldBytes)).toBe(true);
  });

  describe('T-134: "already re-signed" needs proof (the saved old signature)', () => {
    const put = (k: string, b: Buffer) => void storage.objects.set(k, { body: b, contentType: 'application/json' });
    const keys = () => {
      const sig = file(finalPrefix, '.sig.json');
      const backup = sig.key.replace(/\.sig\.json$/, `.sig.${oldHead.kid}.json`);
      return { sig, backup, oldBytes: storage.objects.get(backup)?.body as Buffer };
    };
    const one = (over: Partial<ResignDeps>, previousSigner: string) =>
      resignFinalSnapshots(deps(over), { institution: SLUG, all: false, previousSigner });

    it('mistyped --previous-signer while the worker still holds the leaked key: not proven, exit-1 outcome, nothing written', async () => {
      const { sig, oldBytes } = keys();
      put(sig.key, oldBytes); // the list is still signed by the leaked key, and the worker still has it
      const before = await state();
      const out = await one({ signer: oldSigner }, 'mistyped-kid');
      expect(out).toMatchObject([{ outcome: 'not_proven' }]);
      expect(out[0]?.message).toContain('no earlier signature by mistyped-kid was found');
      expect(out[0]?.message).toContain('NEW key');
      expect(await state()).toBe(before);
      // The list stays on the leaked key here; the next test finishes the re-sign.
    });

    it('interrupted between the two writes (saved copy written, new signature not): the retry finishes the job', async () => {
      const { sig, oldBytes } = keys();
      put(sig.key, oldBytes); // old signature still published, saved copy already there
      const out = await one({}, oldHead.kid);
      expect(out).toMatchObject([{ outcome: 'resigned' }]);
      expect(parseSnapshotSignatureBytes(file(finalPrefix, '.sig.json').body).signerKid).toBe(newHead.kid);
      expect((await one({}, oldHead.kid))[0]?.outcome).toBe('already_resigned');
    });

    it('saved copy missing, unparsable, naming another kid or covering another SHA-256: not proven, nothing written', async () => {
      const { backup, oldBytes } = keys();
      const parsed = JSON.parse(oldBytes.toString('utf8')) as Record<string, unknown>;
      const variants: [string, Buffer | undefined][] = [
        ['missing', undefined],
        ['unparsable', Buffer.from('not json')],
        ['other kid', Buffer.from(JSON.stringify({ ...parsed, signerKid: 'someone-else' }))],
        ['other sha', Buffer.from(JSON.stringify({ ...parsed, snapshotSha256: 'f'.repeat(64) }))],
      ];
      for (const [name, body] of variants) {
        if (body) put(backup, body);
        else storage.objects.delete(backup);
        const before = await state();
        expect((await one({}, oldHead.kid))[0]?.outcome, name).toBe('not_proven');
        expect(await state(), name).toBe(before);
      }
      put(backup, oldBytes);
    });

    it('a list first signed by the new key (no saved copy at all) is not proven; --all keeps going and lists it apart from refusals', async () => {
      const { backup, oldBytes } = keys();
      storage.objects.delete(backup);
      const all = await resignFinalSnapshots(deps(), { all: true, previousSigner: oldHead.kid });
      expect(all.find((r) => r.slug === SLUG)?.outcome).toBe('not_proven');
      expect(all.filter((r) => r.slug !== SLUG).every((r) => r.outcome === 'skipped_no_final')).toBe(true);
      expect(all.some((r) => r.outcome === 'refused')).toBe(false);
      put(backup, oldBytes);
      expect((await one({}, oldHead.kid))[0]?.outcome).toBe('already_resigned');
    });

    it('a current key marked COMPROMISED is refused before anything is read or written', async () => {
      const before = await state();
      const out = await one({ compromisedKids: new Set([newHead.kid]), pool: { connect: () => { throw new Error('must not connect'); } } as unknown as pg.Pool }, oldHead.kid);
      expect(out).toMatchObject([{ outcome: 'refused', refusal: 'SIGNER_COMPROMISED' }]);
      expect(await state()).toBe(before);
    });
  });

  it('no key, envelope, wrap key or signature in the captured logs', () => {
    const log = lines.join('\n');
    expect(log).toContain('continuity list re-signed');
    const secrets = [
      oldHead.encryptedPrivateKey,
      newHead.encryptedPrivateKey,
      instKey.encryptedPrivateKey,
      wrapOld,
      wrapNew,
      master,
      'RESIGN-VTOKEN',
      'RESIGN-HTOKEN',
      parseSnapshotSignatureBytes(file(finalPrefix, '.sig.json').body).signature,
      parseSnapshotSignatureBytes(storage.objects.get(file(finalPrefix, '.sig.json').key.replace(/\.sig\.json$/, `.sig.${oldHead.kid}.json`))?.body as Buffer).signature,
    ];
    for (const s of secrets) expect(log).not.toContain(s);
  });
});
