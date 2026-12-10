// Erased credentials in igaro-verify (T-107, ADR 0069 D4; acceptance E20, E21) and the frozen v1 golden CLI output.
import { readFileSync } from 'node:fs';
import { randomBytes, randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  buildCredentialTombstone,
  generateSalt,
  generateSigningKey,
  signCredential,
  tombstoneSha256,
  unwrapPrivateKey,
  verifyCredential,
  type CredentialPayloadV1,
  type SigningKeyStatus,
} from '@igaro/core';
import { EXIT, main, USAGE, type CliIo } from './index.js';
import { verifyCredentialFile, type PublishedKey } from './offline-verify.js';

const FIX = new URL('../fixtures/', import.meta.url);
const GOLDEN_CRED = readFileSync(new URL('golden-credential.json', FIX), 'utf8');
const GOLDEN_KEYS = readFileSync(new URL('golden-keys.json', FIX), 'utf8');
// New frozen fixture: the tombstone of the v1 golden credential (packages/core/src/tombstone.test.ts), erased at
// 2026-12-10T12:34:56Z, with the v1 golden dataHash and signature unchanged. These bytes must never change.
const ERASED_CRED = readFileSync(new URL('golden-erased-credential.json', FIX), 'utf8');
const GOLDEN_SALT = 'AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8';
const GOLDEN_SIG = 'FbZ_rBFekgcLk2W4F9aKA5JQUeU0o54xHvZrLTu-rRl1gDttlFLAAAL_ddofykiMMi_yGtxV2iltkNy7Qqs4CA';
const GOLDEN_HASH = '397e4ed197807f27f2ef88940bdc860afed37b298d5164c1137063f8af8a13e9';
const GOLDEN_TOMBSTONE_SHA256 = 'e8656215e4c5962d67f97cc65c5d76cd23bcecc887e0b73f31ef6389fd8b3ca7';
const NOW = '2027-01-01T00:00:00Z';

interface Run { code: number; out: string; err: string; fetched: string[] }

async function run(argv: string[], files: Record<string, string>): Promise<Run> {
  let out = '';
  let err = '';
  const fetched: string[] = [];
  const io: CliIo = {
    stdout: (s) => { out += s; },
    stderr: (s) => { err += s; },
    readFile: async (p) => {
      const f = files[p];
      if (f === undefined) throw new Error(`ENOENT: no such file ${p}`);
      return Buffer.from(f, 'utf8');
    },
    fetch: (async (input: string | URL | Request) => {
      fetched.push(String(input));
      throw new TypeError('offline test: no network');
    }) as typeof fetch,
  };
  const code = await main(argv, io);
  return { code, out, err, fetched };
}

const erasedFiles = { 'cred.json': ERASED_CRED, 'keys.json': GOLDEN_KEYS };
const erasedArgs = ['cred.json', '--keys', 'keys.json', '--now', NOW];

