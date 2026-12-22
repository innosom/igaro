// igaro-verify with a final status snapshot (T-120, ADR 0075 D10): exit codes 0/1/2/3/4/6/7/8, VALID_WITH_WARNING, snapshot
// trust, --expect-sha256, DRILL lists, key consistency, tombstones and the .ots commitment. All offline.
import { mkdtempSync, readFileSync, truncateSync, writeFileSync } from 'node:fs';
import { createHash, generateKeyPairSync, randomBytes, randomUUID, type KeyObject } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  buildCredentialTombstone,
  buildStatusSnapshot,
  generateSalt,
  generateSigningKey,
  signCredential,
  signStatusSnapshot,
  snapshotSignatureBytes,
  statusSnapshotBytes,
  unwrapPrivateKey,
  type CredentialPayloadV1,
  type SnapshotCredentialStatus,
  type SnapshotKeyStatus,
  type StatusSnapshotCredentialInput,
  type StatusSnapshotInput,
} from '@igaro/core';
import { EXIT, EXPECT_SHA256_REQUIRED, main, MAX_SNAPSHOT_BYTES, NOT_TIED_LABEL, SNAPSHOT_EXIT, USAGE, type CliIo } from './index.js';

// ---- Frozen fixtures: the igaro.status-snapshot.v1 golden set of packages/core/src/status-snapshot.test.ts.
const FIX = new URL('../fixtures/', import.meta.url);
const fx = (n: string) => readFileSync(new URL(n, FIX));
const G_SNAP = 'igaro-status-eau-20261215T120000Z.json';
const G_SIG = 'igaro-status-eau-20261215T120000Z.sig.json';
const GOLDEN_SNAPSHOT_SHA256 = '6823693984050e3d69a60dd1ecebbd925c36847a4951210dd082bff4470d2048';
const GOLDEN_SNAPSHOT_SIGNATURE = 'tzfnxsSuIs32PAGzhD54pxeqc_03la0xZFHzxs2ClxbwR28VXOVA71zj7Suv7Ns7dmn_QQLjuxkG5PXQtDRvCA';
const GOLDEN_SALT = 'AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8';
const GOLDEN_CRED_SIG = 'FbZ_rBFekgcLk2W4F9aKA5JQUeU0o54xHvZrLTu-rRl1gDttlFLAAAL_ddofykiMMi_yGtxV2iltkNy7Qqs4CA';
const NOW = '2027-01-01T00:00:00Z';

type Files = Record<string, string | Buffer>;
interface Run { code: number; out: string; err: string; fetched: string[] }

async function run(argv: string[], files: Files, useRealFs = false): Promise<Run> {
  let out = '';
  let err = '';
  const fetched: string[] = [];
  const io: CliIo = {
    stdout: (s) => { out += s; },
    stderr: (s) => { err += s; },
    ...(useRealFs
      ? {}
      : {
          readFile: async (p: string) => {
            const f = files[p];
            if (f === undefined) throw new Error(`ENOENT: no such file ${p}`);
            return Buffer.isBuffer(f) ? f : Buffer.from(f, 'utf8');
          },
        }),
    fetch: (async (input: string | URL | Request) => {
      fetched.push(String(input));
      throw new TypeError('offline test: no network');
    }) as typeof fetch,
  };
  const code = await main(argv, io);
  return { code, out, err, fetched };
}

const goldenFiles = (): Files => ({
  'cred.json': fx('golden-credential.json'),
  [G_SNAP]: fx(G_SNAP),
  [G_SIG]: fx(G_SIG),
  'platform-keys.json': fx('golden-platform-keys.json'),
});
/** Without --expect-sha256: refused with exit 3 since T-133 unless --trust-platform-key-only is added. */
const goldenBase = ['cred.json', '--status-snapshot', G_SNAP, '--platform-keys', 'platform-keys.json', '--now', NOW];
/** T-133 (ADR 0085 decision 7): the README fingerprint is required, so the golden runs pass the genuine one. */
const goldenArgs = [...goldenBase, '--expect-sha256', GOLDEN_SNAPSHOT_SHA256];

const OTS_MAGIC = Buffer.from('004f70656e54696d657374616d7073000050726f6f6600bf89e2e884e89294', 'hex');
const ots = (sha: string) => Buffer.concat([OTS_MAGIC, Buffer.from([0x01, 0x08]), Buffer.from(sha, 'hex'), Buffer.from([0x00, 0x83, 0xdf])]);

function noSecrets(r: Run, extra: string[] = []): void {
  for (const s of [GOLDEN_SALT, GOLDEN_SNAPSHOT_SIGNATURE, GOLDEN_CRED_SIG, ...extra]) {
    expect(r.out).not.toContain(s);
    expect(r.err).not.toContain(s);
  }
}

