// Final status snapshot, igaro.status-snapshot.v1 (ADR 0075 D4 to D7).
//
// A public, signed list of every non-DRAFT credential of one institution with its stored status at `asOf`, so a verifier can
// still judge status after iGARO has stopped operating. The snapshot file is exactly the UTF-8 bytes of JCS(body): no BOM, no
// trailing newline. It is signed with the platform audit-head key over "igaro.status-snapshot.sig.v1:" + SHA-256(file bytes).
//
// Personal data minimisation (D5): the builder and validator are an allow-list. Unknown members are refused at every level and
// every value is format-checked, so a holder name, photo hash, salt, token or reason can never be carried into the file.
//
// The byte form is frozen by golden tests (status-snapshot.test.ts). Any change to members, formats, ordering or canonical
// bytes needs igaro.status-snapshot.v2 and a new golden set. Nothing here changes igaro.credential.v1.
import { createHash, sign as edSign, verify as edVerify, type KeyObject } from 'node:crypto';
import { canonicalize } from './canonicalize.js';
import { publicKeyFromRaw } from './keys.js';

export const STATUS_SNAPSHOT_SCHEMA_VERSION = 'igaro.status-snapshot.v1';
export const STATUS_SNAPSHOT_SIGNATURE_SCHEMA_VERSION = 'igaro.status-snapshot.sig.v1';
/** Domain separation for snapshot signatures (D6). Not a prefix of, nor prefixed by, the credential or audit-head prefixes. */
export const STATUS_SNAPSHOT_SIGNATURE_DOMAIN = 'igaro.status-snapshot.sig.v1:';

export type SnapshotReason = 'INSTITUTION_EXIT' | 'PLATFORM_SHUTDOWN' | 'DRILL';
export type SnapshotInstitutionStatus = 'ACTIVE' | 'SUSPENDED';
export type SnapshotKeyStatus = 'ACTIVE' | 'RETIRED' | 'COMPROMISED';
export type SnapshotCredentialStatus = 'ACTIVE' | 'SUSPENDED' | 'REVOKED' | 'SUPERSEDED';

export const SNAPSHOT_REASONS: readonly SnapshotReason[] = ['INSTITUTION_EXIT', 'PLATFORM_SHUTDOWN', 'DRILL'];

export interface SnapshotKeyV1 {
  kid: string;
  alg: 'Ed25519';
  /** Raw 32-byte Ed25519 public key, base64url without padding (43 chars). */
  publicKey: string;
  status: SnapshotKeyStatus;
  createdAt: string;
  retiredAt: string | null;
}

export interface SnapshotCredentialV1 {
  credentialNumber: string;
  dataHash: string;
  issuerKeyId: string;
  status: SnapshotCredentialStatus;
  statusSince: string;
  expiresAt: string | null;
  supersededBy: string | null;
  erased: boolean;
}

export interface StatusSnapshotV1 {
  schemaVersion: typeof STATUS_SNAPSHOT_SCHEMA_VERSION;
  snapshotId: string;
  reason: SnapshotReason;
  final: boolean;
  asOf: string;
  institution: { id: string; slug: string; name: string; status: SnapshotInstitutionStatus };
  auditChainHead: { seq: number; entryHash: string } | null;
  keys: SnapshotKeyV1[];
  credentialCount: number;
  credentials: SnapshotCredentialV1[];
}

/** Signature file (D6), stored as its own JCS bytes. */
export interface StatusSnapshotSignatureV1 {
  alg: 'Ed25519';
  schemaVersion: typeof STATUS_SNAPSHOT_SIGNATURE_SCHEMA_VERSION;
  /** Ed25519 signature, base64url without padding (86 chars). */
  signature: string;
  signerKid: string;
  snapshotSha256: string;
}