describe('E21: igaro.credential.v1 golden CLI output is byte-identical', () => {
  const files = { 'cred.json': GOLDEN_CRED, 'keys.json': GOLDEN_KEYS };
  it('human output', async () => {
    const r = await run(['cred.json', '--keys', 'keys.json', '--now', NOW], files);
    expect(r.code).toBe(0);
    expect(r.out).toBe([
      'Result: VALID',
      '',
      '  Holder:            Ahmed Hassan',
      '  Credential number: EAU-2026-7K4M9QXT',
      '  Type:              STUDENT_ID',
      '  Institution id:    66666666-7777-4888-9999-aaaaaaaaaaaa',
      '  Issued:            2026-08-13T00:00:00Z',
      '  Expires:           2027-08-13T00:00:00Z',
      '  Signed with key:   eau-2026-01 (ACTIVE)',
      `  Data hash:         ${GOLDEN_HASH}`,
      '',
      'Checks:',
      '  [ok]   credential file structure',
      '  [ok]   payload matches igaro.credential.v1',
      '  [ok]   signed issuerKeyId eau-2026-01',
      '  [ok]   key eau-2026-01 found in published keys (ACTIVE)',
      '  [ok]   SHA-256 of the RFC 8785 canonical payload matches dataHash',
      '  [ok]   Ed25519 signature verifies with the published key',
      '  [ok]   signing key is ACTIVE',
      '  [--]   revocation/suspension is not part of the signed data and cannot be checked offline; see the verification page',
      '  [ok]   valid until 2027-08-13T00:00:00Z',
      '',
      'Credential: cred.json',
      'Keys:       keys.json',
      'Note: revocation and suspension cannot be checked offline; the verification page shows the current status.',
      '',
    ].join('\n'));
  });
  it('--json output', async () => {
    const r = await run(['cred.json', '--keys', 'keys.json', '--now', NOW, '--json'], files);
    expect(r.code).toBe(0);
    const expected = {
      result: 'VALID',
      reason: 'OK',
      statusChecked: false,
      checks: [
        { check: 'FILE', outcome: 'PASS', detail: 'credential file structure' },
        { check: 'PAYLOAD_SCHEMA', outcome: 'PASS', detail: 'payload matches igaro.credential.v1' },
        { check: 'KEY_ID', outcome: 'PASS', detail: 'signed issuerKeyId eau-2026-01' },
        { check: 'KEY_FOUND', outcome: 'PASS', detail: 'key eau-2026-01 found in published keys (ACTIVE)' },
        { check: 'DATA_HASH', outcome: 'PASS', detail: 'SHA-256 of the RFC 8785 canonical payload matches dataHash' },
        { check: 'SIGNATURE', outcome: 'PASS', detail: 'Ed25519 signature verifies with the published key' },
        { check: 'KEY_STATUS', outcome: 'PASS', detail: 'signing key is ACTIVE' },
        { check: 'STATUS', outcome: 'NOT_CHECKED', detail: 'revocation/suspension is not part of the signed data and cannot be checked offline; see the verification page' },
        { check: 'EXPIRY', outcome: 'PASS', detail: 'valid until 2027-08-13T00:00:00Z' },
      ],
      credential: {
        schemaVersion: 'igaro.credential.v1',
        credentialNumber: 'EAU-2026-7K4M9QXT',
        credentialType: 'STUDENT_ID',
        institutionId: '66666666-7777-4888-9999-aaaaaaaaaaaa',
        holderName: 'Ahmed Hassan',
        issuedAt: '2026-08-13T00:00:00Z',
        expiresAt: '2027-08-13T00:00:00Z',
        kid: 'eau-2026-01',
        dataHash: GOLDEN_HASH,
      },
      key: { kid: 'eau-2026-01', status: 'ACTIVE' },
      sources: { credential: 'cred.json', keys: 'keys.json', sameOriginKeys: false },
      exitCode: 0,
    };
    expect(r.out).toBe(JSON.stringify(expected, null, 2) + '\n');
  });
  it('a v1 file with an explicit erased: false (API, ADR 0069) still verifies VALID', async () => {
    const withFlag = JSON.stringify({ ...JSON.parse(GOLDEN_CRED), erased: false });
    expect((await run(['cred.json', '--keys', 'keys.json', '--now', NOW], { 'cred.json': withFlag, 'keys.json': GOLDEN_KEYS })).code).toBe(0);
  });
  it("a holder's saved original credential.json still checks VALID offline after erasure (status is never checked offline)", async () => {
    const r = await run(['cred.json', '--keys', 'keys.json', '--now', NOW], { 'cred.json': GOLDEN_CRED, 'keys.json': GOLDEN_KEYS });
    expect(r.code).toBe(EXIT.VALID);
  });
});

