// T-124: public /continuity page, the "institution left" notice on /v/:token, and the footer link.
// 375 px checks assert the phone classes (no browser is run here).
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import ContinuityPage, { metadata } from '@/app/continuity/page';
import VerifyPage from '@/app/v/[token]/page';
import { CHECK_COMMAND, continuityYears } from '@/lib/continuity';
import { RESULTS, leftNoticeText, parseInstitutionLeft, parseVerifyResponse } from '@/lib/verify';

let cookie: string | undefined;
vi.mock('next/headers', () => ({
  headers: async () => new Headers(),
  cookies: async () => ({ get: (n: string) => (n === 'igaro-theme' && cookie ? { value: cookie } : undefined) }),
}));

const TOKEN = 'Xq3AbCdEfGhIjKlMnOpQrS';
// ADR 0089 D3, generic left notice (exact).
const GENERIC =
  'This institution no longer uses iGARO. Its final status list was made on 30 June 2031; since then the institution cannot suspend, revoke or reissue credentials.';
beforeEach(() => {
  cookie = undefined;
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

const render = async () => renderToStaticMarkup(await ContinuityPage());

describe('continuity years (same rule as continuityKeyYears, never throws)', () => {
  it('defaults to 10, accepts 5 or more, falls back to 10 for anything invalid', () => {
    expect(continuityYears(undefined)).toBe(10);
    expect(continuityYears('')).toBe(10);
    expect(continuityYears(' 15 ')).toBe(15);
    expect(continuityYears('5')).toBe(5);
    for (const bad of ['4', '0', '-7', 'ten', '10.5', '1e3', '1000', '<b>', '5 years']) expect(continuityYears(bad), bad).toBe(10);
  });

  it('matches the real continuityKeyYears() for every valid value', async () => {
    const { continuityKeyYears } = await import('../../../packages/db/src/continuity-config');
    for (const v of [undefined, '', '5', '6', '10', '25', '999']) expect(continuityYears(v), String(v)).toBe(continuityKeyYears({ CONTINUITY_KEY_YEARS: v }));
  });

  it('is shown on the page and follows the environment', async () => {
    expect(await render()).toContain('at least 10 years');
    vi.stubEnv('CONTINUITY_KEY_YEARS', '12');
    const html = await render();
    expect(html).toContain('at least 12 years');
    expect(html).toContain('data-continuity-years="true">12<');
    vi.stubEnv('CONTINUITY_KEY_YEARS', 'banana');
    expect(await render()).toContain('at least 10 years');
    vi.stubEnv('CONTINUITY_KEY_YEARS', '3');
    expect(await render()).toContain('at least 10 years');
  });
});

describe('/continuity render', () => {
  it('states the three promises and how to check afterwards', async () => {
    const html = await render();
    for (const id of ['data', 'keys', 'status']) expect(html).toContain(`data-promise="${id}"`);
    expect(html).toContain('Your data back');
    expect(html).toContain('Keys stay public');
    expect(html).toContain('A final status list');
    expect(html).toContain('no personal data');
    for (const o of ['--status-snapshot', '--platform-keys', '--expect-sha256']) expect(html).toContain(o);
    expect(CHECK_COMMAND).toContain('verify-cli/dist/bin.js');
    expect(html).toContain('README');
    expect(html).toContain('<h1');
  });

  it('sends no referrer, calls no API and claims nothing has happened yet', async () => {
    expect(metadata.referrer).toBe('no-referrer');
    const calls: string[] = [];
    vi.stubGlobal('fetch', async (u: string) => {
      calls.push(String(u));
      return new Response('{}');
    });
    const html = await render();
    expect(calls).toHaveLength(0);
    expect(html).not.toMatch(/has shut down|already published|has been published/i);
  });

  it('has the footer with the legal, developers and continuity links', async () => {
    const html = await render();
    expect(html).toContain('<footer');
    for (const h of ['/privacy', '/terms', '/developers', '/continuity']) expect(html).toContain(`href="${h}"`);
  });

  it('works in light and dark: theme tokens only and the theme cookie is honoured', async () => {
    const light = await render();
    expect(light).toContain('bg-page text-ink');
    cookie = 'dark';
    const dark = await render();
    expect(dark).toContain('bg-page text-ink');
    expect(dark).not.toMatch(/\bdark:[a-z]/);
    expect(light + dark).not.toMatch(/text-white[^"]*bg-\[#F5A524\]|bg-\[#F5A524\][^"]*text-white/);
    const source = readFileSync(join(__dirname, 'app/continuity/page.tsx'), 'utf8');
    expect(source).toContain("export const dynamic = 'force-dynamic'");
    expect(source).toContain('ThemeProvider');
  });
});

describe('/continuity at 375 px', () => {
  it('has no table, no fixed widths, wrapping code, 44 px links and a bounded column', async () => {
    const html = await render();
    expect(html).not.toContain('<table');
    expect(html).not.toMatch(/\bw-\[\d+px\]|\bmin-w-\[|\boverflow-x-scroll|whitespace-nowrap/);
    expect(html).toContain('max-w-2xl');
    // T-127: the command scrolls sideways inside its own box and never breaks inside a word.
    const pre = html.match(/<pre [^>]*>/)?.[0] ?? '';
    expect(pre).toContain('overflow-x-auto');
    expect(pre).toContain('max-w-full');
    expect(pre).toMatch(/\bwhitespace-pre\b/);
    expect(pre).not.toMatch(/break-all|break-words|whitespace-pre-wrap/);
    expect(html).toContain('break-words');
    const anchors = [...html.matchAll(/<a [^>]*>/g)].map((m) => m[0]);
    expect(anchors.length).toBeGreaterThan(6);
    for (const a of anchors) expect(a, a).toContain('min-h-11');
  });
});

describe('institutionLeft parsing', () => {
  const left = { notice: 'INSTITUTION_NO_LONGER_ON_IGARO', reason: 'INSTITUTION_EXIT', statusFrozenAt: '2031-06-30T12:00:00Z' };
  it('accepts the exact shape and both reasons', () => {
    expect(parseInstitutionLeft(left)).toEqual({ reason: 'INSTITUTION_EXIT', statusFrozenAt: '2031-06-30T12:00:00Z', erasedAfterFreeze: false });
    expect(parseInstitutionLeft({ ...left, reason: 'PLATFORM_SHUTDOWN' })?.reason).toBe('PLATFORM_SHUTDOWN');
  });

  it('ignores anything else without throwing', () => {
    for (const bad of [
      undefined,
      null,
      'x',
      [],
      {},
      { ...left, notice: 'OTHER' },
      { ...left, reason: 'SOMETHING_NEW' },
      { ...left, statusFrozenAt: 'yesterday' },
      { ...left, statusFrozenAt: '2031-13-45T00:00:00Z' },
      { ...left, statusFrozenAt: 5 },
    ]) {
      expect(parseInstitutionLeft(bad), JSON.stringify(bad)).toBeNull();
    }
  });

  const body = (over: Record<string, unknown>) => ({
    result: 'REVOKED',
    institution: { name: 'Tolmo Society', slug: 'tolmo' },
    holder: { fullName: 'Ada Obi' },
    status: 'REVOKED',
    ...over,
  });

  it('is on parsed responses, null when absent or unknown, and always null for NOT_FOUND and VERIFICATION_FAILED', () => {
    expect(parseVerifyResponse(body({ institutionLeft: left }))?.institutionLeft?.reason).toBe('INSTITUTION_EXIT');
    expect(parseVerifyResponse(body({}))?.institutionLeft).toBeNull();
    expect(parseVerifyResponse(body({ institutionLeft: { ...left, reason: 'NEW' } }))?.result).toBe('REVOKED');
    expect(parseVerifyResponse(body({ institutionLeft: { ...left, reason: 'NEW' } }))?.institutionLeft).toBeNull();
    for (const r of ['NOT_FOUND', 'VERIFICATION_FAILED']) expect(parseVerifyResponse({ result: r, institutionLeft: left })?.institutionLeft, r).toBeNull();
  });

  it('notice text names the frozen date', () => {
    expect(leftNoticeText({ reason: 'INSTITUTION_EXIT', statusFrozenAt: '2031-06-30T12:00:00Z', erasedAfterFreeze: false })).toBe(GENERIC);
  });

  it('erasedAfterFreeze is strict: only a real true counts', () => {
    const l = { notice: 'INSTITUTION_NO_LONGER_ON_IGARO', reason: 'INSTITUTION_EXIT', statusFrozenAt: '2031-06-30T12:00:00Z' };
    expect(parseInstitutionLeft(l)?.erasedAfterFreeze).toBe(false);
    for (const v of ['true', 1, 'yes', null, {}, []]) expect(parseInstitutionLeft({ ...l, erasedAfterFreeze: v })?.erasedAfterFreeze, String(v)).toBe(false);
    expect(parseInstitutionLeft({ ...l, erasedAfterFreeze: false })?.erasedAfterFreeze).toBe(false);
    expect(parseInstitutionLeft({ ...l, erasedAfterFreeze: true })?.erasedAfterFreeze).toBe(true);
  });
});

describe('notice on /v/:token', () => {
  const inst = { name: 'Tolmo Society', slug: 'tolmo', cardTitle: null, primaryColor: '#112233', secondaryColor: '#445566' };
  const left = { notice: 'INSTITUTION_NO_LONGER_ON_IGARO', reason: 'PLATFORM_SHUTDOWN', statusFrozenAt: '2031-06-30T12:00:00Z' };
  const body = (result: string, over: Record<string, unknown> = {}) => ({
    result, warning: null, institution: inst, holder: { fullName: 'Ada Obi', attributes: {} },
    type: { code: 'ID', name: 'ID', kind: 'ID_CARD' }, status: result, issuedAt: '2026-01-01T00:00:00Z', expiresAt: null,
    supersededBy: null, proof: { signedBy: 'Tolmo Society', kid: 'k1', anchorStatus: 'NOT_ANCHORED' }, ...over,
  });
  const renderV = async (b: unknown) => {
    vi.stubGlobal('fetch', async () => new Response(JSON.stringify(b), { status: 200 }));
    return renderToStaticMarkup(await VerifyPage({ params: Promise.resolve({ token: TOKEN }) }));
  };

  it('shows the notice with a link to /continuity and leaves the result banner unchanged', async () => {
    for (const r of ['VERIFIED', 'REVOKED', 'SUSPENDED', 'EXPIRED']) {
      const plain = await renderV(body(r));
      const html = await renderV(body(r, { institutionLeft: left }));
      expect(plain, r).not.toContain('data-institution-left');
      expect(html, r).toContain('data-institution-left');
      expect(html, r).toContain(GENERIC);
      expect(html, r).not.toContain('cannot change.');
      expect(html, r).toContain('href="/continuity"');
      // The banner section is identical with and without the notice.
      const banner = (h: string) => /<section role="[a-z]+" aria-labelledby="result-label"[\s\S]*?<\/section>/.exec(h)![0];
      expect(banner(html), r).toBe(banner(plain));
    }
  });

  it('is not a status colour box, has a 44 px link and no sideways overflow classes', async () => {
    const html = await renderV(body('REVOKED', { institutionLeft: left }));
    const note = /<p role="note" data-institution-left[^>]*>[\s\S]*?<\/p>/.exec(html)![0];
    expect(note).toContain('border-igaro-ink bg-white');
    expect(/class="([^"]*)"/.exec(note)![1]).not.toMatch(/green|red|amber|yellow|emerald|rose/);
    expect(note).toMatch(/<a [^>]*min-h-11/);
    expect(html).toContain('max-w-xl');
    expect(note).not.toMatch(/\bw-\[|whitespace-nowrap/);
  });

  it('shows no notice for an unknown reason, and none for NOT_FOUND or VERIFICATION_FAILED', async () => {
    expect(await renderV(body('REVOKED', { institutionLeft: { ...left, reason: 'NEW' } }))).not.toContain('data-institution-left');
    for (const r of RESULTS.filter((x) => x === 'NOT_FOUND' || x === 'VERIFICATION_FAILED')) {
      expect(await renderV({ result: r, institutionLeft: left }), r).not.toContain('data-institution-left');
    }
  });
});