const TOP_MEMBERS = [
  'schemaVersion', 'snapshotId', 'reason', 'final', 'asOf', 'institution', 'auditChainHead', 'keys', 'credentialCount',
  'credentials',
] as const;
const INSTITUTION_MEMBERS = ['id', 'slug', 'name', 'status'] as const;
const HEAD_MEMBERS = ['seq', 'entryHash'] as const;
const KEY_MEMBERS = ['kid', 'alg', 'publicKey', 'status', 'createdAt', 'retiredAt'] as const;
const CREDENTIAL_MEMBERS = [
  'credentialNumber', 'dataHash', 'issuerKeyId', 'status', 'statusSince', 'expiresAt', 'supersededBy', 'erased',
] as const;
const SIGNATURE_MEMBERS = ['alg', 'schemaVersion', 'signature', 'signerKid', 'snapshotSha256'] as const;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const SHA256_HEX = /^[0-9a-f]{64}$/;
const ISO_UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/;
const ISO_UTC_FRACTION = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/;
const B64URL_32 = /^[A-Za-z0-9_-]{43}$/;
const B64URL_SIG = /^[A-Za-z0-9_-]{86}$/;
/** Same rule as the API's institution slug. */
const SLUG = /^[a-z0-9](?:[a-z0-9-]{1,38}[a-z0-9])$/;
/** System-generated identifiers: kids (`kid_<hex>`, legacy `eau-2026-01`) and credential numbers (`YYYY-NNNNNN`). */
const KID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const CREDENTIAL_NUMBER = /^[A-Za-z0-9][A-Za-z0-9-]{0,63}$/;
/** Platform audit-head key id: the worker's AUDIT_HEAD_KEY_ID rule. */
const SIGNER_KID = /^[A-Za-z0-9_-]{1,64}$/;
const INSTITUTION_NAME_MAX = 200;
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f]/;
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

const INSTITUTION_STATUSES: readonly string[] = ['ACTIVE', 'SUSPENDED'];
const KEY_STATUSES: readonly string[] = ['ACTIVE', 'RETIRED', 'COMPROMISED'];
const CREDENTIAL_STATUSES: readonly string[] = ['ACTIVE', 'SUSPENDED', 'REVOKED', 'SUPERSEDED'];

function fail(m: string): never {
  // Error messages name the offending member (and index) only, never its value.
  throw new Error('invalid status snapshot: ' + m);
}

const has = (o: object, k: string): boolean => Object.prototype.hasOwnProperty.call(o, k);

function plainObject(v: unknown, what: string): Record<string, unknown> {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return fail(what + ' is not an object');
  const proto = Object.getPrototypeOf(v) as unknown;
  if (proto !== Object.prototype && proto !== null) return fail(what + ' is not a plain object');
  return v as Record<string, unknown>;
}

/** Exactly these members, no others (allow-list). */
function exactMembers(o: Record<string, unknown>, members: readonly string[], what: string): void {
  for (const k of Object.keys(o)) if (!members.includes(k)) fail(`unknown member in ${what}: ${JSON.stringify(k).slice(0, 80)}`);
  for (const k of members) if (!has(o, k)) fail(`missing member ${what}.${k}`);
}

/** `YYYY-MM-DDTHH:MM:SSZ` that round-trips (refuses Feb 30, T24:00), the rule of igaro.credential.v1. */
function isIsoSeconds(v: unknown): v is string {
  if (typeof v !== 'string' || !ISO_UTC.test(v)) return false;
  const t = Date.parse(v);
  return !Number.isNaN(t) && new Date(t).toISOString().slice(0, 19) + 'Z' === v;
}

/** Canonical base64url of exactly 32 bytes (the unused low bits of the last character must be zero). */
function isRawPublicKey(v: unknown): v is string {
  return typeof v === 'string' && B64URL_32.test(v) && Buffer.from(v, 'base64url').toString('base64url') === v;
}

function isSafeNonNegativeInteger(v: unknown): v is number {
  return typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
}

