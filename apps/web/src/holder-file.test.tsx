// T-143 (ADR 0091): only the holder downloads credential.json. Rendered pages, the same-origin proxy route, and the
// texts that must never send a verifier to iGARO for the file. 375 px checks assert the phone classes (no browser here).
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import HolderPage from '@/app/h/[token]/page';
import { GET as fileGet } from '@/app/h/[token]/credential.json/route';
import IssuerPage from '@/app/i/[slug]/page';
import VerifyPage from '@/app/v/[token]/page';
import DevelopersPage from '@/app/developers/page';
import ContinuityPage from '@/app/continuity/page';
import { CHECK_INTRO } from '@/lib/continuity';
import { CREDENTIAL_JSON_FIELDS, ERRORS_DOC, EXIT_CODES_DOC } from '@/lib/developers';

vi.mock('next/headers', () => ({
  headers: async () => new Headers(),
  cookies: async () => ({ get: () => undefined }),
}));

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

const VT = 'Xq3AbCdEfGhIjKlMnOpQrS';
const HT = 'Hq3AbCdEfGhIjKlMnOpQrS';
const inst = { name: 'Tolmo Society', slug: 'tolmo', cardTitle: null, primaryColor: '#112233', secondaryColor: '#445566' };

const verifyBody = {
  result: 'VERIFIED', warning: null, institution: inst,
  holder: { fullName: 'Ada Obi', attributes: {}, photoUrl: null },
  type: { code: 'ID', name: 'ID', kind: 'ID_CARD' }, status: 'ACTIVE', issuedAt: '2026-01-01T00:00:00Z', expiresAt: null,
  supersededBy: null, attributeLabels: {},
  proof: { signedBy: 'Tolmo Society', kid: 'k1', anchorStatus: 'NOT_ANCHORED' },
};
const holderBody = (links: Record<string, unknown>) => ({
  holder: { fullName: 'Ada Obi' },
  institution: inst,
  credentials: [
    {
      verificationToken: VT, status: 'ACTIVE', type: { code: 'ID', name: 'ID', kind: 'ID_CARD' },
      issuedAt: '2026-01-01T00:00:00Z', expiresAt: null, links,
    },
  ],
});
const stubJson = (json: unknown, status = 200) =>
  vi.stubGlobal('fetch', async () => new Response(JSON.stringify(json), { status }));

describe('/v/:token has no download of the signed file', () => {
  it('shows the keys link and says the holder has the file; no credential.json address anywhere', async () => {
    stubJson(verifyBody);
    const html = renderToStaticMarkup(await VerifyPage({ params: Promise.resolve({ token: VT }) }));
    expect(html).toContain('Check it yourself');
    expect(html).toContain('href="/i/tolmo/keys.json"');
    expect(html).toContain('The holder has the signed credential file and can share it with you for an offline check');
    expect(html).not.toMatch(/href="[^"]*credential\.json/);
    expect(html).not.toContain('download=');
    expect(html).not.toContain('Download the signed credential');
    // 375 px: the keys link is a 44 px target and the command block scrolls inside itself.
    expect(html).toMatch(/<a class="[^"]*min-h-11[^"]*" href="\/i\/tolmo\/keys\.json"/);
    expect(html).toMatch(/<pre [^>]*overflow-x-auto/);
  });
});

describe('/h/:token', () => {
  const render = async () => renderToStaticMarkup(await HolderPage({ params: Promise.resolve({ token: HT }) }));

  it('offers the file through its own same-origin route and says what it holds', async () => {
    stubJson(holderBody({ credentialJson: '/api/v1/holder/evil/credential.json', card: 'x' }));
    const html = await render();
    expect(html).toContain(`href="/h/${HT}/credential.json"`);
    expect(html).toContain('download="credential.json"');
    expect(html).not.toContain('/evil/');
    expect(html).not.toContain('/api/v1/verify/');
    expect(html).toContain('This file holds everything that was signed');
    expect(html).toContain('ID number');
    expect(html).toContain('Share it only with people you trust');
    // 375 px: 44 px target, text wraps.
    expect(html).toMatch(/<a class="[^"]*min-h-11[^"]*" href="\/h\/[^"]*\/credential\.json"/);
  });

  it('shows no file link when the API does not offer one', async () => {
    stubJson(holderBody({ card: 'x' }));
    const html = await render();
    expect(html).not.toContain('credential.json');
    expect(html).not.toContain('Share it only with people you trust');
  });
});