describe('golden status snapshot (frozen fixtures; with the genuine --expect-sha256, required since T-133)', () => {
  it('the fixture bytes hash to the golden value and have no trailing newline', () => {
    const b = fx(G_SNAP);
    expect(createHash('sha256').update(b).digest('hex')).toBe(GOLDEN_SNAPSHOT_SHA256);
    expect(b[b.length - 1]).toBe(0x7d);
    expect(fx(G_SIG).toString('utf8')).toContain(GOLDEN_SNAPSHOT_SIGNATURE);
  });

  it('the golden credential is VALID (exit 0) against it, fully offline, printing asOf/final/reason/SHA-256', async () => {
    const r = await run(goldenArgs, goldenFiles());
    expect(r.code).toBe(EXIT.VALID);
    expect(r.out).toMatch(/^Result: VALID\n/);
    expect(r.out).toContain('As of:             2026-12-15T12:00:00Z');
    expect(r.out).toContain('Final:             yes');
    expect(r.out).toContain('Reason:            INSTITUTION_EXIT');
    expect(r.out).toContain(`SHA-256:           ${GOLDEN_SNAPSHOT_SHA256}`);
    expect(r.out).toContain('Status:            ACTIVE since 2026-08-13T00:00:00Z');
    expect(r.out).toContain('platform key igaro-head-2026-01 (RETIRED)');
    expect(r.out).toContain('no .ots proof beside the snapshot');
    expect(r.out).toContain('Tied to institution: yes (equals --expect-sha256)');
    expect(r.out).not.toContain(NOT_TIED_LABEL);
    expect(r.fetched).toEqual([]);
    noSecrets(r, ['EAU20260125']);
  });

  it('--json carries the snapshot facts and the exit code, never the signature', async () => {
    const r = await run([...goldenArgs, '--json'], goldenFiles());
    const j = JSON.parse(r.out) as Record<string, unknown>;
    expect(j.result).toBe('VALID');
    expect(j.exitCode).toBe(0);
    expect(j.statusChecked).toBe(true);
    expect(j.tiedToInstitution).toBe(true);
    expect(j.snapshot).toMatchObject({
      sha256: GOLDEN_SNAPSHOT_SHA256, asOf: '2026-12-15T12:00:00Z', final: true, reason: 'INSTITUTION_EXIT',
      practiceList: false, signerKid: 'igaro-head-2026-01', ots: 'ABSENT',
      entry: { credentialNumber: 'EAU-2026-7K4M9QXT', status: 'ACTIVE', supersededBy: null, erased: false },
    });
    noSecrets(r);
  });

  it('--expect-sha256: equal passes (any case), different is exit 1', async () => {
    expect((await run([...goldenBase, '--expect-sha256', GOLDEN_SNAPSHOT_SHA256.toUpperCase()], goldenFiles())).code).toBe(0);
    const r = await run([...goldenBase, '--expect-sha256', 'ab'.repeat(32)], goldenFiles());
    expect(r.code).toBe(EXIT.VERIFICATION_FAILED);
    expect(r.out).toContain('SNAPSHOT_INVALID');
    expect(r.out).toContain('does not equal --expect-sha256');
    expect(r.out).not.toContain('Holder:');
    expect((await run([...goldenBase, '--expect-sha256', 'xyz'], goldenFiles())).code).toBe(EXIT.INPUT_ERROR);
  });

  it('a tampered snapshot (one changed byte) is exit 1 SNAPSHOT_INVALID and the credential is not judged', async () => {
    const t = Buffer.from(fx(G_SNAP).toString('utf8').replace('"statusSince":"2026-08-13T00:00:00Z"', '"statusSince":"2026-08-13T00:00:01Z"'));
    const r = await run(goldenArgs, { ...goldenFiles(), [G_SNAP]: t });
    expect(r.code).toBe(1);
    expect(r.out).toContain('SNAPSHOT_INVALID');
    expect(r.out).not.toContain('Holder:');
    // Re-serialised with whitespace: same content, not the signed bytes.
    const pretty = Buffer.from(JSON.stringify(JSON.parse(fx(G_SNAP).toString('utf8')), null, 2));
    expect((await run(goldenArgs, { ...goldenFiles(), [G_SNAP]: pretty })).code).toBe(1);
    const nl = Buffer.concat([fx(G_SNAP), Buffer.from('\n')]);
    expect((await run(goldenArgs, { ...goldenFiles(), [G_SNAP]: nl })).code).toBe(1);
  });

  it('a malformed or wrong signature file is exit 1', async () => {
    const sig = JSON.parse(fx(G_SIG).toString('utf8')) as Record<string, string>;
    const pretty = JSON.stringify(sig, null, 1);
    expect((await run(goldenArgs, { ...goldenFiles(), [G_SIG]: pretty })).code).toBe(1);
    const v2 = fx(G_SIG).toString('utf8').replace('igaro.status-snapshot.sig.v1', 'igaro.status-snapshot.sig.v2');
    expect((await run(goldenArgs, { ...goldenFiles(), [G_SIG]: v2 })).code).toBe(1);
    const otherSig = fx(G_SIG).toString('utf8').replace(GOLDEN_SNAPSHOT_SIGNATURE, GOLDEN_CRED_SIG);
    const r = await run(goldenArgs, { ...goldenFiles(), [G_SIG]: otherSig });
    expect(r.code).toBe(1);
    expect(r.out).toContain('snapshot signature does not verify');
  });

  it('the signer key: missing from platform keys, COMPROMISED, or another key is exit 1', async () => {
    const pk = JSON.parse(fx('golden-platform-keys.json').toString('utf8')) as { keys: Record<string, unknown>[] };
    const compromised = JSON.stringify({ keys: [{ ...pk.keys[0], status: 'COMPROMISED' }] });
    const r = await run(goldenArgs, { ...goldenFiles(), 'platform-keys.json': compromised });
    expect(r.code).toBe(1);
    expect(r.out).toContain('platform key igaro-head-2026-01 is marked COMPROMISED');
    const missing = JSON.stringify({ keys: [{ ...pk.keys[0], kid: 'other' }] });
    expect((await run(goldenArgs, { ...goldenFiles(), 'platform-keys.json': missing })).code).toBe(1);
    const wrongKey = JSON.stringify({ keys: [{ ...pk.keys[0], publicKey: '11qYAYKxCrfVS_7TyWQHOg7hcvPapiMlrwIaaPcHURo' }] });
    expect((await run(goldenArgs, { ...goldenFiles(), 'platform-keys.json': wrongKey })).code).toBe(1);
    const odd = JSON.stringify({ keys: [{ ...pk.keys[0], status: 'PENDING' }] });
    expect((await run(goldenArgs, { ...goldenFiles(), 'platform-keys.json': odd })).code).toBe(1);
  });

  it('the golden erased credential against an ACTIVE entry is exit 1 (tombstone inconsistent)', async () => {
    const r = await run(goldenArgs, { ...goldenFiles(), 'cred.json': fx('golden-erased-credential.json') });
    expect(r.code).toBe(1);
    expect(r.out).toContain('TOMBSTONE_INCONSISTENT');
  });

  it('--keys with the same key bytes agrees (exit 0); the snapshot keys are used either way', async () => {
    const r = await run([...goldenArgs, '--keys', 'keys.json'], { ...goldenFiles(), 'keys.json': fx('golden-keys.json') });
    expect(r.code).toBe(0);
    expect(r.out).toContain('key eau-2026-01 matches the current keys document (ACTIVE)');
    expect(r.out).toContain('Keys:          from the status snapshot, compared with keys.json');
  });

  it('the .ots file beside the snapshot must commit to its SHA-256', async () => {
    const ok = await run(goldenArgs, { ...goldenFiles(), [`${G_SNAP}.ots`]: ots(GOLDEN_SNAPSHOT_SHA256) });
    expect(ok.code).toBe(0);
    expect(ok.out).toContain(`run \`ots verify ${G_SNAP}.ots\` for the Bitcoin check`);
    const other = await run(goldenArgs, { ...goldenFiles(), [`${G_SNAP}.ots`]: ots('ab'.repeat(32)) });
    expect(other.code).toBe(1);
    expect(other.out).toContain('does not commit');
    const junk = await run(goldenArgs, { ...goldenFiles(), [`${G_SNAP}.ots`]: Buffer.from('not a proof') });
    expect(junk.code).toBe(1);
  });

  it('--snapshot-sig names the signature file; without it a missing .sig.json is an input error', async () => {
    const f = goldenFiles();
    const moved: Files = { ...f, 'elsewhere.sig': f[G_SIG]! };
    delete moved[G_SIG];
    expect((await run([...goldenArgs, '--snapshot-sig', 'elsewhere.sig'], moved)).code).toBe(0);
    expect((await run(goldenArgs, moved)).code).toBe(EXIT.INPUT_ERROR);
  });
});