describe('E20: golden erased credential, offline', () => {
  it('the fixture is exactly the core tombstone of the v1 golden payload', () => {
    const v1 = JSON.parse(GOLDEN_CRED) as { payload: CredentialPayloadV1 };
    const t = buildCredentialTombstone(v1.payload, GOLDEN_HASH, '2026-12-10T12:34:56Z');
    const file = JSON.parse(ERASED_CRED) as { payload: unknown; dataHash: string; signature: string };
    expect(file.payload).toEqual(t);
    expect(tombstoneSha256(t)).toBe(GOLDEN_TOMBSTONE_SHA256);
    expect(file.dataHash).toBe(GOLDEN_HASH);
    expect(file.signature).toBe(GOLDEN_SIG);
  });

  it('ERASED, exit 5, signature over dataHash checked, fully offline, no salt or name', async () => {
    const r = await run(erasedArgs, erasedFiles);
    expect(r.code).toBe(EXIT.ERASED);
    expect(r.code).toBe(5);
    expect(r.out).toMatch(/^Result: ERASED\n/);
    expect(r.out).toContain('[ok]   Ed25519 signature over dataHash verifies with the published key');
    expect(r.out).toContain('[--]   the signed details were erased, so SHA-256 of the canonical payload cannot be recomputed');
    expect(r.out).toContain("  Holder:            erased at the institution's request");
    expect(r.out).toContain('  Erased:            2026-12-10T12:34:56Z');
    expect(r.out).toContain("Note: the holder's details were erased at the institution's request, so the signed details cannot be checked.");
    expect(r.out).not.toContain('VALID');
    expect(r.fetched).toEqual([]);
    for (const s of [GOLDEN_SALT, GOLDEN_SIG, 'Ahmed Hassan', 'EAU20260125']) {
      expect(r.out).not.toContain(s);
      expect(r.err).not.toContain(s);
    }
  });

  it('--json: result ERASED, exitCode 5, erased: true, holderName null', async () => {
    const r = await run([...erasedArgs, '--json'], erasedFiles);
    expect(r.code).toBe(5);
    const j = JSON.parse(r.out) as Record<string, unknown> & { checks: Array<{ check: string; outcome: string }> };
    expect(j).toMatchObject({
      result: 'ERASED',
      reason: 'ERASED',
      exitCode: 5,
      erased: true,
      statusChecked: false,
      key: { kid: 'eau-2026-01', status: 'ACTIVE' },
      credential: {
        schemaVersion: 'igaro.credential.erased.v1',
        holderName: null,
        credentialNumber: 'EAU-2026-7K4M9QXT',
        dataHash: GOLDEN_HASH,
        erasedAt: '2026-12-10T12:34:56Z',
      },
    });
    expect(j.checks.map((c) => [c.check, c.outcome])).toEqual([
      ['FILE', 'PASS'], ['PAYLOAD_SCHEMA', 'PASS'], ['KEY_ID', 'PASS'], ['KEY_FOUND', 'PASS'], ['DATA_HASH', 'NOT_CHECKED'],
      ['SIGNATURE', 'PASS'], ['KEY_STATUS', 'PASS'], ['STATUS', 'NOT_CHECKED'], ['EXPIRY', 'NOT_CHECKED'],
    ]);
    expect(r.out).not.toContain(GOLDEN_SIG);
  });

  it('never EXPIRED: after the signed expiry it is still ERASED', async () => {
    expect((await run(['cred.json', '--keys', 'keys.json', '--now', '2030-01-01T00:00:00Z'], erasedFiles)).code).toBe(EXIT.ERASED);
  });

  it('RETIRED key: exit 5; COMPROMISED key: VERIFICATION FAILED, exit 1', async () => {
    const retired = GOLDEN_KEYS.replace('"ACTIVE"', '"RETIRED"');
    expect((await run(erasedArgs, { ...erasedFiles, 'keys.json': retired })).code).toBe(EXIT.ERASED);
    const r = await run(erasedArgs, { ...erasedFiles, 'keys.json': GOLDEN_KEYS.replace('"ACTIVE"', '"COMPROMISED"') });
    expect(r.code).toBe(EXIT.VERIFICATION_FAILED);
    expect(r.out).toMatch(/^Result: VERIFICATION FAILED \(KEY_COMPROMISED\)/);
    const j = JSON.parse((await run([...erasedArgs, '--json'], { ...erasedFiles, 'keys.json': GOLDEN_KEYS.replace('"ACTIVE"', '"COMPROMISED"') })).out) as Record<string, unknown>;
    expect(j).toMatchObject({ result: 'VERIFICATION_FAILED', reason: 'KEY_COMPROMISED', exitCode: 1, erased: true });
  });

  it('a one-byte change to the published key is detected (exit 1)', async () => {
    expect((await run(erasedArgs, { ...erasedFiles, 'keys.json': GOLDEN_KEYS.replace('11qYAYKx', '11qYAYKy') })).code).toBe(1);
  });

  it('every single-byte change: never VALID or EXPIRED; any change to dataHash, signature, kid or schema fails (exit 1)', async () => {
    const bytes = Buffer.from(ERASED_CRED, 'utf8');
    const lineOf = (i: number): string => {
      const start = ERASED_CRED.lastIndexOf('\n', i - 1) + 1;
      const end = ERASED_CRED.indexOf('\n', i);
      return ERASED_CRED.slice(start, end === -1 ? undefined : end);
    };
    // Lines whose bytes are protected: by the signature (dataHash, signature), the key binding (kid, issuerKeyId) or the
    // schema discriminators. The tombstone's other members are unsigned by design (ADR 0069 D2) and may only ever yield
    // ERASED or a failure.
    const strict = /"(dataHash|signature|kid|issuerKeyId|schemaVersion|originalSchemaVersion)":/;
    let tested = 0;
    for (let i = 0; i < bytes.length; i++) {
      for (const delta of [0x01, 0x20]) {
        const t = Buffer.from(bytes);
        t[i] = (t[i] ?? 0) ^ delta;
        const r = await run(erasedArgs, { ...erasedFiles, 'cred.json': t.toString('latin1') });
        if (r.code === EXIT.VALID || r.code === EXIT.EXPIRED || r.code === EXIT.INPUT_ERROR) {
          throw new Error(`byte ${i} ^ ${delta}: exit ${r.code}`);
        }
        if (strict.test(lineOf(i)) && r.code !== EXIT.VERIFICATION_FAILED) {
          throw new Error(`byte ${i} ^ ${delta} on a protected line not detected: exit ${r.code}`);
        }
        tested++;
      }
    }
    expect(tested).toBeGreaterThan(1000);
  }, 60_000);

  it('the erased flag must agree with the payload', async () => {
    const noFlag = JSON.stringify({ ...JSON.parse(ERASED_CRED), erased: undefined });
    expect((await run(erasedArgs, { ...erasedFiles, 'cred.json': noFlag })).code).toBe(EXIT.ERASED);
    const lying = JSON.stringify({ ...JSON.parse(ERASED_CRED), erased: false });
    const r = await run(erasedArgs, { ...erasedFiles, 'cred.json': lying });
    expect(r.code).toBe(EXIT.VERIFICATION_FAILED);
    expect(r.out).toContain('MALFORMED_FILE');
    const v1Lying = JSON.stringify({ ...JSON.parse(GOLDEN_CRED), erased: true });
    expect((await run(erasedArgs, { ...erasedFiles, 'cred.json': v1Lying })).code).toBe(EXIT.VERIFICATION_FAILED);
  });

  it('--help documents exit 5', () => {
    expect(USAGE).toContain('5 ERASED');
  });
});

