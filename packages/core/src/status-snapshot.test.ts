/* eslint-disable @typescript-eslint/no-explicit-any -- negative tests mutate arbitrary parsed JSON */
import { createHash, createPrivateKey, generateKeyPairSync } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import * as core from './index.js';
import { AUDIT_HEAD_SIGNATURE_DOMAIN, auditHeadMessage } from './audit-chain.js';
import { canonicalize } from './canonicalize.js';
import { SIGNATURE_DOMAIN_PREFIX, signDataHash } from './credential.js';
import {
  assertSnapshotSignature,
  assertStatusSnapshot,
  buildStatusSnapshot,
  canonicalStatusSnapshot,
  otsCommittedSha256,
  parseSnapshotSignatureBytes,
  parseStatusSnapshotBytes,
  signStatusSnapshot,
  snapshotSha256,
  snapshotSignatureBytes,
  snapshotSignatureMessage,
  statusSnapshotBytes,
  statusSnapshotFileNames,
  STATUS_SNAPSHOT_SCHEMA_VERSION,
  STATUS_SNAPSHOT_SIGNATURE_DOMAIN,
  STATUS_SNAPSHOT_SIGNATURE_SCHEMA_VERSION,
  toSnapshotInstant,
  verifyStatusSnapshotSignature,
  type StatusSnapshotInput,
  type StatusSnapshotV1,
} from './status-snapshot.js';

// Fixed keys (public RFC 8032 test vectors, not secrets). Institution key eau-2026-01 is the igaro.credential.v1 golden key
// (test 1); eau-2026-02 is test 3's public key; the platform audit-head key is test 2.
const pkcs8 = (seed: string) =>
  createPrivateKey({
    key: Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), Buffer.from(seed, 'hex')]),
    format: 'der',
    type: 'pkcs8',
  });
const PLATFORM_KEY = pkcs8('4ccd089b28ff96da9db6c346ec114e0f5b8a319f35aba624da8cf6ed4fb8a6fb');
const PLATFORM_PUB = 'PUAXw-hDiVqStwqnTRt-vJyYLM8uxJaMwM1V8Sr0Zgw';
const PLATFORM_KID = 'igaro-head-2026-01';
const K1 = '11qYAYKxCrfVS_7TyWQHOg7hcvPapiMlrwIaaPcHURo';
const K2 = '_FHNjmIYoaONpH7QAjDwWAgW7RO6MwOsXeuRFUiQgCU';
const V1_GOLDEN_HASH = '397e4ed197807f27f2ef88940bdc860afed37b298d5164c1137063f8af8a13e9';

// GOLDEN VALUES for igaro.status-snapshot.v1 and igaro.status-snapshot.sig.v1: must never change. A change needs v2 and a
// new golden set. The canonical strings are written by hand in RFC 8785 member order (ADR 0075 D4/D6), not produced by the
// code under test; hash and signature were computed with plain node:crypto over these strings.
const GOLDEN_SNAPSHOT_CANONICAL =
  '{"asOf":"2026-12-15T12:00:00Z",' +
  '"auditChainHead":{"entryHash":"' + 'cd'.repeat(32) + '","seq":42},' +
  '"credentialCount":4,' +
  '"credentials":[' +
  '{"credentialNumber":"EAU-2026-0000001","dataHash":"' + '01'.repeat(32) + '","erased":true,"expiresAt":null,' +
  '"issuerKeyId":"eau-2026-01","status":"REVOKED","statusSince":"2026-09-01T10:00:00Z","supersededBy":null},' +
  '{"credentialNumber":"EAU-2026-0000002","dataHash":"' + '02'.repeat(32) + '","erased":false,' +
  '"expiresAt":"2027-08-13T00:00:00Z","issuerKeyId":"eau-2026-01","status":"SUPERSEDED",' +
  '"statusSince":"2026-10-01T10:00:00Z","supersededBy":"EAU-2026-0000003"},' +
  '{"credentialNumber":"EAU-2026-0000003","dataHash":"' + '03'.repeat(32) + '","erased":false,' +
  '"expiresAt":"2027-08-13T00:00:00Z","issuerKeyId":"eau-2026-02","status":"SUSPENDED",' +
  '"statusSince":"2026-12-01T09:30:00Z","supersededBy":null},' +
  '{"credentialNumber":"EAU-2026-7K4M9QXT","dataHash":"' + V1_GOLDEN_HASH + '","erased":false,' +
  '"expiresAt":"2027-08-13T00:00:00Z","issuerKeyId":"eau-2026-01","status":"ACTIVE",' +
  '"statusSince":"2026-08-13T00:00:00Z","supersededBy":null}' +
  '],' +
  '"final":true,' +
  '"institution":{"id":"66666666-7777-4888-9999-aaaaaaaaaaaa","name":"Example Applied University","slug":"eau","status":"ACTIVE"},' +
  '"keys":[' +
  '{"alg":"Ed25519","createdAt":"2026-08-01T00:00:00Z","kid":"eau-2026-01","publicKey":"' + K1 + '",' +
  '"retiredAt":"2026-11-01T00:00:00Z","status":"RETIRED"},' +
  '{"alg":"Ed25519","createdAt":"2026-11-01T00:00:00Z","kid":"eau-2026-02","publicKey":"' + K2 + '",' +
  '"retiredAt":null,"status":"ACTIVE"}' +
  '],' +
  '"reason":"INSTITUTION_EXIT","schemaVersion":"igaro.status-snapshot.v1","snapshotId":"aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee"}';
