// Same-origin proxy for a holder's photo on the dashboard profile page (T-084). The API returns a short-lived signed
// storage URL on another origin, which the strict CSP (img-src 'self') blocks. This forwards the admin's own session cookie
// to the API (which does the tenant check), follows the signed URL only when its origin equals STORAGE_PUBLIC_ORIGIN,
// checks the PNG/JPEG magic bytes and streams the image. Never log a URL, a cookie or a body from here.
import { CARD_MAX_BYTES, parseSignedLocation, readCapped } from './holder';
import { isUuid } from './studio-image';

export interface PhotoDeps {
  fetch?: typeof fetch;
  apiUrl?: string;
  storageOrigin?: string;
}

const fail = (status: number): Response =>
  new Response(null, { status, headers: { 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' } });

export function photoType(b: Uint8Array): 'image/png' | 'image/jpeg' | null {
  if ([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a].every((v, i) => b[i] === v)) return 'image/png';
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg';
  return null;
}

export async function proxyHolderPhoto(id: string, cookie: string | null, deps: PhotoDeps = {}): Promise<Response> {
  if (!isUuid(id) || !cookie) return fail(404);
  const doFetch = deps.fetch ?? globalThis.fetch.bind(globalThis);
  const base = (deps.apiUrl ?? 'http://localhost:4000').replace(/\/+$/, '');
  try {
    const meta = await doFetch(`${base}/api/v1/holders/${id}`, {
      headers: { Accept: 'application/json', Cookie: cookie },
      cache: 'no-store',
      redirect: 'error',
      referrerPolicy: 'no-referrer',
      signal: AbortSignal.timeout(8000),
    });
    if (meta.status === 401 || meta.status === 403 || meta.status === 404) return fail(meta.status);
    if (!meta.ok) return fail(503);
    const body = (await meta.json()) as { photoUrl?: unknown };
    const raw = typeof body?.photoUrl === 'string' && body.photoUrl.length < 4096 ? body.photoUrl : null;
    const url = parseSignedLocation(raw, deps.storageOrigin);
    if (!url) return fail(404);
    const file = await doFetch(url, { cache: 'no-store', redirect: 'error', referrerPolicy: 'no-referrer', signal: AbortSignal.timeout(15000) });
    if (!file.ok) return fail(503);
    const buf = await readCapped(file, CARD_MAX_BYTES);
    const type = buf ? photoType(buf) : null;
    if (!buf || !type) return fail(503);
    return new Response(buf, {
      status: 200,
      headers: {
        'Content-Type': type,
        'Content-Length': String(buf.byteLength),
        'Content-Disposition': 'inline',
        'Cache-Control': 'private, no-store',
        'X-Content-Type-Options': 'nosniff',
        'Content-Security-Policy': "default-src 'none'; sandbox",
        'Referrer-Policy': 'no-referrer',
      },
    });
  } catch {
    return fail(503);
  }
}
