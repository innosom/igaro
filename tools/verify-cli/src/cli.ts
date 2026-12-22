// igaro-verify: independent, open-source verifier for iGARO credential files (T-034).
//
//   igaro-verify <credential.json | https://.../credential.json> [--keys keys.json | --keys-url URL] [--json] [--now ISO]
//
// Exit codes (stable, for scripts):
//   0 VALID               authentic, unaltered, signed by an ACTIVE or RETIRED published key, not expired
//   1 VERIFICATION_FAILED tampered, bad signature, unknown key, COMPROMISED key, or not a credential file
//   2 EXPIRED             authentic but past its signed expiry
//   3 input error         bad arguments, unreadable file, malformed keys document, network error
//   4 NOT_FOUND           a remote credential.json answered 404
//   5 ERASED              erasure record (ADR 0069): the institution's signature over dataHash is genuine and its key is
//                         ACTIVE or RETIRED, but the signed details were erased at the institution's request and cannot be
//                         checked (a COMPROMISED key or a bad signature is still 1)
//
// With a final status snapshot (ADR 0075 D10; all files local, nothing fetched except an explicit --keys-url):
//   igaro-verify credential.json --status-snapshot igaro-status-<slug>-<asOf>.json --platform-keys platform-keys.json
//                --expect-sha256 <hex> [--snapshot-sig <file>] [--allow-non-final] [--keys keys.json | --keys-url URL]
//   0 VALID / VALID_WITH_WARNING (institution suspended), 1 failed (incl. SNAPSHOT_INVALID, SNAPSHOT_NOT_FINAL, KEY_MISMATCH,
//   KEY_COMPROMISED), 2 EXPIRED, 3 wrong snapshot file or input error, 4 NOT FOUND in the snapshot,
//   6 REVOKED, 7 SUSPENDED, 8 SUPERSEDED (new, stable).
//   --expect-sha256 is required (T-133, ADR 0085 decision 7): only it ties the statuses to the institution's real final list.
//   A leaked platform key can sign a forged list, and --keys/--keys-url ties keys, not statuses. Without it the check is
//   refused with exit 3, with or without --keys, unless --trust-platform-key-only is passed; then every result is labelled
//   "status not tied to the institution: the platform key alone vouches for this list" and carries
//   "tiedToInstitution": false in --json ("tiedToInstitution": true whenever --expect-sha256 matched).
// Output never contains the salt, the signature, the verification/holder token or the credential URL.
import { parseArgs } from 'node:util';
import {
  KeysDocumentError,
  parseKeysDocument,
  verifyCredentialFile,
  type OfflineOutcome,
  type OfflineResult,
} from './offline-verify.js';
import {
  FileMissingError,
  InputError,
  MAX_DOCUMENT_BYTES,
  MAX_SNAPSHOT_BYTES,
  NotFoundError,
  describeSource,
  isUrlArg,
  loadLocalBytes,
  loadText,
  resolvePublishedKeysUrl,
  tryParseJson,
  type SourceDeps,
} from './sources.js';
import { SNAPSHOT_EXIT, verifyAgainstSnapshot, type SnapshotOutcome, type SnapshotResult } from './snapshot-verify.js';

/** Exit codes 0 to 5 (unchanged). The status snapshot adds 6 to 8: see SNAPSHOT_EXIT. */
export const EXIT = { VALID: 0, VERIFICATION_FAILED: 1, EXPIRED: 2, INPUT_ERROR: 3, NOT_FOUND: 4, ERASED: 5 } as const;
export { SNAPSHOT_EXIT };

const EXIT_FOR: Record<OfflineResult, number> = {
  VALID: EXIT.VALID,
  VERIFICATION_FAILED: EXIT.VERIFICATION_FAILED,
  EXPIRED: EXIT.EXPIRED,
  ERASED: EXIT.ERASED,
};

