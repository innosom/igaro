import { createPrivateKey } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { signCredential, type CredentialPayloadV1 } from './credential.js';
import { buildCredentialTombstone } from './tombstone.js';
import { verifyCredential, type SigningKeyStatus, type VerificationInput } from './verify.js';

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
const signed = signCredential(payload, privateKey);
const NOW = new Date('2026-11-26T00:00:00Z');

function input(over: Partial<VerificationInput> & { status?: 'ACTIVE' | 'SUSPENDED' | 'REVOKED' | 'SUPERSEDED' | 'DRAFT'; payload?: unknown } = {}): VerificationInput {
  return {
    record: {
      id: payload.credentialId,
      institutionId: payload.institutionId,
      status: over.status ?? 'ACTIVE',
      payload: over.payload ?? payload,
      dataHash: signed.dataHash,
      signature: signed.signature,
      supersededByCredentialId: 'new-id',
    },
    key: { kid: 'eau-2026-01', institutionId: payload.institutionId, publicKey: RAW_PUB, status: 'ACTIVE' },
    institutionSuspended: false,
    now: NOW,
    ...(over.key !== undefined ? { key: over.key } : {}),
    ...(over.institutionSuspended !== undefined ? { institutionSuspended: over.institutionSuspended } : {}),
    ...(over.record !== undefined ? { record: over.record } : {}),
  };
}

describe('verifyCredential', () => {
  it('VERIFIED for an active, untampered credential', () => {
    expect(verifyCredential(input())).toMatchObject({ result: 'VERIFIED', alertOps: false });
  });
  it('NOT_FOUND for unknown token and for DRAFT', () => {
    expect(verifyCredential(input({ record: null })).result).toBe('NOT_FOUND');
    expect(verifyCredential(input({ status: 'DRAFT' })).result).toBe('NOT_FOUND');
  });
  it('tampered payload fails and alerts, even when REVOKED', () => {
    const bad = { ...payload, holder: { ...payload.holder, fullName: 'Mallory' } };
    for (const status of ['ACTIVE', 'REVOKED', 'SUSPENDED', 'SUPERSEDED'] as const) {
      expect(verifyCredential(input({ status, payload: bad }))).toMatchObject({
        result: 'VERIFICATION_FAILED', reason: 'HASH_MISMATCH', alertOps: true,
      });
    }
  });
  it('malformed payload and wrong signature fail with alert', () => {
    expect(verifyCredential(input({ payload: { x: 1 } })).alertOps).toBe(true);
    const r = input();
    r.record!.signature = 'A'.repeat(86);
    expect(verifyCredential(r)).toMatchObject({ result: 'VERIFICATION_FAILED', reason: 'SIGNATURE_INVALID', alertOps: true });
  });
  it('missing or mismatched key fails', () => {
    expect(verifyCredential(input({ key: null })).reason).toBe('KEY_MISSING');
    expect(verifyCredential(input({ key: { kid: 'other', institutionId: payload.institutionId, publicKey: RAW_PUB, status: 'ACTIVE' } })).reason).toBe('KEY_MISSING');
  });
  it('COMPROMISED key fails (even when revoked); RETIRED key still verifies', () => {
    const k = (status: 'COMPROMISED' | 'RETIRED') => ({ kid: 'eau-2026-01', institutionId: payload.institutionId, publicKey: RAW_PUB, status });
    expect(verifyCredential(input({ key: k('COMPROMISED'), status: 'REVOKED' }))).toMatchObject({
      result: 'VERIFICATION_FAILED', reason: 'KEY_COMPROMISED', alertOps: false,
    });
    expect(verifyCredential(input({ key: k('RETIRED') })).result).toBe('VERIFIED');
  });
  it('status results, with replacement link for SUPERSEDED', () => {
    expect(verifyCredential(input({ status: 'REVOKED' })).result).toBe('REVOKED');
    expect(verifyCredential(input({ status: 'SUSPENDED' })).result).toBe('SUSPENDED');
    expect(verifyCredential(input({ status: 'SUPERSEDED' }))).toMatchObject({ result: 'SUPERSEDED', supersededByCredentialId: 'new-id' });
  });
  it('status outranks expiry and institution suspension', () => {
    const late = { ...input({ status: 'REVOKED', institutionSuspended: true }), now: new Date('2030-01-01T00:00:00Z') };
    expect(verifyCredential(late).result).toBe('REVOKED');
  });
  it('EXPIRED after the signed expiry, ahead of institution warning', () => {
    const late = { ...input({ institutionSuspended: true }), now: new Date('2028-01-01T00:00:00Z') };
    expect(verifyCredential(late).result).toBe('EXPIRED');
  });
  it('payload moved to another row or tenant fails with alert', () => {
    const a = input();
    a.record!.id = '99999999-2222-4333-8444-555555555555';
    expect(verifyCredential(a)).toMatchObject({ result: 'VERIFICATION_FAILED', reason: 'BINDING_MISMATCH', alertOps: true });
    const b = input();
    b.record!.institutionId = '99999999-7777-4888-9999-aaaaaaaaaaaa';
    expect(verifyCredential(b).reason).toBe('BINDING_MISMATCH');
    const c = input({ key: { kid: 'eau-2026-01', institutionId: '99999999-7777-4888-9999-aaaaaaaaaaaa', publicKey: RAW_PUB, status: 'ACTIVE' } });
    expect(verifyCredential(c).result).toBe('VERIFICATION_FAILED');
  });
  it('fails closed on unknown record or key status', () => {
    expect(verifyCredential(input({ status: 'EXPIRED' as never })).reason).toBe('UNKNOWN_STATE');
    const k = { kid: 'eau-2026-01', institutionId: payload.institutionId, publicKey: RAW_PUB, status: 'WEIRD' as never };
    expect(verifyCredential(input({ key: k })).reason).toBe('UNKNOWN_STATE');
  });
  it('tampered payload beats a compromised key; altered stored dataHash fails', () => {
    const bad = { ...payload, attributes: { program: 'x' } };
    const k = { kid: 'eau-2026-01', institutionId: payload.institutionId, publicKey: RAW_PUB, status: 'COMPROMISED' as const };
    expect(verifyCredential(input({ key: k, payload: bad }))).toMatchObject({ reason: 'HASH_MISMATCH', alertOps: true });
    const r = input();
    r.record!.dataHash = 'f'.repeat(64);
    expect(verifyCredential(r).reason).toBe('HASH_MISMATCH');
  });
  it('VALID_WITH_WARNING when the institution is suspended', () => {
    expect(verifyCredential(input({ institutionSuspended: true }))).toMatchObject({
      result: 'VALID_WITH_WARNING', reason: 'INSTITUTION_SUSPENDED',
    });
  });
  it('a non-erased credential carries no erased flag; erasedAt null or omitted behaves as before', () => {
    const r = input();
    expect(verifyCredential(r)).toEqual({ result: 'VERIFIED', reason: 'OK', alertOps: false });
    r.record!.erasedAt = null;
    expect(verifyCredential(r)).toEqual({ result: 'VERIFIED', reason: 'OK', alertOps: false });
    expect(verifyCredential(input({ status: 'REVOKED' }))).toEqual({ result: 'REVOKED', reason: 'STATUS', alertOps: false });
  });
});