describe('core-generated erased credentials (offline)', () => {
  const NOW_D = new Date(NOW);
  function issueAndErase(keyStatus: SigningKeyStatus = 'ACTIVE') {
    const master = randomBytes(32);
    const gen = generateSigningKey(master);
    const payload: CredentialPayloadV1 = {
      schemaVersion: 'igaro.credential.v1',
      credentialId: randomUUID(),
      credentialNumber: 'EAU-2026-AB12CD34',
      institutionId: randomUUID(),
      issuerKeyId: gen.kid,
      credentialType: 'STUDENT_ID',
      holder: { fullName: 'Amina Yusuf', externalId: 'EAU-0042', photoSha256: 'cd'.repeat(32) },
      attributes: { program: 'Law' },
      issuedAt: '2026-09-01T00:00:00Z',
      expiresAt: null,
      salt: generateSalt(),
    };
    const s = signCredential(payload, unwrapPrivateKey(gen.encryptedPrivateKey, master, gen.kid));
    const erasedAt = new Date('2026-12-10T08:00:00.250Z');
    const tombstone = buildCredentialTombstone(payload, s.dataHash, erasedAt);
    const file = { payload: tombstone, dataHash: s.dataHash, signature: s.signature, kid: gen.kid, publicKeysUrl: '/i/eau/keys.json', erased: true };
    const key: PublishedKey = { kid: gen.kid, alg: 'Ed25519', publicKey: gen.publicKey, status: keyStatus, createdAt: null, retiredAt: null };
    return { payload, s, tombstone, file, key, erasedAt };
  }

  it('ERASED, with no personal data or salt anywhere in the outcome', () => {
    const { payload, file, key } = issueAndErase();
    const out = verifyCredentialFile(file, [key], NOW_D);
    expect(out).toMatchObject({ result: 'ERASED', reason: 'ERASED', erased: true });
    const s = JSON.stringify(out);
    for (const secret of [payload.salt, file.signature, payload.holder.fullName, payload.holder.externalId as string, 'Law']) {
      expect(s).not.toContain(secret);
    }
  });

  it('tombstone dataHash or file dataHash changed, consistently or not: VERIFICATION_FAILED', () => {
    const { file, key } = issueAndErase();
    const other = 'e'.repeat(64);
    expect(verifyCredentialFile({ ...file, dataHash: other }, [key], NOW_D).reason).toBe('HASH_MISMATCH');
    expect(verifyCredentialFile({ ...file, payload: { ...file.payload, dataHash: other } }, [key], NOW_D).reason).toBe('HASH_MISMATCH');
    expect(verifyCredentialFile({ ...file, dataHash: other, payload: { ...file.payload, dataHash: other } }, [key], NOW_D).reason).toBe('SIGNATURE_INVALID');
  });

  it('a genuine signature from another credential cannot be moved onto this record', () => {
    const a = issueAndErase();
    const b = issueAndErase();
    expect(verifyCredentialFile({ ...a.file, signature: b.file.signature }, [a.key], NOW_D).reason).toBe('SIGNATURE_INVALID');
  });

  it('malformed tombstones and kid mismatch fail', () => {
    const { file, key } = issueAndErase();
    expect(verifyCredentialFile({ ...file, payload: { ...file.payload, salt: 'x' } }, [key], NOW_D).reason).toBe('PAYLOAD_INVALID');
    expect(verifyCredentialFile({ ...file, payload: { ...file.payload, erasedAt: null } }, [key], NOW_D).reason).toBe('PAYLOAD_INVALID');
    expect(verifyCredentialFile({ ...file, kid: 'kid_other' }, [key], NOW_D).reason).toBe('KID_MISMATCH');
    expect(verifyCredentialFile(file, [], NOW_D).reason).toBe('KEY_MISSING');
    expect(verifyCredentialFile(file, [key, key], NOW_D).reason).toBe('KEY_AMBIGUOUS');
    expect(verifyCredentialFile(file, [{ ...key, status: 'PENDING' }], NOW_D).reason).toBe('UNKNOWN_KEY_STATUS');
  });

  it('agrees with core verifyCredential for the erased REVOKED credential the API would serve', () => {
    for (const status of ['ACTIVE', 'RETIRED', 'COMPROMISED'] as const) {
      const { file, key, erasedAt } = issueAndErase(status);
      const api = verifyCredential({
        record: {
          id: file.payload.credentialId, institutionId: file.payload.institutionId, status: 'REVOKED', payload: file.payload,
          dataHash: file.dataHash, signature: file.signature, erasedAt,
        },
        key: { kid: key.kid, institutionId: file.payload.institutionId, publicKey: key.publicKey, status },
        institutionSuspended: false,
        now: NOW_D,
      });
      const offline = verifyCredentialFile(file, [key], NOW_D);
      if (status === 'COMPROMISED') {
        expect(api.result).toBe('VERIFICATION_FAILED');
        expect(offline.result).toBe('VERIFICATION_FAILED');
      } else {
        expect(api).toMatchObject({ result: 'REVOKED', erased: true });
        expect(offline.result).toBe('ERASED');
      }
    }
  });
});