const GOLDEN_SNAPSHOT_SHA256 = '6823693984050e3d69a60dd1ecebbd925c36847a4951210dd082bff4470d2048';
const GOLDEN_SNAPSHOT_SIGNATURE =
  'tzfnxsSuIs32PAGzhD54pxeqc_03la0xZFHzxs2ClxbwR28VXOVA71zj7Suv7Ns7dmn_QQLjuxkG5PXQtDRvCA';
const GOLDEN_SIGNATURE_FILE =
  '{"alg":"Ed25519","schemaVersion":"igaro.status-snapshot.sig.v1","signature":"' + GOLDEN_SNAPSHOT_SIGNATURE +
  '","signerKid":"igaro-head-2026-01","snapshotSha256":"' + GOLDEN_SNAPSHOT_SHA256 + '"}';

/** The golden input as the continuity job would hand it over: unsorted, Date and millisecond timestamps, bigint seq. */
const goldenInput = (): StatusSnapshotInput => ({
  snapshotId: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee',
  reason: 'INSTITUTION_EXIT',
  asOf: new Date('2026-12-15T12:00:00.987Z'),
  institution: { id: '66666666-7777-4888-9999-aaaaaaaaaaaa', slug: 'eau', name: 'Example Applied University', status: 'ACTIVE' },
  auditChainHead: { seq: 42n, entryHash: 'cd'.repeat(32) },
  keys: [
    { kid: 'eau-2026-02', publicKey: K2, status: 'ACTIVE', createdAt: '2026-11-01T00:00:00.000Z', retiredAt: null },
    { kid: 'eau-2026-01', alg: 'Ed25519', publicKey: K1, status: 'RETIRED', createdAt: new Date('2026-08-01T00:00:00.400Z'), retiredAt: '2026-11-01T00:00:00.999Z' },
  ],
  credentials: [
    { credentialNumber: 'EAU-2026-7K4M9QXT', dataHash: V1_GOLDEN_HASH, issuerKeyId: 'eau-2026-01', status: 'ACTIVE', statusSince: '2026-08-13T00:00:00Z', expiresAt: '2027-08-13T00:00:00Z', supersededBy: null, erased: false },
    { credentialNumber: 'EAU-2026-0000003', dataHash: '03'.repeat(32), issuerKeyId: 'eau-2026-02', status: 'SUSPENDED', statusSince: new Date('2026-12-01T09:30:00.123Z'), expiresAt: new Date('2027-08-13T00:00:00Z'), supersededBy: null, erased: false },
    { credentialNumber: 'EAU-2026-0000001', dataHash: '01'.repeat(32), issuerKeyId: 'eau-2026-01', status: 'REVOKED', statusSince: '2026-09-01T10:00:00.5Z', expiresAt: null, supersededBy: null, erased: true },
    { credentialNumber: 'EAU-2026-0000002', dataHash: '02'.repeat(32), issuerKeyId: 'eau-2026-01', status: 'SUPERSEDED', statusSince: '2026-10-01T10:00:00Z', expiresAt: '2027-08-13T00:00:00Z', supersededBy: 'EAU-2026-0000003', erased: false },
  ],
});

const golden = (): StatusSnapshotV1 => buildStatusSnapshot(goldenInput());
const goldenBytes = () => Buffer.from(GOLDEN_SNAPSHOT_CANONICAL, 'utf8');
/** A mutable deep copy of the golden body for negative tests. */
const body = (): Record<string, any> => JSON.parse(GOLDEN_SNAPSHOT_CANONICAL) as Record<string, any>;

