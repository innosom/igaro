import { createHash, createPrivateKey } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import * as core from './index.js';
import { computeDataHash, signCredential, verifyDataHashSignature, type CredentialPayloadV1 } from './credential.js';
import {
  assertCredentialTombstone,
  buildCredentialTombstone,
  canonicalTombstone,
  CREDENTIAL_TOMBSTONE_VERSION,
  erasedAtToTombstoneForm,
  isCredentialTombstone,
  tombstoneSha256,
  type CredentialTombstoneV1,
} from './tombstone.js';

// The igaro.credential.v1 golden vector from credential.test.ts (RFC 8032 test-1 key; fixed test salt, not a secret).
const SEED = '9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60';
const RAW_PUB = '11qYAYKxCrfVS_7TyWQHOg7hcvPapiMlrwIaaPcHURo';
const privateKey = createPrivateKey({
  key: Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), Buffer.from(SEED, 'hex')]),
  format: 'der',
  type: 'pkcs8',
});
const payload: CredentialPayloadV1 = {
  schemaVersion: 'igaro.credential.v1',
  credentialId: '11111111-2222-4333-8444-555555555555',
  credentialNumber: 'EAU-2026-7K4M9QXT',
  institutionId: '66666666-7777-4888-9999-aaaaaaaaaaaa',
  issuerKeyId: 'eau-2026-01',
  credentialType: 'STUDENT_ID',
  holder: { fullName: 'Ahmed Hassan', externalId: 'EAU20260125', photoSha256: 'ab'.repeat(32) },
  attributes: { program: 'Computer Science' },
  issuedAt: '2026-08-13T00:00:00Z',
  expiresAt: '2027-08-13T00:00:00Z',
  salt: 'AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8',
};
// v1 golden values (credential.test.ts / tools/verify-cli/fixtures): unchanged by erasure.
const V1_GOLDEN_HASH = '397e4ed197807f27f2ef88940bdc860afed37b298d5164c1137063f8af8a13e9';
const V1_GOLDEN_SIGNATURE = 'FbZ_rBFekgcLk2W4F9aKA5JQUeU0o54xHvZrLTu-rRl1gDttlFLAAAL_ddofykiMMi_yGtxV2iltkNy7Qqs4CA';

// GOLDEN VALUES for igaro.credential.erased.v1: must never change. A change needs igaro.credential.erased.v2.
// The canonical string is written by hand in RFC 8785 member order (ADR 0069 D2), not produced by the code under test.
const ERASED_AT = '2026-12-10T12:34:56Z';
const GOLDEN_TOMBSTONE_CANONICAL =
  '{"credentialId":"11111111-2222-4333-8444-555555555555","credentialNumber":"EAU-2026-7K4M9QXT",' +
  '"credentialType":"STUDENT_ID","dataHash":"397e4ed197807f27f2ef88940bdc860afed37b298d5164c1137063f8af8a13e9",' +
  '"erasedAt":"2026-12-10T12:34:56Z","expiresAt":"2027-08-13T00:00:00Z",' +
  '"institutionId":"66666666-7777-4888-9999-aaaaaaaaaaaa","issuedAt":"2026-08-13T00:00:00Z",' +
  '"issuerKeyId":"eau-2026-01","originalSchemaVersion":"igaro.credential.v1","schemaVersion":"igaro.credential.erased.v1"}';
const GOLDEN_TOMBSTONE_SHA256 = 'e8656215e4c5962d67f97cc65c5d76cd23bcecc887e0b73f31ef6389fd8b3ca7';

const golden = (): CredentialTombstoneV1 => buildCredentialTombstone(payload, V1_GOLDEN_HASH, ERASED_AT);

describe('igaro.credential.erased.v1 golden tombstone', () => {
  it('the v1 golden vector it is built from is unchanged', () => {
    expect(computeDataHash(payload)).toBe(V1_GOLDEN_HASH);
    expect(signCredential(payload, privateKey).signature).toBe(V1_GOLDEN_SIGNATURE);
  });
  it('canonical bytes match the golden string', () => {
    expect(canonicalTombstone(golden())).toBe(GOLDEN_TOMBSTONE_CANONICAL);
  });
  it('tombstoneSha256 matches the golden hash and is SHA-256 of the UTF-8 canonical bytes', () => {
    expect(tombstoneSha256(golden())).toBe(GOLDEN_TOMBSTONE_SHA256);
    expect(createHash('sha256').update(Buffer.from(GOLDEN_TOMBSTONE_CANONICAL, 'utf8')).digest('hex')).toBe(GOLDEN_TOMBSTONE_SHA256);
  });
  it('has exactly the 11 members of ADR 0069 D2 and none of holder, attributes, salt', () => {
    const t = golden();
    expect(Object.keys(t).sort()).toEqual([
      'credentialId', 'credentialNumber', 'credentialType', 'dataHash', 'erasedAt', 'expiresAt', 'institutionId',
      'issuedAt', 'issuerKeyId', 'originalSchemaVersion', 'schemaVersion',
    ]);
    const s = canonicalTombstone(t);
    for (const gone of ['holder', 'attributes', 'salt', payload.salt, 'Ahmed Hassan', 'EAU20260125', 'ab'.repeat(32), 'Computer Science']) {
      expect(s).not.toContain(gone);
    }
  });
  it('the original signature still verifies over the tombstone dataHash', () => {
    expect(verifyDataHashSignature(golden().dataHash, V1_GOLDEN_SIGNATURE, RAW_PUB)).toBe(true);
  });
  it('member order of the input does not change the bytes', () => {
    const reversed = Object.fromEntries(Object.entries(golden()).reverse()) as unknown as CredentialTombstoneV1;
    expect(canonicalTombstone(reversed)).toBe(GOLDEN_TOMBSTONE_CANONICAL);
    expect(tombstoneSha256(reversed)).toBe(GOLDEN_TOMBSTONE_SHA256);
  });
  it('is exported from the package index', () => {
    expect(core.CREDENTIAL_TOMBSTONE_VERSION).toBe('igaro.credential.erased.v1');
    expect(core.tombstoneSha256(core.buildCredentialTombstone(payload, V1_GOLDEN_HASH, ERASED_AT))).toBe(GOLDEN_TOMBSTONE_SHA256);
    for (const f of ['buildCredentialTombstone', 'assertCredentialTombstone', 'isCredentialTombstone', 'canonicalTombstone', 'tombstoneSha256'] as const) {
      expect(typeof core[f]).toBe('function');
    }
  });
});