export const USAGE = `Usage: igaro-verify <credential.json | URL> [options]

Checks an iGARO credential file offline: recomputes SHA-256 over the RFC 8785 canonical payload,
verifies the Ed25519 signature against the institution's published key, and refuses COMPROMISED keys.
It never calls the iGARO verify API.

Options:
  --keys <file>      published keys document (keys.json) on disk; fully offline
  --keys-url <url>   fetch keys.json from this URL (https)
  --json             machine-readable output
  --now <ISO-8601>   evaluate expiry at this instant instead of the current time
  -h, --help         show this help

If the credential is given as a URL and no keys option is passed, keys are fetched from the
publicKeysUrl in the file, on the same origin. Pin --keys for verification independent of that server.

Status snapshot (after an institution has left iGARO, or iGARO has stopped; local files only):
  --status-snapshot <file>   final status snapshot igaro-status-<slug>-<YYYYMMDDTHHMMSSZ>.json
                             (up to 512 MiB); keys then come from the snapshot
  --snapshot-sig <file>      its signature file (default: the same name ending .sig.json)
  --platform-keys <file>     platform-keys.json with the platform signing keys (required)
  --expect-sha256 <hex>      the snapshot SHA-256 from the continuity README or export manifest (required:
                             only it ties the statuses to the institution's real final list)
  --trust-platform-key-only  run without --expect-sha256, trusting the platform key alone; every result is
                             labelled "status not tied to the institution" (JSON: "tiedToInstitution": false)
  --allow-non-final          accept a DRILL (practice) list; the result is labelled not final
  --keys / --keys-url        optional with a snapshot: compared with the snapshot's keys (ties keys, not
                             statuses; does not replace --expect-sha256)
The .ots file beside the snapshot (same name + .ots), if present, must commit to its SHA-256;
run \`ots verify <snapshot>.json.ots\` for the Bitcoin check.

Exit codes: 0 VALID, 1 VERIFICATION FAILED, 2 EXPIRED, 3 input error, 4 NOT FOUND, 5 ERASED,
with a status snapshot also 6 REVOKED, 7 SUSPENDED, 8 SUPERSEDED (VALID WITH WARNING is 0).
A status snapshot check without --expect-sha256 (and without --trust-platform-key-only) is refused with 3.
Without a snapshot, revocation and suspension are not part of the signed data and are not checked offline.
ERASED: the holder's details were erased at the institution's request; only the signature over
the data hash can be checked.
`;

export interface CliIo extends SourceDeps {
  stdout: (s: string) => void;
  stderr: (s: string) => void;
  now?: () => Date;
}

const LABEL: Record<OfflineResult, string> = {
  VALID: 'VALID',
  EXPIRED: 'EXPIRED',
  VERIFICATION_FAILED: 'VERIFICATION FAILED',
  ERASED: 'ERASED',
};

const MARK = { PASS: '[ok]  ', FAIL: '[FAIL]', NOT_CHECKED: '[--]  ' } as const;

export function formatHuman(outcome: OfflineOutcome, sources: { credential: string; keys: string; sameOriginKeys: boolean }): string {
  const lines: string[] = [];
  const showReason = outcome.reason !== 'OK' && outcome.result !== 'ERASED';
  lines.push(`Result: ${LABEL[outcome.result]}${showReason ? ` (${outcome.reason})` : ''}`);
  lines.push('');
  const c = outcome.credential;
  if (c) {
    lines.push(`  Holder:            ${c.holderName ?? "erased at the institution's request"}`);
    lines.push(`  Credential number: ${c.credentialNumber}`);
    lines.push(`  Type:              ${c.credentialType}`);
    lines.push(`  Institution id:    ${c.institutionId}`);
    lines.push(`  Issued:            ${c.issuedAt}`);
    lines.push(`  Expires:           ${c.expiresAt ?? 'never'}`);
    if (c.erasedAt !== undefined) lines.push(`  Erased:            ${c.erasedAt}`);
    lines.push(`  Signed with key:   ${c.kid}${outcome.key ? ` (${outcome.key.status})` : ''}`);
    lines.push(`  Data hash:         ${c.dataHash}`);
    lines.push('');
  }
  lines.push('Checks:');
  for (const ch of outcome.checks) lines.push(`  ${MARK[ch.outcome]} ${ch.detail}`);
  lines.push('');
  lines.push(`Credential: ${sources.credential}`);
  lines.push(`Keys:       ${sources.keys}`);
  if (sources.sameOriginKeys) {
    lines.push('Note: keys were fetched from the same server as the credential. Pin --keys for fully independent verification.');
  }
  if (outcome.result === 'VALID' || outcome.result === 'EXPIRED') {
    lines.push('Note: revocation and suspension cannot be checked offline; the verification page shows the current status.');
  }
  if (outcome.erased) {
    lines.push("Note: the holder's details were erased at the institution's request, so the signed details cannot be checked.");
    lines.push('      The signature only shows that the institution signed this data hash. The details above come from the');
    lines.push('      erasure record and are not covered by the signature.');
  }
  return lines.join('\n') + '\n';
}