describe('igaro.status-snapshot.v1 golden vectors (frozen)', () => {
  it('builder output canonicalizes to the golden bytes', () => {
    expect(canonicalStatusSnapshot(golden())).toBe(GOLDEN_SNAPSHOT_CANONICAL);
  });
  it('file bytes are UTF-8 JCS with no BOM and no trailing newline', () => {
    const b = statusSnapshotBytes(golden());
    expect(b.equals(goldenBytes())).toBe(true);
    expect(b[0]).toBe(0x7b);
    expect(b[b.length - 1]).toBe(0x7d);
  });
  it('snapshotSha256 is SHA-256 of the file bytes', () => {
    expect(snapshotSha256(golden())).toBe(GOLDEN_SNAPSHOT_SHA256);
    expect(snapshotSha256(goldenBytes())).toBe(GOLDEN_SNAPSHOT_SHA256);
    expect(createHash('sha256').update(goldenBytes()).digest('hex')).toBe(GOLDEN_SNAPSHOT_SHA256);
  });
  it('signed message bytes', () => {
    expect(snapshotSignatureMessage(GOLDEN_SNAPSHOT_SHA256).toString('utf8')).toBe(
      'igaro.status-snapshot.sig.v1:' + GOLDEN_SNAPSHOT_SHA256,
    );
  });
  it('signature and signature file bytes', () => {
    const sig = signStatusSnapshot(goldenBytes(), PLATFORM_KEY, PLATFORM_KID);
    expect(sig.signature).toBe(GOLDEN_SNAPSHOT_SIGNATURE);
    expect(snapshotSignatureBytes(sig).toString('utf8')).toBe(GOLDEN_SIGNATURE_FILE);
    expect(verifyStatusSnapshotSignature(goldenBytes(), sig, PLATFORM_PUB)).toBe(true);
  });
  it('parsing the golden files round-trips', () => {
    expect(parseStatusSnapshotBytes(goldenBytes())).toEqual(golden());
    expect(parseSnapshotSignatureBytes(Buffer.from(GOLDEN_SIGNATURE_FILE, 'utf8')).snapshotSha256).toBe(GOLDEN_SNAPSHOT_SHA256);
  });
  it('builder input order does not change the bytes', () => {
    const i = goldenInput();
    const rev = { ...i, keys: [...i.keys].reverse(), credentials: [...i.credentials].reverse() };
    expect(canonicalStatusSnapshot(buildStatusSnapshot(rev))).toBe(GOLDEN_SNAPSHOT_CANONICAL);
  });
  it('schema constants', () => {
    expect(STATUS_SNAPSHOT_SCHEMA_VERSION).toBe('igaro.status-snapshot.v1');
    expect(STATUS_SNAPSHOT_SIGNATURE_SCHEMA_VERSION).toBe('igaro.status-snapshot.sig.v1');
    expect(STATUS_SNAPSHOT_SIGNATURE_DOMAIN).toBe('igaro.status-snapshot.sig.v1:');
  });
  it('is exported from the package index', () => {
    expect(core.buildStatusSnapshot).toBe(buildStatusSnapshot);
    expect(core.snapshotSignatureMessage).toBe(snapshotSignatureMessage);
    expect(core.verifyStatusSnapshotSignature).toBe(verifyStatusSnapshotSignature);
  });
});

describe('existing goldens are untouched', () => {
  it('igaro.credential.v1 and the erased tombstone keep their values', () => {
    const credentialKey = pkcs8('9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60');
    expect(signDataHash(V1_GOLDEN_HASH, credentialKey)).toBe(
      'FbZ_rBFekgcLk2W4F9aKA5JQUeU0o54xHvZrLTu-rRl1gDttlFLAAAL_ddofykiMMi_yGtxV2iltkNy7Qqs4CA',
    );
    expect(SIGNATURE_DOMAIN_PREFIX).toBe('igaro.credential.sig.v1:');
    expect(AUDIT_HEAD_SIGNATURE_DOMAIN).toBe('igaro.audit.head.sig.v1:');
  });
});