describe('buildCredentialTombstone', () => {
  it('erasedAt: Date or ISO string, truncated (not rounded) to whole seconds, UTC', () => {
    expect(buildCredentialTombstone(payload, V1_GOLDEN_HASH, new Date('2026-12-10T12:34:56.999Z')).erasedAt).toBe(ERASED_AT);
    expect(buildCredentialTombstone(payload, V1_GOLDEN_HASH, '2026-12-10T12:34:56.5Z').erasedAt).toBe(ERASED_AT);
    expect(buildCredentialTombstone(payload, V1_GOLDEN_HASH, '2026-12-10T12:34:56.123456Z').erasedAt).toBe(ERASED_AT);
    expect(tombstoneSha256(buildCredentialTombstone(payload, V1_GOLDEN_HASH, new Date('2026-12-10T12:34:56.001Z')))).toBe(GOLDEN_TOMBSTONE_SHA256);
  });
  it('refuses unusable erasedAt values', () => {
    for (const bad of ['2026-12-10 12:34:56', '2026-12-10T12:34:56+00:00', '2026-02-30T00:00:00Z', '2026-12-10T24:00:00Z', '', 'now']) {
      expect(() => buildCredentialTombstone(payload, V1_GOLDEN_HASH, bad)).toThrow(/erasedAt/);
    }
    expect(() => buildCredentialTombstone(payload, V1_GOLDEN_HASH, new Date(Number.NaN))).toThrow(/erasedAt/);
    expect(() => buildCredentialTombstone(payload, V1_GOLDEN_HASH, new Date('+010000-01-01T00:00:00Z'))).toThrow(/erasedAt/);
  });
  it('refuses a dataHash that is not the hash of the payload (tampered row or wrong argument)', () => {
    expect(() => buildCredentialTombstone(payload, 'f'.repeat(64), ERASED_AT)).toThrow(/does not match/);
    expect(() => buildCredentialTombstone(payload, V1_GOLDEN_HASH.toUpperCase(), ERASED_AT)).toThrow(/dataHash/);
    const edited = { ...payload, holder: { ...payload.holder, fullName: 'Someone Else' } };
    expect(() => buildCredentialTombstone(edited, V1_GOLDEN_HASH, ERASED_AT)).toThrow(/does not match/);
  });
  it('refuses an input that is not an igaro.credential.v1 payload (for example a tombstone)', () => {
    expect(() => buildCredentialTombstone(golden() as never, V1_GOLDEN_HASH, ERASED_AT)).toThrow();
    expect(() => buildCredentialTombstone({ ...payload, extra: 1 } as never, V1_GOLDEN_HASH, ERASED_AT)).toThrow();
  });
  it('keeps a null expiresAt', () => {
    const p = { ...payload, expiresAt: null };
    const t = buildCredentialTombstone(p, computeDataHash(p), ERASED_AT);
    expect(t.expiresAt).toBeNull();
    expect(canonicalTombstone(t)).toContain('"expiresAt":null');
  });
  it('error messages never contain personal data or the salt', () => {
    const p = { ...payload, salt: 'short-salt-value' };
    try {
      buildCredentialTombstone(p, V1_GOLDEN_HASH, ERASED_AT);
      throw new Error('expected a throw');
    } catch (e) {
      const m = (e as Error).message;
      expect(m).not.toContain('short-salt-value');
      expect(m).not.toContain('Ahmed');
    }
  });
});