/** Throws unless `s` is exactly an igaro.status-snapshot.v1 body (D4), sorted, consistent, with no extra members. */
export function assertStatusSnapshot(s: unknown): asserts s is StatusSnapshotV1 {
  const o = plainObject(s, 'snapshot');
  exactMembers(o, TOP_MEMBERS, 'snapshot');
  if (o.schemaVersion !== STATUS_SNAPSHOT_SCHEMA_VERSION) fail('schemaVersion');
  if (typeof o.snapshotId !== 'string' || !UUID.test(o.snapshotId)) fail('snapshotId');
  if (typeof o.reason !== 'string' || !(SNAPSHOT_REASONS as readonly string[]).includes(o.reason)) fail('reason');
  if (typeof o.final !== 'boolean') fail('final');
  if (o.final !== (o.reason !== 'DRILL')) fail('final does not match reason');
  if (!isIsoSeconds(o.asOf)) fail('asOf');

  const inst = plainObject(o.institution, 'institution');
  exactMembers(inst, INSTITUTION_MEMBERS, 'institution');
  if (typeof inst.id !== 'string' || !UUID.test(inst.id)) fail('institution.id');
  if (typeof inst.slug !== 'string' || !SLUG.test(inst.slug)) fail('institution.slug');
  const n = inst.name;
  if (typeof n !== 'string' || n.length === 0 || n.length > INSTITUTION_NAME_MAX || n.trim() !== n || CONTROL.test(n)
    || LONE_SURROGATE.test(n)) fail('institution.name');
  if (typeof inst.status !== 'string' || !INSTITUTION_STATUSES.includes(inst.status)) fail('institution.status');

  if (o.auditChainHead !== null) {
    const h = plainObject(o.auditChainHead, 'auditChainHead');
    exactMembers(h, HEAD_MEMBERS, 'auditChainHead');
    if (!isSafeNonNegativeInteger(h.seq) || h.seq < 1) fail('auditChainHead.seq');
    if (typeof h.entryHash !== 'string' || !SHA256_HEX.test(h.entryHash)) fail('auditChainHead.entryHash');
  }

  if (!Array.isArray(o.keys)) fail('keys is not an array');
  const kids = new Set<string>();
  let prevKey: { createdAt: string; kid: string } | null = null;
  (o.keys as unknown[]).forEach((raw, i) => {
    const k = plainObject(raw, `keys[${i}]`);
    exactMembers(k, KEY_MEMBERS, `keys[${i}]`);
    if (typeof k.kid !== 'string' || !KID.test(k.kid)) fail(`keys[${i}].kid`);
    if (k.alg !== 'Ed25519') fail(`keys[${i}].alg`);
    if (!isRawPublicKey(k.publicKey)) fail(`keys[${i}].publicKey`);
    if (typeof k.status !== 'string' || !KEY_STATUSES.includes(k.status)) fail(`keys[${i}].status`);
    if (!isIsoSeconds(k.createdAt)) fail(`keys[${i}].createdAt`);
    if (k.retiredAt !== null && !isIsoSeconds(k.retiredAt)) fail(`keys[${i}].retiredAt`);
    if (kids.has(k.kid)) fail(`keys[${i}].kid is not unique`);
    kids.add(k.kid);
    const cur = { createdAt: k.createdAt as string, kid: k.kid };
    if (prevKey !== null && (cur.createdAt < prevKey.createdAt || (cur.createdAt === prevKey.createdAt && cur.kid <= prevKey.kid))) {
      fail(`keys[${i}] is not sorted by createdAt then kid`);
    }
    prevKey = cur;
  });

  if (!Array.isArray(o.credentials)) fail('credentials is not an array');
  const creds = o.credentials as unknown[];
  if (!isSafeNonNegativeInteger(o.credentialCount)) fail('credentialCount');
  if (o.credentialCount !== creds.length) fail('credentialCount does not match credentials');
  let prevNumber: string | null = null;
  creds.forEach((raw, i) => {
    const c = plainObject(raw, `credentials[${i}]`);
    exactMembers(c, CREDENTIAL_MEMBERS, `credentials[${i}]`);
    if (typeof c.credentialNumber !== 'string' || !CREDENTIAL_NUMBER.test(c.credentialNumber)) fail(`credentials[${i}].credentialNumber`);
    if (typeof c.dataHash !== 'string' || !SHA256_HEX.test(c.dataHash)) fail(`credentials[${i}].dataHash`);
    if (typeof c.issuerKeyId !== 'string' || !KID.test(c.issuerKeyId)) fail(`credentials[${i}].issuerKeyId`);
    if (!kids.has(c.issuerKeyId)) fail(`credentials[${i}].issuerKeyId is not one of the snapshot keys`);
    if (typeof c.status !== 'string' || !CREDENTIAL_STATUSES.includes(c.status)) fail(`credentials[${i}].status`);
    if (!isIsoSeconds(c.statusSince)) fail(`credentials[${i}].statusSince`);
    if (c.expiresAt !== null && !isIsoSeconds(c.expiresAt)) fail(`credentials[${i}].expiresAt`);
    if (c.status === 'SUPERSEDED') {
      if (typeof c.supersededBy !== 'string' || !CREDENTIAL_NUMBER.test(c.supersededBy)) fail(`credentials[${i}].supersededBy`);
      if (c.supersededBy === c.credentialNumber) fail(`credentials[${i}].supersededBy points to itself`);
    } else if (c.supersededBy !== null) {
      fail(`credentials[${i}].supersededBy must be null unless SUPERSEDED`);
    }
    if (typeof c.erased !== 'boolean') fail(`credentials[${i}].erased`);
    if (c.erased && c.status !== 'REVOKED' && c.status !== 'SUPERSEDED') fail(`credentials[${i}].erased requires REVOKED or SUPERSEDED`);
    // Strictly ascending in UTF-16 code-unit order (JS string comparison), which also proves uniqueness.
    if (prevNumber !== null && !(prevNumber < c.credentialNumber)) {
      fail(`credentials[${i}] is not sorted by credentialNumber, or not unique`);
    }
    prevNumber = c.credentialNumber;
  });
}

