// T-070: brand assets are served from the app itself and no font is fetched from a third party.
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { buildCsp } from './lib/csp';

const web = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const src = join(web, 'src');
const read = (p: string) => readFileSync(join(web, p));
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47]);

function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) walk(p, out);
    else if (/\.(tsx?|css|mjs)$/.test(name) && !/\.test\./.test(name)) out.push(p);
  }
  return out;
}

describe('brand assets', () => {
  it('serves the logo and icons from the app (public/) and matches docs/brand', () => {
    for (const f of ['igaro-logo.png', 'igaro-icon.png', 'igaro-icon-512.png']) {
      const buf = read(`public/${f}`);
      expect(buf.subarray(0, 4).equals(PNG)).toBe(true);
      expect(buf.equals(readFileSync(join(web, '../../docs/brand', f)))).toBe(true);
    }
  });

  it('has favicon and app icon via the App Router file conventions', () => {
    for (const f of ['icon.png', 'apple-icon.png']) {
      expect(read(`src/app/${f}`).subarray(0, 4).equals(PNG)).toBe(true);
    }
  });

  it('shows the logo on the login shell and dashboard, and the footer mark on public pages', () => {
    expect(read('src/components/ui.tsx').toString()).toContain('/igaro-logo.png');
    expect(read('src/components/dashboard-shell.tsx').toString()).toContain('/igaro-icon.png');
    expect(read('src/components/ui.tsx').toString()).toContain('<BrandLogo className="h-10 w-auto"');
    expect(read('src/app/v/[token]/page.tsx').toString()).toContain('<VerifiedByIgaro');
    expect(read('src/app/h/[token]/page.tsx').toString()).toContain('<VerifiedByIgaro');
  });
});

describe('footer wording (ADR 0051)', () => {
  it('never says "Verified" in the footer, which shows on failed results too', () => {
    const ui = read('src/components/ui.tsx').toString();
    const m = ui.match(/export function VerifiedByIgaro\(\)[\s\S]*?\n}\n/);
    expect(m).not.toBeNull();
    const jsx = m![0].split('return')[1] ?? '';
    expect(jsx).toContain('Verification service by');
    expect(jsx).not.toMatch(/Verified by/i);
  });
});

describe('theme', () => {
  it('defines the brand colours and uses grey text on orange buttons', () => {
    const css = read('src/app/globals.css').toString();
    expect(css).toContain('--color-igaro-orange: #fbb03c');
    expect(css).toContain('--color-igaro-grey: #4d4d4d');
    // The primary button is a theme token pair: orange fill, grey text (T-073).
    expect(css).toContain('--btn-primary: #fbb03c');
    expect(css).toContain('--btn-primary-fg: #4d4d4d');
    expect(read('src/components/ui.tsx').toString()).toMatch(/primary: '[^']*bg-btn-primary[^']*text-btn-primary-fg/);
  });

  it('never uses brand orange as a text colour', () => {
    for (const f of walk(src)) {
      expect(readFileSync(f, 'utf8'), f).not.toMatch(/\btext-igaro-orange\b|\btext-\[#fbb03c\]/i);
    }
  });
});

describe('fonts', () => {
  it('bundles Montserrat via next/font/local and never requests Google', () => {
    const layout = read('src/app/layout.tsx').toString();
    expect(layout).toContain("from 'next/font/local'");
    expect(layout).not.toContain('next/font/google');
    for (const f of walk(src)) {
      expect(readFileSync(f, 'utf8'), f).not.toMatch(/fonts\.googleapis\.com|fonts\.gstatic\.com/);
    }
    for (const p of ['400', '600', '700']) {
      expect(existsSync(join(web, `node_modules/@fontsource/montserrat/files/montserrat-latin-${p}-normal.woff2`))).toBe(true);
    }
  });

  it('keeps the CSP font-src and style-src same-origin', () => {
    const csp = buildCsp('n');
    expect(csp).toContain("font-src 'self'");
    expect(csp).not.toMatch(/googleapis|gstatic/);
  });
});
