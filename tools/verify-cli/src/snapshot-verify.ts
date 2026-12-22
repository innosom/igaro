// Checking a credential file against a final status snapshot (ADR 0075 D10). Pure: no I/O, no clock unless `now` is omitted.
//
// Order (D10 steps 1 to 10):
//   1 snapshot trust (signature file schema, exact JCS bytes, SHA-256 and --expect-sha256, Ed25519 under signerKid from the
//     platform keys, signer not COMPROMISED; the .ots file, if given, must commit to the SHA-256; DRILL refused unless allowed)
//   2 credential institutionId == snapshot.institution.id, otherwise exit 3 (wrong snapshot file)
//   3 key consistency with a current keys document, if one is given (KEY_MISMATCH, later COMPROMISED wins)
//   4 integrity and signature of the credential file against the snapshot keys, exactly as offline (invariant 7)
//   5 entry found by dataHash (never by credential number alone); number, kid and expiry must match the file
//   6 REVOKED 6, SUSPENDED 7, SUPERSEDED 8
//   7 EXPIRED 2
//   8 tombstone (erased) file whose entry is not REVOKED or SUPERSEDED: exit 1
//   9 institution SUSPENDED: exit 0, VALID_WITH_WARNING
//  10 VALID
// Step 8 is evaluated before steps 6 and 7 are reported: an erased file can only ever end in 1, 6 or 8, so a SUSPENDED or
// ACTIVE entry for an erasure record is reported as inconsistent rather than as SUSPENDED or EXPIRED (fail closed).
//
// Only --expect-sha256 ties the statuses to the institution's real final list (ADR 0085 decision 7): the platform key alone
// can sign a forged list, and a current keys document ties keys, not statuses. `tiedToInstitution` says whether the
// expected SHA-256 was given and matched; the CLI refuses a check without it unless --trust-platform-key-only is passed.
//
// Output facts never include the snapshot signature, salts, tokens or holder data (the snapshot has none).
import {
  isExpired,
  otsCommittedSha256,
  parseSnapshotSignatureBytes,
  parseStatusSnapshotBytes,
  snapshotSha256,
  verifyStatusSnapshotSignature,
  type SnapshotCredentialV1,
  type StatusSnapshotSignatureV1,
  type StatusSnapshotV1,
} from '@igaro/core';
import {
  checkCredentialIntegrity,
  type CheckLine,
  type CredentialSummary,
  type OfflineReason,
  type PublishedKey,
} from './offline-verify.js';

/** Exit codes added by ADR 0075 D10. Stable; 0 to 5 keep their meaning (see EXIT in cli.ts). */
export const SNAPSHOT_EXIT = { REVOKED: 6, SUSPENDED: 7, SUPERSEDED: 8 } as const;

export type SnapshotResult =
  | 'VALID'
  | 'VALID_WITH_WARNING'
  | 'VERIFICATION_FAILED'
  | 'EXPIRED'
  | 'WRONG_SNAPSHOT'
  | 'NOT_FOUND'
  | 'REVOKED'
  | 'SUSPENDED'
  | 'SUPERSEDED';

export const SNAPSHOT_RESULT_EXIT: Record<SnapshotResult, number> = {
  VALID: 0,
  VALID_WITH_WARNING: 0,
  VERIFICATION_FAILED: 1,
  EXPIRED: 2,
  WRONG_SNAPSHOT: 3,
  NOT_FOUND: 4,
  REVOKED: SNAPSHOT_EXIT.REVOKED,
  SUSPENDED: SNAPSHOT_EXIT.SUSPENDED,
  SUPERSEDED: SNAPSHOT_EXIT.SUPERSEDED,
};

export type SnapshotReasonCode =
  | OfflineReason
  | 'INSTITUTION_SUSPENDED'
  | 'REVOKED'
  | 'SUSPENDED'
  | 'SUPERSEDED'
  | 'NOT_IN_SNAPSHOT'
  | 'SNAPSHOT_INVALID'
  | 'SNAPSHOT_NOT_FINAL'
  | 'INSTITUTION_MISMATCH'
  | 'KEY_MISMATCH'
  | 'SNAPSHOT_ENTRY_MISMATCH'
  | 'SNAPSHOT_ENTRY_AMBIGUOUS'
  | 'TOMBSTONE_INCONSISTENT';