describe('arguments', () => {
  it('snapshot options need --status-snapshot, and --status-snapshot needs --platform-keys', async () => {
    for (const extra of [['--platform-keys', 'p.json'], ['--snapshot-sig', 's'], ['--expect-sha256', 'ab'.repeat(32)], ['--allow-non-final'], ['--trust-platform-key-only']]) {
      expect((await run(['cred.json', '--keys', 'keys.json', ...extra], goldenFiles())).code).toBe(EXIT.INPUT_ERROR);
    }
    const r = await run(['cred.json', '--status-snapshot', G_SNAP], goldenFiles());
    expect(r.code).toBe(EXIT.INPUT_ERROR);
    expect(r.err).toContain('--platform-keys');
  });
  it('snapshot inputs are local files only; nothing is fetched', async () => {
    const base = ['--platform-keys', 'platform-keys.json'];
    const a = await run(['https://igaro.example/api/v1/verify/tok/credential.json', '--status-snapshot', G_SNAP, ...base], goldenFiles());
    expect(a.code).toBe(EXIT.INPUT_ERROR);
    const b = await run(['cred.json', '--status-snapshot', 'https://x.example/s.json', ...base], goldenFiles());
    expect(b.code).toBe(EXIT.INPUT_ERROR);
    const c = await run(['cred.json', '--status-snapshot', G_SNAP, '--platform-keys', 'https://x.example/p.json'], goldenFiles());
    expect(c.code).toBe(EXIT.INPUT_ERROR);
    expect([...a.fetched, ...b.fetched, ...c.fetched]).toEqual([]);
    expect(a.err).not.toContain('tok');
  });
  it('help lists the new options and codes; 0 to 5 are unchanged', () => {
    for (const o of ['--status-snapshot', '--snapshot-sig', '--platform-keys', '--expect-sha256', '--trust-platform-key-only', '--allow-non-final', '6 REVOKED', '7 SUSPENDED', '8 SUPERSEDED', '5 ERASED']) {
      expect(USAGE).toContain(o);
    }
    expect(EXIT).toEqual({ VALID: 0, VERIFICATION_FAILED: 1, EXPIRED: 2, INPUT_ERROR: 3, NOT_FOUND: 4, ERASED: 5 });
    expect(SNAPSHOT_EXIT).toEqual({ REVOKED: 6, SUSPENDED: 7, SUPERSEDED: 8 });
  });
  it('refuses a snapshot over 512 MiB without reading it (real file system, sparse file; --expect-sha256 passed so the T-133 refusal does not come first)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'igaro-snap-'));
    const big = join(dir, 'big.json');
    writeFileSync(big, '');
    truncateSync(big, MAX_SNAPSHOT_BYTES + 1);
    writeFileSync(join(dir, 'cred.json'), fx('golden-credential.json'));
    writeFileSync(join(dir, 'pk.json'), fx('golden-platform-keys.json'));
    const r = await run([join(dir, 'cred.json'), '--status-snapshot', big, '--platform-keys', join(dir, 'pk.json'), '--expect-sha256', GOLDEN_SNAPSHOT_SHA256], {}, true);
    expect(r.code).toBe(EXIT.INPUT_ERROR);
    expect(r.err).toContain('status snapshot: file too large');
  });
  it('reads real files from disk (golden set copied to a temp dir, with .ots; with the genuine --expect-sha256, required since T-133)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'igaro-snap-'));
    for (const [n, b] of Object.entries(goldenFiles())) writeFileSync(join(dir, n), b);
    writeFileSync(join(dir, `${G_SNAP}.ots`), ots(GOLDEN_SNAPSHOT_SHA256));
    const r = await run([join(dir, 'cred.json'), '--status-snapshot', join(dir, G_SNAP), '--platform-keys', join(dir, 'platform-keys.json'), '--expect-sha256', GOLDEN_SNAPSHOT_SHA256, '--now', NOW], {}, true);
    expect(r.code).toBe(0);
    expect(r.out).toContain('commits to this SHA-256');
  });
});