describe('domain separation', () => {
  const prefixes = [SIGNATURE_DOMAIN_PREFIX, AUDIT_HEAD_SIGNATURE_DOMAIN, STATUS_SNAPSHOT_SIGNATURE_DOMAIN];
  it('none of the three signature prefixes is a prefix of another', () => {
    expect(new Set(prefixes).size).toBe(3);
    for (const a of prefixes) for (const b of prefixes) if (a !== b) expect(b.startsWith(a)).toBe(false);
  });
  it('a credential signature or an audit head signature over the same hash does not verify as a snapshot signature', () => {
    const sha = GOLDEN_SNAPSHOT_SHA256;
    const credSig = signDataHash(sha, PLATFORM_KEY);
    const forged = { ...parseSnapshotSignatureBytes(Buffer.from(GOLDEN_SIGNATURE_FILE)), signature: credSig };
    expect(verifyStatusSnapshotSignature(goldenBytes(), forged, PLATFORM_PUB)).toBe(false);
    const headSig = core.signAuditHead({ institutionId: null, day: '2026-12-15', headHash: sha }, PLATFORM_KEY);
    expect(verifyStatusSnapshotSignature(goldenBytes(), { ...forged, signature: headSig }, PLATFORM_PUB)).toBe(false);
    expect(auditHeadMessage({ institutionId: null, day: '2026-12-15', headHash: sha }).equals(snapshotSignatureMessage(sha))).toBe(false);
  });
});

describe('snapshot signature verification', () => {
  const sig = () => parseSnapshotSignatureBytes(Buffer.from(GOLDEN_SIGNATURE_FILE, 'utf8'));
  it('fails for any single changed byte of the snapshot', () => {
    const b = goldenBytes();
    for (let i = 0; i < b.length; i += 7) {
      const t = Buffer.from(b);
      t[i] = t[i]! ^ 0x01;
      expect(verifyStatusSnapshotSignature(t, sig(), PLATFORM_PUB)).toBe(false);
    }
  });
  it('fails for a changed signature, hash, other key or malformed input', () => {
    const s = sig();
    const other = generateKeyPairSync('ed25519');
    const flip = (x: string, i: number) => x.slice(0, i) + (x[i] === 'A' ? 'B' : 'A') + x.slice(i + 1);
    expect(verifyStatusSnapshotSignature(goldenBytes(), { ...s, signature: flip(s.signature, 10) }, PLATFORM_PUB)).toBe(false);
    expect(verifyStatusSnapshotSignature(goldenBytes(), { ...s, snapshotSha256: 'ab'.repeat(32) }, PLATFORM_PUB)).toBe(false);
    expect(verifyStatusSnapshotSignature(goldenBytes(), s, other.publicKey)).toBe(false);
    expect(verifyStatusSnapshotSignature(goldenBytes(), { ...s, extra: 1 }, PLATFORM_PUB)).toBe(false);
    expect(verifyStatusSnapshotSignature(goldenBytes(), null, PLATFORM_PUB)).toBe(false);
    expect(verifyStatusSnapshotSignature(goldenBytes(), s, 'not-a-key')).toBe(false);
    // Non-canonical base64url: the last character carries 2 unused bits.
    const last = s.signature.slice(-1);
    const alt = last === 'A' ? 'B' : last === 'B' ? 'A' : last === 'Q' ? 'R' : 'Q';
    expect(verifyStatusSnapshotSignature(goldenBytes(), { ...s, signature: s.signature.slice(0, -1) + alt }, PLATFORM_PUB)).toBe(false);
  });
  it('the signature file schema is exact', () => {
    const s = sig() as unknown as Record<string, unknown>;
    expect(() => assertSnapshotSignature({ ...s, schemaVersion: 'igaro.status-snapshot.sig.v2' })).toThrow();
    expect(() => assertSnapshotSignature({ ...s, alg: 'EdDSA' })).toThrow();
    expect(() => assertSnapshotSignature({ ...s, signerKid: '' })).toThrow();
    expect(() => assertSnapshotSignature({ ...s, snapshotSha256: GOLDEN_SNAPSHOT_SHA256.toUpperCase() })).toThrow();
    expect(() => assertSnapshotSignature({ ...s, signature: 'abc' })).toThrow();
    expect(() => assertSnapshotSignature({ ...s, note: 'x' })).toThrow();
    const missing = { ...s };
    delete missing.signerKid;
    expect(() => assertSnapshotSignature(missing)).toThrow();
    expect(() => parseSnapshotSignatureBytes(Buffer.from(GOLDEN_SIGNATURE_FILE + '\n'))).toThrow(/canonical/);
    expect(() => parseSnapshotSignatureBytes(Buffer.from(JSON.stringify(sig(), null, 2)))).toThrow(/canonical/);
  });
  it('signStatusSnapshot refuses bytes that are not an exact valid snapshot, and non-Ed25519 keys', () => {
    expect(() => signStatusSnapshot(Buffer.from(GOLDEN_SNAPSHOT_CANONICAL + '\n'), PLATFORM_KEY, PLATFORM_KID)).toThrow();
    expect(() => signStatusSnapshot(Buffer.from('{}'), PLATFORM_KEY, PLATFORM_KID)).toThrow();
    const rsa = generateKeyPairSync('rsa', { modulusLength: 1024 }).privateKey;
    expect(() => signStatusSnapshot(goldenBytes(), rsa, PLATFORM_KID)).toThrow(/Ed25519/);
    expect(() => signStatusSnapshot(goldenBytes(), PLATFORM_KEY, '')).toThrow();
  });
  it('signs and verifies a freshly built snapshot', () => {
    const { publicKey, privateKey } = generateKeyPairSync('ed25519');
    const b = statusSnapshotBytes(buildStatusSnapshot({ ...goldenInput(), reason: 'DRILL' }));
    const s = signStatusSnapshot(b, privateKey, 'head_1');
    expect(verifyStatusSnapshotSignature(b, s, publicKey)).toBe(true);
    expect(verifyStatusSnapshotSignature(goldenBytes(), s, publicKey)).toBe(false);
  });
});