export interface SnapshotCheckLine {
  check:
    | CheckLine['check']
    | 'SNAPSHOT_SIGNATURE_FILE'
    | 'SNAPSHOT_BYTES'
    | 'SNAPSHOT_SHA256'
    | 'SNAPSHOT_EXPECTED_SHA256'
    | 'SNAPSHOT_SIGNER'
    | 'SNAPSHOT_SIGNATURE'
    | 'SNAPSHOT_TIMESTAMP'
    | 'SNAPSHOT_FINAL'
    | 'SNAPSHOT_INSTITUTION'
    | 'KEY_CONSISTENCY'
    | 'SNAPSHOT_ENTRY';
  /** WARN only for a suspended institution (VALID_WITH_WARNING). */
  outcome: 'PASS' | 'FAIL' | 'NOT_CHECKED' | 'WARN';
  detail: string;
}

/** Public facts of the snapshot, for display. Never the signature. */
export interface SnapshotFacts {
  /** SHA-256 of the snapshot file bytes, to compare with the continuity README / export manifest. */
  sha256: string;
  /** Set once the snapshot passed step 1. */
  asOf?: string;
  final?: boolean;
  reason?: string;
  /** True when a DRILL (non-final) list was accepted with --allow-non-final. */
  practiceList?: boolean;
  signerKid?: string;
  signerStatus?: string;
  institution?: StatusSnapshotV1['institution'];
  credentialCount?: number;
  ots?: 'COMMITS' | 'ABSENT';
  entry?: Pick<SnapshotCredentialV1, 'credentialNumber' | 'status' | 'statusSince' | 'expiresAt' | 'supersededBy' | 'erased'>;
}

export interface SnapshotOutcome {
  result: SnapshotResult;
  reason: SnapshotReasonCode;
  exitCode: number;
  /** True when the result includes the credential's status from a trusted snapshot. */
  statusChecked: boolean;
  /**
   * True only when `expectSha256` was given and equals the snapshot SHA-256 (ADR 0085 decision 7). False means nothing but
   * the platform key vouches for the list's statuses and keys.
   */
  tiedToInstitution: boolean;
  checks: SnapshotCheckLine[];
  snapshot: SnapshotFacts;
  credential?: CredentialSummary;
  key?: { kid: string; status: string };
  erased?: true;
}

