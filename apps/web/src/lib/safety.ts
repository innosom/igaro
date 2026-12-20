// T-119 (ADR 0076): the verifier safety note. Pure helpers, no I/O.

export const PHOTO_LINE = 'Compare this photo with the person in front of you.';
export const SAFE_PATH = '/verify-safely';

/** Plain lines on /verify-safely. Static copy: no data, no token. */
export const SAFE_LINES: readonly string[] = [
  'Scan the QR code on the card yourself. Do not trust a link someone sends you.',
  'Check the address at the top of the result. It must match the address in the "Only trust this result at" box.',
  'Compare the photo with the person in front of you.',
  'A REVOKED or NOT FOUND result means do not accept the credential.',
];

/**
 * The public host to show, from VERIFY_BASE_URL only (host, and port if any: never path, query, user info or token).
 * In production there is no guessed default (a wrong address is worse than none); elsewhere the web app's own
 * base URL. Returns null when nothing usable is configured, so the page falls back to generic wording.
 */
export function publicHost(env: Record<string, string | undefined>): string | null {
  const raw = env.VERIFY_BASE_URL || (env.NODE_ENV === 'production' ? undefined : env.WEB_BASE_URL || env.PUBLIC_WEB_URL);
  if (!raw) return null;
  try {
    const u = new URL(raw);
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return null;
    if (!u.hostname) return null;
    return u.host;
  } catch {
    return null;
  }
}