const SNAPSHOT_LABEL: Record<SnapshotResult, string> = {
  VALID: 'VALID',
  VALID_WITH_WARNING: 'VALID WITH WARNING',
  VERIFICATION_FAILED: 'VERIFICATION FAILED',
  EXPIRED: 'EXPIRED',
  WRONG_SNAPSHOT: 'WRONG SNAPSHOT FILE',
  NOT_FOUND: 'NOT FOUND',
  REVOKED: 'REVOKED',
  SUSPENDED: 'SUSPENDED',
  SUPERSEDED: 'SUPERSEDED',
};

const SNAPSHOT_MARK = { ...MARK, WARN: '[warn]' } as const;

export interface SnapshotSources {
  credential: string;
  snapshot: string;
  signature: string;
  ots: string | null;
  platformKeys: string;
  keys: string | null;
}

/** The label on every result of a check that nothing but the platform key vouches for (ADR 0085 decision 7). */
export const NOT_TIED_LABEL = 'status not tied to the institution: the platform key alone vouches for this list';

/** The fixed exit-3 message for a status snapshot check without --expect-sha256 (ADR 0085 decision 7). */
export const EXPECT_SHA256_REQUIRED =
  'a status snapshot check needs --expect-sha256 <hex>: pass --expect-sha256 with the snapshot SHA-256 from the continuity ' +
  'README (continuity/<slug>/README.md) or the export manifest. --keys/--keys-url tie keys, not statuses. To trust the ' +
  'platform key alone, pass --trust-platform-key-only';

