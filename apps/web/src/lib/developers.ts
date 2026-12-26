// Content of the public /developers page (T-116). Plain data so the page stays small and a test can compare every
// documented field, status, error code, rate limit and exit code with the real code (developers.test.tsx).
// The page documents what already exists. It adds no endpoint and needs no API key.

export const REPO_URL = 'https://github.com/innosom/igaro';
export const VERIFY_CLI_HREF = `${REPO_URL}/tree/main/tools/verify-cli`;

export const SIGNATURE_PREFIX = 'igaro.credential.sig.v1:';
export const SCHEMA_VERSION = 'igaro.credential.v1';
export const ERASED_SCHEMA_VERSION = 'igaro.credential.erased.v1';

export interface Row {
  name: string;
  text: string;
}

/** Top-level members of the GET /api/v1/verify/:token body (apps/api/src/verify.ts, `present`). */
export const VERIFY_FIELDS: Row[] = [
  { name: 'result', text: 'One of the eight results below. Always present.' },
  { name: 'warning', text: 'Only with VALID_WITH_WARNING: the fixed code INSTITUTION_SUSPENDED.' },
  { name: 'institution', text: 'name, slug, cardTitle, primaryColor, secondaryColor and the theme members accentColor, textColor, backgroundColor, headingFont, bodyFont. Null when nothing can be shown.' },
  { name: 'holder', text: 'fullName always; idNumber, attributes and photoUrl only if the institution makes them public. Null for NOT_FOUND, VERIFICATION_FAILED and erased credentials.' },
  { name: 'institutionLeft', text: 'Null normally. Once the institution has left iGARO: notice (INSTITUTION_NO_LONGER_ON_IGARO), reason and statusFrozenAt; the status shown is then the frozen final status.' },
  { name: 'type', text: 'code, name and kind of the credential type.' },
  { name: 'status', text: 'The stored status, or EXPIRED once the signed expiry has passed.' },
  { name: 'issuedAt', text: 'Signed issue time, ISO 8601 UTC.' },
  { name: 'expiresAt', text: 'Signed expiry, ISO 8601 UTC, or null.' },
  { name: 'supersededBy', text: 'With SUPERSEDED: the verification token of the replacement credential. Otherwise null.' },
  { name: 'erasedAt', text: 'ISO time when the holder’s data was erased at the institution’s request, otherwise null.' },
  { name: 'proof', text: 'signedBy, kid, anchorStatus (NOT_ANCHORED today) and payloadErased. More proof types may be added later: ignore members you do not know.' },
  { name: 'attributeLabels', text: 'Display labels for the attribute keys, from the credential type. An empty object unless the institution makes attributes public.' },
];

export interface ResultRow {
  code: string;
  label: string;
  text: string;
}

/** Every `result` value, in the order the API checks them (CLAUDE.md invariant 7). */
export const RESULTS_DOC: ResultRow[] = [
  { code: 'NOT_FOUND', label: 'NOT FOUND', text: 'Unknown, malformed or draft token. Still HTTP 200, with every other member null.' },
  { code: 'VERIFICATION_FAILED', label: 'VERIFICATION FAILED', text: 'The stored data does not match its hash or signature, or the signing key is marked COMPROMISED. Treat the credential as not genuine. Every other member is null.' },
  { code: 'REVOKED', label: 'REVOKED', text: 'Final. The institution withdrew the credential and it can never be restored.' },
  { code: 'SUSPENDED', label: 'SUSPENDED', text: 'Paused by the institution. It can be reinstated.' },
  { code: 'SUPERSEDED', label: 'SUPERSEDED', text: 'Replaced by a corrected credential. Follow supersededBy.' },
  { code: 'EXPIRED', label: 'EXPIRED', text: 'Genuine, but past its signed expiry date.' },
  { code: 'VALID_WITH_WARNING', label: 'VALID WITH WARNING', text: 'Genuine and current, but the institution’s account is suspended. warning is INSTITUTION_SUSPENDED.' },
  { code: 'VERIFIED', label: 'VERIFIED', text: 'Genuine, unaltered, current, signed by a key the institution publishes.' },
];