describe('file bytes must be exactly JCS', () => {
  it.each([
    ['a BOM', Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), goldenBytes()]), /BOM/],
    ['a trailing newline', Buffer.from(GOLDEN_SNAPSHOT_CANONICAL + '\n'), /canonical/],
    ['pretty printing', Buffer.from(JSON.stringify(body(), null, 2)), /canonical/],
    ['a duplicate member', Buffer.from(GOLDEN_SNAPSHOT_CANONICAL.replace('{"asOf"', '{"asOf":"2020-01-01T00:00:00Z","asOf"')), /canonical/],
    ['an escaped character', Buffer.from(GOLDEN_SNAPSHOT_CANONICAL.replace('"eau"', '"\\u0065au"')), /canonical/],
    ['invalid UTF-8', Buffer.concat([goldenBytes().subarray(0, 10), Buffer.from([0xff]), goldenBytes().subarray(10)]), /UTF-8/],
    ['not JSON', Buffer.from('{'), /JSON/],
  ])('refuses %s', (_n, bytes, re) => {
    expect(() => parseStatusSnapshotBytes(bytes)).toThrow(re);
  });
});

describe('allow-list: forbidden content is refused (ADR 0075 D5)', () => {
  const forbidden = [
    'fullName', 'holder', 'holderName', 'externalId', 'email', 'attributes', 'photo', 'photoSha256', 'salt', 'payload',
    'tombstone', 'verificationToken', 'holderToken', 'verificationTokenHash', 'holderTokenHash', 'tokenHash', 'token',
    'credentialId', 'id', 'reasonText', 'revokeReason', 'suspendReason', 'note', 'adminEmail', 'actorName', 'ip', 'ipHash',
    'branding', 'credentialType', 'signature',
  ];
  it.each(forbidden)('a credential entry with %s', (m) => {
    const b = body();
    b.credentials[0][m] = m === 'photoSha256' ? 'ab'.repeat(32) : 'x';
    expect(() => assertStatusSnapshot(b)).toThrow(/unknown member/);
  });
  it.each(forbidden.filter((m) => m !== 'signature'))('the top level with %s', (m) => {
    const b = body();
    b[m] = 'x';
    expect(() => assertStatusSnapshot(b)).toThrow(/unknown member/);
  });
  it.each(['email', 'contactEmail', 'branding', 'logo', 'adminName'])('the institution with %s', (m) => {
    const b = body();
    b.institution[m] = 'x';
    expect(() => assertStatusSnapshot(b)).toThrow(/unknown member/);
  });
  it.each(['privateKey', 'encryptedPrivateKey', 'envelope'])('a key with %s', (m) => {
    const b = body();
    b.keys[0][m] = 'x';
    expect(() => assertStatusSnapshot(b)).toThrow(/unknown member/);
  });
  it('the audit head with metadata', () => {
    const b = body();
    b.auditChainHead.metadata = { reason: 'x' };
    expect(() => assertStatusSnapshot(b)).toThrow(/unknown member/);
  });
  it('the builder refuses extra columns instead of dropping them', () => {
    const i = goldenInput() as any;
    i.credentials[0].holderName = 'Ahmed Hassan';
    expect(() => buildStatusSnapshot(i)).toThrow(/unknown member/);
    const j = goldenInput() as any;
    j.keys[0].encryptedPrivateKey = 'igaro.key.v1.x.y.z';
    expect(() => buildStatusSnapshot(j)).toThrow(/unknown member/);
    const k = goldenInput() as any;
    k.institution.contactEmail = 'a@b.c';
    expect(() => buildStatusSnapshot(k)).toThrow(/unknown member/);
    const l = goldenInput() as any;
    l.final = true;
    expect(() => buildStatusSnapshot(l)).toThrow(/unknown member/);
  });
  it('a __proto__ member in the file is refused', () => {
    const text = GOLDEN_SNAPSHOT_CANONICAL.replace('{"asOf"', '{"__proto__":{"x":1},"asOf"');
    expect(() => assertStatusSnapshot(JSON.parse(text))).toThrow(/unknown member/);
  });
  it('error messages never contain the offending value', () => {
    const b = body();
    b.institution.name = 'Ahmed Hassan\u0007';
    expect(() => assertStatusSnapshot(b)).toThrow(/institution\.name/);
    try {
      assertStatusSnapshot(b);
    } catch (e) {
      expect((e as Error).message).not.toContain('Ahmed');
    }
  });
});