// ---------------------------------------------------------------------------------------------------------------------------
// Builder

type Instant = Date | string;

export interface StatusSnapshotKeyInput {
  kid: string;
  /** Optional; when given it must be "Ed25519". */
  alg?: 'Ed25519';
  publicKey: string;
  status: SnapshotKeyStatus;
  createdAt: Instant;
  retiredAt: Instant | null;
}

export interface StatusSnapshotCredentialInput {
  credentialNumber: string;
  dataHash: string;
  issuerKeyId: string;
  status: SnapshotCredentialStatus;
  statusSince: Instant;
  expiresAt: Instant | null;
  supersededBy: string | null;
  erased: boolean;
}

export interface StatusSnapshotInput {
  snapshotId: string;
  reason: SnapshotReason;
  asOf: Instant;
  institution: { id: string; slug: string; name: string; status: SnapshotInstitutionStatus };
  /** Postgres bigint columns may arrive as bigint or decimal string. */
  auditChainHead: { seq: number | bigint | string; entryHash: string } | null;
  keys: readonly StatusSnapshotKeyInput[];
  credentials: readonly StatusSnapshotCredentialInput[];
}

/**
 * Whole-second UTC form `YYYY-MM-DDTHH:MM:SSZ`, truncating (as Postgres `date_trunc('second', ...)`). Accepts a Date or an
 * ISO-8601 UTC string with optional fractional seconds (keys.json uses milliseconds). Returns null when unusable.
 */
export function toSnapshotInstant(v: Instant): string | null {
  let ms: number;
  if (v instanceof Date) ms = v.getTime();
  else if (typeof v === 'string' && ISO_UTC_FRACTION.test(v)) {
    ms = Date.parse(v);
    if (!Number.isNaN(ms) && new Date(ms).toISOString().slice(0, 19) !== v.slice(0, 19)) return null;
  } else return null;
  if (!Number.isFinite(ms)) return null;
  const s = new Date(Math.floor(ms / 1000) * 1000).toISOString();
  if (!/^\d{4}-/.test(s)) return null;
  return s.slice(0, 19) + 'Z';
}

function instant(v: unknown, what: string): string {
  const r = v instanceof Date || typeof v === 'string' ? toSnapshotInstant(v) : null;
  return r ?? fail(what);
}

function seqNumber(v: unknown): number {
  let n: number;
  if (typeof v === 'number') n = v;
  else if (typeof v === 'bigint') n = v <= BigInt(Number.MAX_SAFE_INTEGER) && v >= 0n ? Number(v) : NaN;
  else if (typeof v === 'string' && /^[1-9]\d{0,15}$/.test(v)) n = Number(v);
  else n = NaN;
  if (!Number.isSafeInteger(n) || n < 1) fail('auditChainHead.seq');
  return n;
}

/**
 * Build a snapshot body from the rows the continuity job reads (D8). The input is an allow-list too: unknown members are refused
 * (an extra column in a query is a bug, not something to drop silently). Timestamps are truncated to whole seconds; keys are
 * sorted by createdAt then kid; credentials by credentialNumber in UTF-16 code-unit order. `final` and `credentialCount` are
 * derived. The result is validated with assertStatusSnapshot before it is returned.
 */