// ---- Generated scenarios (random keys; not frozen).

const INST = randomUUID();
const masterKey = randomBytes(32);

function newKey(): { kid: string; publicKey: string; privateKey: KeyObject } {
  const k = generateSigningKey(masterKey);
  return { kid: k.kid, publicKey: k.publicKey, privateKey: unwrapPrivateKey(k.encryptedPrivateKey, masterKey, k.kid) };
}
const instKey = newKey();
const platform = (() => {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const raw = (publicKey.export({ format: 'jwk' }) as { x: string }).x;
  return { kid: 'head_test_1', publicKey: raw, privateKey };
})();

interface Cred { payload: CredentialPayloadV1; file: Record<string, unknown>; dataHash: string }

function issue(n: string, opts: { expiresAt?: string | null; institutionId?: string; key?: typeof instKey } = {}): Cred {
  const key = opts.key ?? instKey;
  const payload: CredentialPayloadV1 = {
    schemaVersion: 'igaro.credential.v1',
    credentialId: randomUUID(),
    credentialNumber: n,
    institutionId: opts.institutionId ?? INST,
    issuerKeyId: key.kid,
    credentialType: 'STUDENT_ID',
    holder: { fullName: 'Sentinel Holder Name', externalId: 'EXT-SENTINEL-1', photoSha256: 'ef'.repeat(32) },
    attributes: { program: 'Sentinel Program' },
    issuedAt: '2026-08-13T00:00:00Z',
    expiresAt: opts.expiresAt === undefined ? '2027-08-13T00:00:00Z' : opts.expiresAt,
    salt: generateSalt(),
  };
  const s = signCredential(payload, key.privateKey);
  return {
    payload,
    dataHash: s.dataHash,
    file: { payload, dataHash: s.dataHash, signature: s.signature, kid: key.kid, publicKeysUrl: '/i/test-inst/keys.json' },
  };
}

function entry(c: Cred, status: SnapshotCredentialStatus, extra: Partial<StatusSnapshotCredentialInput> = {}): StatusSnapshotCredentialInput {
  return {
    credentialNumber: c.payload.credentialNumber,
    dataHash: c.dataHash,
    issuerKeyId: c.payload.issuerKeyId,
    status,
    statusSince: '2026-11-01T08:00:00Z',
    expiresAt: c.payload.expiresAt,
    supersededBy: null,
    erased: false,
    ...extra,
  };
}

const active = issue('2026-000001');
const revoked = issue('2026-000002');
const suspended = issue('2026-000003');
const superseded = issue('2026-000004');
const replacement = issue('2026-000005');
const expired = issue('2026-000006', { expiresAt: '2026-10-01T00:00:00Z' });
const revokedExpired = issue('2026-000007', { expiresAt: '2026-10-01T00:00:00Z' });
const notListed = issue('2026-000099');

const baseEntries = (): StatusSnapshotCredentialInput[] => [
  entry(active, 'ACTIVE'),
  entry(revoked, 'REVOKED'),
  entry(suspended, 'SUSPENDED'),
  entry(superseded, 'SUPERSEDED', { supersededBy: replacement.payload.credentialNumber }),
  entry(replacement, 'ACTIVE'),
  entry(expired, 'ACTIVE'),
  entry(revokedExpired, 'REVOKED'),
];

interface SnapOpts {
  reason?: StatusSnapshotInput['reason'];
  institutionStatus?: 'ACTIVE' | 'SUSPENDED';
  keyStatus?: SnapshotKeyStatus;
  credentials?: StatusSnapshotCredentialInput[];
  institutionId?: string;
  keyPublic?: string;
  /** Replace the institution keys in the list (forged lists, T-133). */
  keys?: StatusSnapshotInput['keys'];
}

