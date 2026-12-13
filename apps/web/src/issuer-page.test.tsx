// T-115 (ADR 0073): the public institution page /i/:slug, its link on /v/:token, and the next.config rules around it.
// 375 px checks assert the phone classes (no browser is run here).
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
// @ts-expect-error plain .mjs config without types
import config from '../next.config.mjs';
import IssuerPage from '@/app/i/[slug]/page';
import VerifyPage from '@/app/v/[token]/page';
import { fetchIssuer, parseIssuerResponse, parseRetryAfter } from '@/lib/issuer';

vi.mock('next/headers', () => ({
  headers: async () => new Headers({ 'x-forwarded-for': '203.0.113.9' }),
  cookies: async () => ({ get: () => undefined }),
}));

afterEach(() => vi.unstubAllGlobals());

const TOKEN = 'Xq3AbCdEfGhIjKlMnOpQrS';
const key = (kid: string, status: string, createdAt: string, retiredAt: string | null) => ({
  kid, alg: 'Ed25519', publicKey: 'PUBKEYVALUE' + kid, status, createdAt, retiredAt,
});
const body = (over: Record<string, unknown> = {}, keys = [key('k-old', 'RETIRED', '2026-11-30T09:12:44.120Z', '2026-12-10T08:00:00.000Z'), key('k-new', 'ACTIVE', '2026-12-10T08:00:00.000Z', null)]) => ({
  institution: { name: 'Tolmô Society', slug: 'tolmo', status: 'ACTIVE', onIgaroSince: '2026-11-30', ...over },
  keys,
  links: { page: '/i/tolmo', keys: '/i/tolmo/keys.json' },
  // Fields the page must never render even if an API bug sent them.
  id: 'SECRET-UUID', suspensionReason: 'SECRET-REASON', primaryColor: '#ff0000', logoUrl: 'https://x/logo.png',
});

function stub(status: number, json: unknown = {}, headers: Record<string, string> = {}, spy?: (u: string, i: RequestInit) => void) {
  vi.stubGlobal('fetch', async (u: string, i: RequestInit) => {
    spy?.(u, i);
    return new Response(JSON.stringify(json), { status, headers });
  });
}
const render = async (slug = 'tolmo') => renderToStaticMarkup(await IssuerPage({ params: Promise.resolve({ slug }) }));

describe('/i/:slug render', () => {
  it('ACTIVE: name in bdi, since date, status copy, keys newest first, link to keys.json', async () => {
    stub(200, body());
    const html = await render();
    expect(html).toContain('<bdi>Tolmô Society</bdi>');
    expect(html).toContain('On iGARO since 30 November 2026');
    expect(html).toContain('Active');
    expect(html).toContain('Credentials from this institution are checked against the keys below.');
    expect(html.indexOf('k-new')).toBeLessThan(html.indexOf('k-old'));
    expect(html).toContain('In use');
    expect(html).toContain('Retired: credentials it signed still verify');
    expect(html).toContain('href="/i/tolmo/keys.json"');
    expect(html).toContain('Public keys (keys.json)');
    expect(html).toContain('igaro-verify credential.json --keys keys.json');
    expect(html).toContain('facts about the issuer, not about any single credential');
  });

  it('SUSPENDED: fixed suspended copy, no reason or date', async () => {
    stub(200, body({ status: 'SUSPENDED' }));
    const html = await render();
    expect(html).toContain('Suspended');
    expect(html).toContain('It cannot issue new credentials while suspended.');
    expect(html).not.toContain('SECRET-REASON');
  });

  it('COMPROMISED key: word and text, not colour alone', async () => {
    stub(200, body({}, [key('k-bad', 'COMPROMISED', '2026-11-30T09:12:44.120Z', '2026-12-01T00:00:00.000Z')]));
    const html = await render();
    expect(html).toContain('Compromised');
    expect(html).toContain('Compromised: credentials signed with this key fail verification');
    expect(html).toContain('data-pill="bad"');
    expect(html).toContain('1 December 2026');
  });

  it('renders no private or themed fields and no public key values', async () => {
    stub(200, body());
    const html = await render();
    for (const s of ['SECRET-UUID', 'SECRET-REASON', '#ff0000', 'logo.png', 'PUBKEYVALUE', 'ff0000']) expect(html).not.toContain(s);
  });

  it('forwards the visitor IP only, with no cookie, and calls only /api/v1/issuers/:slug', async () => {
    const calls: Array<[string, RequestInit]> = [];
    stub(200, body(), {}, (u, i) => calls.push([u, i]));
    await render();
    expect(calls).toHaveLength(1);
    expect(calls[0]![0]).toMatch(/\/api\/v1\/issuers\/tolmo$/);
    expect(calls[0]![1].credentials).toBe('omit');
    expect(JSON.stringify(calls[0]![1].headers)).not.toMatch(/cookie/i);
  });
});

