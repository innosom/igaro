// T-091: the brand kit's status marks on the public pages, the dashboard, the trust badge, patterns and stacked logo.
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { StatusChip } from '@/components/dash';
import { TRUST_BADGES, TrustBadgeSection } from '@/components/trust-badge-section';
import { BrandLogo, PatternBand } from '@/components/ui';
import { statusIcon } from '@/lib/dashboard';
import { STATUS_MARKS, markForCredentialStatus, markForResult, markSrc } from '@/lib/status-marks';
import { RESULTS, RESULT_VIEWS, contrastRatio } from '@/lib/verify';
import NotFound from '@/app/not-found';
import VerifyPage from '@/app/v/[token]/page';
import HolderPage from '@/app/h/[token]/page';

vi.mock('next/headers', () => ({
  headers: async () => new Headers(),
  cookies: async () => ({ get: () => undefined }),
}));

const web = join(__dirname, '..');
const kit = join(web, '../../docs/brand/v1.0');
const text = (p: string) => readFileSync(join(web, p), 'utf8');
const TOKEN = 'Xq3AbCdEfGhIjKlMnOpQrS';

const KIT_COLOURS = { verified: '#1E7A46', suspended: '#9A5B00', revoked: '#B42318', expired: '#5F5E5A', superseded: '#3446B8' };
const WORDS: Record<string, string> = {
  VERIFIED: 'VERIFIED',
  VALID_WITH_WARNING: 'VALID WITH WARNING',
  SUSPENDED: 'SUSPENDED',
  REVOKED: 'REVOKED',
  SUPERSEDED: 'SUPERSEDED',
  EXPIRED: 'EXPIRED',
  NOT_FOUND: 'NOT FOUND',
  VERIFICATION_FAILED: 'VERIFICATION FAILED',
};

const body = (result: string) => ({
  result,
  warning: result === 'VALID_WITH_WARNING' ? 'INSTITUTION_SUSPENDED' : null,
  institution: { name: 'East Africa University', slug: 'eau', cardTitle: 'EAU', primaryColor: '#ff00aa', secondaryColor: '#00ffaa' },
  holder: { fullName: 'Amina Yusuf', idNumber: 'X1', attributes: {} },
  type: { code: 'DEG', name: 'Degree', kind: 'CERT' },
  status: 'ACTIVE',
  issuedAt: '2026-01-01T00:00:00.000Z',
  expiresAt: null,
  supersededBy: result === 'SUPERSEDED' ? TOKEN : null,
  proof: { signedBy: 'East Africa University', kid: 'k1', anchorStatus: 'NOT_ANCHORED' },
});

async function renderVerify(result: string): Promise<string> {
  vi.stubGlobal('fetch', async () => new Response(JSON.stringify(body(result)), { status: 200 }));
  const el = await VerifyPage({ params: Promise.resolve({ token: TOKEN }) });
  return renderToStaticMarkup(el);
}

afterEach(() => vi.unstubAllGlobals());

describe('status badge files', () => {
  it('has all eight badges, self-contained, 56px high, with the kit status colours', () => {
    for (const m of Object.values(STATUS_MARKS)) {
      const path = `public${markSrc(m)}`;
      expect(existsSync(join(web, path)), path).toBe(true);
      const svg = text(path);
      expect(svg, path).toContain(`<title>iGARO status: ${m.word}</title>`);
      expect(svg, path).toContain(`viewBox="0 0 ${m.width.toFixed(2)} 56.00"`);
      expect(svg, path).toContain(`fill="${m.colour}"`);
      expect(svg.replace('xmlns="http://www.w3.org/2000/svg"', ''), path).not.toMatch(/https?:\/\/|<image|<script|<text|font-family/);
      expect(svg, path).toContain('stroke="#fff"');
      expect(svg, path).toContain('rx="28.0"');
    }
  });
  it('copies the kit badges unchanged and uses exactly the kit status colours', () => {
    for (const k of Object.keys(KIT_COLOURS) as (keyof typeof KIT_COLOURS)[]) {
      const copy = readFileSync(join(web, `public/brand/status/status-${k}.svg`));
      expect(copy.equals(readFileSync(join(kit, `06-badges/status-${k}.svg`))), k).toBe(true);
      expect(STATUS_MARKS[k].colour).toBe(KIT_COLOURS[k]);
    }
    expect(STATUS_MARKS['verification-failed'].colour).toBe(KIT_COLOURS.revoked);
    expect(STATUS_MARKS['not-found'].colour).toBe(KIT_COLOURS.expired);
    expect(STATUS_MARKS['valid-with-warning'].colour).toBe(KIT_COLOURS.suspended);
  });
  it('keeps white text on every badge colour at 4.5:1 or better', () => {
    for (const m of Object.values(STATUS_MARKS)) expect(contrastRatio('#ffffff', m.colour), m.word).toBeGreaterThanOrEqual(4.5);
  });
  it('uses the same colour tokens in the app theme', () => {
    const css = text('src/app/globals.css');
    for (const [k, v] of Object.entries(KIT_COLOURS)) expect(css).toContain(`--color-status-${k}: ${v.toLowerCase()}`);
  });
});

