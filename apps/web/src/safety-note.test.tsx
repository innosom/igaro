// T-119 (ADR 0076): verifier safety note on /v/:token and /h/:token, and the static /verify-safely page.
// 375 px checks assert the phone classes (no browser is run here).
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import HolderPage from '@/app/h/[token]/page';
import VerifyPage from '@/app/v/[token]/page';
import VerifySafelyPage from '@/app/verify-safely/page';
import { PHOTO_LINE, SAFE_LINES, publicHost } from '@/lib/safety';
import { RESULTS } from '@/lib/verify';

let cookie: string | undefined;
vi.mock('next/headers', () => ({
  headers: async () => new Headers(),
  cookies: async () => ({ get: (n: string) => (n === 'igaro-theme' && cookie ? { value: cookie } : undefined) }),
}));

const TOKEN = 'Xq3AbCdEfGhIjKlMnOpQrS';
const HTOKEN = 'Hq3AbCdEfGhIjKlMnOpQrS';
const OFFICIAL = 'https://verify.example.org/some/path?x=1';

beforeEach(() => {
  cookie = undefined;
  vi.stubEnv('VERIFY_BASE_URL', OFFICIAL);
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

const inst = { name: 'Tolmo Society', slug: 'tolmo', cardTitle: null, primaryColor: '#112233', secondaryColor: '#445566' };
const body = (result: string, over: Record<string, unknown> = {}) => ({
  result, warning: null, institution: inst,
  holder: { fullName: 'Ada Obi', attributes: {}, photoUrl: 'https://s/x.png' },
  type: { code: 'ID', name: 'ID', kind: 'ID_CARD' }, status: result, issuedAt: '2026-01-01T00:00:00Z', expiresAt: null,
  supersededBy: result === 'SUPERSEDED' ? 'Nx9AbCdEfGhIjKlMnOpQrS' : null,
  proof: { signedBy: 'Tolmo Society', kid: 'k1', anchorStatus: 'NOT_ANCHORED' }, ...over,
});
const renderV = async (b: unknown, status = 200) => {
  vi.stubGlobal('fetch', async () => new Response(JSON.stringify(b), { status }));
  return renderToStaticMarkup(await VerifyPage({ params: Promise.resolve({ token: TOKEN }) }));
};
const count = (s: string, sub: string) => s.split(sub).length - 1;

describe('safety note on /v/:token', () => {
  it('is on every result type, once, with the merged address text and the link', async () => {
    for (const r of RESULTS) {
      const html = await renderV(r === 'NOT_FOUND' || r === 'VERIFICATION_FAILED' ? { result: r } : body(r));
      expect(html, r).toContain('Only trust this result at');
      expect(count(html, 'Only trust this result at'), r).toBe(1);
      expect(count(html, 'Verify only at this iGARO address'), r).toBe(1);
      expect(html, r).toContain('href="/verify-safely"');
      expect(html, r).toContain('How to check safely');
    }
  });

  it('is on the unavailable state too', async () => {
    const html = await renderV({}, 500);
    expect(count(html, 'Only trust this result at'), 'unavailable').toBe(1);
  });

  it('shows the host only: no path, query or token', async () => {
    const html = await renderV(body('VERIFIED'));
    expect(html).toContain('<span data-safety-host="true" class="break-all">verify.example.org</span>');
    expect(html).not.toContain('some/path');
    expect(html).not.toContain('x=1');
    const note = html.slice(html.indexOf('data-safety-note'), html.indexOf('</section>', html.indexOf('data-safety-note')));
    expect(note).not.toContain(TOKEN);
  });

  it('sits right after the banner and the banner stays unthemed', async () => {
    const html = await renderV(body('REVOKED'));
    expect(html.indexOf('data-safety-note')).toBeGreaterThan(html.indexOf('result-label'));
    const note = html.slice(html.indexOf('data-safety-note'), html.indexOf('How to check safely'));
    expect(note).not.toMatch(/brand-|var\(--|dark:/);
  });

  it('falls back to wording with no address when no public host is configured', async () => {
    vi.stubEnv('VERIFY_BASE_URL', '');
    vi.stubEnv('WEB_BASE_URL', '');
    vi.stubEnv('PUBLIC_WEB_URL', '');
    vi.stubEnv('NODE_ENV', 'test');
    const html = await renderV(body('VERIFIED'));
    expect(html).toContain('data-safety-host-missing');
    expect(html).toContain('scanning the card&#x27;s QR code yourself');
    expect(html).not.toContain('data-safety-host="true"');
  });

  it('shows the photo line only when a photo is shown, next to it', async () => {
    const withPhoto = await renderV(body('VERIFIED'));
    expect(count(withPhoto, PHOTO_LINE)).toBe(1);
    expect(withPhoto.indexOf(PHOTO_LINE)).toBeLessThan(withPhoto.indexOf('<img src="/v/'));
    expect(withPhoto).toContain('/photo"');
    const noPhoto = await renderV(body('VERIFIED', { holder: { fullName: 'Ada Obi', attributes: {}, photoUrl: null } }));
    expect(noPhoto).not.toContain(PHOTO_LINE);
    for (const r of ['NOT_FOUND', 'VERIFICATION_FAILED']) expect(await renderV({ result: r })).not.toContain(PHOTO_LINE);
    const erased = await renderV(body('REVOKED', { holder: null, erasedAt: '2026-12-01T10:00:00Z' }));
    expect(erased).not.toContain(PHOTO_LINE);
  });

  it('works at 375 px: wrapping host, 44 px link, no fixed widths; light and dark use fixed colours', async () => {
    const html = await renderV(body('VERIFIED'));
    const note = html.slice(html.indexOf('data-safety-note'), html.indexOf('How to check safely'));
    expect(note).toContain('break-all');
    expect(note).toContain('min-h-11');
    expect(note).not.toMatch(/\bw-\[\d+px\]|\bmin-w-\[|overflow-x/);
    // Same fixed palette whatever the theme cookie says: dark background text is black on white, never a theme token.
    cookie = 'dark';
    expect(await renderV(body('VERIFIED'))).toBe(html);
    expect(note).toContain('bg-white');
    expect(note).toContain('text-black');
    expect(note).not.toMatch(/bg-page|bg-panel|text-ink\b/);
  });
});

describe('safety note on /h/:token', () => {
  const holder = {
    holderName: 'Ada Obi',
    institution: { name: 'Tolmo Society', slug: 'tolmo', cardTitle: null, primaryColor: '#112233', secondaryColor: '#445566' },
    credential: {
      verificationToken: TOKEN, status: 'ACTIVE', type: { name: 'ID' },
      issuedAt: '2026-01-01T00:00:00Z', expiresAt: null, hasCardPng: true, hasCardPdf: true,
    },
  };
  const renderH = async (status: number, json: unknown) => {
    vi.stubGlobal('fetch', async () => new Response(JSON.stringify(json), { status }));
    return renderToStaticMarkup(await HolderPage({ params: Promise.resolve({ token: HTOKEN }) }));
  };

  it('is present once on the card view, not-found and unavailable, host only, and never carries a token or a photo line', async () => {
    for (const [s, j] of [[200, holder], [404, {}], [500, {}]] as const) {
      const html = await renderH(s, j);
      expect(count(html, 'Only trust this result at')).toBe(1);
      expect(html).toContain('verify.example.org');
      expect(html).not.toContain('some/path');
      expect(html).toContain('href="/verify-safely"');
      expect(html).not.toContain(PHOTO_LINE);
      const note = html.slice(html.indexOf('data-safety-note'), html.indexOf('How to check safely'));
      expect(note).not.toContain(HTOKEN);
      expect(note).not.toContain(TOKEN);
    }
  });
});

describe('publicHost', () => {
  it('returns the host only', () => {
    expect(publicHost({ VERIFY_BASE_URL: 'https://user:pw@v.example.org:8443/p/q?t=1#f' })).toBe('v.example.org:8443');
    expect(publicHost({ VERIFY_BASE_URL: 'https://v.example.org/' })).toBe('v.example.org');
  });
  it('defaults like the card worker and falls back to null', () => {
    expect(publicHost({ NODE_ENV: 'production' })).toBeNull();
    expect(publicHost({ WEB_BASE_URL: 'http://127.0.0.1:3000' })).toBe('127.0.0.1:3000');
    expect(publicHost({})).toBeNull();
    expect(publicHost({ VERIFY_BASE_URL: 'not a url' })).toBeNull();
    expect(publicHost({ VERIFY_BASE_URL: 'javascript:alert(1)' })).toBeNull();
  });
});

describe('/verify-safely', () => {
  const render = async () => renderToStaticMarkup(await VerifySafelyPage());

  it('has 3 to 5 plain lines covering the four checks', async () => {
    expect(SAFE_LINES.length).toBeGreaterThanOrEqual(3);
    expect(SAFE_LINES.length).toBeLessThanOrEqual(5);
    const html = await render();
    expect(count(html, '<li>')).toBe(SAFE_LINES.length);
    expect(html).toContain('Scan the QR code');
    expect(html).toContain('Check the address');
    expect(html).toContain('Compare the photo');
    expect(html).toContain('do not accept');
  });

  it('is noindex with no referrer and has the standard footer', async () => {
    const { metadata } = await import('@/app/verify-safely/page');
    expect(metadata.robots).toMatchObject({ index: false, follow: false });
    expect(metadata.referrer).toBe('no-referrer');
    const html = await render();
    expect(html).toContain('Verification service by');
    expect(html).toContain('href="/privacy"');
    expect(html).toContain('href="/developers"');
  });

  it('follows the theme cookie (light and dark) and fits 375 px', async () => {
    const light = await render();
    cookie = 'dark';
    const dark = await render();
    expect(light).not.toContain('class="dark');
    expect(dark).toMatch(/class="[^"]*\bdark\b/);
    for (const html of [light, dark]) {
      expect(html).toContain('max-w-xl');
      expect(html).toContain('break-words');
      expect(html).toContain('min-h-11');
      expect(html).not.toMatch(/\bw-\[\d{3,}px\]|\bmin-w-\[|overflow-x-scroll/);
    }
  });
});