describe('/i/:slug errors', () => {
  it('404 and a malformed slug call notFound() (the site not-found page)', async () => {
    stub(404, { error: { code: 'NOT_FOUND' } });
    await expect(render('nope')).rejects.toMatchObject({ digest: expect.stringContaining('404') });
    const calls: string[] = [];
    stub(200, body(), {}, (u) => calls.push(u));
    await expect(render('Bad_Slug!')).rejects.toMatchObject({ digest: expect.stringContaining('404') });
    expect(calls).toHaveLength(0);
  });

  it('429 shows the wait time, never the not-found page', async () => {
    stub(429, {}, { 'retry-after': '17' });
    const html = await render();
    expect(html).toContain('Too many requests, try again in 17 seconds.');
    expect(html).toContain('data-issuer-error="429"');
  });

  it('5xx, unreachable and malformed bodies show "temporarily unavailable"', async () => {
    for (const s of [500, 502, 503]) {
      stub(s);
      expect(await render()).toContain('temporarily unavailable');
    }
    vi.stubGlobal('fetch', async () => { throw new Error('down'); });
    expect(await render()).toContain('data-issuer-error="503"');
    stub(200, { institution: { name: 'X' } });
    expect(await render()).toContain('data-issuer-error="503"');
  });

  it('Retry-After is clamped', () => {
    expect(parseRetryAfter('5')).toBe(5);
    expect(parseRetryAfter('999999')).toBe(3600);
    expect(parseRetryAfter('0')).toBe(1);
    expect(parseRetryAfter('x')).toBe(60);
    expect(parseRetryAfter(null)).toBe(60);
  });

  it('the parser rejects an unknown status and keeps only allow-listed fields', () => {
    expect(parseIssuerResponse(body({ status: 'PENDING' }))).toBeNull();
    const d = parseIssuerResponse(body())!;
    expect(Object.keys(d).sort()).toEqual(['keys', 'name', 'onIgaroSince', 'slug', 'status']);
    expect(Object.keys(d.keys[0]!).sort()).toEqual(['createdAt', 'kid', 'retiredAt', 'status']);
  });

  it('fetchIssuer forwards a valid X-Forwarded-For and drops an invalid one', async () => {
    const seen: Array<Record<string, string>> = [];
    const f = (async (_u: string, i: RequestInit) => { seen.push(i.headers as Record<string, string>); return new Response('{}', { status: 404 }); }) as unknown as typeof fetch;
    await fetchIssuer('tolmo', { fetch: f, clientIp: '203.0.113.9' });
    await fetchIssuer('tolmo', { fetch: f, clientIp: 'evil, 1.1.1.1' });
    expect(seen[0]!['X-Forwarded-For']).toBe('203.0.113.9');
    expect(seen[1]!['X-Forwarded-For']).toBeUndefined();
  });
});

