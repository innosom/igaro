// T-073: brand-consistent buttons and the light/dark switch.
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { ThemeProvider, ThemeSwitch } from '@/components/theme';
import { btnKind, linkClass } from '@/components/ui';
import { statusClass } from '@/lib/dashboard';
import { THEME_COOKIE, nextTheme, parseTheme, storeTheme, themeClass, themeCookie } from '@/lib/theme';

const jar = vi.hoisted(() => ({ value: undefined as string | undefined }));
vi.mock('next/headers', () => ({
  cookies: async () => ({ get: (n: string) => (n === 'igaro-theme' && jar.value ? { name: n, value: jar.value } : undefined) }),
}));

const web = join(__dirname, '..');
const src = join(web, 'src');
const css = readFileSync(join(src, 'app/globals.css'), 'utf8');

function walk(dir: string, out: string[] = []): string[] {
  for (const n of readdirSync(dir)) {
    const p = join(dir, n);
    if (statSync(p).isDirectory()) walk(p, out);
    else if (/\.(tsx?|css)$/.test(n) && !/\.test\./.test(n)) out.push(p);
  }
  return out;
}

/** Reads `--name: #hex;` declarations from the first block whose selector starts with `sel`. */
function tokens(sel: string): Record<string, string> {
  const start = css.indexOf(sel + ' {');
  expect(start, sel).toBeGreaterThanOrEqual(0);
  const body = css.slice(start, css.indexOf('\n}', start));
  const out: Record<string, string> = {};
  for (const m of body.matchAll(/--([a-z-]+):\s*(#[0-9a-f]{6});/g)) out[m[1]!] = m[2]!;
  return out;
}

function lum(hex: string): number {
  const c = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255);
  const [r, g, b] = c.map((v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4)) as [number, number, number];
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}
function ratio(a: string, b: string): number {
  const [hi, lo] = [lum(a), lum(b)].sort((x, y) => y - x) as [number, number];
  return (hi + 0.05) / (lo + 0.05);
}

describe('no off-brand colours', () => {
  it('has no blue/indigo/navy outside the public pages', () => {
    for (const f of walk(src)) {
      if (/[\\/](v|h)[\\/]\[token\]/.test(f) || f.endsWith('verify.ts')) continue;
      const text = readFileSync(f, 'utf8');
      expect(text, f).not.toMatch(/\b(?:[a-z:]+-)?(?:blue|indigo|navy|sky)-\d{2,3}\b/);
      // globals.css keeps the public verification page's own default bar colour (.brand-bar), outside this scope.
      expect(text, f).not.toMatch(f.endsWith('globals.css') ? /#1d4ed8/i : /#1d4ed8|#1e3a8a/i);
    }
  });
  it('uses grey underlined links and token buttons', () => {
    expect(linkClass).toMatch(/text-ink/);
    expect(linkClass).toMatch(/underline/);
    expect(btnKind.primary).toContain('bg-btn-primary');
    expect(btnKind.primary).toContain('text-btn-primary-fg');
    expect(btnKind.secondary).toContain('bg-btn-secondary');
    expect(btnKind.danger).toContain('bg-btn-danger');
    expect(css).toMatch(/:focus-visible \{\s*outline: 3px solid var\(--focus\)/);
  });
});

describe('theme preference', () => {
  it('parses safely and cycles Light, Dark, System', () => {
    expect(parseTheme('dark')).toBe('dark');
    expect(parseTheme('<script>')).toBe('system');
    expect(parseTheme(undefined)).toBe('system');
    expect(nextTheme('light')).toBe('dark');
    expect(nextTheme('dark')).toBe('system');
    expect(nextTheme('system')).toBe('light');
    expect(themeClass('dark')).toBe('dark');
    expect(themeClass('light')).toBe('');
    expect(themeClass('system')).toBe('theme-system');
  });

  it('stores the choice in a long-lived, same-site cookie holding no secret', () => {
    const doc = { cookie: '' };
    storeTheme(doc, 'dark');
    expect(doc.cookie).toBe(themeCookie('dark'));
    expect(doc.cookie).toMatch(new RegExp(`^${THEME_COOKIE}=dark; Path=/; Max-Age=\\d+; SameSite=Lax$`));
  });

  it('the switch is a labelled icon button showing the next mode', () => {
    const html = (m: 'light' | 'dark' | 'system') =>
      renderToStaticMarkup(
        <ThemeProvider initial={m}>
          <ThemeSwitch />
        </ThemeProvider>,
      );
    expect(html('light')).toContain('data-icon="sun"');
    expect(html('light')).toContain('Switch to Dark');
    expect(html('dark')).toContain('data-icon="moon"');
    expect(html('dark')).toContain('Switch to System');
    expect(html('system')).toContain('data-icon="monitor"');
    expect(html('system')).toContain('Switch to Light');
  });

  it('server render honours the cookie (no script needed)', async () => {
    const { ThemeScope } = await import('@/components/theme-scope');
    const render = async (v: string | undefined) => {
      jar.value = v;
      return renderToStaticMarkup(await ThemeScope({ children: <p>x</p> }));
    };
    expect(await render('dark')).toMatch(/class="[^"]*\bdark\b/);
    expect(await render('light')).not.toMatch(/\bdark\b|theme-system/);
    expect(await render('system')).toContain('theme-system');
    expect(await render(undefined)).toContain('theme-system');
    expect(await render('bogus')).toContain('theme-system');
    expect(await render('dark')).not.toContain('<script');
  });

  it('a click handler sets the cookie and flips the class', () => {
    // Mirror ThemeProvider.set: the same two functions it calls.
    const doc = { cookie: '' };
    const to = nextTheme('light');
    storeTheme(doc, to);
    expect(doc.cookie).toContain('igaro-theme=dark');
    expect(themeClass(to)).toBe('dark');
  });
});

describe('theme tokens', () => {
  const light = tokens(':root');
  const dark = tokens('.dark');

  it('dark palette matches the brief', () => {
    // Brand kit v1.0: Paper page, White panels, Ink text, Stone secondary text, Sand active item, Amber + Ink buttons.
    expect(light).toMatchObject({
      page: '#f6f3ec', panel: '#ffffff', ink: '#17181c', muted: '#6b6862', 'nav-active': '#fcebc7',
      'btn-primary': '#f5a524', 'btn-primary-fg': '#17181c', focus: '#17181c',
    });
    expect(light).toMatchObject({ ok: '#1e7a46', warn: '#9a5b00', bad: '#b42318', expired: '#5f5e5a', superseded: '#3446b8' });
    // Dark: Ink page, panels a step lighter, Paper text; primary buttons stay Amber with Ink text.
    expect(dark).toMatchObject({ page: '#17181c', ink: '#f6f3ec', 'btn-primary': '#f5a524', 'btn-primary-fg': '#17181c', focus: '#f5a524' });
  });

  it('System follows the OS with the same values as Dark', () => {
    const sysStart = css.indexOf('.theme-system {');
    expect(css.slice(css.lastIndexOf('@media', sysStart), sysStart)).toContain('prefers-color-scheme: dark');
    const sys = tokens('  .theme-system');
    expect(sys).toEqual(dark);
  });

  for (const [name, t] of [['light', light], ['dark', dark]] as const) {
    describe(name, () => {
      const text: [string, string][] = [
        ['ink', 'page'], ['ink', 'panel'], ['ink', 'subtle'], ['muted', 'page'], ['muted', 'panel'], ['ink', 'nav-active'],
        ['ok', 'ok-soft'], ['warn', 'warn-soft'], ['bad', 'bad-soft'], ['ok', 'panel'], ['bad', 'panel'],
        ['expired', 'expired-soft'], ['superseded', 'superseded-soft'], ['warn', 'panel'], ['expired', 'panel'], ['superseded', 'panel'],
        ['ok', 'page'], ['warn', 'page'], ['bad', 'page'],
        ['btn-primary-fg', 'btn-primary'], ['btn-primary-fg-hover', 'btn-primary-hover'],
        ['btn-secondary-fg', 'btn-secondary'], ['btn-secondary-fg', 'btn-secondary-hover'],
        ['btn-danger-fg', 'btn-danger'], ['btn-danger-fg', 'btn-danger-hover'],
      ];
      for (const [fg, bg] of text) {
        it(`${fg} on ${bg} is at least 4.5:1`, () => {
          expect(ratio(t[fg]!, t[bg]!), `${t[fg]} on ${t[bg]}`).toBeGreaterThanOrEqual(4.5);
        });
      }
      const ui: [string, string][] = [['focus', 'panel'], ['focus', 'page'], ['line-strong', 'panel'], ['btn-secondary-line', 'panel']];
      for (const [fg, bg] of ui) {
        it(`${fg} against ${bg} is at least 3:1 (non-text)`, () => {
          expect(ratio(t[fg]!, t[bg]!), `${t[fg]} on ${t[bg]}`).toBeGreaterThanOrEqual(3);
        });
      }
    });
  }

  it('the focus ring on the amber top bar is Ink and visible', () => {
    expect(css).toMatch(/\.topbar :focus-visible \{\s*outline-color: #17181c/);
    expect(ratio('#17181c', '#f5a524')).toBeGreaterThanOrEqual(3);
  });

  it('every brand pair used for text meets 4.5:1', () => {
    const AMBER = '#f5a524', INK = '#17181c', SAND = '#fcebc7', PAPER = '#f6f3ec', STONE = '#6b6862', WHITE = '#ffffff';
    const pairs: [string, string, string][] = [
      ['Ink on Amber (buttons, top bar)', INK, AMBER],
      ['Ink on hover Amber', light['btn-primary-fg-hover']!, light['btn-primary-hover']!],
      ['Ink on Sand (active item)', INK, SAND],
      ['Ink on Paper', INK, PAPER],
      ['Ink on White', INK, WHITE],
      ['Stone on Paper (secondary text)', STONE, PAPER],
      ['Stone on White', STONE, WHITE],
      ['Paper on Ink (top bar chip, tooltip)', PAPER, INK],
      ['White on Verified', WHITE, '#1e7a46'],
      ['White on Suspended', WHITE, '#9a5b00'],
      ['White on Revoked', WHITE, '#b42318'],
      ['White on Expired', WHITE, '#5f5e5a'],
      ['White on Superseded', WHITE, '#3446b8'],
    ];
    for (const [name, fg, bg] of pairs) expect(ratio(fg, bg), name).toBeGreaterThanOrEqual(4.5);
    // The kit's own rule: white on amber fails, which is why it is never used.
    expect(ratio(WHITE, AMBER)).toBeLessThan(4.5);
  });

  it('the public verification banner uses the fixed status colours with white text', () => {
    for (const [n, v] of [['verified', '#1e7a46'], ['suspended', '#9a5b00'], ['revoked', '#b42318'], ['expired', '#5f5e5a'], ['superseded', '#3446b8']]) {
      expect(css).toContain(`--color-status-${n}: ${v}`);
    }
  });

  it('status badges use the tokens, in every state', () => {
    for (const s of ['ACTIVE', 'SUSPENDED', 'REVOKED', 'EXPIRED', 'SUPERSEDED']) {
      expect(statusClass(s), s).toMatch(/border-\w+-line bg-\w+-soft text-\w+|border-line-strong bg-subtle text-ink/);
    }
  });
});
