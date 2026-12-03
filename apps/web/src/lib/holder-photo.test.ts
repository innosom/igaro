import { describe, expect, it, vi } from 'vitest';
import { photoType, proxyHolderPhoto } from './holder-photo';

const ID = '0b8f6c1e-3d52-4c7a-9a4e-5b1f2c3d4e5f';
const ORIGIN = 'https://files.example.test';
const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]);

function deps(over: { meta?: Response; file?: Response } = {}) {
  const fetchMock = vi.fn(async (url: unknown) =>
    String(url).includes('/api/v1/holders/')
      ? (over.meta ?? new Response(JSON.stringify({ photoUrl: `${ORIGIN}/p?sig=1` }), { status: 200 }))
      : (over.file ?? new Response(JSON.stringify({}), { status: 200 })),
  );
  return { fetch: fetchMock as unknown as typeof fetch, apiUrl: 'http://api.test', storageOrigin: ORIGIN };
}

describe('photo proxy', () => {
  it('detects png and jpeg by magic bytes only', () => {
    expect(photoType(JPEG)).toBe('image/jpeg');
    expect(photoType(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))).toBe('image/png');
    expect(photoType(new Uint8Array([0x3c, 0x73, 0x76, 0x67]))).toBeNull();
  });
  it('needs a session cookie and a uuid', async () => {
    expect((await proxyHolderPhoto(ID, null, deps())).status).toBe(404);
    expect((await proxyHolderPhoto('../x', 'c=1', deps())).status).toBe(404);
  });
  it('streams the image with safe headers and forwards only the cookie to the API', async () => {
    const d = deps({ file: new Response(JPEG, { status: 200 }) });
    const res = await proxyHolderPhoto(ID, 'sid=abc', d);
    expect(res.status).toBe(200);
    expect(res.headers.get('Content-Type')).toBe('image/jpeg');
    expect(res.headers.get('Cache-Control')).toBe('private, no-store');
    expect(res.headers.get('Referrer-Policy')).toBe('no-referrer');
    const calls = (d.fetch as unknown as ReturnType<typeof vi.fn>).mock.calls;
    expect((calls[0]![1] as RequestInit).headers).toMatchObject({ Cookie: 'sid=abc' });
    expect(calls[1]![1]).not.toHaveProperty('headers');
  });
  it('refuses a storage URL on another origin (no request is made to it)', async () => {
    const d = deps({ meta: new Response(JSON.stringify({ photoUrl: 'https://evil.test/p' }), { status: 200 }) });
    expect((await proxyHolderPhoto(ID, 'sid=abc', d)).status).toBe(404);
    expect((d.fetch as unknown as ReturnType<typeof vi.fn>).mock.calls).toHaveLength(1);
  });
  it('passes through API 404 and rejects a file that is not an image', async () => {
    expect((await proxyHolderPhoto(ID, 'c=1', deps({ meta: new Response(null, { status: 404 }) }))).status).toBe(404);
    expect((await proxyHolderPhoto(ID, 'c=1', deps({ file: new Response('<svg/>', { status: 200 }) }))).status).toBe(503);
  });
});