describe('/i/:slug at 375 px', () => {
  it('keys are a table from 640 px and cards below, with no fixed widths, wrapping kids and 44 px tap targets', async () => {
    stub(200, body());
    const html = await render();
    expect(html).toMatch(/<table[^>]*class="[^"]*\bhidden\b[^"]*\bsm:table\b/);
    expect(html).toMatch(/<ul data-keys-cards[^>]*class="[^"]*\bsm:hidden\b/);
    expect(html).toContain('break-all font-mono');
    expect(html).toContain('max-w-2xl');
    expect(html).toContain('min-h-11');
    expect(html).not.toMatch(/\bw-\[\d+px\]|\bmin-w-\[|\boverflow-x-scroll/);
    expect(html).toContain('break-words');
  });
});

describe('next.config', () => {
  it('keeps the keys.json rewrite and adds no-store for /i/', async () => {
    const rules = (await config.rewrites()) as Array<{ source: string; destination: string }>;
    expect(rules.some((r) => r.source === '/i/:slug/keys.json' && r.destination.endsWith('/i/:slug/keys.json'))).toBe(true);
    const hs = (await config.headers()) as Array<{ source: string; headers: Array<{ key: string; value: string }> }>;
    const i = hs.find((h) => h.source === '/i/:path*')!;
    expect(i.headers).toContainEqual({ key: 'Cache-Control', value: 'no-store' });
    const global = hs.find((h) => h.source === '/:path*')!;
    expect(global.headers).toContainEqual({ key: 'Referrer-Policy', value: 'no-referrer' });
    expect(global.headers.some((h) => h.key === 'X-Robots-Tag' && h.value.includes('noindex'))).toBe(true);
  });

  it('has no other route under app/i/[slug] (D1)', async () => {
    const { readdirSync } = await import('node:fs');
    const { join } = await import('node:path');
    expect(readdirSync(join(__dirname, 'app/i/[slug]'))).toEqual(['page.tsx']);
    expect(readdirSync(join(__dirname, 'app/i'))).toEqual(['[slug]']);
  });
});

describe('"About this issuer" on /v/:token', () => {
  const inst = { name: 'Tolmô Society', slug: 'tolmo', cardTitle: null, primaryColor: '#112233', secondaryColor: '#445566' };
  const verifyBody = (result: string, over: Record<string, unknown> = {}) => ({
    result, warning: null, institution: inst,
    holder: { fullName: 'Ada Obi', attributes: {} },
    type: { code: 'ID', name: 'ID', kind: 'ID_CARD' }, status: result, issuedAt: '2026-01-01T00:00:00Z', expiresAt: null,
    supersededBy: result === 'SUPERSEDED' ? 'Nx9AbCdEfGhIjKlMnOpQrS' : null,
    proof: { signedBy: 'Tolmô Society', kid: 'k1', anchorStatus: 'NOT_ANCHORED' }, ...over,
  });
  const renderV = async (b: unknown) => {
    vi.stubGlobal('fetch', async () => new Response(JSON.stringify(b), { status: 200 }));
    return renderToStaticMarkup(await VerifyPage({ params: Promise.resolve({ token: TOKEN }) }));
  };

  it('is present on every result that carries an institution, as a plain href', async () => {
    for (const r of ['VERIFIED', 'VALID_WITH_WARNING', 'SUSPENDED', 'REVOKED', 'SUPERSEDED', 'EXPIRED']) {
      const html = await renderV(verifyBody(r));
      expect(html, r).toContain('href="/i/tolmo"');
      expect(html, r).toContain('About this issuer');
    }
  });

  it('is present for an erased credential', async () => {
    const html = await renderV(verifyBody('REVOKED', { holder: null, erasedAt: '2026-12-01T10:00:00Z', proof: { signedBy: 'Tolmô Society', kid: 'k1', anchorStatus: 'NOT_ANCHORED', payloadErased: true } }));
    expect(html).toContain('href="/i/tolmo"');
  });

  it('is absent for NOT_FOUND, VERIFICATION_FAILED, an unsafe slug, and an unavailable check', async () => {
    for (const r of ['NOT_FOUND', 'VERIFICATION_FAILED']) expect(await renderV({ result: r, institution: inst })).not.toContain('About this issuer');
    expect(await renderV(verifyBody('VERIFIED', { institution: { ...inst, slug: '../x' } }))).not.toContain('About this issuer');
    vi.stubGlobal('fetch', async () => new Response('{}', { status: 500 }));
    expect(renderToStaticMarkup(await VerifyPage({ params: Promise.resolve({ token: TOKEN }) }))).not.toContain('About this issuer');
  });

  it('sits outside the themed header and has a 44 px tap target', async () => {
    const html = await renderV(verifyBody('VERIFIED'));
    expect(html.indexOf('About this issuer')).toBeGreaterThan(html.indexOf('</header>'));
    expect(html).toMatch(/data-about-issuer="true" class="[^"]*min-h-11/);
  });
});