/** Members of the signed igaro.credential.v1 payload (packages/core/src/credential.ts). */
export const PAYLOAD_FIELDS: string[] = [
  'schemaVersion',
  'credentialId',
  'credentialNumber',
  'institutionId',
  'issuerKeyId',
  'credentialType',
  'holder',
  'attributes',
  'issuedAt',
  'expiresAt',
  'salt',
];
export const PAYLOAD_HOLDER_FIELDS: string[] = ['fullName', 'externalId', 'photoSha256'];

/** Members of the credential.json body (apps/api/src/public-lookups.ts, `holderCredentialJson`, ADR 0091). */
export const CREDENTIAL_JSON_FIELDS: Row[] = [
  { name: 'payload', text: 'The signed igaro.credential.v1 object, exactly as signed. It is not limited by the institution’s public-field settings: share the file only with people who may see it.' },
  { name: 'dataHash', text: 'Lowercase hex SHA-256 of the canonical payload.' },
  { name: 'signature', text: 'Ed25519 signature, base64url.' },
  { name: 'kid', text: 'Id of the key that signed. Look it up in keys.json.' },
  { name: 'publicKeysUrl', text: 'Path of the institution’s keys.json.' },
  { name: 'erased', text: 'true when the holder’s data was erased. Then payload is an unsigned igaro.credential.erased.v1 record and only the signature over dataHash can be checked.' },
];

/** Members of one entry in keys.json (apps/api/src/public-lookups.ts). */
export const KEY_FIELDS: Row[] = [
  { name: 'kid', text: 'Key id.' },
  { name: 'alg', text: 'Always Ed25519.' },
  { name: 'publicKey', text: 'Raw 32-byte public key, base64url.' },
  { name: 'status', text: 'ACTIVE (signs new credentials), RETIRED (still verifies what it signed) or COMPROMISED (anything it signed fails).' },
  { name: 'createdAt', text: 'ISO 8601 UTC.' },
  { name: 'retiredAt', text: 'ISO 8601 UTC, or null.' },
];
export const KEY_STATUSES = ['ACTIVE', 'RETIRED', 'COMPROMISED'];

export interface ErrorRow {
  status: number;
  code: string;
  text: string;
}

/** Error envelope: {"error":{"code","message"}}. Messages are fixed text and may change; match on `code`. */
export const ERRORS_DOC: ErrorRow[] = [
  { status: 400, code: 'BAD_REQUEST', text: 'The request could not be read.' },
  { status: 404, code: 'NOT_FOUND', text: 'keys.json for an unknown or malformed slug, and any address that does not exist. (/verify/:token itself answers 200 with result NOT_FOUND.)' },
  { status: 429, code: 'RATE_LIMITED', text: 'Too many requests. Wait the number of seconds in the Retry-After header.' },
  { status: 500, code: 'INTERNAL', text: 'Unexpected error. Try again later.' },
];

/** Public-read limits per visitor address (fixed windows). Defaults mirror apps/api/src/config.ts DEFAULT_VERIFY_LIMIT. */
export const RATE_LIMITS_DOC = {
  ipMax: 60,
  tokenMax: 120,
  windowSeconds: 60,
  envNames: ['RATE_LIMIT_VERIFY_IP_MAX', 'RATE_LIMIT_VERIFY_TOKEN_MAX', 'RATE_LIMIT_VERIFY_WINDOW_SECONDS'],
  /** Counter families (apps/api/src/verify.ts, public-lookups.ts). */
  families: ['verify-ip', 'verify-token', 'keys-ip'],
} as const;

export interface ExitRow {
  code: number;
  name: string;
  text: string;
}

