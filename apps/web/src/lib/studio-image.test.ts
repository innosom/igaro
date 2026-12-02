import { describe, expect, it, vi } from 'vitest';
import { isImageKind, isPng, isUuid, metaPath, proxyStudioImage, signedUrlFrom } from './studio-image';

const ID = '11111111-1111-4111-8111-111111111111';
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
const ORIGIN = 'https://files.example.com';

function fakeFetch(meta: Response, file?: Response) {
  return vi.fn(async (u: string | URL) => (String(u).startsWith('http://api') ? meta : (file ?? new Response(null, { status: 500 }))));
}
const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status });

describe('helpers', () => {
  it('checks kinds, ids and PNG bytes', () => {
    expect(isImageKind('asset')).toBe(true);
    expect(isImageKind('front')).toBe(true);
    expect(isImageKind('../x')).toBe(false);
    expect(isUuid(ID)).toBe(true);
    expect(isUuid('../../etc')).toBe(false);
    expect(isPng(PNG)).toBe(true);
    expect(isPng(new Uint8Array([0x25, 0x50, 0x44, 0x46]))).toBe(false);
  });
  it('maps kinds to API paths and pulls the signed url out', () => {
    expect(metaPath('asset', ID)).toBe(`/institution/design-assets/${ID}`);
    expect(metaPath('front', ID)).toBe(`/institution/card-designs/previews/${ID}`);
    expect(signedUrlFrom('asset', { url: 'https://x/y' })).toBe('https://x/y');
    expect(signedUrlFrom('back', { back: 'https://x/b', front: 'https://x/f' })).toBe('https://x/b');
    expect(signedUrlFrom('asset', { url: 5 })).toBeNull();
    expect(signedUrlFrom('asset', null)).toBeNull();
  });
});

describe('proxyStudioImage', () => {
  const deps = { apiUrl: 'http://api', storageOrigin: ORIGIN };

  it('forwards the session cookie to the API and streams a checked PNG', async () => {
    const f = fakeFetch(json({ url: `${ORIGIN}/bucket/x.png?sig=1` }), new Response(PNG, { status: 200 }));
    const r = await proxyStudioImage('asset', ID, 'igaro_session=abc', { ...deps, fetch: f as never });
    expect(r.status).toBe(200);
    expect(r.headers.get('content-type')).toBe('image/png');
    expect(r.headers.get('x-content-type-options')).toBe('nosniff');
    expect(r.headers.get('content-security-policy')).toContain("default-src 'none'");
    const calls = f.mock.calls as unknown as [string | URL, { headers?: Record<string, string> }][];
    expect(String(calls[0]![0])).toBe(`http://api/api/v1/institution/design-assets/${ID}`);
    expect(calls[0]![1].headers!.Cookie).toBe('igaro_session=abc');
    // the signed storage request carries no cookie
    expect(calls[1]![1].headers).toBeUndefined();
  });

  it('answers 404 without calling anything for a bad id or no cookie', async () => {
    const f = fakeFetch(json({}));
    expect((await proxyStudioImage('asset', '../x', 'c=1', { ...deps, fetch: f as never })).status).toBe(404);
    expect((await proxyStudioImage('asset', ID, null, { ...deps, fetch: f as never })).status).toBe(404);
    expect(f).not.toHaveBeenCalled();
  });

  it('passes through the API verdict for another tenant or no login', async () => {
    for (const s of [401, 403, 404]) {
      const r = await proxyStudioImage('asset', ID, 'c=1', { ...deps, fetch: fakeFetch(json({}, s)) as never });
      expect(r.status).toBe(s);
    }
  });

  it('refuses a signed url on another origin (no server-side request forgery)', async () => {
    const f = fakeFetch(json({ url: 'https://evil.example.net/x.png' }), new Response(PNG));
    const r = await proxyStudioImage('asset', ID, 'c=1', { ...deps, fetch: f as never });
    expect(r.status).toBe(404);
    expect(f).toHaveBeenCalledTimes(1);
  });

  it('refuses everything when the storage origin is not configured', async () => {
    const f = fakeFetch(json({ url: `${ORIGIN}/x.png` }), new Response(PNG));
    expect((await proxyStudioImage('asset', ID, 'c=1', { apiUrl: 'http://api', fetch: f as never })).status).toBe(404);
  });

  it('refuses bytes that are not a PNG', async () => {
    const pdf = new Response(new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 1, 2]));
    const r = await proxyStudioImage('front', ID, 'c=1', { ...deps, fetch: fakeFetch(json({ front: `${ORIGIN}/p.png` }), pdf) as never });
    expect(r.status).toBe(503);
  });

  it('does not let a browser keep a private preview', async () => {
    const f = fakeFetch(json({ front: `${ORIGIN}/p.png` }), new Response(PNG));
    const r = await proxyStudioImage('front', ID, 'c=1', { ...deps, fetch: f as never });
    expect(r.headers.get('cache-control')).toBe('no-store');
  });
});
