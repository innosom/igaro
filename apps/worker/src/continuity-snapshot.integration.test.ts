// continuity.snapshot against real Postgres at $DATABASE_URL (T-122, ADR 0075 D8, ADR 0078, ADR 0079): scratch schema with
// every migration, the real views, the igaro_continuity / igaro_worker roles (via SET LOCAL ROLE), in-memory object storage and a
// faked OpenTimestamps calendar. The snapshot is checked with the core verifier and the real verify-cli. Skipped without
// DATABASE_URL.
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import pg from 'pg';
import {
  generateSalt,
  generateSigningKey,
  parseMasterKey,
  parseSnapshotSignatureBytes,
  parseStatusSnapshotBytes,
  publicKeyFromRaw,
  signCredential,
  snapshotSha256,
  unwrapPrivateKey,
  verifyStatusSnapshotSignature,
  type CredentialPayloadV1,
} from '@igaro/core';
import { main as verifyCli } from '@igaro/verify-cli';
import { createHarness, hasDatabase, type Harness } from '@igaro/db/testing';
import { headSignerFromEnvelope, runAuditDailyHead } from './audit-head.js';
import { MemoryWorkerStorage } from './card-storage.js';
import { enqueueSnapshots, parseEnqueueArgs } from './continuity-snapshot-enqueue.js';
import { ContinuitySnapshotRefusedError, continuitySnapshotSingletonKey } from './continuity-snapshot-job.js';
import { runContinuitySnapshot, type ContinuitySnapshotDeps } from './continuity-snapshot.js';
import { createLogger } from './logger.js';
import { CalendarTimestamper, NoopTimestamper, isCompleteProof, proofDigest, type FetchLike } from './ots.js';

const url = process.env.DATABASE_URL;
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
const confirmed = Buffer.concat([Buffer.from([0x08, 0x00]), Buffer.from('0588960d73d71901', 'hex'), varbytes(varuint(100))]);
function calendar(state: { confirmed: boolean }) {
  const fn: FetchLike = async (_u, init) => {
    const mk = (status: number, body = Buffer.alloc(0)) => ({
      status,
      ok: status < 300,
      arrayBuffer: async () => body.buffer.slice(body.byteOffset, body.byteOffset + body.length) as ArrayBuffer,
    });
    if (init?.method === 'POST') return mk(200, receipt);
    return state.confirmed ? mk(200, confirmed) : mk(404);
  };
  return new CalendarTimestamper({ calendars: [CAL], fetch: fn });
}

// Sentinels: none of these may appear anywhere in a snapshot, its signature, its proof or the logs.
const S = {
  name: 'SENTINEL-HOLDER-NAME',
  ext: 'SENTINEL-EXT-ID',
  email: 'sentinel.holder@example.test',
  photo: 'ab'.repeat(32),
  vtoken: 'SENTINEL-VERIFICATION-TOKEN',
  htoken: 'SENTINEL-HOLDER-TOKEN-HASH',
  reason: 'SENTINEL-REVOKE-REASON',
  audit: 'SENTINEL-AUDIT-REASON',
  attr: 'SENTINEL-ATTRIBUTE',
};