/** verify-cli exit codes (tools/verify-cli/src/cli.ts: EXIT 0-5, SNAPSHOT_EXIT 6-8). */
export const EXIT_CODES_DOC: ExitRow[] = [
  { code: 0, name: 'VALID', text: 'Authentic and unaltered. With a keys file: signed by an ACTIVE or RETIRED published key and not expired. With a status snapshot: also valid in the final list, possibly with a warning that the institution was suspended.' },
  { code: 1, name: 'VERIFICATION_FAILED', text: 'Tampered, bad signature, unknown or COMPROMISED key, or not a credential file. With a status snapshot also: a fake, altered, wrong-fingerprint or practice list, a key mismatch or a key marked compromised.' },
  { code: 2, name: 'EXPIRED', text: 'Authentic but past its signed expiry.' },
  { code: 3, name: 'INPUT_ERROR', text: 'Bad arguments, unreadable file, malformed keys document or network error. With a status snapshot also: the list belongs to another institution, or --expect-sha256 is missing (unless --trust-platform-key-only is passed).' },
  { code: 4, name: 'NOT_FOUND', text: 'The address you gave answered 404, or (with a status snapshot) the credential is not in the list.' },
  { code: 5, name: 'ERASED', text: 'The holder’s details were erased at the institution’s request. The signature over the data hash is genuine, but the details cannot be checked. Only without a status snapshot.' },
  { code: 6, name: 'REVOKED', text: 'Only with --status-snapshot: the final list shows the credential as revoked. Do not accept it.' },
  { code: 7, name: 'SUSPENDED', text: 'Only with --status-snapshot: the final list shows the credential as suspended. Do not accept it.' },
  { code: 8, name: 'SUPERSEDED', text: 'Only with --status-snapshot: the credential was replaced by a corrected one. Do not accept it.' },
];

/** Final status list (T-120 to T-123, ADR 0075, ADR 0080). */
export const SNAPSHOT_SCHEMA_VERSION = 'igaro.status-snapshot.v1';
export const PLATFORM_KEYS_PATH = '/.well-known/igaro-platform-keys.json';
export const SNAPSHOT_CLI_COMMAND = `node tools/verify-cli/dist/bin.js credential.json \\
  --status-snapshot igaro-status-SLUG-TIME.json \\
  --platform-keys platform-keys.json \\
  --expect-sha256 SHA256_FROM_THE_README`;
/** CLI options added with the status snapshot (tools/verify-cli/src/cli.ts). */
export const SNAPSHOT_OPTIONS: Row[] = [
  { name: '--status-snapshot FILE', text: 'The final status list, igaro-status-<slug>-<time>.json. Its signature file (same name ending .sig.json) must sit beside it; a .json.ots timestamp proof beside it is read if present. The credential must be a local file.' },
  { name: '--platform-keys FILE', text: 'platform-keys.json: the platform’s public signing keys. Required with --status-snapshot.' },
  { name: '--expect-sha256 HEX', text: 'Required. The list’s SHA-256, 64 hex characters, from the continuity README or the export manifest. Any other list is refused. Only this ties the statuses to the institution’s real final list; without it the check stops with exit 3, even with --keys.' },
  { name: '--trust-platform-key-only', text: 'Run without --expect-sha256 and trust the platform key alone. Not recommended: a leaked platform key could then forge a list. Every result is labelled “status not tied to the institution” (in --json: "tiedToInstitution": false).' },
  { name: '--snapshot-sig FILE', text: 'The list’s signature file, if it is not beside the list with the same name ending .sig.json.' },
  { name: '--allow-non-final', text: 'Accept a practice (not final) list. The result is labelled not final.' },
];

export const CLI_INSTALL = `git clone ${REPO_URL}.git
cd igaro
pnpm install
pnpm --filter @igaro/verify-cli build`;
export const CLI_COMMAND = 'node tools/verify-cli/dist/bin.js credential.json --keys keys.json';
