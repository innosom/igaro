// T-070 / T-080: iGARO brand kit v1.0 is applied, served from the app itself, and nothing is fetched from a third party.
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { BrandLogo, LOGO_FILES, VerifiedByIgaro } from '@/components/ui';
import { buildCsp } from './lib/csp';

vi.mock('next/headers', () => ({ cookies: async () => ({ get: () => undefined }) }));

const web = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const src = join(web, 'src');
const kit = join(web, '../../docs/brand/v1.0');
const read = (p: string) => readFileSync(join(web, p));
const text = (p: string) => read(p).toString();
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47]);

function walk(dir: string, accept: RegExp, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) walk(p, accept, out);
    else if (accept.test(name)) out.push(p);
  }
  return out;
}

const FAVICONS = [
  'apple-touch-icon.png',
  'favicon-32x32.png',
  'favicon-16x16.png',
  'site.webmanifest',
  'maskable-icon-512x512.png',
  'android-chrome-192x192.png',
  'android-chrome-512x512.png',
  'favicon.svg',
  'favicon.ico',
  'app-icon-1024.png',
];
const FONT_FILES = [
  ...['Medium', 'SemiBold', 'Bold', 'ExtraBold'].map((w) => `Urbanist/Urbanist-${w}.ttf`),
  ...['Regular', 'Medium', 'SemiBold', 'Bold'].map((w) => `Inter/Inter-${w}.ttf`),
  'Urbanist/OFL-LICENSE.txt',
  'Inter/OFL-LICENSE.txt',
];

describe('brand assets are served from the app and match docs/brand/v1.0', () => {
  it('has the favicons, manifest and app icons in the public root', () => {
    for (const f of FAVICONS) {
      expect(read(`public/${f}`).equals(readFileSync(join(kit, '02-app-icons-favicons', f))), f).toBe(true);
    }
    expect(read('public/apple-touch-icon.png').subarray(0, 4).equals(PNG)).toBe(true);
  });

  it('serves the link-preview image at 1200x630', () => {
    const buf = read('public/igaro-og-link-preview-1200x630.png');
    expect(buf.subarray(0, 4).equals(PNG)).toBe(true);
    expect(buf.readUInt32BE(16)).toBe(1200);
    expect(buf.readUInt32BE(20)).toBe(630);
    expect(buf.equals(readFileSync(join(kit, '03-social/igaro-og-link-preview-1200x630.png')))).toBe(true);
  });

  it('has every logo file the app uses, identical to the kit, as SVG', () => {
    for (const [name, f] of Object.entries(LOGO_FILES)) {
      const file = read(`public${f.src}`);
      expect(file.toString().startsWith('<svg'), name).toBe(true);
      const kitFile = f.src.replace('/brand/logo/', '');
      const dir = kitFile.includes('horizontal') ? 'horizontal' : kitFile.includes('symbol') ? 'symbol' : 'wordmark';
      expect(file.equals(readFileSync(join(kit, '01-logo', dir, 'svg', kitFile))), name).toBe(true);
    }
  });

  it('deleted the old png logos and the old app-router icons', () => {
    for (const f of ['public/igaro-logo.png', 'public/igaro-icon.png', 'public/igaro-icon-512.png', 'src/app/icon.png', 'src/app/apple-icon.png']) {
      expect(existsSync(join(web, f)), f).toBe(false);
    }
  });

  it('the web manifest names iGARO, uses Ink as theme colour and Paper as background, and its icons exist', () => {
    const m = JSON.parse(text('public/site.webmanifest')) as {
      name: string;
      theme_color: string;
      background_color: string;
      icons: { src: string }[];
    };
    expect(m.name).toBe('iGARO');
    expect(m.theme_color).toBe('#17181C');
    expect(m.background_color).toBe('#F6F3EC');
    for (const i of m.icons) expect(existsSync(join(web, 'public', i.src)), i.src).toBe(true);
  });
});