/** Human output for a status-snapshot check. Prints asOf, final, reason and the snapshot SHA-256; never the signature. */
export function formatSnapshotHuman(o: SnapshotOutcome, sources: SnapshotSources): string {
  const lines: string[] = [];
  const s = o.snapshot;
  const plainReason = o.reason === 'OK' || o.reason === o.result || o.reason === 'NOT_IN_SNAPSHOT';
  let head = `Result: ${SNAPSHOT_LABEL[o.result]}`;
  if (o.result === 'SUPERSEDED' && s.entry?.supersededBy) head += ` (replaced by ${s.entry.supersededBy})`;
  else if (!plainReason) head += ` (${o.reason})`;
  lines.push(head);
  if (!o.tiedToInstitution) lines.push(`Warning: ${NOT_TIED_LABEL}.`);
  if (s.practiceList) lines.push(`Practice list, not final: status as of ${s.asOf} only.`);
  if (o.result === 'VALID_WITH_WARNING') lines.push(`Warning: the institution was SUSPENDED as of ${s.asOf}.`);
  lines.push('');
  const c = o.credential;
  if (c) {
    lines.push(`  Holder:            ${c.holderName ?? "erased at the institution's request"}`);
    lines.push(`  Credential number: ${c.credentialNumber}`);
    lines.push(`  Type:              ${c.credentialType}`);
    lines.push(`  Institution id:    ${c.institutionId}`);
    lines.push(`  Issued:            ${c.issuedAt}`);
    lines.push(`  Expires:           ${c.expiresAt ?? 'never'}`);
    if (c.erasedAt !== undefined) lines.push(`  Erased:            ${c.erasedAt}`);
    lines.push(`  Signed with key:   ${c.kid}${o.key ? ` (${o.key.status} in the snapshot)` : ''}`);
    lines.push(`  Data hash:         ${c.dataHash}`);
    if (s.entry) {
      lines.push(`  Status:            ${s.entry.status} since ${s.entry.statusSince}`);
      if (s.entry.supersededBy) lines.push(`  Replaced by:       ${s.entry.supersededBy}`);
    }
    lines.push('');
  }
  lines.push('Checks:');
  for (const ch of o.checks) lines.push(`  ${SNAPSHOT_MARK[ch.outcome]} ${ch.detail}`);
  lines.push('');
  lines.push('Status snapshot:');
  lines.push(`  File:              ${sources.snapshot}`);
  lines.push(`  SHA-256:           ${s.sha256}`);
  lines.push('                     compare with the README in continuity/<slug>/ or the export manifest');
  lines.push(`  Tied to institution: ${o.tiedToInstitution ? 'yes (equals --expect-sha256)' : 'no (no matching --expect-sha256)'}`);
  if (s.asOf !== undefined) {
    lines.push(`  As of:             ${s.asOf}`);
    lines.push(`  Final:             ${s.final ? 'yes' : 'no (practice list)'}`);
    lines.push(`  Reason:            ${s.reason}`);
    if (s.institution) lines.push(`  Institution:       ${s.institution.name} (${s.institution.slug}), ${s.institution.status}`);
    lines.push(`  Signed by:         platform key ${s.signerKid} (${s.signerStatus})`);
    lines.push(`  Timestamp:         ${s.ots === 'COMMITS'
      ? `${sources.ots} commits to this SHA-256; run \`ots verify ${sources.ots}\` for the Bitcoin check`
      : 'no .ots proof beside the snapshot; the timestamp was not checked'}`);
  }
  lines.push('');
  lines.push(`Credential:    ${sources.credential}`);
  lines.push(`Keys:          from the status snapshot${sources.keys ? `, compared with ${sources.keys}` : ''}`);
  lines.push(`Platform keys: ${sources.platformKeys}`);
  if (o.result === 'NOT_FOUND') lines.push('Note: the snapshot lists every issued credential of the institution; this one is not among them.');
  if (o.erased) {
    lines.push("Note: the holder's details were erased at the institution's request, so the signed details cannot be checked.");
  }
  return lines.join('\n') + '\n';
}

/** `x.json` -> `x.sig.json` (D7). */
export function defaultSignaturePath(snapshotPath: string): string | null {
  return /\.json$/i.test(snapshotPath) ? snapshotPath.replace(/\.json$/i, '.sig.json') : null;
}

interface SnapshotArgs {
  credentialSrc: string;
  snapshot: string;
  snapshotSig?: string;
  platformKeys?: string;
  keys?: string;
  keysUrl?: string;
  expectSha256?: string;
  trustPlatformKeyOnly: boolean;
  allowNonFinal: boolean;
  json: boolean;
  now: Date;
}

async function runSnapshot(a: SnapshotArgs, io: CliIo, usageError: (m: string) => number): Promise<number> {
  if (isUrlArg(a.credentialSrc)) return usageError('with --status-snapshot the credential must be a local file');
  if (a.platformKeys === undefined) return usageError('--status-snapshot needs --platform-keys <platform-keys.json>');
  if (isUrlArg(a.snapshot)) return usageError('--status-snapshot must be a local file');
  if (isUrlArg(a.platformKeys)) return usageError('--platform-keys must be a local file');
  if (a.snapshotSig !== undefined && isUrlArg(a.snapshotSig)) return usageError('--snapshot-sig must be a local file');
  let expect: string | undefined;
  if (a.expectSha256 !== undefined) {
    if (!/^[0-9a-fA-F]{64}$/.test(a.expectSha256)) return usageError('--expect-sha256 must be 64 hex characters');
    expect = a.expectSha256.toLowerCase();
  }
  const sigPath = a.snapshotSig ?? defaultSignaturePath(a.snapshot);
  if (sigPath === null) return usageError('the snapshot file name does not end in .json; pass --snapshot-sig <file>');
  const otsPath = `${a.snapshot}.ots`;

  const fail = (msg: string): number => {
    if (a.json) io.stdout(JSON.stringify({ result: 'INPUT_ERROR', error: msg, exitCode: EXIT.INPUT_ERROR }) + '\n');
    io.stderr(`igaro-verify: ${msg}\n`);
    return EXIT.INPUT_ERROR;
  };
  // ADR 0085 decision 7: without --expect-sha256 only the platform key vouches for the statuses (and, without --keys, the
  // keys). Refuse before reading any file, whether or not --keys/--keys-url is given, unless the user opts in explicitly.
  if (expect === undefined && !a.trustPlatformKeyOnly) return fail(EXPECT_SHA256_REQUIRED);
  try {
    const credentialText = (await loadLocalBytes(a.credentialSrc, 'credential', MAX_DOCUMENT_BYTES, io)).toString('utf8');
    const credentialDoc = tryParseJson(credentialText);
    const snapshotBytes = await loadLocalBytes(a.snapshot, 'status snapshot', MAX_SNAPSHOT_BYTES, io);
    const signatureBytes = await loadLocalBytes(sigPath, 'snapshot signature', MAX_DOCUMENT_BYTES, io);
    let otsBytes: Buffer | undefined;
    try {
      otsBytes = await loadLocalBytes(otsPath, 'timestamp proof', MAX_DOCUMENT_BYTES, io);
    } catch (e) {
      if (!(e instanceof FileMissingError)) throw e;
    }
    const platformDoc = tryParseJson((await loadLocalBytes(a.platformKeys, 'platform keys', MAX_DOCUMENT_BYTES, io)).toString('utf8'));
    if (platformDoc === undefined) throw new InputError('platform keys: not valid JSON');
    let platformKeys;
    try {
      platformKeys = parseKeysDocument(platformDoc);
    } catch (e) {
      if (e instanceof KeysDocumentError) throw new InputError(`platform keys: ${e.message}`);
      throw e;
    }
    let currentKeys;
    const keysSrc = a.keys ?? a.keysUrl;
    if (keysSrc !== undefined) {
      const keysDoc = tryParseJson(await loadText(keysSrc, 'keys', false, io));
      if (keysDoc === undefined) throw new InputError('keys: not valid JSON');
      currentKeys = parseKeysDocument(keysDoc);
    }

    const outcome = verifyAgainstSnapshot({
      credentialFile: credentialDoc,
      snapshotBytes,
      signatureBytes,
      platformKeys,
      ...(currentKeys ? { currentKeys } : {}),
      ...(otsBytes ? { otsBytes } : {}),
      ...(expect ? { expectSha256: expect } : {}),
      allowNonFinal: a.allowNonFinal,
      now: a.now,
    });
    const sources: SnapshotSources = {
      credential: describeSource(a.credentialSrc, true),
      snapshot: a.snapshot,
      signature: sigPath,
      ots: otsBytes ? otsPath : null,
      platformKeys: a.platformKeys,
      keys: keysSrc === undefined ? null : describeSource(keysSrc, false),
    };
    if (a.json) io.stdout(JSON.stringify({ ...outcome, sources }, null, 2) + '\n');
    else io.stdout(formatSnapshotHuman(outcome, sources));
    return outcome.exitCode;
  } catch (e) {
    if (e instanceof InputError) return fail(e.message);
    if (e instanceof KeysDocumentError) return fail(`keys: ${e.message}`);
    return fail('unexpected error while verifying');
  }
}

/** Run the CLI. Returns the exit code; never throws. */
export async function main(argv: readonly string[], io: CliIo): Promise<number> {
  let parsed;
  try {
    parsed = parseArgs({
      args: [...argv],
      allowPositionals: true,
      strict: true,
      options: {
        keys: { type: 'string' },
        'keys-url': { type: 'string' },
        json: { type: 'boolean', default: false },
        now: { type: 'string' },
        'status-snapshot': { type: 'string' },
        'snapshot-sig': { type: 'string' },
        'platform-keys': { type: 'string' },
        'expect-sha256': { type: 'string' },
        'allow-non-final': { type: 'boolean', default: false },
        'trust-platform-key-only': { type: 'boolean', default: false },
        help: { type: 'boolean', short: 'h', default: false },
      },
    });
  } catch (e) {
    io.stderr(`igaro-verify: ${e instanceof Error ? e.message : 'invalid arguments'}\n\n${USAGE}`);
    return EXIT.INPUT_ERROR;
  }
  const { values, positionals } = parsed;
  if (values.help) {
    io.stdout(USAGE);
    return EXIT.VALID;
  }
  const usageError = (msg: string): number => {
    io.stderr(`igaro-verify: ${msg}\n\n${USAGE}`);
    return EXIT.INPUT_ERROR;
  };
  if (positionals.length !== 1) return usageError('expected exactly one credential file or URL');
  const credentialSrc = positionals[0] as string;
  if (values.keys !== undefined && values['keys-url'] !== undefined) return usageError('use either --keys or --keys-url, not both');
  if (values['keys-url'] !== undefined && !isUrlArg(values['keys-url'])) return usageError('--keys-url must be an http(s) URL');

  let now: Date;
  if (values.now !== undefined) {
    if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/.test(values.now) || Number.isNaN(Date.parse(values.now))) {
      return usageError('--now must be ISO-8601 UTC, e.g. 2027-01-01T00:00:00Z');
    }
    now = new Date(values.now);
  } else {
    now = io.now ? io.now() : new Date();
  }

  if (values['status-snapshot'] !== undefined) {
    return runSnapshot(
      {
        credentialSrc,
        snapshot: values['status-snapshot'],
        ...(values['snapshot-sig'] !== undefined ? { snapshotSig: values['snapshot-sig'] } : {}),
        ...(values['platform-keys'] !== undefined ? { platformKeys: values['platform-keys'] } : {}),
        ...(values.keys !== undefined ? { keys: values.keys } : {}),
        ...(values['keys-url'] !== undefined ? { keysUrl: values['keys-url'] } : {}),
        ...(values['expect-sha256'] !== undefined ? { expectSha256: values['expect-sha256'] } : {}),
        trustPlatformKeyOnly: values['trust-platform-key-only'] === true,
        allowNonFinal: values['allow-non-final'] === true,
        json: values.json === true,
        now,
      },
      io,
      usageError,
    );
  }
  for (const o of ['snapshot-sig', 'platform-keys', 'expect-sha256'] as const) {
    if (values[o] !== undefined) return usageError(`--${o} needs --status-snapshot`);
  }
  if (values['allow-non-final']) return usageError('--allow-non-final needs --status-snapshot');
  if (values['trust-platform-key-only']) return usageError('--trust-platform-key-only needs --status-snapshot');

  const fail = (code: number, msg: string): number => {
    if (values.json) io.stdout(JSON.stringify({ result: code === EXIT.NOT_FOUND ? 'NOT_FOUND' : 'INPUT_ERROR', error: msg, exitCode: code }) + '\n');
    io.stderr(`igaro-verify: ${msg}\n`);
    return code;
  };

  try {
    const credentialText = await loadText(credentialSrc, 'credential', true, io);
    const credentialDoc = tryParseJson(credentialText);

    let keysSrc: string;
    let sameOriginKeys = false;
    if (values.keys !== undefined) keysSrc = values.keys;
    else if (values['keys-url'] !== undefined) keysSrc = values['keys-url'];
    else if (isUrlArg(credentialSrc)) {
      const advertised = typeof credentialDoc === 'object' && credentialDoc !== null
        ? (credentialDoc as Record<string, unknown>).publicKeysUrl
        : undefined;
      keysSrc = resolvePublishedKeysUrl(credentialSrc, advertised);
      sameOriginKeys = true;
    } else {
      return usageError('a local credential file needs --keys <keys.json> or --keys-url <url>');
    }

    const keysDoc = tryParseJson(await loadText(keysSrc, 'keys', false, io));
    if (keysDoc === undefined) throw new InputError('keys: not valid JSON');
    const keys = parseKeysDocument(keysDoc);

    const outcome = verifyCredentialFile(credentialDoc, keys, now);
    const exitCode = EXIT_FOR[outcome.result];
    const sources = { credential: describeSource(credentialSrc, true), keys: describeSource(keysSrc, false), sameOriginKeys };
    if (values.json) io.stdout(JSON.stringify({ ...outcome, sources, exitCode }, null, 2) + '\n');
    else io.stdout(formatHuman(outcome, sources));
    return exitCode;
  } catch (e) {
    if (e instanceof NotFoundError) return fail(EXIT.NOT_FOUND, 'NOT FOUND: no credential exists at that address');
    if (e instanceof InputError) return fail(EXIT.INPUT_ERROR, e.message);
    if (e instanceof KeysDocumentError) return fail(EXIT.INPUT_ERROR, `keys: ${e.message}`);
    // Unexpected: keep it generic so nothing from the inputs can leak.
    return fail(EXIT.INPUT_ERROR, 'unexpected error while verifying');
  }
}