export function buildStatusSnapshot(input: StatusSnapshotInput): StatusSnapshotV1 {
  const i = plainObject(input, 'input');
  exactMembers(i, ['snapshotId', 'reason', 'asOf', 'institution', 'auditChainHead', 'keys', 'credentials'], 'input');
  const inst = plainObject(i.institution, 'institution');
  exactMembers(inst, INSTITUTION_MEMBERS, 'institution');
  let head: StatusSnapshotV1['auditChainHead'] = null;
  if (i.auditChainHead !== null) {
    const h = plainObject(i.auditChainHead, 'auditChainHead');
    exactMembers(h, HEAD_MEMBERS, 'auditChainHead');
    head = { seq: seqNumber(h.seq), entryHash: h.entryHash as string };
  }
  if (!Array.isArray(i.keys)) fail('keys is not an array');
  if (!Array.isArray(i.credentials)) fail('credentials is not an array');

  const keys: SnapshotKeyV1[] = (i.keys as unknown[]).map((raw, n) => {
    const k = plainObject(raw, `keys[${n}]`);
    for (const m of Object.keys(k)) if (!(KEY_MEMBERS as readonly string[]).includes(m)) fail(`unknown member in keys[${n}]`);
    for (const m of ['kid', 'publicKey', 'status', 'createdAt', 'retiredAt']) if (!has(k, m)) fail(`missing member keys[${n}].${m}`);
    if (has(k, 'alg') && k.alg !== 'Ed25519') fail(`keys[${n}].alg`);
    return {
      kid: k.kid as string,
      alg: 'Ed25519',
      publicKey: k.publicKey as string,
      status: k.status as SnapshotKeyStatus,
      createdAt: instant(k.createdAt, `keys[${n}].createdAt`),
      retiredAt: k.retiredAt === null ? null : instant(k.retiredAt, `keys[${n}].retiredAt`),
    };
  });
  keys.sort((a, b) => (a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : a.kid < b.kid ? -1 : a.kid > b.kid ? 1 : 0));

  const credentials: SnapshotCredentialV1[] = (i.credentials as unknown[]).map((raw, n) => {
    const c = plainObject(raw, `credentials[${n}]`);
    exactMembers(c, CREDENTIAL_MEMBERS, `credentials[${n}]`);
    return {
      credentialNumber: c.credentialNumber as string,
      dataHash: c.dataHash as string,
      issuerKeyId: c.issuerKeyId as string,
      status: c.status as SnapshotCredentialStatus,
      statusSince: instant(c.statusSince, `credentials[${n}].statusSince`),
      expiresAt: c.expiresAt === null ? null : instant(c.expiresAt, `credentials[${n}].expiresAt`),
      supersededBy: c.supersededBy as string | null,
      erased: c.erased as boolean,
    };
  });
  credentials.sort((a, b) => (a.credentialNumber < b.credentialNumber ? -1 : a.credentialNumber > b.credentialNumber ? 1 : 0));

  const s: StatusSnapshotV1 = {
    schemaVersion: STATUS_SNAPSHOT_SCHEMA_VERSION,
    snapshotId: i.snapshotId as string,
    reason: i.reason as SnapshotReason,
    final: i.reason !== 'DRILL',
    asOf: instant(i.asOf, 'asOf'),
    institution: {
      id: inst.id as string,
      slug: inst.slug as string,
      name: inst.name as string,
      status: inst.status as SnapshotInstitutionStatus,
    },
    auditChainHead: head,
    keys,
    credentialCount: credentials.length,
    credentials,
  };
  assertStatusSnapshot(s);
  return s;
}

// ---------------------------------------------------------------------------------------------------------------------------
// Canonical bytes, hash, file names

/** RFC 8785 canonical form of the snapshot (validated first). */
export function canonicalStatusSnapshot(s: StatusSnapshotV1): string {
  assertStatusSnapshot(s);
  return canonicalize(s);
}

/** The snapshot file: UTF-8 bytes of JCS(body), no BOM, no trailing newline. */
export function statusSnapshotBytes(s: StatusSnapshotV1): Buffer {
  return Buffer.from(canonicalStatusSnapshot(s), 'utf8');
}