export interface SnapshotVerifyInput {
  credentialFile: unknown;
  snapshotBytes: Uint8Array;
  signatureBytes: Uint8Array;
  /** platform-keys.json entries (current published copy). */
  platformKeys: readonly PublishedKey[];
  /** A current institution keys document (--keys / --keys-url), compared with the snapshot keys (step 3). */
  currentKeys?: readonly PublishedKey[];
  /** The .ots file beside the snapshot, if present. */
  otsBytes?: Uint8Array;
  /** Lowercase hex. */
  expectSha256?: string;
  allowNonFinal?: boolean;
  now?: Date;
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

export function verifyAgainstSnapshot(input: SnapshotVerifyInput): SnapshotOutcome {
  const now = input.now ?? new Date();
  const checks: SnapshotCheckLine[] = [];
  const bytes = input.snapshotBytes;
  const facts: SnapshotFacts = { sha256: snapshotSha256(bytes) };
  let credential: CredentialSummary | undefined;
  let key: { kid: string; status: string } | undefined;
  let erased = false;
  let tiedToInstitution = false;

  const done = (result: SnapshotResult, reason: SnapshotReasonCode, statusChecked = false): SnapshotOutcome => ({
    result,
    reason,
    exitCode: SNAPSHOT_RESULT_EXIT[result],
    statusChecked,
    tiedToInstitution,
    checks,
    snapshot: facts,
    ...(credential ? { credential } : {}),
    ...(key ? { key } : {}),
    ...(erased ? { erased: true as const } : {}),
  });
  const pass = (check: SnapshotCheckLine['check'], detail: string) => checks.push({ check, outcome: 'PASS', detail });
  const failStep1 = (check: SnapshotCheckLine['check'], detail: string, reason: SnapshotReasonCode = 'SNAPSHOT_INVALID') => {
    checks.push({ check, outcome: 'FAIL', detail });
    return done('VERIFICATION_FAILED', reason);
  };

  // ---- 1. Snapshot trust. Nothing about the credential is judged until this passes.
  let sig: StatusSnapshotSignatureV1;
  try {
    sig = parseSnapshotSignatureBytes(input.signatureBytes);
  } catch {
    return failStep1('SNAPSHOT_SIGNATURE_FILE', 'signature file is not an exact igaro.status-snapshot.sig.v1 document');
  }
  pass('SNAPSHOT_SIGNATURE_FILE', 'signature file matches igaro.status-snapshot.sig.v1');

  let snap: StatusSnapshotV1;
  try {
    snap = parseStatusSnapshotBytes(bytes);
  } catch {
    return failStep1('SNAPSHOT_BYTES', 'snapshot file is not an exact RFC 8785 igaro.status-snapshot.v1 document');
  }
  pass('SNAPSHOT_BYTES', 'snapshot bytes are exactly their RFC 8785 form and match igaro.status-snapshot.v1');

  if (facts.sha256 !== sig.snapshotSha256) {
    return failStep1('SNAPSHOT_SHA256', 'SHA-256 of the snapshot file does not match the signature file');
  }
  pass('SNAPSHOT_SHA256', 'SHA-256 of the snapshot file matches the signature file');

  if (input.expectSha256 !== undefined) {
    if (input.expectSha256 !== facts.sha256) {
      return failStep1('SNAPSHOT_EXPECTED_SHA256', 'SHA-256 of the snapshot file does not equal --expect-sha256');
    }
    pass('SNAPSHOT_EXPECTED_SHA256', 'SHA-256 of the snapshot file equals --expect-sha256');
    tiedToInstitution = true;
  } else {
    checks.push({
      check: 'SNAPSHOT_EXPECTED_SHA256',
      outcome: 'NOT_CHECKED',
      detail: 'no --expect-sha256: the statuses are not tied to the institution\'s final list',
    });
  }

  const signers = input.platformKeys.filter((k) => k.kid === sig.signerKid);
  if (signers.length !== 1) {
    return failStep1(
      'SNAPSHOT_SIGNER',
      signers.length === 0
        ? `platform key ${sig.signerKid} is not in the platform keys`
        : `platform key ${sig.signerKid} is published more than once`,
    );
  }
  const signer = signers[0] as PublishedKey;
  if (!verifyStatusSnapshotSignature(bytes, sig, signer.publicKey)) {
    return failStep1('SNAPSHOT_SIGNATURE', `Ed25519 snapshot signature does not verify with platform key ${signer.kid}`);
  }
  pass('SNAPSHOT_SIGNATURE', `Ed25519 snapshot signature verifies with platform key ${signer.kid}`);
  // The platform keys file is always the current published copy: a COMPROMISED there wins (D10 step 3, last sentence).
  if (signer.status === 'COMPROMISED') {
    return failStep1('SNAPSHOT_SIGNER', `platform key ${signer.kid} is marked COMPROMISED`);
  }
  if (signer.status !== 'ACTIVE' && signer.status !== 'RETIRED') {
    return failStep1('SNAPSHOT_SIGNER', `platform key ${signer.kid} has an unrecognised status`);
  }
  pass('SNAPSHOT_SIGNER', `platform key ${signer.kid} is ${signer.status}`);

  if (input.otsBytes !== undefined) {
    const committed = otsCommittedSha256(input.otsBytes);
    if (committed === null) return failStep1('SNAPSHOT_TIMESTAMP', 'the .ots file is not an OpenTimestamps SHA-256 proof');
    if (committed !== facts.sha256) return failStep1('SNAPSHOT_TIMESTAMP', 'the .ots file does not commit to this snapshot\'s SHA-256');
    pass('SNAPSHOT_TIMESTAMP', 'the .ots proof commits to the snapshot SHA-256 (run `ots verify` for the Bitcoin check)');
    facts.ots = 'COMMITS';
  } else {
    checks.push({ check: 'SNAPSHOT_TIMESTAMP', outcome: 'NOT_CHECKED', detail: 'no .ots proof beside the snapshot' });
    facts.ots = 'ABSENT';
  }

  Object.assign(facts, {
    asOf: snap.asOf,
    final: snap.final,
    reason: snap.reason,
    practiceList: !snap.final,
    signerKid: signer.kid,
    signerStatus: signer.status,
    institution: snap.institution,
    credentialCount: snap.credentialCount,
  });
  if (!snap.final) {
    if (!input.allowNonFinal) {
      return failStep1('SNAPSHOT_FINAL', `practice list (${snap.reason}), not final: refused without --allow-non-final`, 'SNAPSHOT_NOT_FINAL');
    }
    checks.push({ check: 'SNAPSHOT_FINAL', outcome: 'PASS', detail: `practice list, not final: status as of ${snap.asOf} only` });
  } else {
    pass('SNAPSHOT_FINAL', `final status snapshot (${snap.reason})`);
  }

  // ---- 2. Right snapshot for this credential?
  const f = input.credentialFile;
  const payload = isObj(f) && isObj(f.payload) ? f.payload : undefined;
  if (payload && typeof payload.institutionId === 'string') {
    if (payload.institutionId !== snap.institution.id) {
      checks.push({ check: 'SNAPSHOT_INSTITUTION', outcome: 'FAIL', detail: 'the credential belongs to a different institution than this snapshot' });
      return done('WRONG_SNAPSHOT', 'INSTITUTION_MISMATCH');
    }
    pass('SNAPSHOT_INSTITUTION', `the credential belongs to ${snap.institution.slug}`);
  }

  // ---- 3. Key consistency with a current keys document (security review M2).
  if (input.currentKeys !== undefined) {
    const kid = payload && typeof payload.issuerKeyId === 'string' ? payload.issuerKeyId : isObj(f) && typeof f.kid === 'string' ? f.kid : undefined;
    if (kid !== undefined) {
      const inSnap = snap.keys.filter((k) => k.kid === kid);
      const inDoc = input.currentKeys.filter((k) => k.kid === kid);
      const mismatch = (detail: string) => {
        checks.push({ check: 'KEY_CONSISTENCY', outcome: 'FAIL', detail });
        return done('VERIFICATION_FAILED', 'KEY_MISMATCH');
      };
      if (inSnap.length === 0 && inDoc.length > 0) return mismatch(`key ${kid} is in the keys document but not in the snapshot`);
      if (inSnap.length > 0 && inDoc.length === 0) return mismatch(`key ${kid} is in the snapshot but not in the keys document`);
      if (inDoc.length > 1) return mismatch(`key ${kid} is published more than once in the keys document`);
      const d = inDoc[0];
      const s = inSnap[0];
      if (d && s) {
        if (d.publicKey !== s.publicKey) return mismatch(`key ${kid} has different public key bytes in the snapshot and the keys document`);
        if (d.status === 'COMPROMISED') {
          checks.push({ check: 'KEY_CONSISTENCY', outcome: 'FAIL', detail: `key ${kid} is marked COMPROMISED in the current keys document` });
          return done('VERIFICATION_FAILED', 'KEY_COMPROMISED');
        }
        if (d.status !== 'ACTIVE' && d.status !== 'RETIRED') {
          checks.push({ check: 'KEY_CONSISTENCY', outcome: 'FAIL', detail: `key ${kid} has an unrecognised status in the keys document` });
          return done('VERIFICATION_FAILED', 'UNKNOWN_KEY_STATUS');
        }
        pass('KEY_CONSISTENCY', `key ${kid} matches the current keys document (${d.status})`);
      }
    }
  }

  // ---- 4. Integrity and signature against the snapshot keys, exactly as offline.
  const snapKeys: PublishedKey[] = snap.keys.map((k) => ({ ...k }));
  const integrity = checkCredentialIntegrity(f, snapKeys);
  if (integrity.outcome) {
    checks.push(...integrity.outcome.checks);
    credential = integrity.outcome.credential;
    key = integrity.outcome.key;
    erased = integrity.outcome.erased === true;
    return done('VERIFICATION_FAILED', integrity.outcome.reason);
  }
  checks.push(...integrity.passed.checks);
  credential = integrity.passed.credential;
  key = integrity.passed.key;
  erased = integrity.passed.erased;

  // ---- 5. Entry by dataHash.
  const entries = snap.credentials.filter((c) => c.dataHash === credential!.dataHash);
  if (entries.length === 0) {
    checks.push({ check: 'SNAPSHOT_ENTRY', outcome: 'FAIL', detail: 'this credential\'s data hash is not in the snapshot' });
    return done('NOT_FOUND', 'NOT_IN_SNAPSHOT');
  }
  if (entries.length > 1) {
    checks.push({ check: 'SNAPSHOT_ENTRY', outcome: 'FAIL', detail: 'the snapshot lists this data hash more than once' });
    return done('VERIFICATION_FAILED', 'SNAPSHOT_ENTRY_AMBIGUOUS');
  }
  const e = entries[0] as SnapshotCredentialV1;
  facts.entry = {
    credentialNumber: e.credentialNumber,
    status: e.status,
    statusSince: e.statusSince,
    expiresAt: e.expiresAt,
    supersededBy: e.supersededBy,
    erased: e.erased,
  };
  const differs = [
    e.credentialNumber !== credential.credentialNumber ? 'credential number' : null,
    e.issuerKeyId !== credential.kid ? 'key id' : null,
    e.expiresAt !== credential.expiresAt ? 'expiry' : null,
  ].filter((x): x is string => x !== null);
  if (differs.length > 0) {
    checks.push({ check: 'SNAPSHOT_ENTRY', outcome: 'FAIL', detail: `the snapshot entry's ${differs.join(', ')} differs from the credential file` });
    return done('VERIFICATION_FAILED', 'SNAPSHOT_ENTRY_MISMATCH');
  }
  pass('SNAPSHOT_ENTRY', `found by data hash as ${e.credentialNumber}`);

  // ---- 8 (evaluated first, see header). An erasure record must be REVOKED or SUPERSEDED.
  if (erased && e.status !== 'REVOKED' && e.status !== 'SUPERSEDED') {
    checks.push({ check: 'STATUS', outcome: 'FAIL', detail: `erasure record but the snapshot status is ${e.status}: inconsistent` });
    return done('VERIFICATION_FAILED', 'TOMBSTONE_INCONSISTENT');
  }

  // ---- 6. Status.
  if (e.status === 'REVOKED' || e.status === 'SUSPENDED' || e.status === 'SUPERSEDED') {
    const by = e.status === 'SUPERSEDED' ? `, replaced by ${e.supersededBy}` : '';
    checks.push({ check: 'STATUS', outcome: 'FAIL', detail: `${e.status} since ${e.statusSince}${by} (as of ${snap.asOf})` });
    return done(e.status, e.status, true);
  }
  pass('STATUS', `ACTIVE as of ${snap.asOf}`);

  // ---- 7. Expiry from the signed expiresAt.
  if (isExpired(credential.expiresAt, now)) {
    checks.push({ check: 'EXPIRY', outcome: 'FAIL', detail: `expired at ${credential.expiresAt}` });
    return done('EXPIRED', 'EXPIRED', true);
  }
  pass('EXPIRY', credential.expiresAt === null ? 'no expiry date' : `valid until ${credential.expiresAt}`);

  // ---- 9. Institution suspended at asOf.
  if (snap.institution.status === 'SUSPENDED') {
    checks.push({ check: 'SNAPSHOT_INSTITUTION', outcome: 'WARN', detail: `the institution was SUSPENDED as of ${snap.asOf}` });
    return done('VALID_WITH_WARNING', 'INSTITUTION_SUSPENDED', true);
  }

  // ---- 10.
  return done('VALID', 'OK', true);
}