function snapshotFiles(o: SnapOpts = {}): { snap: Buffer; sig: Buffer; sha: string } {
  const s = buildStatusSnapshot({
    snapshotId: randomUUID(),
    reason: o.reason ?? 'PLATFORM_SHUTDOWN',
    asOf: '2026-12-15T12:00:00Z',
    institution: { id: o.institutionId ?? INST, slug: 'test-inst', name: 'Test Institute', status: o.institutionStatus ?? 'ACTIVE' },
    auditChainHead: { seq: 17, entryHash: 'aa'.repeat(32) },
    keys: o.keys ?? [{ kid: instKey.kid, publicKey: o.keyPublic ?? instKey.publicKey, status: o.keyStatus ?? 'RETIRED', createdAt: '2026-08-01T00:00:00Z', retiredAt: '2026-12-15T12:00:00Z' }],
    credentials: o.credentials ?? baseEntries(),
  });
  const snap = statusSnapshotBytes(s);
  const sigObj = signStatusSnapshot(snap, platform.privateKey, platform.kid);
  return { snap, sig: snapshotSignatureBytes(sigObj), sha: sigObj.snapshotSha256 };
}

const platformKeysDoc = (status = 'ACTIVE') =>
  JSON.stringify({ keys: [{ kid: platform.kid, alg: 'Ed25519', publicKey: platform.publicKey, status, createdAt: '2026-01-01T00:00:00.000Z', retiredAt: null }] });

const SNAP = 'igaro-status-test-inst-20261215T120000Z.json';
const SIG = 'igaro-status-test-inst-20261215T120000Z.sig.json';

/**
 * Builds a list from `o` and checks `c` against it. Since T-133 the check passes that list's own SHA-256 as --expect-sha256
 * (the list is genuine: the test signed it as the platform), so every D10 scenario below runs as documented use does.
 */
async function check(c: Cred | Record<string, unknown>, o: SnapOpts = {}, extraArgs: string[] = [], extraFiles: Files = {}): Promise<Run> {
  const files = snapshotFiles(o);
  return checkAgainst(c, files, ['--expect-sha256', files.sha, ...extraArgs], extraFiles);
}

/** Checks `c` against given list files with exactly `args` (no --expect-sha256 added). */
async function checkAgainst(c: Cred | Record<string, unknown>, files: { snap: Buffer; sig: Buffer }, args: string[] = [], extraFiles: Files = {}): Promise<Run> {
  const { snap, sig } = files;
  const file = 'file' in c ? (c as Cred).file : c;
  return run(['cred.json', '--status-snapshot', SNAP, '--platform-keys', 'pk.json', '--now', NOW, ...args], {
    'cred.json': JSON.stringify(file),
    [SNAP]: snap,
    [SIG]: sig,
    'pk.json': platformKeysDoc(),
    ...extraFiles,
  });
}

const SENTINELS = ['Sentinel Holder Name', 'EXT-SENTINEL-1', 'Sentinel Program'];

// T-133: every D10 block below checks with the list's genuine --expect-sha256 (see check()), as the fingerprint is required.
describe('D10 exit codes (with the genuine --expect-sha256, required since T-133)', () => {
  it('ACTIVE -> 0 VALID', async () => {
    const r = await check(active);
    expect(r.code).toBe(0);
    expect(r.out).toMatch(/^Result: VALID\n/);
  });
  it('REVOKED -> 6', async () => {
    const r = await check(revoked);
    expect(r.code).toBe(SNAPSHOT_EXIT.REVOKED);
    expect(r.out).toMatch(/^Result: REVOKED\n/);
    expect(r.out).toContain('REVOKED since 2026-11-01T08:00:00Z');
  });
  it('SUSPENDED -> 7', async () => {
    const r = await check(suspended);
    expect(r.code).toBe(SNAPSHOT_EXIT.SUSPENDED);
    expect(r.out).toMatch(/^Result: SUSPENDED\n/);
  });
  it('SUPERSEDED -> 8 and shows the replacement number', async () => {
    const r = await check(superseded);
    expect(r.code).toBe(SNAPSHOT_EXIT.SUPERSEDED);
    expect(r.out).toMatch(/^Result: SUPERSEDED \(replaced by 2026-000005\)\n/);
    expect(r.out).toContain('Replaced by:       2026-000005');
  });
  it('expired ACTIVE -> 2; REVOKED wins over expiry -> 6', async () => {
    expect((await check(expired)).code).toBe(EXIT.EXPIRED);
    expect((await check(revokedExpired)).code).toBe(SNAPSHOT_EXIT.REVOKED);
  });
  it('institution SUSPENDED -> 0 VALID_WITH_WARNING (status codes still win)', async () => {
    const r = await check(active, { institutionStatus: 'SUSPENDED' });
    expect(r.code).toBe(0);
    expect(r.out).toMatch(/^Result: VALID WITH WARNING \(INSTITUTION_SUSPENDED\)\n/);
    expect(r.out).toContain('[warn] the institution was SUSPENDED');
    const j = JSON.parse((await check(active, { institutionStatus: 'SUSPENDED' }, ['--json'])).out) as { result: string; exitCode: number };
    expect(j).toMatchObject({ result: 'VALID_WITH_WARNING', exitCode: 0 });
    expect((await check(revoked, { institutionStatus: 'SUSPENDED' })).code).toBe(6);
  });
  it('not in the snapshot -> 4 NOT_IN_SNAPSHOT', async () => {
    const r = await check(notListed);
    expect(r.code).toBe(EXIT.NOT_FOUND);
    expect(r.out).toMatch(/^Result: NOT FOUND\n/);
    expect(JSON.parse((await check(notListed, {}, ['--json'])).out).reason).toBe('NOT_IN_SNAPSHOT');
  });
  it('a snapshot of another institution -> 3', async () => {
    const r = await check(active, { institutionId: randomUUID() });
    expect(r.code).toBe(EXIT.INPUT_ERROR);
    expect(r.out).toContain('WRONG SNAPSHOT FILE');
  });
  it('a tampered credential -> 1 even when the entry is REVOKED (integrity before status)', async () => {
    const t = structuredClone(revoked.file) as { payload: CredentialPayloadV1 };
    t.payload.holder.fullName = 'Someone Else';
    const r = await check(t);
    expect(r.code).toBe(1);
    expect(r.out).toContain('HASH_MISMATCH');
  });
  it('output never contains salts, signatures or holder sentinels beyond the existing holder line', async () => {
    for (const c of [active, revoked, superseded]) {
      const r = await check(c, {}, ['--json']);
      expect(r.out).not.toContain(c.payload.salt);
      expect(r.out).not.toContain(String(c.file.signature));
      for (const s of SENTINELS.slice(1)) expect(r.out).not.toContain(s);
    }
  });
});

