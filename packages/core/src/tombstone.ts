// Credential erasure tombstone, igaro.credential.erased.v1 (ADR 0069 D2).
//
// When a holder is erased, each credential's stored igaro.credential.v1 payload (name, external id, photo hash, attributes,
// salt) is replaced by this unsigned record. Nothing is re-signed: the row keeps its original dataHash and signature, so the
// signature still proves the institution signed that hash, while the signed preimage (and with it the salt that links the
// hash to the person) is gone for good.
//
// The byte form is frozen by golden tests (tombstone.test.ts). Any change to the members, their formats or the canonical
// bytes needs igaro.credential.erased.v2 and a new golden set. It never changes igaro.credential.v1.
import { createHash } from 'node:crypto';
import { canonicalize } from './canonicalize.js';
import {
  assertCredentialPayload,
  computeDataHash,
  CREDENTIAL_SCHEMA_VERSION,
  type CredentialPayloadV1,
} from './credential.js';

export const CREDENTIAL_TOMBSTONE_VERSION = 'igaro.credential.erased.v1';

export interface CredentialTombstoneV1 {
  schemaVersion: typeof CREDENTIAL_TOMBSTONE_VERSION;
  /** The erased payload's schemaVersion. */
  originalSchemaVersion: typeof CREDENTIAL_SCHEMA_VERSION;
  credentialId: string;
  credentialNumber: string;
  institutionId: string;
  issuerKeyId: string;
  credentialType: string;
  issuedAt: string;
  expiresAt: string | null;
  /** SHA-256 of the erased JCS payload, lowercase hex: equal to the row's data_hash. */
  dataHash: string;
  /** The row's erased_at truncated to whole seconds, UTC, `YYYY-MM-DDTHH:MM:SSZ`. */
  erasedAt: string;
}

const MEMBERS = [
  'schemaVersion', 'originalSchemaVersion', 'credentialId', 'credentialNumber', 'institutionId', 'issuerKeyId',
  'credentialType', 'issuedAt', 'expiresAt', 'dataHash', 'erasedAt',
] as const;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const SHA256_HEX = /^[0-9a-f]{64}$/;
const ISO_UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/;
const ISO_UTC_FRACTION = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/;
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

/** `YYYY-MM-DDTHH:MM:SSZ` that round-trips (refuses Feb 30, T24:00), same rule as igaro.credential.v1. */
function isIsoUtc(v: unknown): v is string {
  if (typeof v !== 'string' || !ISO_UTC.test(v)) return false;
  const t = Date.parse(v);
  return !Number.isNaN(t) && new Date(t).toISOString().slice(0, 19) + 'Z' === v;
}

/**
 * Normalise an erasure instant to the tombstone form: whole seconds (truncated, as Postgres `date_trunc('second', ...)`),
 * UTC, `Z`. Accepts a Date or an ISO-8601 UTC string with optional fractional seconds. Returns null when unusable.
 */
export function erasedAtToTombstoneForm(v: Date | string): string | null {
  let ms: number;
  if (v instanceof Date) ms = v.getTime();
  else if (typeof v === 'string' && ISO_UTC_FRACTION.test(v)) {
    ms = Date.parse(v);
    // The seconds part must be a real instant (no rollover of Feb 30 or T24:00).
    if (!Number.isNaN(ms) && new Date(ms).toISOString().slice(0, 19) !== v.slice(0, 19)) return null;
  } else return null;
  if (!Number.isFinite(ms)) return null;
  const s = new Date(Math.floor(ms / 1000) * 1000).toISOString();
  // Years outside 0000-9999 serialise as +/-YYYYYY and are not representable.
  if (!/^\d{4}-/.test(s)) return null;
  return s.slice(0, 19) + 'Z';
}

/**
 * Throws on any deviation from igaro.credential.erased.v1: exactly the 11 members, each in its format. Error messages name
 * the offending member only, never its value.
 */
