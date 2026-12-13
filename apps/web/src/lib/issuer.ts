// Public institution page logic (T-115, ADR 0073). Pure functions, no React, so it is unit-tested.
// Reads only GET /api/v1/issuers/:slug. Never logs a body. Unknown fields are dropped (display contract, allow-list parse).

import { isIP } from 'node:net';
import { isSafeSlug, type FetchDeps } from './verify';

export type KeyStatus = 'ACTIVE' | 'RETIRED' | 'COMPROMISED';
export type IssuerStatus = 'ACTIVE' | 'SUSPENDED';

export interface IssuerKey {
  kid: string;
  status: KeyStatus;
  createdAt: string | null;
  retiredAt: string | null;
}

export interface IssuerData {
  name: string;
  slug: string;
  status: IssuerStatus;
  onIgaroSince: string | null;
  /** Newest first (the API sends oldest first). Public key values are deliberately not carried. */
  keys: IssuerKey[];
}

export type IssuerOutcome =
  | { kind: 'ok'; data: IssuerData }
  | { kind: 'not-found' }
  | { kind: 'rate-limited'; retryAfter: number }
  | { kind: 'unavailable' };

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const str = (v: unknown, max: number): string | null => (typeof v === 'string' && v.length > 0 ? v.slice(0, max) : null);
const KEY_STATUSES: readonly string[] = ['ACTIVE', 'RETIRED', 'COMPROMISED'];

/** Strict parse: anything malformed is null (the page then says "temporarily unavailable"). */
export function parseIssuerResponse(body: unknown): IssuerData | null {
  if (!isObj(body) || !isObj(body.institution) || !Array.isArray(body.keys)) return null;
  const i = body.institution;
  const name = str(i.name, 200);
  const slug = str(i.slug, 64);
  if (!name || !isSafeSlug(slug)) return null;
  if (i.status !== 'ACTIVE' && i.status !== 'SUSPENDED') return null;
  const keys: IssuerKey[] = [];
  for (const k of body.keys.slice(0, 200)) {
    if (!isObj(k)) return null;
    const kid = str(k.kid, 200);
    if (!kid || typeof k.status !== 'string' || !KEY_STATUSES.includes(k.status)) return null;
    keys.push({ kid, status: k.status as KeyStatus, createdAt: str(k.createdAt, 40), retiredAt: str(k.retiredAt, 40) });
  }
  const since = str(i.onIgaroSince, 10);
  return {
    name,
    slug,
    status: i.status,
    onIgaroSince: since && /^\d{4}-\d{2}-\d{2}$/.test(since) ? since : null,
    keys: keys.reverse(),
  };
}

/** Retry-After seconds, clamped to 1..3600; a missing or odd value reads as 60 (the window length). */
export function parseRetryAfter(v: string | null | undefined): number {
  if (typeof v !== 'string' || !/^\d{1,6}$/.test(v.trim())) return 60;
  return Math.min(3600, Math.max(1, Number(v.trim())));
}

/** Server-side fetch. No cookie, no session; the visitor IP is forwarded as in fetchVerification (D7). */
export async function fetchIssuer(slug: string, deps: FetchDeps = {}): Promise<IssuerOutcome> {
  if (!isSafeSlug(slug)) return { kind: 'not-found' };
  const base = (deps.apiUrl ?? 'http://localhost:4000').replace(/\/+$/, '');
  const doFetch = deps.fetch ?? globalThis.fetch.bind(globalThis);
  try {
    const res = await doFetch(base + '/api/v1/issuers/' + encodeURIComponent(slug), {
      method: 'GET',
      headers: {
        Accept: 'application/json',
        ...(deps.clientIp && isIP(deps.clientIp) !== 0 ? { 'X-Forwarded-For': deps.clientIp } : {}),
      },
      cache: 'no-store',
      credentials: 'omit',
      referrerPolicy: 'no-referrer',
      redirect: 'error',
      signal: AbortSignal.timeout(8000),
    });
    if (res.status === 404) return { kind: 'not-found' };
    if (res.status === 429) return { kind: 'rate-limited', retryAfter: parseRetryAfter(res.headers.get('retry-after')) };
    if (res.status !== 200) return { kind: 'unavailable' };
    const data = parseIssuerResponse(await res.json());
    return data ? { kind: 'ok', data } : { kind: 'unavailable' };
  } catch {
    return { kind: 'unavailable' };
  }
}

// ---- Fixed copy (D9) ----

export const ISSUER_STATUS_COPY: Record<IssuerStatus, { word: string; text: string }> = {
  ACTIVE: { word: 'Active', text: 'Credentials from this institution are checked against the keys below.' },
  SUSPENDED: {
    word: 'Suspended',
    text: "This institution's account is suspended. Credentials it issued earlier still check out, but the verification page shows them as Valid, with warning. It cannot issue new credentials while suspended.",
  },
};

export const KEY_STATUS_COPY: Record<KeyStatus, { word: string; text: string }> = {
  ACTIVE: { word: 'In use', text: 'In use' },
  RETIRED: { word: 'Retired', text: 'Retired: credentials it signed still verify' },
  COMPROMISED: { word: 'Compromised', text: 'Compromised: credentials signed with this key fail verification' },
};

export const ISSUER_NEUTRAL_LINE =
  "iGARO lists institutions that the platform operator has registered. This page shows facts about the issuer, not about any single credential: scan or open a credential's link to check it.";

export const rateLimitedText = (n: number): string => `Too many requests, try again in ${n} second${n === 1 ? '' : 's'}.`;
export const ISSUER_UNAVAILABLE_TEXT = 'This page is temporarily unavailable. Please try again in a moment.';