describe('D10 step 1: DRILL lists (with the genuine --expect-sha256, required since T-133)', () => {
  it('a DRILL list without --allow-non-final -> 1 SNAPSHOT_NOT_FINAL, credential not judged', async () => {
    const r = await check(revoked, { reason: 'DRILL' });
    expect(r.code).toBe(1);
    expect(r.out).toContain('SNAPSHOT_NOT_FINAL');
    expect(r.out).not.toContain('Holder:');
  });
  it('with --allow-non-final the status is computed and labelled a practice list', async () => {
    const r = await check(revoked, { reason: 'DRILL' }, ['--allow-non-final']);
    expect(r.code).toBe(6);
    expect(r.out).toContain('Practice list, not final: status as of 2026-12-15T12:00:00Z only.');
    expect(r.out).toContain('Final:             no (practice list)');
    expect((await check(active, { reason: 'DRILL' }, ['--allow-non-final'])).code).toBe(0);
  });
});

describe('D10 step 3: key consistency (with the genuine --expect-sha256, required since T-133)', () => {
  const keysDoc = (k: Record<string, unknown>[]) => JSON.stringify({ keys: k });
  const ok = { kid: instKey.kid, alg: 'Ed25519', publicKey: instKey.publicKey, status: 'RETIRED', createdAt: '2026-08-01T00:00:00.000Z', retiredAt: null };
  it('same key -> passes', async () => {
    expect((await check(active, {}, ['--keys', 'k.json'], { 'k.json': keysDoc([ok]) })).code).toBe(0);
  });
  it('different public key bytes -> 1 KEY_MISMATCH', async () => {
    const other = newKey();
    const r = await check(active, {}, ['--keys', 'k.json'], { 'k.json': keysDoc([{ ...ok, publicKey: other.publicKey }]) });
    expect(r.code).toBe(1);
    expect(r.out).toContain('KEY_MISMATCH');
  });
  it('kid missing from the keys document -> 1 KEY_MISMATCH', async () => {
    const r = await check(active, {}, ['--keys', 'k.json'], { 'k.json': keysDoc([{ ...ok, kid: 'kid_0000000000000000' }]) });
    expect(r.code).toBe(1);
    expect(r.out).toContain('KEY_MISMATCH');
  });
  it('kid in the keys document but not in the snapshot -> 1 KEY_MISMATCH', async () => {
    const other = newKey();
    const c = issue('2026-000050', { key: other });
    const r = await check(c, {}, ['--keys', 'k.json'], { 'k.json': keysDoc([ok, { ...ok, kid: other.kid, publicKey: other.publicKey }]) });
    expect(r.code).toBe(1);
    expect(r.out).toContain('KEY_MISMATCH');
  });
  it('a later COMPROMISED in the keys document wins over RETIRED in the snapshot -> 1 KEY_COMPROMISED', async () => {
    const r = await check(revoked, {}, ['--keys', 'k.json'], { 'k.json': keysDoc([{ ...ok, status: 'COMPROMISED' }]) });
    expect(r.code).toBe(1);
    expect(r.out).toContain('KEY_COMPROMISED');
  });
  it('COMPROMISED in the snapshot itself -> 1 (step 4)', async () => {
    const r = await check(active, { keyStatus: 'COMPROMISED' });
    expect(r.code).toBe(1);
    expect(r.out).toContain('KEY_COMPROMISED');
  });
  it('a snapshot key that does not match the signing key -> 1 SIGNATURE_INVALID', async () => {
    expect((await check(active, { keyPublic: newKey().publicKey })).code).toBe(1);
  });
});

describe('D10 step 5: entry must match the signed file (with the genuine --expect-sha256, required since T-133)', () => {
  it('credential number differs -> 1', async () => {
    const creds = baseEntries();
    creds[0] = { ...creds[0]!, credentialNumber: '2026-000098' };
    const r = await check(active, { credentials: creds });
    expect(r.code).toBe(1);
    expect(r.out).toContain('SNAPSHOT_ENTRY_MISMATCH');
  });
  it('expiry differs -> 1', async () => {
    const creds = baseEntries();
    creds[0] = { ...creds[0]!, expiresAt: '2030-01-01T00:00:00Z' };
    expect((await check(active, { credentials: creds })).code).toBe(1);
  });
  it('the same data hash listed twice -> 1', async () => {
    const creds = baseEntries();
    creds.push({ ...creds[0]!, credentialNumber: '2026-000097' });
    expect((await check(active, { credentials: creds })).code).toBe(1);
  });
});