describe('verifyCredential: erased credentials (ADR 0069 D4)', () => {
  const ERASED_AT = new Date('2026-12-10T12:34:56.789Z');
  const tomb = buildCredentialTombstone(payload, signed.dataHash, ERASED_AT);
  type Status = 'ACTIVE' | 'SUSPENDED' | 'REVOKED' | 'SUPERSEDED' | 'DRAFT';
  const KEY = { kid: 'eau-2026-01', institutionId: payload.institutionId, publicKey: RAW_PUB, status: 'ACTIVE' as SigningKeyStatus };
  function erased(over: { status?: Status; payload?: unknown; erasedAt?: Date | string | null; dataHash?: string; signature?: string;
    key?: VerificationInput['key']; institutionSuspended?: boolean; now?: Date; id?: string; institutionId?: string } = {}): VerificationInput {
    return {
      record: {
        id: over.id ?? payload.credentialId,
        institutionId: over.institutionId ?? payload.institutionId,
        status: over.status ?? 'REVOKED',
        payload: 'payload' in over ? over.payload : structuredClone(tomb),
        dataHash: over.dataHash ?? signed.dataHash,
        signature: over.signature ?? signed.signature,
        supersededByCredentialId: 'new-id',
        erasedAt: 'erasedAt' in over ? over.erasedAt : ERASED_AT,
      },
      key: 'key' in over ? over.key : KEY,
      institutionSuspended: over.institutionSuspended ?? false,
      now: over.now ?? NOW,
    };
  }
  const FAILED_WITH_ALERT = { result: 'VERIFICATION_FAILED', alertOps: true };

  it('E11: erased REVOKED credential verifies as REVOKED with erased: true', () => {
    expect(verifyCredential(erased())).toEqual({ result: 'REVOKED', reason: 'STATUS', alertOps: false, erased: true });
  });
  it('E11b: erased SUPERSEDED credential verifies as SUPERSEDED with the replacement link', () => {
    expect(verifyCredential(erased({ status: 'SUPERSEDED' }))).toEqual({
      result: 'SUPERSEDED', reason: 'STATUS', alertOps: false, supersededByCredentialId: 'new-id', erased: true,
    });
  });
  it('erasedAt as an ISO string with fractions, and RETIRED keys, still verify', () => {
    expect(verifyCredential(erased({ erasedAt: '2026-12-10T12:34:56.789123Z' })).result).toBe('REVOKED');
    expect(verifyCredential(erased({ key: { ...KEY, status: 'RETIRED' } })).result).toBe('REVOKED');
  });
  it('never VERIFIED, EXPIRED or VALID_WITH_WARNING, whatever the clock or institution standing', () => {
    for (const status of ['REVOKED', 'SUPERSEDED'] as const) {
      for (const now of [NOW, new Date('2030-01-01T00:00:00Z')]) {
        for (const institutionSuspended of [false, true]) {
          const r = verifyCredential(erased({ status, now, institutionSuspended }));
          expect(r.result).toBe(status);
          expect(r.erased).toBe(true);
        }
      }
    }
  });
  it('DRAFT stays NOT_FOUND', () => {
    expect(verifyCredential(erased({ status: 'DRAFT' }))).toMatchObject({ result: 'NOT_FOUND', reason: 'DRAFT' });
  });

  it('E12: changed tombstone dataHash, credentialId, issuerKeyId or schemaVersion fails with an ops alert', () => {
    const edits: Array<[string, (t: Record<string, unknown>) => void]> = [
      ['dataHash', (t) => { t.dataHash = 'f'.repeat(64); }],
      ['credentialId', (t) => { t.credentialId = '99999999-2222-4333-8444-555555555555'; }],
      ['issuerKeyId', (t) => { t.issuerKeyId = 'eau-2026-02'; }],
      ['schemaVersion', (t) => { t.schemaVersion = 'igaro.credential.erased.v2'; }],
      ['institutionId', (t) => { t.institutionId = '99999999-7777-4888-9999-aaaaaaaaaaaa'; }],
      ['erasedAt', (t) => { t.erasedAt = '2026-12-10T12:34:57Z'; }],
      ['extra member', (t) => { t.holder = null; }],
      ['originalSchemaVersion', (t) => { t.originalSchemaVersion = 'igaro.credential.v2'; }],
    ];
    for (const [label, edit] of edits) {
      for (const status of ['REVOKED', 'SUPERSEDED'] as const) {
        const t = structuredClone(tomb) as unknown as Record<string, unknown>;
        edit(t);
        expect(verifyCredential(erased({ status, payload: t })), label).toMatchObject(FAILED_WITH_ALERT);
      }
    }
  });
  it('E12: changed row dataHash or signature fails with an ops alert', () => {
    expect(verifyCredential(erased({ dataHash: 'f'.repeat(64) }))).toMatchObject({ ...FAILED_WITH_ALERT, reason: 'HASH_MISMATCH' });
    const sig = Buffer.from(signed.signature, 'base64url');
    sig[5] = (sig[5] ?? 0) ^ 1;
    expect(verifyCredential(erased({ signature: sig.toString('base64url') }))).toMatchObject({ ...FAILED_WITH_ALERT, reason: 'SIGNATURE_INVALID' });
    // Tombstone and row hash both rewritten consistently: the signature no longer covers it.
    const t = { ...tomb, dataHash: 'e'.repeat(64) };
    expect(verifyCredential(erased({ payload: t, dataHash: 'e'.repeat(64) }))).toMatchObject({ ...FAILED_WITH_ALERT, reason: 'SIGNATURE_INVALID' });
  });
  it('E12: tombstone moved to another row or tenant, or wrong key, fails with an ops alert', () => {
    expect(verifyCredential(erased({ id: '99999999-2222-4333-8444-555555555555' }))).toMatchObject({ ...FAILED_WITH_ALERT, reason: 'BINDING_MISMATCH' });
    expect(verifyCredential(erased({ institutionId: '99999999-7777-4888-9999-aaaaaaaaaaaa' }))).toMatchObject(FAILED_WITH_ALERT);
    expect(verifyCredential(erased({ key: null }))).toMatchObject({ ...FAILED_WITH_ALERT, reason: 'KEY_MISSING' });
    expect(verifyCredential(erased({ key: { ...KEY, kid: 'other' } }))).toMatchObject({ ...FAILED_WITH_ALERT, reason: 'KEY_MISSING' });
    expect(verifyCredential(erased({ key: { ...KEY, institutionId: '99999999-7777-4888-9999-aaaaaaaaaaaa' } }))).toMatchObject(FAILED_WITH_ALERT);
    expect(verifyCredential(erased({ key: { ...KEY, publicKey: 'A'.repeat(43) } }))).toMatchObject({ ...FAILED_WITH_ALERT, reason: 'SIGNATURE_INVALID' });
  });

  it('E13: tombstone on a row with erased_at NULL fails with an ops alert', () => {
    expect(verifyCredential(erased({ erasedAt: null }))).toMatchObject({ ...FAILED_WITH_ALERT, reason: 'ERASURE_MISMATCH' });
    const r = erased();
    delete r.record!.erasedAt;
    expect(verifyCredential(r)).toMatchObject({ ...FAILED_WITH_ALERT, reason: 'ERASURE_MISMATCH' });
  });
  it('E13: erased_at not matching the tombstone, or unusable, fails with an ops alert', () => {
    expect(verifyCredential(erased({ erasedAt: new Date('2026-12-10T12:34:57Z') }))).toMatchObject({ ...FAILED_WITH_ALERT, reason: 'ERASURE_MISMATCH' });
    expect(verifyCredential(erased({ erasedAt: 'yesterday' }))).toMatchObject({ ...FAILED_WITH_ALERT, reason: 'ERASURE_MISMATCH' });
  });
  it('E13: v1 payload on a row with erased_at set fails with an ops alert, for every status', () => {
    for (const status of ['ACTIVE', 'SUSPENDED', 'REVOKED', 'SUPERSEDED'] as const) {
      expect(verifyCredential(erased({ status, payload: payload }))).toMatchObject({ ...FAILED_WITH_ALERT, reason: 'ERASURE_MISMATCH' });
    }
  });
  it('E13: tombstone on an ACTIVE or SUSPENDED row fails with an ops alert, never VERIFIED', () => {
    for (const status of ['ACTIVE', 'SUSPENDED'] as const) {
      for (const institutionSuspended of [false, true]) {
        expect(verifyCredential(erased({ status, institutionSuspended }))).toMatchObject({ ...FAILED_WITH_ALERT, reason: 'ERASURE_MISMATCH' });
      }
    }
    expect(verifyCredential(erased({ status: 'EXPIRED' as never }))).toMatchObject(FAILED_WITH_ALERT);
  });

  it('E14: erased credential signed by a COMPROMISED key fails (no ops alert, as for any compromised key)', () => {
    for (const status of ['REVOKED', 'SUPERSEDED'] as const) {
      expect(verifyCredential(erased({ status, key: { ...KEY, status: 'COMPROMISED' } }))).toEqual({
        result: 'VERIFICATION_FAILED', reason: 'KEY_COMPROMISED', alertOps: false,
      });
    }
    expect(verifyCredential(erased({ key: { ...KEY, status: 'WEIRD' as never } }))).toMatchObject({ ...FAILED_WITH_ALERT, reason: 'UNKNOWN_STATE' });
  });
  it('integrity still precedes key status: a tampered tombstone with a COMPROMISED key alerts', () => {
    const t = { ...tomb, dataHash: 'f'.repeat(64) };
    expect(verifyCredential(erased({ payload: t, key: { ...KEY, status: 'COMPROMISED' } }))).toMatchObject(FAILED_WITH_ALERT);
  });
  it('failures never carry the erased flag', () => {
    expect(verifyCredential(erased({ erasedAt: null })).erased).toBeUndefined();
    expect(verifyCredential(erased({ key: { ...KEY, status: 'COMPROMISED' } })).erased).toBeUndefined();
  });
});