describe('every value is format-checked', () => {
  type Mut = (b: Record<string, any>) => void;
  const cases: [string, Mut][] = [
    ['schemaVersion', (b) => { b.schemaVersion = 'igaro.status-snapshot.v2'; }],
    ['snapshotId uppercase', (b) => { b.snapshotId = b.snapshotId.toUpperCase(); }],
    ['snapshotId not a uuid', (b) => { b.snapshotId = 'snap-1'; }],
    ['reason', (b) => { b.reason = 'OTHER'; }],
    ['final not boolean', (b) => { b.final = 'true'; }],
    ['final true for DRILL', (b) => { b.reason = 'DRILL'; }],
    ['final false for INSTITUTION_EXIT', (b) => { b.final = false; }],
    ['asOf with milliseconds', (b) => { b.asOf = '2026-12-15T12:00:00.000Z'; }],
    ['asOf with offset', (b) => { b.asOf = '2026-12-15T12:00:00+00:00'; }],
    ['asOf impossible date', (b) => { b.asOf = '2026-02-30T12:00:00Z'; }],
    ['institution missing', (b) => { delete b.institution; }],
    ['institution.id', (b) => { b.institution.id = 'x'; }],
    ['institution.slug', (b) => { b.institution.slug = 'EAU'; }],
    ['institution.name empty', (b) => { b.institution.name = ''; }],
    ['institution.name too long', (b) => { b.institution.name = 'x'.repeat(201); }],
    ['institution.name untrimmed', (b) => { b.institution.name = ' x'; }],
    ['institution.status', (b) => { b.institution.status = 'ARCHIVED'; }],
    ['auditChainHead.seq 0', (b) => { b.auditChainHead.seq = 0; }],
    ['auditChainHead.seq float', (b) => { b.auditChainHead.seq = 1.5; }],
    ['auditChainHead.seq string', (b) => { b.auditChainHead.seq = '42'; }],
    ['auditChainHead.seq > 2^53-1', (b) => { b.auditChainHead.seq = 2 ** 53; }],
    ['auditChainHead.entryHash', (b) => { b.auditChainHead.entryHash = 'CD'.repeat(32); }],
    ['auditChainHead array', (b) => { b.auditChainHead = []; }],
    ['keys not array', (b) => { b.keys = {}; }],
    ['key alg', (b) => { b.keys[0].alg = 'EdDSA'; }],
    ['key publicKey 44 chars', (b) => { b.keys[0].publicKey = b.keys[0].publicKey + 'A'; }],
    ['key publicKey padded', (b) => { b.keys[0].publicKey = b.keys[0].publicKey + '='; }],
    ['key publicKey non-canonical last char', (b) => { b.keys[0].publicKey = K1.slice(0, -1) + 'p'; }],
    ['key status', (b) => { b.keys[0].status = 'REVOKED'; }],
    ['key createdAt ms', (b) => { b.keys[0].createdAt = '2026-08-01T00:00:00.000Z'; }],
    ['key retiredAt', (b) => { b.keys[0].retiredAt = 'yesterday'; }],
    ['key kid', (b) => { b.keys[0].kid = 'kid with space'; }],
    ['keys unsorted', (b) => { b.keys.reverse(); }],
    ['keys duplicate kid', (b) => { b.keys[1].kid = b.keys[0].kid; }],
    ['credentialCount mismatch', (b) => { b.credentialCount = 3; }],
    ['credentialCount string', (b) => { b.credentialCount = '4'; }],
    ['credentials unsorted', (b) => { b.credentials.reverse(); }],
    ['credentials duplicate number', (b) => { b.credentials[1].credentialNumber = b.credentials[0].credentialNumber; }],
    ['credentialNumber with space', (b) => { b.credentials[0].credentialNumber = 'EAU 2026 1'; }],
    ['credentialNumber empty', (b) => { b.credentials[0].credentialNumber = ''; }],
    ['dataHash uppercase', (b) => { b.credentials[0].dataHash = '0A'.repeat(32); }],
    ['issuerKeyId unknown kid', (b) => { b.credentials[0].issuerKeyId = 'eau-2099-01'; }],
    ['status DRAFT', (b) => { b.credentials[3].status = 'DRAFT'; }],
    ['status EXPIRED', (b) => { b.credentials[3].status = 'EXPIRED'; }],
    ['statusSince', (b) => { b.credentials[0].statusSince = '2026-09-01'; }],
    ['expiresAt', (b) => { b.credentials[3].expiresAt = 1786579200; }],
    ['supersededBy missing when SUPERSEDED', (b) => { b.credentials[1].supersededBy = null; }],
    ['supersededBy set when not SUPERSEDED', (b) => { b.credentials[3].supersededBy = 'EAU-2026-0000003'; }],
    ['supersededBy self', (b) => { b.credentials[1].supersededBy = b.credentials[1].credentialNumber; }],
    ['erased not boolean', (b) => { b.credentials[0].erased = 1; }],
    ['erased ACTIVE', (b) => { b.credentials[3].erased = true; }],
    ['erased SUSPENDED', (b) => { b.credentials[2].erased = true; }],
    ['credential entry missing member', (b) => { delete b.credentials[0].erased; }],
    ['credential entry not object', (b) => { b.credentials[0] = 'x'; }],
  ];
  it('the golden body itself passes', () => {
    expect(() => assertStatusSnapshot(body())).not.toThrow();
  });
  it.each(cases)('%s', (_n, mutate) => {
    const b = body();
    mutate(b);
    expect(() => assertStatusSnapshot(b)).toThrow(/invalid status snapshot/);
  });
  it('null auditChainHead and an empty credential list are allowed', () => {
    const b = body();
    b.auditChainHead = null;
    b.credentials = [];
    b.credentialCount = 0;
    expect(() => assertStatusSnapshot(b)).not.toThrow();
  });
  it('a DRILL list is final: false and keeps every other rule', () => {
    const s = buildStatusSnapshot({ ...goldenInput(), reason: 'DRILL' });
    expect(s.final).toBe(false);
    const p = buildStatusSnapshot({ ...goldenInput(), reason: 'PLATFORM_SHUTDOWN' });
    expect(p.final).toBe(true);
  });
  it('class instances are refused', () => {
    class Fake { constructor() { Object.assign(this, body()); } }
    expect(() => assertStatusSnapshot(new Fake())).toThrow(/plain object/);
  });
});