describe('D10 step 8: erased (tombstone) files (with the genuine --expect-sha256, required since T-133)', () => {
  const tomb = (c: Cred) => ({
    ...c.file,
    payload: buildCredentialTombstone(c.payload, c.dataHash, '2026-12-10T12:00:00Z'),
    erased: true,
  });
  it('REVOKED entry -> 6, SUPERSEDED entry -> 8', async () => {
    const creds = baseEntries().map((e) => (e.dataHash === revoked.dataHash || e.dataHash === superseded.dataHash ? { ...e, erased: true } : e));
    const r6 = await check(tomb(revoked), { credentials: creds });
    expect(r6.code).toBe(6);
    expect(r6.out).toContain("erased at the institution's request");
    for (const s of SENTINELS) expect(r6.out).not.toContain(s);
    expect((await check(tomb(superseded), { credentials: creds })).code).toBe(8);
  });
  it('SUSPENDED or ACTIVE entry -> 1 (inconsistent), even if the signed expiry has passed', async () => {
    const s = await check(tomb(suspended));
    expect(s.code).toBe(1);
    expect(s.out).toContain('TOMBSTONE_INCONSISTENT');
    expect((await check(tomb(active))).code).toBe(1);
    expect((await check(tomb(expired))).code).toBe(1);
  });
  it('a tombstone with a bad signature -> 1 before any status', async () => {
    const t = { ...tomb(revoked), signature: String(superseded.file.signature) };
    expect((await check(t)).code).toBe(1);
  });
});

