// Same-origin image proxy for the branding studio (T-078). Processed design assets and previews are stored privately and
// the API hands out short-lived signed storage URLs on another origin, which the strict CSP (img-src 'self') and the
// browser cannot use. The dashboard asks this route instead: it forwards the admin's own session cookie to the API (which
// does the tenant check), follows the signed URL only when its origin equals STORAGE_PUBLIC_ORIGIN, checks the PNG magic
// bytes and streams the image. Never log a URL, a cookie or a body from here.
import { CARD_MAX_BYTES, parseSignedLocation, readCapped } from './holder';

export type ImageKind = 'asset' | 'front' | 'back';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
export const isImageKind = (v: string): v is ImageKind => v === 'asset' || v === 'front' || v === 'back';
export const isUuid = (v: string): boolean => UUID_RE.test(v);

/** A4 at 300 dpi is several MB; allow more than a card but still cap it. */
export const IMAGE_MAX_BYTES = Math.max(CARD_MAX_BYTES, 24 * 1024 * 1024);

const PNG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
export const isPng = (b: Uint8Array): boolean => PNG.every((v, i) => b[i] === v);

/** API path that returns the signed URL for this image. */
export function metaPath(kind: ImageKind, id: string): string {
  return kind === 'asset' ? `/institution/design-assets/${id}` : `/institution/card-designs/previews/${id}`;
}

/** Pulls the signed URL out of the API's JSON (asset `url`, preview `front` / `back`). Anything else is null. */
export function signedUrlFrom(kind: ImageKind, body: unknown): string | null {
  if (typeof body !== 'object' || body === null) return null;
  const v = (body as Record<string, unknown>)[kind === 'asset' ? 'url' : kind];
  return typeof v === 'string' && v.length > 0 && v.length < 4096 ? v : null;
}

export interface ImageDeps {
  fetch?: typeof fetch;
  apiUrl?: string;
  storageOrigin?: string;
}

const fail = (status: number): Response =>
  new Response(null, { status, headers: { 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' } });

export async function proxyStudioImage(
  kind: ImageKind,
  id: string,
  cookie: string | null,
  deps: ImageDeps = {},
): Promise<Response> {
  if (!isUuid(id) || !cookie) return fail(404);
  const doFetch = deps.fetch ?? globalThis.fetch.bind(globalThis);
  const base = (deps.apiUrl ?? 'http://localhost:4000').replace(/\/+$/, '');
  try {
    const meta = await doFetch(base + '/api/v1' + metaPath(kind, id), {
      headers: { Accept: 'application/json', Cookie: cookie },
      cache: 'no-store',
      redirect: 'error',
      referrerPolicy: 'no-referrer',
      signal: AbortSignal.timeout(8000),
    });
    if (meta.status === 401 || meta.status === 403 || meta.status === 404) return fail(meta.status);
    if (!meta.ok) return fail(503);
    const raw = signedUrlFrom(kind, await meta.json());
    const url = parseSignedLocation(raw, deps.storageOrigin);
    if (!url) return fail(404);
    const file = await doFetch(url, { cache: 'no-store', redirect: 'error', referrerPolicy: 'no-referrer', signal: AbortSignal.timeout(15000) });
    if (!file.ok) return fail(503);
    const buf = await readCapped(file, IMAGE_MAX_BYTES);
    if (!buf || !isPng(buf)) return fail(503);
    return new Response(buf, {
      status: 200,
      headers: {
        'Content-Type': 'image/png',
        'Content-Length': String(buf.byteLength),
        'Content-Disposition': 'inline',
        // Per-user content: browser-private cache only; an asset id never changes its bytes.
        'Cache-Control': kind === 'asset' ? 'private, max-age=300' : 'no-store',
        'X-Content-Type-Options': 'nosniff',
        'Content-Security-Policy': "default-src 'none'; sandbox",
        'Referrer-Policy': 'no-referrer',
      },
    });
  } catch {
    return fail(503);
  }
}
