import { isIP } from 'node:net';
import process from 'node:process';
import { CREDENTIAL_FILE_MAX_BYTES, readCapped } from '../../../lib/holder';
import { isPlausibleToken, visitorIp } from '../../../lib/verify';

// Same-origin credential file download (ADR 0091, like the card proxy of ADR 0032). Only the holder can get this
// file: the address is built from the validated page token, so the token never goes into a link to another origin,
// and nothing here logs it. The body is served as the API gave it (so a tampered row is still caught by igaro-verify),
// after a size cap and a check that it is one JSON object.

const fail = (status: number, extra: Record<string, string> = {}) =>
  new Response(null, { status, headers: { 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer', ...extra } });

export async function credentialFileProxy(req: Request, params: Promise<{ token: string }>): Promise<Response> {
  const { token } = await params;
  if (!isPlausibleToken(token)) return fail(404);
  const base = (process.env.API_URL ?? 'http://localhost:4000').replace(/\/+$/, '');
  const clientIp = visitorIp(req.headers.get('x-forwarded-for'), process.env.WEB_TRUST_PROXY_HOPS);
  try {
    const api = await fetch(base + '/api/v1/holder/' + encodeURIComponent(token) + '/credential.json', {
      headers: { Accept: 'application/json', ...(clientIp && isIP(clientIp) !== 0 ? { 'X-Forwarded-For': clientIp } : {}) },
      cache: 'no-store',
      redirect: 'error',
      referrerPolicy: 'no-referrer',
      signal: AbortSignal.timeout(8000),
    });
    const ra = api.headers.get('retry-after');
    const retry: Record<string, string> = ra && /^\d{1,4}$/.test(ra) ? { 'Retry-After': ra } : {};
    if (api.status === 429) return fail(429, { 'Retry-After': retry['Retry-After'] ?? '60' });
    if (api.status === 404) return fail(404, retry);
    if (api.status !== 200) return fail(503);
    const buf = await readCapped(api, CREDENTIAL_FILE_MAX_BYTES);
    if (!buf) return fail(503);
    try {
      const parsed: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(buf));
      if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return fail(503);
    } catch {
      return fail(503);
    }
    return new Response(buf, {
      status: 200,
      headers: {
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Length': String(buf.byteLength),
        'Content-Disposition': 'attachment; filename="credential.json"',
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
        'Content-Security-Policy': "default-src 'none'; sandbox",
        'Referrer-Policy': 'no-referrer',
        'X-Robots-Tag': 'noindex, nofollow',
      },
    });
  } catch {
    return fail(503);
  }
}