describe('builder', () => {
  it('sorts credential numbers in UTF-16 code-unit order (the JCS member order)', () => {
    const i = goldenInput();
    const base = i.credentials[3]!;
    const nums = ['EAU-2026-a', 'EAU-2026-B', 'EAU-2026-0', 'EAU-2026', 'EAU-2026-A0'];
    const s = buildStatusSnapshot({
      ...i,
      credentials: nums.map((n, k) => ({ ...base, credentialNumber: n, dataHash: String(k).repeat(64) })),
    });
    const got = s.credentials.map((c) => c.credentialNumber);
    expect(got).toEqual(['EAU-2026', 'EAU-2026-0', 'EAU-2026-A0', 'EAU-2026-B', 'EAU-2026-a']);
    // Same order JCS uses for member names.
    const asMembers = Object.fromEntries(nums.map((n) => [n, 0]));
    expect(Object.keys(JSON.parse(canonicalize(asMembers)) as object)).toEqual(got);
  });
  it('sorts keys by createdAt then kid', () => {
    const i = goldenInput();
    const k = { publicKey: K1, status: 'RETIRED' as const, retiredAt: null };
    const s = buildStatusSnapshot({
      ...i,
      keys: [
        { ...k, kid: 'b', createdAt: '2026-01-01T00:00:00Z' },
        { ...k, kid: 'eau-2026-01', createdAt: '2026-01-02T00:00:00Z' },
        { ...k, kid: 'a', createdAt: '2026-01-01T00:00:00.900Z' },
        { ...k, kid: 'eau-2026-02', createdAt: '2025-12-31T23:59:59Z' },
      ],
    });
    expect(s.keys.map((x) => x.kid)).toEqual(['eau-2026-02', 'a', 'b', 'eau-2026-01']);
  });
  it('accepts seq as number, bigint or decimal string, and refuses anything else', () => {
    for (const seq of [42, 42n, '42']) {
      expect(buildStatusSnapshot({ ...goldenInput(), auditChainHead: { seq, entryHash: 'cd'.repeat(32) } }).auditChainHead!.seq).toBe(42);
    }
    for (const seq of [0, -1, 1.5, '042', 'x', 2n ** 60n, '9007199254740993']) {
      expect(() => buildStatusSnapshot({ ...goldenInput(), auditChainHead: { seq, entryHash: 'cd'.repeat(32) } })).toThrow();
    }
  });
  it('refuses a bad alg, bad timestamps and an unknown key', () => {
    const i = goldenInput() as any;
    i.keys[1].alg = 'RSA';
    expect(() => buildStatusSnapshot(i)).toThrow(/alg/);
    expect(() => buildStatusSnapshot({ ...goldenInput(), asOf: '2026-12-15' })).toThrow(/asOf/);
    expect(() => buildStatusSnapshot({ ...goldenInput(), asOf: new Date(NaN) })).toThrow(/asOf/);
    expect(() => buildStatusSnapshot({ ...goldenInput(), asOf: '2026-02-30T00:00:00Z' })).toThrow(/asOf/);
  });
  it('toSnapshotInstant truncates to whole seconds', () => {
    expect(toSnapshotInstant('2026-01-01T00:00:00.999Z')).toBe('2026-01-01T00:00:00Z');
    expect(toSnapshotInstant(new Date('2026-01-01T00:00:59.001Z'))).toBe('2026-01-01T00:00:59Z');
    expect(toSnapshotInstant('2026-01-01T00:00:00+01:00')).toBeNull();
  });
});