/** snapshotSha256 = lowercase hex SHA-256 of the snapshot file bytes (also the digest stamped with OpenTimestamps, D7). */
export function snapshotSha256(snapshot: StatusSnapshotV1 | Uint8Array): string {
  const bytes = snapshot instanceof Uint8Array ? snapshot : statusSnapshotBytes(snapshot);
  return createHash('sha256').update(bytes).digest('hex');
}

const STRICT_UTF8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

function decodeExactJcs(bytes: Uint8Array, what: string): unknown {
  if (!(bytes instanceof Uint8Array)) fail(`${what} must be bytes`);
  if (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) fail(`${what} starts with a BOM`);
  let text: string;
  try {
    text = STRICT_UTF8.decode(bytes);
  } catch {
    return fail(`${what} is not valid UTF-8`);
  }
  let value: unknown;
  try {
    value = JSON.parse(text) as unknown;
  } catch {
    return fail(`${what} is not JSON`);
  }
  let canonical: string;
  try {
    canonical = canonicalize(value);
  } catch {
    return fail(`${what} cannot be canonicalized`);
  }
  // Catches whitespace, a trailing newline, member order, number forms, escapes and duplicate members.
  if (canonical !== text) fail(`${what} bytes are not exactly their RFC 8785 canonical form`);
  return value;
}

/** Parse a snapshot file: strict UTF-8, no BOM, exactly its own JCS form, and a valid v1 body. */
export function parseStatusSnapshotBytes(bytes: Uint8Array): StatusSnapshotV1 {
  const v = decodeExactJcs(bytes, 'snapshot file');
  assertStatusSnapshot(v);
  return v;
}

/** D7 file set: `igaro-status-<slug>-<YYYYMMDDTHHMMSSZ>.json`, `.sig.json`, `.json.ots`. */
export function statusSnapshotFileNames(slug: string, asOf: string): { snapshot: string; signature: string; ots: string } {
  if (typeof slug !== 'string' || !SLUG.test(slug)) fail('slug');
  if (!isIsoSeconds(asOf)) fail('asOf');
  const base = `igaro-status-${slug}-${asOf.replace(/[-:]/g, '')}`;
  return { snapshot: `${base}.json`, signature: `${base}.sig.json`, ots: `${base}.json.ots` };
}

// ---------------------------------------------------------------------------------------------------------------------------
// Signature

/** Exact bytes signed: UTF-8 of "igaro.status-snapshot.sig.v1:" + snapshotSha256. */
export function snapshotSignatureMessage(sha256Hex: string): Buffer {
  if (typeof sha256Hex !== 'string' || !SHA256_HEX.test(sha256Hex)) {
    throw new Error('snapshotSha256 must be 64 lowercase hex characters');
  }
  return Buffer.from(STATUS_SNAPSHOT_SIGNATURE_DOMAIN + sha256Hex, 'utf8');
}

/** Throws unless `x` is exactly the D6 signature file object. */
export function assertSnapshotSignature(x: unknown): asserts x is StatusSnapshotSignatureV1 {
  const failSig = (m: string): never => {
    throw new Error('invalid status snapshot signature: ' + m);
  };
  if (typeof x !== 'object' || x === null || Array.isArray(x)) return failSig('not an object');
  const proto = Object.getPrototypeOf(x) as unknown;
  if (proto !== Object.prototype && proto !== null) return failSig('not a plain object');
  const o = x as Record<string, unknown>;
  for (const k of Object.keys(o)) if (!(SIGNATURE_MEMBERS as readonly string[]).includes(k)) failSig('unknown member');
  for (const k of SIGNATURE_MEMBERS) if (!has(o, k)) failSig('missing member ' + k);
  if (o.alg !== 'Ed25519') failSig('alg');
  if (o.schemaVersion !== STATUS_SNAPSHOT_SIGNATURE_SCHEMA_VERSION) failSig('schemaVersion');
  if (typeof o.signature !== 'string' || !B64URL_SIG.test(o.signature)
    || Buffer.from(o.signature, 'base64url').toString('base64url') !== o.signature) failSig('signature');
  if (typeof o.signerKid !== 'string' || !SIGNER_KID.test(o.signerKid)) failSig('signerKid');
  if (typeof o.snapshotSha256 !== 'string' || !SHA256_HEX.test(o.snapshotSha256)) failSig('snapshotSha256');
}