describe('assertCredentialTombstone / isCredentialTombstone', () => {
  const mutate = (f: (t: Record<string, unknown>) => void): Record<string, unknown> => {
    const t = { ...golden() } as Record<string, unknown>;
    f(t);
    return t;
  };
  it('accepts the golden tombstone and a JSON round trip of it', () => {
    expect(() => assertCredentialTombstone(golden())).not.toThrow();
    expect(() => assertCredentialTombstone(JSON.parse(GOLDEN_TOMBSTONE_CANONICAL))).not.toThrow();
  });
  it('refuses any missing, extra or malformed member', () => {
    const bad: Array<[string, (t: Record<string, unknown>) => void]> = [
      ['extra member', (t) => { t.holder = null; }],
      ['salt kept', (t) => { t.salt = payload.salt; }],
      ['missing dataHash', (t) => { delete t.dataHash; }],
      ['missing expiresAt', (t) => { delete t.expiresAt; }],
      ['schemaVersion', (t) => { t.schemaVersion = 'igaro.credential.erased.v2'; }],
      ['originalSchemaVersion', (t) => { t.originalSchemaVersion = 'igaro.credential.v2'; }],
      ['uppercase institutionId', (t) => { t.institutionId = String(t.institutionId).toUpperCase(); }],
      ['credentialId not a UUID', (t) => { t.credentialId = 'x'; }],
      ['empty credentialNumber', (t) => { t.credentialNumber = ''; }],
      ['lone surrogate', (t) => { t.credentialType = 'A\uD800'; }],
      ['issuerKeyId number', (t) => { t.issuerKeyId = 1; }],
      ['issuedAt millis', (t) => { t.issuedAt = '2026-08-13T00:00:00.000Z'; }],
      ['expiresAt impossible', (t) => { t.expiresAt = '2027-02-30T00:00:00Z'; }],
      ['dataHash uppercase', (t) => { t.dataHash = V1_GOLDEN_HASH.toUpperCase(); }],
      ['dataHash short', (t) => { t.dataHash = V1_GOLDEN_HASH.slice(1); }],
      ['erasedAt with millis', (t) => { t.erasedAt = '2026-12-10T12:34:56.000Z'; }],
      ['erasedAt null', (t) => { t.erasedAt = null; }],
    ];
    for (const [label, f] of bad) {
      expect(() => assertCredentialTombstone(mutate(f)), label).toThrow(/invalid credential tombstone/);
    }
    for (const x of [null, [], 'x', 1, Object.assign(Object.create({ a: 1 }) as object, golden())]) {
      expect(() => assertCredentialTombstone(x)).toThrow();
    }
  });
  it('isCredentialTombstone discriminates on schemaVersion only', () => {
    expect(isCredentialTombstone(golden())).toBe(true);
    expect(isCredentialTombstone({ schemaVersion: CREDENTIAL_TOMBSTONE_VERSION })).toBe(true);
    expect(isCredentialTombstone(payload)).toBe(false);
    for (const x of [null, undefined, [], 'igaro.credential.erased.v1', { schemaVersion: 'igaro.credential.erased.v2' }]) {
      expect(isCredentialTombstone(x)).toBe(false);
    }
  });
  it('a v1 payload is never a valid tombstone and a tombstone is never a valid v1 payload', () => {
    expect(() => assertCredentialTombstone(payload)).toThrow();
    expect(() => computeDataHash(golden() as never)).toThrow();
  });
  it('canonicalTombstone and tombstoneSha256 refuse invalid tombstones', () => {
    expect(() => canonicalTombstone(mutate((t) => { t.extra = 1; }) as never)).toThrow();
    expect(() => tombstoneSha256(mutate((t) => { t.dataHash = 'x'; }) as never)).toThrow();
  });
  it('any single member change changes tombstoneSha256', () => {
    const seen = new Set([GOLDEN_TOMBSTONE_SHA256]);
    const changes: Array<(t: Record<string, unknown>) => void> = [
      (t) => { t.credentialId = '11111111-2222-4333-8444-555555555556'; },
      (t) => { t.credentialNumber = 'EAU-2026-7K4M9QXU'; },
      (t) => { t.institutionId = '66666666-7777-4888-9999-aaaaaaaaaaab'; },
      (t) => { t.issuerKeyId = 'eau-2026-02'; },
      (t) => { t.credentialType = 'STAFF_ID'; },
      (t) => { t.issuedAt = '2026-08-13T00:00:01Z'; },
      (t) => { t.expiresAt = null; },
      (t) => { t.dataHash = 'f'.repeat(64); },
      (t) => { t.erasedAt = '2026-12-10T12:34:57Z'; },
    ];
    for (const c of changes) {
      const h = tombstoneSha256(mutate(c) as never);
      expect(seen.has(h)).toBe(false);
      seen.add(h);
    }
  });
});

describe('erasedAtToTombstoneForm', () => {
  it('matches Postgres to_char(date_trunc(second, t) AT TIME ZONE UTC)', () => {
    expect(erasedAtToTombstoneForm(new Date('2026-12-10T12:34:56.999Z'))).toBe(ERASED_AT);
    expect(erasedAtToTombstoneForm('2026-12-10T12:34:56Z')).toBe(ERASED_AT);
    expect(erasedAtToTombstoneForm(new Date('1999-12-31T23:59:59.999Z'))).toBe('1999-12-31T23:59:59Z');
    expect(erasedAtToTombstoneForm('2026-12-10T12:34:56+01:00')).toBeNull();
  });
});