describe.skipIf(!hasDatabase)('continuity.snapshot against Postgres', () => {
  let h: Harness;
  let pool: pg.Pool;
  const master = randomBytes(32).toString('base64');
  const instKey = generateSigningKey(parseMasterKey(master));
  const wrap = randomBytes(32).toString('base64');
  const head = generateSigningKey(parseMasterKey(wrap));
  const signer = headSignerFromEnvelope(head.encryptedPrivateKey, wrap, head.kid);
  const headPub = publicKeyFromRaw(head.publicKey);
  const lines: string[] = [];
  const logger = createLogger('debug', { write: (s: string) => void lines.push(s) });
  const storage = new MemoryWorkerStorage();
  const cal = { confirmed: false };
  const ts = calendar(cal);

  const INST = 'cccccccc-cccc-4ccc-8ccc-000000000000';
  const SLUG = 'cont-test';
  const creds = new Map<string, { file: Record<string, unknown>; payload: CredentialPayloadV1 }>();
  const deps = (over: Partial<ContinuitySnapshotDeps> = {}): ContinuitySnapshotDeps => ({
    pool,
    signer,
    timestamper: ts,
    storage,
    logger,
    assumeRole: 'igaro_continuity',
    ...over,
  });
  const job = (reason: string, snapshotId = h.uid()) => ({ institutionId: INST, reason, snapshotId });
  const rows = async () =>
    (await h.owner.query(`SELECT id, reason, final, snapshot_sha256, signer_kid, credential_count, storage_prefix FROM continuity_snapshots WHERE institution_id = $1 ORDER BY created_at`, [INST])).rows;
  const filesOf = (prefix: string) => {
    const keys = [...storage.objects.keys()].filter((k) => k.startsWith(prefix));
    const get = (suffix: string) => storage.objects.get(keys.find((k) => k.endsWith(suffix)) as string)?.body;
    return { keys, snap: get('.json') as Buffer, sig: get('.sig.json') as Buffer, ots: get('.json.ots') };
  };

  async function seedInstitution(): Promise<void> {
    const c = h.owner;
    const L = (n: number) => `cccccccc-cccc-4ccc-8ccc-${String(n).padStart(12, '0')}`;
    await c.query('BEGIN');
    await c.query(`SELECT set_config('app.is_platform_admin','true',true)`);
    await c.query(`SELECT set_config('app.institution_id',$1,true)`, [INST]);
    await c.query(`INSERT INTO institutions (id, name, slug, updated_at) VALUES ($1,'Continuity Test College',$2,now())`, [INST, SLUG]);
    await c.query(
      `INSERT INTO institution_keys (id, institution_id, kid, public_key, encrypted_private_key) VALUES ($1,$2,$3,$4,$5)`,
      [L(1), INST, instKey.kid, instKey.publicKey, instKey.encryptedPrivateKey],
    );
    await c.query(`INSERT INTO credential_types (id, institution_id, code, name, kind, updated_at) VALUES ($1,$2,'STUDENT_ID','Student ID','ID_CARD',now())`, [L(2), INST]);
    await c.query(
      `INSERT INTO credential_holders (id, institution_id, full_name, external_id, email, photo_sha256, updated_at) VALUES ($1,$2,$3,$4,$5,$6,now())`,
      [L(3), INST, S.name, S.ext, S.email, S.photo],
    );
    const later: [number, 'SUSPENDED' | 'REVOKED'][] = [];
    const priv = unwrapPrivateKey(instKey.encryptedPrivateKey, parseMasterKey(master), instKey.kid);
    const mk = async (n: number, status: 'ACTIVE' | 'SUSPENDED' | 'REVOKED' | 'DRAFT') => {
      const credentialNumber = `2026-00000${n}`;
      const payload: CredentialPayloadV1 = {
        schemaVersion: 'igaro.credential.v1',
        credentialId: L(10 + n),
        credentialNumber,
        institutionId: INST,
        issuerKeyId: instKey.kid,
        credentialType: 'STUDENT_ID',
        holder: { fullName: S.name, externalId: S.ext, photoSha256: S.photo },
        attributes: { program: S.attr },
        issuedAt: '2026-08-13T00:00:00Z',
        expiresAt: '2099-01-01T00:00:00Z',
        salt: generateSalt(),
      };
      const s = signCredential(payload, priv);
      await c.query(
        `INSERT INTO credentials (id, institution_id, holder_id, type_id, credential_number, status, payload, data_hash, issuer_kid, signature,
           issued_at, expires_at, verification_token, holder_token_hash, updated_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,'2026-08-13T00:00:00Z','2099-01-01T00:00:00Z',$11,$12,now())`,
        [L(10 + n), INST, L(3), L(2), credentialNumber, status === 'DRAFT' ? 'DRAFT' : 'ACTIVE', JSON.stringify(payload), s.dataHash, instKey.kid, s.signature, `${S.vtoken}-${n}`, `${S.htoken}-${n}`],
      );
      if (status !== 'DRAFT') {
        await c.query(`INSERT INTO credential_events (id, institution_id, credential_id, type) VALUES ($1,$2,$3,'ISSUED')`, [L(30 + n), INST, L(10 + n)]);
      }
      // One event per credential per transaction: the status change comes in a second transaction below.
      if (status === 'SUSPENDED' || status === 'REVOKED') later.push([n, status]);
      creds.set(status, { payload, file: { payload, dataHash: s.dataHash, signature: s.signature, kid: instKey.kid, publicKeysUrl: `/i/${SLUG}/keys.json` } });
    };
    await mk(1, 'ACTIVE');
    await mk(2, 'REVOKED');
    await mk(3, 'SUSPENDED');
    await mk(4, 'DRAFT');
    for (const [i, seq] of [[1, 1], [2, 2]] as const) {
      await c.query(
        `INSERT INTO audit_logs (id, institution_id, seq, action, metadata, prev_hash, entry_hash) VALUES ($1,$2,$3,'credential.revoke',$4,$5,$6)`,
        [L(50 + i), INST, seq, JSON.stringify({ reason: S.audit }), seq === 1 ? 'genesis' : 'f'.repeat(64), `${seq}`.repeat(64)],
      );
    }
    await c.query('COMMIT');
    for (const [n, status] of later) {
      await c.query('BEGIN');
      await c.query(`SELECT set_config('app.is_platform_admin','true',true)`);
      await c.query(`SELECT set_config('app.institution_id',$1,true)`, [INST]);
      await c.query(`INSERT INTO credential_events (id, institution_id, credential_id, type, payload) VALUES ($1,$2,$3,$4,$5)`, [L(40 + n), INST, L(10 + n), status, JSON.stringify({ reason: S.reason })]);
      await c.query(`UPDATE credentials SET status = $2 WHERE id = $1`, [L(10 + n), status]);
      await c.query('COMMIT');
    }
  }

  beforeAll(async () => {
    h = await createHarness('t122');
    pool = new pg.Pool({ connectionString: url, options: `-c search_path=${h.schema}`, max: 3 });
    await seedInstitution();
  }, 60000);
  afterAll(async () => {
    await pool?.end();
    await h?.close();
  });

  it('a DRILL is produced, signed, timestamped and registered as NON-final; drills are unlimited and a retry is idempotent', async () => {
    // The broad worker login may write DRILL rows (ADR 0078 M1).
    const j = job('DRILL');
    const r1 = await runContinuitySnapshot(deps({ assumeRole: 'igaro_worker' }), j);
    expect(r1).toMatchObject({ outcome: 'created', credentialCount: 3 });
    const [row] = await rows();
    expect(row).toMatchObject({ reason: 'DRILL', final: false, signer_kid: head.kid, credential_count: 3, snapshot_sha256: r1.snapshotSha256 });

    const f = filesOf(row.storage_prefix);
    expect(f.keys.map((k) => k.slice(row.storage_prefix.length)).sort()).toEqual([
      expect.stringMatching(/^igaro-status-cont-test-\d{8}T\d{6}Z\.json$/),
      expect.stringMatching(/^igaro-status-cont-test-\d{8}T\d{6}Z\.json\.ots$/),
      expect.stringMatching(/^igaro-status-cont-test-\d{8}T\d{6}Z\.sig\.json$/),
    ]);
    const body = parseStatusSnapshotBytes(f.snap);
    expect(body).toMatchObject({ reason: 'DRILL', final: false, credentialCount: 3, institution: { id: INST, slug: SLUG, status: 'ACTIVE' } });
    expect(body.auditChainHead).toEqual({ seq: 2, entryHash: '2'.repeat(64) });

    // Retry with the same snapshotId: nothing new.
    const again = await runContinuitySnapshot(deps({ assumeRole: 'igaro_worker' }), j);
    expect(again.outcome).toBe('already');
    expect(await rows()).toHaveLength(1);
    // A second and third DRILL are fine.
    await runContinuitySnapshot(deps({ assumeRole: 'igaro_worker' }), job('DRILL'));
    await runContinuitySnapshot(deps(), job('DRILL'));
    expect((await rows()).filter((x) => x.final)).toHaveLength(0);
    expect(await rows()).toHaveLength(3);
  });

  it('a DRILL without timestamping is allowed and has no .ots; a FINAL without timestamping is refused', async () => {
    const d = await runContinuitySnapshot(deps({ timestamper: new NoopTimestamper() }), job('DRILL'));
    expect(filesOf(`continuity/${INST}/${d.snapshotId}/`).ots).toBeUndefined();
    await expect(runContinuitySnapshot(deps({ timestamper: new NoopTimestamper() }), job('INSTITUTION_EXIT'))).rejects.toMatchObject({ code: 'TIMESTAMPING_DISABLED' });
    expect((await rows()).filter((x) => x.final)).toHaveLength(0);
  });

  it('a FINAL snapshot needs the igaro_continuity login: the worker login is refused, nothing is written', async () => {
    const j = job('INSTITUTION_EXIT');
    await expect(runContinuitySnapshot(deps({ assumeRole: 'igaro_worker' }), j)).rejects.toBeInstanceOf(ContinuitySnapshotRefusedError);
    await expect(runContinuitySnapshot(deps({ assumeRole: 'igaro_worker' }), j)).rejects.toMatchObject({ code: 'NOT_FINAL_ROLE' });
    expect([...storage.objects.keys()].some((k) => k.includes(j.snapshotId))).toBe(false);
    expect((await rows()).some((x) => x.id === j.snapshotId)).toBe(false);
  });

  it('T-137: data that changes while a FINAL list is being made is never lost: the insert is refused, files dropped, no row, institution unfrozen', async () => {
    let calls = 0;
    const changing = {
      enabled: true,
      submit: async (d: Buffer) => {
        calls += 1;
        const c = h.owner;
        await c.query('BEGIN');
        await c.query(`SELECT set_config('app.is_platform_admin','true',true)`);
        await c.query(`SELECT set_config('app.institution_id',$1,true)`, [INST]);
        await c.query(`UPDATE institutions SET name = $2 WHERE id = $1`, [INST, `Continuity Test College ${calls}`]);
        await c.query('COMMIT');
        return ts.submit(d);
      },
    } as unknown as ContinuitySnapshotDeps['timestamper'];
    const j = job('INSTITUTION_EXIT');
    const before = [...storage.objects.keys()].length;
    await expect(runContinuitySnapshot(deps({ timestamper: changing }), j)).rejects.toMatchObject({ code: 'FINAL_CHANGED' });
    expect(calls).toBe(4);
    expect((await rows()).filter((x) => x.final)).toHaveLength(0);
    expect([...storage.objects.keys()].length).toBe(before);
    await h.owner.query('BEGIN');
    await h.owner.query(`SELECT set_config('app.is_platform_admin','true',true)`);
    await h.owner.query(`SELECT set_config('app.institution_id',$1,true)`, [INST]);
    await h.owner.query(`UPDATE institutions SET name = 'Continuity Test College' WHERE id = $1`, [INST]);
    await h.owner.query('COMMIT');
  });

  it('the FINAL snapshot is produced and signed: verifies with core and with the verify-cli (0, 6 and 7)', async () => {
    const j = job('INSTITUTION_EXIT');
    const r = await runContinuitySnapshot(deps(), j);
    expect(r.outcome).toBe('created');
    const finals = (await rows()).filter((x) => x.final);
    expect(finals).toHaveLength(1);
    expect(finals[0]).toMatchObject({ id: j.snapshotId, reason: 'INSTITUTION_EXIT', credential_count: 3, snapshot_sha256: r.snapshotSha256 });

    const f = filesOf(finals[0].storage_prefix);
    // Core: the file is exactly the signed bytes.
    const body = parseStatusSnapshotBytes(f.snap);
    expect(body.final).toBe(true);
    expect(snapshotSha256(f.snap)).toBe(r.snapshotSha256);
    const sig = parseSnapshotSignatureBytes(f.sig);
    expect(sig.signerKid).toBe(head.kid);
    expect(verifyStatusSnapshotSignature(f.snap, sig, headPub)).toBe(true);
    const tampered = Buffer.from(f.snap);
    tampered[tampered.length - 5] = (tampered[tampered.length - 5] as number) ^ 1;
    expect(verifyStatusSnapshotSignature(tampered, sig, headPub)).toBe(false);
    // The proof commits to the digest of the file bytes.
    expect(proofDigest(f.ots as Buffer).toString('hex')).toBe(r.snapshotSha256);
    // Statuses, the DRAFT is left out, one key.
    expect(body.credentials.map((c) => [c.credentialNumber, c.status])).toEqual([
      ['2026-000001', 'ACTIVE'],
      ['2026-000002', 'REVOKED'],
      ['2026-000003', 'SUSPENDED'],
    ]);
    expect(body.keys.map((k) => [k.kid, k.publicKey, k.status])).toEqual([[instKey.kid, instKey.publicKey, 'ACTIVE']]);
    // Another tenant's data never gets in.
    expect(f.snap.toString('utf8')).not.toContain('NUM-a');
    expect(f.snap.toString('utf8')).not.toContain(h.B.institutionId);

    // The real CLI, offline, reading the stored files.
    const name = 'snap.json';
    const files: Record<string, Buffer | string> = {
      [name]: f.snap,
      'snap.sig.json': f.sig,
      [`${name}.ots`]: f.ots as Buffer,
      'platform-keys.json': JSON.stringify({ keys: [{ kid: head.kid, alg: 'Ed25519', publicKey: head.publicKey, status: 'ACTIVE', createdAt: '2026-01-01T00:00:00.000Z', retiredAt: null }] }),
    };
    const cli = async (status: 'ACTIVE' | 'REVOKED' | 'SUSPENDED') => {
      files['cred.json'] = JSON.stringify(creds.get(status)?.file);
      let out = '';
      const code = await verifyCli(['cred.json', '--status-snapshot', name, '--platform-keys', 'platform-keys.json', '--expect-sha256', r.snapshotSha256, '--now', '2027-01-01T00:00:00Z'], {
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
    const ok = await cli('ACTIVE');
    expect(ok.code).toBe(0);
    expect(ok.out).toContain('Final:             yes');
    expect((await cli('REVOKED')).code).toBe(6);
    expect((await cli('SUSPENDED')).code).toBe(7);
  });

  it('a second FINAL snapshot is refused (either final reason) and leaves no files behind', async () => {
    const before = storage.objects.size;
    for (const reason of ['INSTITUTION_EXIT', 'PLATFORM_SHUTDOWN']) {
      const j = job(reason);
      await expect(runContinuitySnapshot(deps(), j)).rejects.toMatchObject({ name: 'ContinuitySnapshotRefusedError', code: 'FINAL_EXISTS' });
      expect([...storage.objects.keys()].some((k) => k.includes(j.snapshotId))).toBe(false);
    }
    expect(storage.objects.size).toBe(before);
    expect((await rows()).filter((x) => x.final)).toHaveLength(1);
    // The database refuses it as well, independent of this job (the partial unique index).
    const code = await h.asOwner((c) =>
      h.code(() =>
        c.query(
          `INSERT INTO continuity_snapshots (id, institution_id, reason, final, as_of, snapshot_sha256, signer_kid, credential_count, storage_prefix)
           VALUES ($1,$2,'PLATFORM_SHUTDOWN',true,now(),$3,'k',0,'continuity/x/')`,
          [h.uid(), INST, 'a'.repeat(64)],
        ),
      ),
    );
    expect(code).toBe('23505');
    // DRILLs are still possible afterwards.
    expect((await runContinuitySnapshot(deps(), job('DRILL'))).outcome).toBe('created');
  });

  it('sentinel scan: no personal data, token, salt, key or reason in any stored file or in the logs', async () => {
    const all = [...storage.objects.entries()].filter(([k]) => k.includes(INST));
    expect(all.length).toBeGreaterThanOrEqual(9);
    const salts = [...creds.values()].map((c) => c.payload.salt);
    const secrets = [
      ...Object.values(S),
      ...salts,
      instKey.encryptedPrivateKey,
      head.encryptedPrivateKey,
      master,
      wrap,
      `${S.vtoken}-1`,
      `${S.htoken}-1`,
      'Holder a',
    ];
    for (const [key, o] of all) {
      // OpenTimestamps proofs are binary: scan the latin1 form as well.
      for (const text of [o.body.toString('utf8'), o.body.toString('latin1')]) {
        for (const s of secrets) expect(text, `${key} leaks ${s.slice(0, 12)}`).not.toContain(s);
      }
    }
    const log = lines.join('\n');
    for (const s of secrets) expect(log).not.toContain(s);
    expect(log).not.toContain(parseSnapshotSignatureBytes(filesOf((await rows()).find((x) => x.final).storage_prefix).sig).signature);
    // The log does say what happened (ids, counts, sha only).
    expect(log).toContain('continuity snapshot created');
  });

  it('reads only the allow-listed sources: the job login cannot see audit metadata or holders', async () => {
    await h.asWorker({ 'app.institution_id': INST }, async (c) => {
      await c.query('SET LOCAL ROLE igaro_continuity');
      expect(await h.code(() => c.query('SELECT metadata FROM audit_logs'))).toBe('42501');
      expect(await h.code(() => c.query('SELECT full_name FROM credential_holders'))).toBe('42501');
      expect(await h.code(() => c.query('SELECT payload FROM credentials'))).toBe('42501');
      expect(await h.code(() => c.query('SELECT encrypted_private_key FROM institution_keys'))).toBe('42501');
    });
  });

  it('the daily head run upgrades pending snapshot proofs in storage; the snapshot and signature are untouched', async () => {
    const final = (await rows()).find((x) => x.final);
    const before = filesOf(final.storage_prefix);
    expect(isCompleteProof(before.ots as Buffer)).toBe(false);
    const run = (timestamper: CalendarTimestamper) =>
      runAuditDailyHead({ pool, signer, timestamper, logger, assumeRole: 'igaro_worker', storage, now: () => new Date('2026-12-21T00:10:00Z') });

    const pending = await run(calendar({ confirmed: false }));
    expect(pending.snapshotProofsUpgraded).toBe(0);
    expect(pending.snapshotProofsPending).toBeGreaterThanOrEqual(1);
    expect(filesOf(final.storage_prefix).ots).toEqual(before.ots);

    const done = await run(calendar({ confirmed: true }));
    expect(done.snapshotProofsUpgraded).toBeGreaterThanOrEqual(1);
    const after = filesOf(final.storage_prefix);
    expect(isCompleteProof(after.ots as Buffer)).toBe(true);
    expect(proofDigest(after.ots as Buffer).toString('hex')).toBe(final.snapshot_sha256);
    expect(after.snap).toEqual(before.snap);
    expect(after.sig).toEqual(before.sig);

    // Nothing left to upgrade; the DRILL taken without a proof is skipped, not an error.
    const idle = await run(calendar({ confirmed: true }));
    expect(idle.snapshotProofsUpgraded).toBe(0);
    expect(idle.snapshotProofsPending).toBe(0);
  });

  it('the ops command enqueues ids only, skips or refuses an institution that already has its final snapshot', async () => {
    const sent: { name: string; data: Record<string, unknown>; options: Record<string, unknown> }[] = [];
    const sender = { send: async (name: string, data: object, options: Record<string, unknown>) => { sent.push({ name, data: data as Record<string, unknown>, options }); return `job-${sent.length}`; } };
    const ctx = { pool, sender, assumeRole: 'igaro_worker' };

    const drill = await enqueueSnapshots(ctx, parseEnqueueArgs(['--institution', SLUG, '--reason', 'DRILL']));
    expect(drill).toMatchObject([{ slug: SLUG, outcome: 'enqueued' }]);
    expect(sent[0]?.name).toBe('continuity.snapshot');
    expect(Object.keys(sent[0]?.data ?? {}).sort()).toEqual(['institutionId', 'reason', 'snapshotId']);
    expect(sent[0]?.options.singletonKey).toBe(continuitySnapshotSingletonKey(sent[0]?.data as never));

    const exit = await enqueueSnapshots(ctx, parseEnqueueArgs(['--institution', SLUG, '--reason', 'INSTITUTION_EXIT']));
    expect(exit).toMatchObject([{ slug: SLUG, outcome: 'refused_final_exists' }]);

    sent.length = 0;
    const all = await enqueueSnapshots(ctx, parseEnqueueArgs(['--all', '--reason', 'PLATFORM_SHUTDOWN']));
    expect(all.find((x) => x.slug === SLUG)?.outcome).toBe('skipped_final_exists');
    expect(sent.some((s) => s.data.institutionId === INST)).toBe(false);
    // The other institutions have none yet: they are queued.
    expect(sent.map((s) => s.data.institutionId)).toEqual(expect.arrayContaining([h.A.institutionId, h.B.institutionId]));
    expect((await enqueueSnapshots(ctx, parseEnqueueArgs(['--institution', 'no-such-college', '--reason', 'DRILL'])))[0]?.outcome).toBe('not_found');
  });
});