/** The signature file bytes: JCS of the D6 object, UTF-8, no newline. */
export function snapshotSignatureBytes(sig: StatusSnapshotSignatureV1): Buffer {
  assertSnapshotSignature(sig);
  return Buffer.from(canonicalize(sig), 'utf8');
}

/** Parse a signature file: strict UTF-8, no BOM, exactly its own JCS form, D6 shape. */
export function parseSnapshotSignatureBytes(bytes: Uint8Array): StatusSnapshotSignatureV1 {
  let v: unknown;
  try {
    v = decodeExactJcs(bytes, 'signature file');
  } catch (e) {
    throw new Error((e as Error).message.replace('invalid status snapshot: ', 'invalid status snapshot signature: '));
  }
  assertSnapshotSignature(v);
  return v;
}

/**
 * Sign snapshot file bytes with the platform audit-head key (D6). The bytes must already be a valid snapshot in exact JCS form,
 * so nothing else can be signed under this domain by mistake. Returns the D6 signature object.
 */
export function signStatusSnapshot(snapshotFileBytes: Uint8Array, privateKey: KeyObject, signerKid: string): StatusSnapshotSignatureV1 {
  if (privateKey.asymmetricKeyType !== 'ed25519') throw new Error('signing key must be Ed25519');
  parseStatusSnapshotBytes(snapshotFileBytes);
  const sha = snapshotSha256(snapshotFileBytes);
  const sig: StatusSnapshotSignatureV1 = {
    alg: 'Ed25519',
    schemaVersion: STATUS_SNAPSHOT_SIGNATURE_SCHEMA_VERSION,
    signature: edSign(null, snapshotSignatureMessage(sha), privateKey).toString('base64url'),
    signerKid,
    snapshotSha256: sha,
  };
  assertSnapshotSignature(sig);
  return sig;
}

/**
 * True only when `sig` is a well-formed D6 object, its snapshotSha256 equals SHA-256 of `snapshotFileBytes`, and the Ed25519
 * signature verifies under `publicKey` (KeyObject or raw base64url). Does not judge the key's status; callers must refuse a
 * COMPROMISED signer. Returns false on any malformed input.
 */
export function verifyStatusSnapshotSignature(
  snapshotFileBytes: Uint8Array,
  sig: unknown,
  publicKey: KeyObject | string,
): boolean {
  try {
    assertSnapshotSignature(sig);
    if (snapshotSha256(snapshotFileBytes) !== sig.snapshotSha256) return false;
    const key = typeof publicKey === 'string' ? publicKeyFromRaw(publicKey) : publicKey;
    if (key.asymmetricKeyType !== 'ed25519') return false;
    return edVerify(null, snapshotSignatureMessage(sig.snapshotSha256), key, Buffer.from(sig.signature, 'base64url'));
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------------------------------------------------------
// OpenTimestamps commitment (D7, D10 step 10)

const OTS_MAGIC = Buffer.concat([
  Buffer.from([0x00]),
  Buffer.from('OpenTimestamps', 'ascii'),
  Buffer.from([0x00, 0x00]),
  Buffer.from('Proof', 'ascii'),
  Buffer.from([0x00, 0xbf, 0x89, 0xe2, 0xe8, 0x84, 0xe8, 0x92, 0x94]),
]);

/**
 * The digest a detached .ots proof file commits to, when its file-hash op is SHA-256 (header magic, version 1, op 0x08, then
 * 32 bytes). Returns null for anything else. This does not check the timestamp tree or Bitcoin: use `ots verify` for that.
 */
export function otsCommittedSha256(ots: Uint8Array): string | null {
  const b = Buffer.from(ots.buffer, ots.byteOffset, ots.byteLength);
  const head = OTS_MAGIC.length;
  if (b.length < head + 2 + 32 + 1) return null;
  if (!b.subarray(0, head).equals(OTS_MAGIC)) return null;
  if (b[head] !== 0x01 || b[head + 1] !== 0x08) return null;
  return b.subarray(head + 2, head + 2 + 32).toString('hex');
}