export function assertCredentialTombstone(t: unknown): asserts t is CredentialTombstoneV1 {
  const fail = (m: string): never => {
    throw new Error('invalid credential tombstone: ' + m);
  };
  if (typeof t !== 'object' || t === null || Array.isArray(t)) return fail('not an object');
  const proto = Object.getPrototypeOf(t) as unknown;
  if (proto !== Object.prototype && proto !== null) return fail('not a plain object');
  const o = t as Record<string, unknown>;
  for (const k of Object.keys(o)) if (!(MEMBERS as readonly string[]).includes(k)) fail('unknown field ' + k);
  for (const k of MEMBERS) if (!Object.prototype.hasOwnProperty.call(o, k)) fail('missing field ' + k);
  if (o.schemaVersion !== CREDENTIAL_TOMBSTONE_VERSION) fail('schemaVersion');
  if (o.originalSchemaVersion !== CREDENTIAL_SCHEMA_VERSION) fail('originalSchemaVersion');
  if (typeof o.credentialId !== 'string' || !UUID.test(o.credentialId)) fail('credentialId');
  if (typeof o.institutionId !== 'string' || !UUID.test(o.institutionId)) fail('institutionId');
  for (const k of ['credentialNumber', 'issuerKeyId', 'credentialType'] as const) {
    const v = o[k];
    if (typeof v !== 'string' || v.length === 0 || LONE_SURROGATE.test(v)) fail(k);
  }
  if (!isIsoUtc(o.issuedAt)) fail('issuedAt');
  if (o.expiresAt !== null && !isIsoUtc(o.expiresAt)) fail('expiresAt');
  if (typeof o.dataHash !== 'string' || !SHA256_HEX.test(o.dataHash)) fail('dataHash');
  if (!isIsoUtc(o.erasedAt)) fail('erasedAt');
}

/** Discriminates on `schemaVersion` only; call assertCredentialTombstone before trusting any other member. */
export function isCredentialTombstone(x: unknown): boolean {
  return typeof x === 'object' && x !== null && !Array.isArray(x)
    && (x as Record<string, unknown>).schemaVersion === CREDENTIAL_TOMBSTONE_VERSION;
}

/**
 * Build the tombstone of a stored igaro.credential.v1 payload. `dataHash` is the row's data_hash; it must equal
 * SHA-256(JCS(payload)), otherwise this throws (a payload that does not match its own hash is an integrity incident, and
 * erasing it would destroy the evidence). `erasedAt` is the row's erased_at (Date or ISO UTC string), truncated to seconds.
 */
export function buildCredentialTombstone(
  payloadV1: CredentialPayloadV1,
  dataHash: string,
  erasedAt: Date | string,
): CredentialTombstoneV1 {
  assertCredentialPayload(payloadV1);
  if (typeof dataHash !== 'string' || !SHA256_HEX.test(dataHash)) throw new Error('invalid credential tombstone: dataHash');
  if (computeDataHash(payloadV1) !== dataHash) {
    throw new Error('invalid credential tombstone: dataHash does not match the payload');
  }
  const at = erasedAtToTombstoneForm(erasedAt);
  if (at === null) throw new Error('invalid credential tombstone: erasedAt');
  const t: CredentialTombstoneV1 = {
    schemaVersion: CREDENTIAL_TOMBSTONE_VERSION,
    originalSchemaVersion: payloadV1.schemaVersion,
    credentialId: payloadV1.credentialId,
    credentialNumber: payloadV1.credentialNumber,
    institutionId: payloadV1.institutionId,
    issuerKeyId: payloadV1.issuerKeyId,
    credentialType: payloadV1.credentialType,
    issuedAt: payloadV1.issuedAt,
    expiresAt: payloadV1.expiresAt,
    dataHash,
    erasedAt: at,
  };
  assertCredentialTombstone(t);
  return t;
}

/** RFC 8785 canonical form of the tombstone. */
export function canonicalTombstone(t: CredentialTombstoneV1): string {
  assertCredentialTombstone(t);
  return canonicalize(t);
}

/** tombstoneSha256 = lowercase hex SHA-256 of the UTF-8 JCS bytes of the tombstone (audit entry, ERASED event). */
export function tombstoneSha256(t: CredentialTombstoneV1): string {
  return createHash('sha256').update(canonicalTombstone(t), 'utf8').digest('hex');
}