describe('metadata (head snippet from the kit, through the Metadata API)', () => {
  const layout = text('src/app/layout.tsx');
  it('declares icons, manifest, theme colour and a generic link preview', () => {
    expect(layout).toContain("'/favicon.ico'");
    expect(layout).toContain("'/favicon.svg'");
    expect(layout).toContain("apple: '/apple-touch-icon.png'");
    expect(layout).toContain("manifest: '/site.webmanifest'");
    expect(layout).toContain("themeColor: '#17181C'");
    expect(layout).toContain("const OG_IMAGE = '/igaro-og-link-preview-1200x630.png'");
    expect(layout).toMatch(/openGraph: \{[\s\S]*images: \[\{ url: OG_IMAGE/);
    expect(layout).toMatch(/twitter: \{[\s\S]*images: \[OG_IMAGE\]/);
    expect(layout).toContain('iGARO: credentials anyone can trust, in one scan.');
  });
  it('keeps the public pages free of per-credential preview data and noindex', () => {
    for (const p of ['src/app/v/[token]/page.tsx', 'src/app/h/[token]/page.tsx']) {
      const page = text(p);
      expect(page, p).not.toMatch(/openGraph|twitter|generateMetadata/);
      expect(page, p).toMatch(/robots: \{ index: false/);
      expect(page, p).toContain("referrer: 'no-referrer'");
    }
    expect(layout).not.toMatch(/generateMetadata/);
  });
});

describe('logos', () => {
  it('renders each variant from the app with alt "iGARO", scaled by height', () => {
    const cases: [Parameters<typeof BrandLogo>[0]['variant'], string][] = [
      ['on-amber', '/brand/logo/igaro-horizontal-on-amber.svg'],
      ['full-colour', '/brand/logo/igaro-horizontal-full-colour.svg'],
      ['reversed', '/brand/logo/igaro-horizontal-reversed.svg'],
      ['symbol', '/brand/logo/igaro-symbol-full-colour.svg'],
      ['symbol-small', '/brand/logo/igaro-symbol-small-size.svg'],
      ['symbol-on-amber', '/brand/logo/igaro-symbol-on-amber.svg'],
    ];
    for (const [variant, file] of cases) {
      const html = renderToStaticMarkup(BrandLogo({ variant, className: 'h-8 w-auto' }));
      expect(html, variant).toContain(`src="${file}"`);
      expect(html, variant).toContain('alt="iGARO"');
      expect(html, variant).toContain('h-8 w-auto');
      expect(html, variant).not.toMatch(/https?:\/\//);
    }
  });
  it('auto shows the full-colour lockup on light and the reversed one on dark', () => {
    const html = renderToStaticMarkup(BrandLogo({ variant: 'auto' }));
    expect(html).toContain('igaro-horizontal-full-colour.svg');
    expect(html).toContain('igaro-horizontal-reversed.svg');
    expect(html).toMatch(/logo-on-light/);
    expect(html).toMatch(/logo-on-dark/);
    const css = text('src/app/globals.css');
    expect(css).toMatch(/\.dark \.logo-on-light \{\s*display: none/);
    expect(css).toMatch(/\.theme-system \.logo-on-dark/);
  });
  it('uses the on-amber lockup in the top bar, the symbol on phones, and the full-colour lockup on login pages', () => {
    const shell = text('src/components/dashboard-shell.tsx');
    expect(shell).toContain('variant="on-amber"');
    expect(shell).toContain('variant="symbol-on-amber"');
    expect(text('src/components/ui.tsx')).toContain('<BrandLogo variant="auto" className="h-10 w-auto"');
  });
  it('shows the symbol and the wordmark in the public footer, Ink text, ADR 0051 wording', () => {
    const html = renderToStaticMarkup(VerifiedByIgaro());
    expect(html).toContain('igaro-symbol-full-colour.svg');
    expect(html).toContain('igaro-wordmark-full-colour.svg');
    expect(html).toContain('Verification service by');
    expect(html).toContain('text-igaro-ink');
    expect(html).not.toMatch(/Verified by/i);
    expect(text('src/app/v/[token]/page.tsx')).toContain('<VerifiedByIgaro');
    expect(text('src/app/h/[token]/page.tsx')).toContain('<VerifiedByIgaro');
  });
});

describe('footer wording (ADR 0051)', () => {
  it('never says "Verified" in the footer, which shows on failed results too', () => {
    const ui = text('src/components/ui.tsx');
    const m = ui.match(/export function VerifiedByIgaro\(\)[\s\S]*?\n}\n/);
    expect(m).not.toBeNull();
    const jsx = m![0].split('return')[1] ?? '';
    expect(jsx).toContain('Verification service by');
    expect(jsx).not.toMatch(/Verified by/i);
  });
});

describe('fonts', () => {
  const layout = text('src/app/layout.tsx');
  it('bundles Urbanist and Inter via next/font/local, with the OFL licences next to them', () => {
    expect(layout).toContain("from 'next/font/local'");
    expect(layout).not.toContain('next/font/google');
    for (const f of FONT_FILES) {
      expect(read(`src/fonts/${f}`).equals(readFileSync(join(kit, '09-fonts', f))), f).toBe(true);
      expect(layout.includes(`../fonts/${f}`) || f.endsWith('.txt'), f).toBe(true);
    }
    expect(text('src/fonts/Inter/OFL-LICENSE.txt')).toContain('SIL OPEN FONT LICENSE');
    expect(text('src/fonts/Urbanist/OFL-LICENSE.txt')).toContain('SIL OPEN FONT LICENSE');
    for (const w of ["'500'", "'600'", "'700'", "'800'", "'400'"]) expect(layout).toContain(`weight: ${w}`);
    expect(layout).toContain("fallback: ['Arial'");
  });
  it('uses Urbanist for headings and Inter for body with the kit type scale', () => {
    const css = text('src/app/globals.css');
    expect(css).toContain('--font-sans: var(--font-inter)');
    expect(css).toContain('--font-display: var(--font-urbanist)');
    expect(css).toMatch(/h1 \{[^}]*line-height: 1\.1/);
    expect(css).toMatch(/h2 \{[^}]*font-size: 1\.625rem;[^}]*line-height: 1\.2/);
    expect(css).toMatch(/body \{[^}]*font-size: 1rem;[^}]*line-height: 1\.6/);
    expect(css).toMatch(/@utility text-label \{[^}]*letter-spacing: 0\.16em/);
  });
  it('keeps the CSP font-src, img-src and style-src same-origin', () => {
    const csp = buildCsp('n');
    expect(csp).toContain("font-src 'self'");
    expect(csp).toContain("img-src 'self' data: blob:");
    expect(csp).not.toMatch(/googleapis|gstatic|https?:/);
  });
});

describe('no external font or image requests', () => {
  const files = walk(src, /\.(tsx?|css|mjs)$/).filter((f) => !/\.test\./.test(f));
  it('has no Google Fonts and no remote image, font or stylesheet URL in the source', () => {
    for (const f of files) {
      const s = readFileSync(f, 'utf8');
      expect(s, f).not.toMatch(/fonts\.googleapis\.com|fonts\.gstatic\.com|next\/font\/google/);
      expect(s, f).not.toMatch(/<img[^>]*src=["'{]+\s*["'`]?https?:/);
      expect(s, f).not.toMatch(/url\(\s*["']?https?:|@import\s+(url\()?["']?https?:/);
    }
  });
  it('has self-contained SVG and manifest files (no remote references)', () => {
    const assets = walk(join(web, 'public'), /\.(svg|webmanifest)$/);
    expect(assets.length).toBeGreaterThan(8);
    for (const f of assets) {
      const s = readFileSync(f, 'utf8').replace(/xmlns="http:\/\/www\.w3\.org\/2000\/svg"/g, '');
      expect(s, relative(web, f)).not.toMatch(/https?:\/\//);
      expect(s, relative(web, f)).not.toMatch(/<image\b|<script\b|xlink:href/);
    }
  });
});

// The brand kit replaced these. They are built from parts so this file does not trip its own search.
const OLD = ['fb' + 'b03c', 'fe' + 'ebcb', '4d' + '4d4d', 'f5' + 'f5f5'];
const OLD_COLOURS = new RegExp(`#(?:${OLD.join('|')})\\b`, 'i');
const OLD_FONT = new RegExp('mont' + 'serrat', 'i');
const OLD_UTILITIES = /\bigaro-(?:orange|grey|light)\b|\/igaro-(?:logo|icon)(?:-512)?\.png/;

describe('no old brand left in apps/web', () => {
  const self = join(src, 'brand.test.ts');
  const files = [
    ...walk(src, /\.(tsx?|css|mjs|json)$/),
    ...walk(join(web, 'public'), /\.(svg|webmanifest|json)$/),
    ...walk(join(web, 'scripts'), /\.mjs$/),
  ].filter((f) => f !== self);

  it('has none of the old colours, utilities or png logo paths', () => {
    expect(files.length).toBeGreaterThan(50);
    for (const f of files) {
      const s = readFileSync(f, 'utf8');
      expect(s, relative(web, f)).not.toMatch(OLD_COLOURS);
      expect(s, relative(web, f)).not.toMatch(OLD_UTILITIES);
    }
  });

  it('mentions the old typeface only as an institution font choice (card-design font id), never as iGARO styling', () => {
    // An institution may still pick that font for its own card or page (FONT_IDS in @igaro/card-design). Those two
    // lists are the only places it may appear, and they must be exactly the id and family entries.
    const allowed: Record<string, RegExp[]> = {
      'src/lib/studio.ts': [/^\s*\{ id: '\w+', label: '\w+', note: '[^']*', family: "'\w+'" \},$/],
      'src/lib/verify.ts': [/^\s*\w+: "'\w+'",$/],
    };
    for (const f of files) {
      const rel = relative(web, f).replaceAll('\\', '/');
      const lines = readFileSync(f, 'utf8').split('\n').filter((l) => OLD_FONT.test(l));
      const ok = allowed[rel] ?? [];
      for (const l of lines) expect(ok.some((re) => re.test(l)), `${rel}: ${l.trim()}`).toBe(true);
    }
    // The page font is Inter and Urbanist, whatever an institution chooses.
    expect(text('src/app/layout.tsx')).not.toMatch(OLD_FONT);
    expect(text('src/app/globals.css')).not.toMatch(OLD_FONT);
    expect(JSON.parse(text('package.json')).dependencies).not.toHaveProperty('@fontsource/' + 'mont' + 'serrat');
  });
});

describe('theme', () => {
  const css = text('src/app/globals.css');
  it('defines the brand colours and puts Ink text on Amber buttons', () => {
    for (const [n, v] of [['amber', 'f5a524'], ['ink', '17181c'], ['sand', 'fcebc7'], ['paper', 'f6f3ec'], ['stone', '6b6862']]) {
      expect(css).toContain(`--color-igaro-${n}: #${v}`);
    }
    expect(css).toContain('--btn-primary: #f5a524');
    expect(css).toContain('--btn-primary-fg: #17181c');
    expect(css).toContain('--nav-active: #fcebc7');
    expect(text('src/components/ui.tsx')).toMatch(/primary: '[^']*bg-btn-primary[^']*text-btn-primary-fg/);
  });
  it('defines the five status colours', () => {
    for (const [n, v] of [['verified', '1e7a46'], ['suspended', '9a5b00'], ['revoked', 'b42318'], ['expired', '5f5e5a'], ['superseded', '3446b8']]) {
      expect(css).toContain(`--color-status-${n}: #${v}`);
    }
  });
  it('never uses amber as a text colour and never puts white text on amber', () => {
    for (const f of walk(src, /\.(tsx?|css)$/).filter((x) => !/\.test\./.test(x))) {
      const s = readFileSync(f, 'utf8');
      expect(s, f).not.toMatch(/\btext-igaro-amber\b|\btext-\[#f5a524\]/i);
      expect(s, f).not.toMatch(/bg-igaro-amber[^"'`]*\btext-white\b|\btext-white\b[^"'`]*bg-igaro-amber/);
    }
  });
});