describe('/v/:token renders the badge and the real-text status word for every outcome', () => {
  for (const result of RESULTS) {
    it(result, async () => {
      const html = await renderVerify(result);
      const mark = markForResult(result);
      expect(mark.word).toBe(WORDS[result]);
      // the badge image: same-origin, alt text is the word
      expect(html).toContain(`src="/brand/status/${mark.file}.svg"`);
      expect(html).toContain(`alt="${WORDS[result]}"`);
      // the status word is also real text in the heading
      const h1 = html.match(/<h1[^>]*id="result-label"[^>]*>([^<]*)<\/h1>/);
      expect(h1?.[1]).toBe(RESULT_VIEWS[result].label);
      // the large matching icon is decorative and uses currentColor
      expect(html).toContain(`data-status-icon="${mark.icon}"`);
      expect(html).toMatch(/<svg[^>]*stroke="currentColor"[^>]*aria-hidden="true"/);
      // no text-character marks left, and nothing remote
      expect(html).not.toMatch(/[✓✕⏸↻⌛⚠]/);
      expect(html).not.toMatch(/(?:src|href)="https?:/);
      // the result is never themed by the institution (ADR 0052 R5)
      const banner = html.match(/<section[^>]*aria-labelledby="result-label"[^>]*>/)![0];
      expect(banner).toMatch(/border-status-/);
      expect(banner).not.toMatch(/brand/);
      // no brand pattern on the result page
      expect(html).not.toContain('data-brand-pattern');
    });
  }
  it('T-092: one heading names the result, the visible banner has the summary only, no navy anywhere', async () => {
    for (const result of RESULTS) {
      const html = await renderVerify(result);
      expect(html.match(/<h1\b/g)).toHaveLength(1);
      expect(html).toMatch(/<h1[^>]*class="sr-only"[^>]*id="result-label"|<h1[^>]*id="result-label"[^>]*class="sr-only"/);
      // the status word is never repeated as large visible text
      expect(html).not.toMatch(/text-3xl/);
      expect(html).toContain(RESULT_VIEWS[result].summary);
      expect(html).not.toMatch(/#1e3a8a/i);
    }
  });
  it('T-092: results with no institution use the iGARO Ink header with the reversed logo', async () => {
    const html = await renderVerify('NOT_FOUND');
    expect(html).toContain('data-igaro-header');
    expect(html).toContain('bg-[#17181C]');
    expect(html).toContain('/brand/logo/igaro-horizontal-reversed.svg');
    expect(html).not.toContain('brand-bar');
  });
  it('shows the replacement link for SUPERSEDED and keeps the wording', async () => {
    const html = await renderVerify('SUPERSEDED');
    expect(html).toContain('View the replacement credential');
    expect(html).toContain('Replaced by a newer credential. This one is no longer current.');
  });
  it('shows a status colour border from the kit, text in Ink, on white', () => {
    for (const r of RESULTS) {
      expect(RESULT_VIEWS[r].classes).toContain('bg-white');
      expect(RESULT_VIEWS[r].classes).toContain('text-igaro-ink');
      expect(contrastRatio('#17181c', '#ffffff')).toBeGreaterThanOrEqual(4.5);
      expect(contrastRatio(RESULT_VIEWS[r].mark.colour, '#ffffff'), r).toBeGreaterThanOrEqual(4.5);
    }
  });
  it('does not show a status mark for CANNOT VERIFY RIGHT NOW (it is not a result)', async () => {
    vi.stubGlobal('fetch', async () => new Response('{}', { status: 500 }));
    const html = renderToStaticMarkup(await VerifyPage({ params: Promise.resolve({ token: TOKEN }) }));
    expect(html).toContain('CANNOT VERIFY RIGHT NOW');
    expect(html).not.toContain('/brand/status/');
  });
});

describe('/h/:token shows the same marks', () => {
  const holder = (status: string) => ({
    holder: { fullName: 'Amina Yusuf' },
    institution: { name: 'East Africa University', slug: 'eau', cardTitle: 'EAU', primaryColor: '#112233', secondaryColor: '#445566' },
    credentials: [
      {
        status,
        type: { code: 'DEG', name: 'Degree', kind: 'CERT' },
        issuedAt: '2026-01-01T00:00:00.000Z',
        expiresAt: null,
        verificationToken: TOKEN,
        links: {},
      },
    ],
  });
  for (const [status, word] of [
    ['SUSPENDED', 'SUSPENDED'],
    ['REVOKED', 'REVOKED'],
    ['SUPERSEDED', 'SUPERSEDED'],
    ['EXPIRED', 'EXPIRED'],
  ] as const) {
    it(status, async () => {
      vi.stubGlobal('fetch', async () => new Response(JSON.stringify(holder(status)), { status: 200 }));
      const html = renderToStaticMarkup(await HolderPage({ params: Promise.resolve({ token: TOKEN }) }));
      expect(html).toContain(`alt="${word}"`);
      expect(html).toContain(`src="/brand/status/${markForCredentialStatus(status)!.file}.svg"`);
      expect(html).toMatch(/<dt[^>]*>Status<\/dt>/);
      expect(html).not.toContain('data-brand-pattern');
    });
  }
  it('ACTIVE never shows a VERIFIED mark on the holder page (no signature check there)', async () => {
    expect(markForCredentialStatus('ACTIVE')).toBeNull();
    vi.stubGlobal('fetch', async () => new Response(JSON.stringify(holder('ACTIVE')), { status: 200 }));
    const html = renderToStaticMarkup(await HolderPage({ params: Promise.resolve({ token: TOKEN }) }));
    expect(html).not.toContain('VERIFIED');
    expect(html).not.toContain('/brand/status/');
  });
  it('has no mark for an unknown status', () => {
    expect(markForCredentialStatus('DRAFT')).toBeNull();
  });
});

describe('dashboard', () => {
  it('status chips use the kit status icons in a pill', () => {
    for (const [status, icon] of [
      ['ACTIVE', 'verified'],
      ['SUSPENDED', 'suspended'],
      ['REVOKED', 'revoked'],
      ['EXPIRED', 'expired'],
      ['SUPERSEDED', 'superseded'],
    ] as const) {
      expect(statusIcon(status)).toBe(icon);
      const html = renderToStaticMarkup(<StatusChip status={status} />);
      expect(html).toContain(`data-icon="${icon}"`);
      expect(html).toContain('rounded-full');
      expect(html).toContain(status);
    }
  });
  it('overview tiles and lists use the chip and the shared empty state', () => {
    expect(text('src/app/dashboard/overview-cards.tsx')).toMatch(/<StatusChip status=\{s\}/);
    expect(text('src/app/dashboard/overview-cards.tsx')).toContain('<EmptyState>');
  });
});

describe('trust badge section (Branding)', () => {
  it('previews, downloads SVG and PNG, same-origin, no tracking', () => {
    const html = renderToStaticMarkup(<TrustBadgeSection />);
    expect(html).toContain('Trust badge for your website');
    for (const b of TRUST_BADGES) {
      for (const ext of ['svg', 'png']) {
        const href = `/brand/trust/trust-badge-${b.id}.${ext}`;
        expect(html).toContain(`href="${href}"`);
        expect(existsSync(join(web, 'public', href)), href).toBe(true);
        expect(readFileSync(join(web, 'public', href)).equals(readFileSync(join(kit, `06-badges/trust-badge-${b.id}.${ext}`)))).toBe(true);
      }
    }
    expect(html).toContain('alt="Credentials secured by iGARO"');
    expect(html).not.toMatch(/(?:src|href)="https?:/);
    expect(text('src/app/dashboard/branding/page.tsx')).toContain('<TrustBadgeSection />');
  });
});

describe('patterns and stacked logo', () => {
  it('pattern band is decorative, same-origin, and only on login, invite, reset, empty states and error pages', () => {
    expect(renderToStaticMarkup(<PatternBand />)).toContain('aria-hidden="true"');
    const css = text('src/app/globals.css');
    expect(css).toContain("url('/brand/patterns/pattern-tile-seamless-ink.svg')");
    expect(css).toContain("url('/brand/patterns/pattern-tile-seamless-white.svg')");
    expect(css).toMatch(/\.brand-pattern \{[^}]*opacity: 0\.5/);
    expect(text('src/components/ui.tsx')).toMatch(/<PatternBand className="mt-6 h-20" \/>/);
    for (const p of ['src/app/v/[token]/page.tsx', 'src/app/h/[token]/page.tsx', 'src/lib/verify.ts']) {
      expect(text(p), p).not.toMatch(/PatternBand|brand-pattern|\/brand\/patterns/);
    }
  });
  it('stacked logo shows in the phone drawer header and on the 404 page, alt iGARO', () => {
    expect(text('src/components/dashboard-shell.tsx')).toMatch(/md:hidden[^\n]*\n\s*<BrandLogo variant="stacked"/);
    const html = renderToStaticMarkup(<NotFound />);
    expect(html).toContain('/brand/logo/igaro-stacked-full-colour.svg');
    expect(html).toContain('/brand/logo/igaro-stacked-reversed.svg');
    expect(html).toContain('alt="iGARO"');
    const logo = renderToStaticMarkup(<BrandLogo variant="stacked" />);
    expect(logo).toContain('logo-on-light');
    expect(logo).toContain('logo-on-dark');
    expect(text('src/app/error.tsx')).toContain('variant="stacked"');
  });
});

describe('no remote asset URLs, no white text on amber', () => {
  it('has none in the new sources', () => {
    for (const p of [
      'src/lib/status-marks.ts',
      'src/components/status-mark.tsx',
      'src/components/trust-badge-section.tsx',
      'src/app/not-found.tsx',
      'src/app/error.tsx',
    ]) {
      expect(text(p), p).not.toMatch(/https?:\/\//);
      expect(text(p), p).not.toMatch(/bg-igaro-amber[^"'`]*text-white/);
    }
  });
});