describe('file names (D7)', () => {
  it('builds the three names from slug and asOf', () => {
    expect(statusSnapshotFileNames('eau', '2026-12-15T12:00:00Z')).toEqual({
      snapshot: 'igaro-status-eau-20261215T120000Z.json',
      signature: 'igaro-status-eau-20261215T120000Z.sig.json',
      ots: 'igaro-status-eau-20261215T120000Z.json.ots',
    });
    expect(() => statusSnapshotFileNames('../x', '2026-12-15T12:00:00Z')).toThrow();
    expect(() => statusSnapshotFileNames('eau', '2026-12-15T12:00:00.000Z')).toThrow();
  });
});

describe('OpenTimestamps commitment', () => {
  const magic = Buffer.from('004f70656e54696d657374616d7073000050726f6f6600bf89e2e884e89294', 'hex');
  const ots = (digestHex: string, op = 0x08, version = 0x01) =>
    Buffer.concat([magic, Buffer.from([version, op]), Buffer.from(digestHex, 'hex'), Buffer.from([0xf0, 0x10])]);
  it('reads the SHA-256 digest a detached proof commits to', () => {
    expect(otsCommittedSha256(ots(GOLDEN_SNAPSHOT_SHA256))).toBe(GOLDEN_SNAPSHOT_SHA256);
  });
  it('returns null for another op, version, a bad header or a truncated file', () => {
    expect(otsCommittedSha256(ots(GOLDEN_SNAPSHOT_SHA256, 0x02))).toBeNull();
    expect(otsCommittedSha256(ots(GOLDEN_SNAPSHOT_SHA256, 0x08, 0x02))).toBeNull();
    const bad = ots(GOLDEN_SNAPSHOT_SHA256);
    bad[3] = 0;
    expect(otsCommittedSha256(bad)).toBeNull();
    expect(otsCommittedSha256(ots(GOLDEN_SNAPSHOT_SHA256).subarray(0, 40))).toBeNull();
  });
});