// ---- T-133 (ADR 0085 decision 7; security review H1 and re-review M on T-130): a leaked platform key alone must not be
// enough for a clean status result. Every forged list below is signed with the valid, ACTIVE platform key and has no .ots.
describe('T-133: --expect-sha256 is required for a status result from a snapshot', () => {
  const TRUST = '--trust-platform-key-only';
  const keysDoc = (k: Record<string, unknown>[]) => JSON.stringify({ keys: k });
  /** The institution's genuine published keys document. */
  const genuineKeys = { 'k.json': keysDoc([{ kid: instKey.kid, alg: 'Ed25519', publicKey: instKey.publicKey, status: 'RETIRED', createdAt: '2026-08-01T00:00:00.000Z', retiredAt: null }]) };
  /** The genuine final list; its SHA-256 is the README fingerprint. */
  const genuine = snapshotFiles();
  const GENUINE_SHA = genuine.sha;

  const attacker = newKey();
  const forgedKey = (kid: string) => [{ kid, publicKey: attacker.publicKey, status: 'ACTIVE' as const, createdAt: '2026-08-01T00:00:00Z', retiredAt: null }];
  // (a1) the forger's own key under its own kid: the kid is missing from the genuine keys document.
  const forgedNewKid = issue('2026-666001', { key: attacker });
  const listNewKid = snapshotFiles({ keys: forgedKey(attacker.kid), credentials: [entry(forgedNewKid, 'ACTIVE')] });
  // (a2) the forger's key bytes under the institution's genuine kid.
  const forgedReusedKid = issue('2026-666002', { key: { ...attacker, kid: instKey.kid } });
  const listReusedKid = snapshotFiles({ keys: forgedKey(instKey.kid), credentials: [entry(forgedReusedKid, 'ACTIVE')] });
  // (b) genuine keys kept, a genuine REVOKED entry flipped to ACTIVE.
  const flippedList = snapshotFiles({
    credentials: baseEntries().map((e) => (e.dataHash === revoked.dataHash ? { ...e, status: 'ACTIVE' as const } : e)),
  });

  const forged = [
    ['a new kid', forgedNewKid, listNewKid],
    ['a reused kid with different key bytes', forgedReusedKid, listReusedKid],
  ] as const;

  for (const [label, cred, list] of forged) {
    describe(`a forged list naming an attacker institution key (${label}), its credential listed ACTIVE`, () => {
      it('no options -> exit 3 with the fixed message, nothing judged', async () => {
        const r = await checkAgainst(cred, list);
        expect(r.code).toBe(EXIT.INPUT_ERROR);
        expect(r.err).toContain(EXPECT_SHA256_REQUIRED);
        expect(r.err).toContain('--expect-sha256');
        expect(r.err).toContain('continuity README');
        expect(r.out).toBe('');
        const j = await checkAgainst(cred, list, ['--json']);
        expect(j.code).toBe(EXIT.INPUT_ERROR);
        expect(JSON.parse(j.out)).toMatchObject({ result: 'INPUT_ERROR', exitCode: 3, error: EXPECT_SHA256_REQUIRED });
      });
      it(`${TRUST} -> exit 0, labelled not tied to the institution (human and JSON)`, async () => {
        const r = await checkAgainst(cred, list, [TRUST]);
        expect(r.code).toBe(EXIT.VALID);
        expect(r.out).toMatch(/^Result: VALID\n/);
        expect(r.out).toContain(`Warning: ${NOT_TIED_LABEL}.`);
        expect(r.out).toContain('Tied to institution: no');
        expect(r.out).toContain('no .ots proof beside the snapshot');
        const j = JSON.parse((await checkAgainst(cred, list, [TRUST, '--json'])).out) as Record<string, unknown>;
        expect(j).toMatchObject({ result: 'VALID', exitCode: 0, tiedToInstitution: false });
      });
      it('the genuine --expect-sha256 -> exit 1 SNAPSHOT_INVALID', async () => {
        for (const extra of [[], [TRUST]]) {
          const r = await checkAgainst(cred, list, ['--expect-sha256', GENUINE_SHA, '--json', ...extra]);
          expect(r.code).toBe(EXIT.VERIFICATION_FAILED);
          expect(JSON.parse(r.out)).toMatchObject({ reason: 'SNAPSHOT_INVALID', tiedToInstitution: false });
        }
      });
      it('the genuine --keys alone -> exit 3 (keys are not statuses)', async () => {
        const r = await checkAgainst(cred, list, ['--keys', 'k.json'], genuineKeys);
        expect(r.code).toBe(EXIT.INPUT_ERROR);
        expect(r.err).toContain(EXPECT_SHA256_REQUIRED);
      });
      it(`the genuine --keys with ${TRUST} -> exit 1 KEY_MISMATCH`, async () => {
        const r = await checkAgainst(cred, list, ['--keys', 'k.json', TRUST, '--json'], genuineKeys);
        expect(r.code).toBe(EXIT.VERIFICATION_FAILED);
        expect(JSON.parse(r.out)).toMatchObject({ reason: 'KEY_MISMATCH', tiedToInstitution: false });
      });
    });
  }

  describe('a forged list keeping the genuine keys, a genuine REVOKED entry flipped to ACTIVE', () => {
    it('the genuine credential with the genuine --keys only -> not a clean exit 0 (exit 3)', async () => {
      const r = await checkAgainst(revoked, flippedList, ['--keys', 'k.json'], genuineKeys);
      expect(r.code).toBe(EXIT.INPUT_ERROR);
      expect(r.err).toContain(EXPECT_SHA256_REQUIRED);
    });
    it(`with ${TRUST} the (forged) VALID is labelled not tied to the institution`, async () => {
      const r = await checkAgainst(revoked, flippedList, ['--keys', 'k.json', TRUST], genuineKeys);
      expect(r.code).toBe(EXIT.VALID);
      expect(r.out).toContain(`Warning: ${NOT_TIED_LABEL}.`);
      const j = JSON.parse((await checkAgainst(revoked, flippedList, ['--keys', 'k.json', TRUST, '--json'], genuineKeys)).out) as Record<string, unknown>;
      expect(j.tiedToInstitution).toBe(false);
    });
    it('the genuine --expect-sha256 -> exit 1 SNAPSHOT_INVALID (with or without --keys)', async () => {
      for (const extra of [[], ['--keys', 'k.json']]) {
        const r = await checkAgainst(revoked, flippedList, ['--expect-sha256', GENUINE_SHA, '--json', ...extra], genuineKeys);
        expect(r.code).toBe(EXIT.VERIFICATION_FAILED);
        expect(JSON.parse(r.out).reason).toBe('SNAPSHOT_INVALID');
      }
    });
    it('against the genuine list with its --expect-sha256 the same credential is REVOKED (6) and tied', async () => {
      const r = await checkAgainst(revoked, genuine, ['--expect-sha256', GENUINE_SHA, '--keys', 'k.json', '--json'], genuineKeys);
      expect(r.code).toBe(SNAPSHOT_EXIT.REVOKED);
      expect(JSON.parse(r.out)).toMatchObject({ result: 'REVOKED', tiedToInstitution: true });
    });
  });

  describe('labels and refusal details', () => {
    it('the refusal comes before any file is read (a missing file is not reported)', async () => {
      const r = await run(['missing.json', '--status-snapshot', SNAP, '--platform-keys', 'pk.json'], {});
      expect(r.code).toBe(EXIT.INPUT_ERROR);
      expect(r.err).toContain(EXPECT_SHA256_REQUIRED);
      expect(r.err).not.toContain('missing.json');
    });
    it('a matching --expect-sha256 is tied (no label) even with the flag; every result kind carries the label with the flag alone', async () => {
      const tied = await checkAgainst(active, genuine, ['--expect-sha256', GENUINE_SHA, TRUST, '--json']);
      expect(JSON.parse(tied.out)).toMatchObject({ result: 'VALID', tiedToInstitution: true });
      const tiedHuman = await checkAgainst(active, genuine, ['--expect-sha256', GENUINE_SHA, TRUST]);
      expect(tiedHuman.out).not.toContain(NOT_TIED_LABEL);
      for (const [c, code] of [[active, 0], [revoked, 6], [suspended, 7], [superseded, 8], [expired, 2], [notListed, 4]] as const) {
        const r = await checkAgainst(c, genuine, [TRUST]);
        expect(r.code).toBe(code);
        expect(r.out).toContain(`Warning: ${NOT_TIED_LABEL}.`);
        expect(JSON.parse((await checkAgainst(c, genuine, [TRUST, '--json'])).out).tiedToInstitution).toBe(false);
      }
    });
    it('exit codes 0 to 8 keep their meanings', () => {
      expect(EXIT).toEqual({ VALID: 0, VERIFICATION_FAILED: 1, EXPIRED: 2, INPUT_ERROR: 3, NOT_FOUND: 4, ERASED: 5 });
      expect(SNAPSHOT_EXIT).toEqual({ REVOKED: 6, SUSPENDED: 7, SUPERSEDED: 8 });
    });
  });
});