describe('same-origin file route', () => {
  const call = (token: string) => fileGet(new Request('http://web.test/h/x/credential.json'), { params: Promise.resolve({ token }) });
  const file = { payload: { schemaVersion: 'igaro.credential.v1' }, dataHash: 'a', signature: 'b', kid: 'k', publicKeysUrl: '/i/t/keys.json', erased: false };

  it('streams the API body as a no-store attachment, built from the validated token only', async () => {
    let url = '';
    vi.stubGlobal('fetch', async (u: string) => {
      url = u;
      return new Response(JSON.stringify(file), { status: 200, headers: { 'content-type': 'application/json' } });
    });
    const r = await call(HT);
    expect(url).toBe(`http://localhost:4000/api/v1/holder/${HT}/credential.json`);
    expect(r.status).toBe(200);
    expect(r.headers.get('content-disposition')).toBe('attachment; filename="credential.json"');
    expect(r.headers.get('cache-control')).toBe('no-store');
    expect(r.headers.get('referrer-policy')).toBe('no-referrer');
    expect(r.headers.get('content-security-policy')).toContain("default-src 'none'");
    expect(r.headers.get('x-content-type-options')).toBe('nosniff');
    expect(JSON.parse(await r.text())).toEqual(file);
  });

  it('does not call the API for an implausible token', async () => {
    const f = vi.fn();
    vi.stubGlobal('fetch', f);
    expect((await call('../etc/passwd')).status).toBe(404);
    expect(f).not.toHaveBeenCalled();
  });

  it('maps 404, 429 and failures; never passes through a non-object body or a redirect', async () => {
    const answer = (status: number, body: BodyInit | null = null, headers: Record<string, string> = {}) =>
      vi.stubGlobal('fetch', async () => new Response(body, { status, headers }));
    answer(404);
    expect((await call(HT)).status).toBe(404);
    answer(429, null, { 'retry-after': '30' });
    const r = await call(HT);
    expect([r.status, r.headers.get('retry-after')]).toEqual([429, '30']);
    answer(500);
    expect((await call(HT)).status).toBe(503);
    answer(200, '[1]');
    expect((await call(HT)).status).toBe(503);
    answer(200, 'not json');
    expect((await call(HT)).status).toBe(503);
    vi.stubGlobal('fetch', async () => {
      throw new Error('boom');
    });
    expect((await call(HT)).status).toBe(503);
  });

  it('refuses a body over the size cap', async () => {
    vi.stubGlobal('fetch', async () => new Response('{"a":"' + 'x'.repeat(1024 * 1024 + 10) + '"}', { status: 200 }));
    expect((await call(HT)).status).toBe(503);
  });
});

describe('no page tells a verifier to download the file from iGARO', () => {
  const dlFromIgaro = /download the signed credential|\/verify\/[^\s"<]*credential\.json/i;

  it('developers page, /i/:slug and continuity page', async () => {
    const dev = renderToStaticMarkup(await DevelopersPage());
    expect(dev).not.toMatch(dlFromIgaro);
    expect(dev).not.toContain('GET /api/v1/verify/:token/credential.json');
    expect(dev).toContain('Only the holder can download it');
    expect(dev).toContain('A verifier gets it from the holder');
    expect(JSON.stringify([CREDENTIAL_JSON_FIELDS, ERRORS_DOC, EXIT_CODES_DOC])).not.toMatch(dlFromIgaro);
    expect(JSON.stringify(ERRORS_DOC)).not.toContain('credential.json');

    vi.stubGlobal('fetch', async () =>
      new Response(
        JSON.stringify({
          institution: { name: 'Tolmo', slug: 'tolmo', status: 'ACTIVE', onIgaroSince: '2026-11-30' },
          keys: [{ kid: 'k', alg: 'Ed25519', publicKey: 'P', status: 'ACTIVE', createdAt: '2026-11-30T00:00:00Z', retiredAt: null }],
          links: { page: '/i/tolmo', keys: '/i/tolmo/keys.json' },
        }),
        { status: 200 },
      ),
    );
    const issuer = renderToStaticMarkup(await IssuerPage({ params: Promise.resolve({ slug: 'tolmo' }) }));
    expect(issuer).not.toMatch(dlFromIgaro);
    expect(issuer).not.toMatch(/href="[^"]*credential\.json/);
    expect(issuer).toContain('Holders keep their own signed credential file');

    const cont = renderToStaticMarkup(await ContinuityPage());
    expect(cont).not.toMatch(dlFromIgaro);
    expect(CHECK_INTRO).toContain('the holder has it');
  });

  it('the source of the public pages builds no credential.json address from a verification token', () => {
    for (const f of ['app/v/[token]/page.tsx', 'app/developers/page.tsx', 'app/i/[slug]/page.tsx', 'lib/holder.ts', 'lib/continuity.ts']) {
      const s = readFileSync(join(__dirname, f), 'utf8');
      expect(s, f).not.toMatch(/api\/v1\/verify\/[^'"`]*credential\.json/);
    }
  });
});
