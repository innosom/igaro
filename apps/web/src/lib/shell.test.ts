import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  COLLAPSE_KEY,
  MAIN_NAV,
  READY_LABEL,
  SETTINGS_NAV,
  isActive,
  navFor,
  readCollapsed,
  readyState,
  searchHref,
  writeCollapsed,
} from './shell';

const all = [...MAIN_NAV, ...SETTINGS_NAV];
const activeAt = (path: string) => all.filter((n) => isActive(n, path, all)).map((n) => n.label);

describe('nav', () => {
  it('institution admin gets main items then a settings group', () => {
    const g = navFor('INSTITUTION_ADMIN');
    expect(g.main.map((n) => n.label)).toEqual([
      'Overview',
      'Credentials',
      'Issue',
      'Holders',
      'Import',
      'Credential types',
      'Audit log',
    ]);
    expect(g.settings.map((n) => n.label)).toEqual(['Branding', 'Signing keys']);
  });
  it('platform admin gets only Institutions', () => {
    const g = navFor('PLATFORM_ADMIN');
    expect(g.main.map((n) => n.label)).toEqual(['Institutions']);
    expect(g.settings).toEqual([]);
  });
  it('marks exactly one item active (longest match)', () => {
    expect(activeAt('/dashboard')).toEqual(['Overview']);
    expect(activeAt('/dashboard/credentials')).toEqual(['Credentials']);
    expect(activeAt('/dashboard/credentials/abc-123')).toEqual(['Credentials']);
    expect(activeAt('/dashboard/credentials/new')).toEqual(['Issue']);
    expect(activeAt('/dashboard/keys')).toEqual(['Signing keys']);
    expect(activeAt('/dashboard/holders/9')).toEqual(['Holders']);
    expect(activeAt('/dashboard/credentials-evil')).toEqual([]);
  });
  it('platform nav item is active on its sub pages', () => {
    const p = navFor('PLATFORM_ADMIN').main;
    expect(isActive(p[0]!, '/dashboard/platform/xyz', p)).toBe(true);
  });
});

describe('collapse storage', () => {
  const mem = () => {
    const m = new Map<string, string>();
    return { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v) };
  };
  it('round-trips', () => {
    const s = mem();
    expect(readCollapsed(s)).toBe(false);
    writeCollapsed(s, true);
    expect(s.getItem(COLLAPSE_KEY)).toBe('1');
    expect(readCollapsed(s)).toBe(true);
    writeCollapsed(s, false);
    expect(readCollapsed(s)).toBe(false);
  });
  it('survives blocked or missing storage', () => {
    const bad = {
      getItem: () => {
        throw new Error('blocked');
      },
      setItem: () => {
        throw new Error('blocked');
      },
    };
    expect(readCollapsed(bad)).toBe(false);
    expect(() => writeCollapsed(bad, true)).not.toThrow();
    expect(readCollapsed(undefined)).toBe(false);
    expect(() => writeCollapsed(undefined, true)).not.toThrow();
  });
});

describe('ready state', () => {
  it('maps loading, ready and failure', () => {
    expect(readyState(undefined)).toBe('checking');
    expect(readyState({ status: 'ready', checks: {} })).toBe('running');
    expect(readyState(null)).toBe('problem');
    expect(readyState({ status: 'unavailable' })).toBe('problem');
    expect(readyState('ready')).toBe('problem');
  });
  it('labels', () => {
    expect(READY_LABEL).toEqual({
      checking: 'Checking...',
      running: 'System running',
      problem: 'Service problem',
    });
  });
});

describe('searchHref', () => {
  it('routes to the credential list with q', () => {
    expect(searchHref('Jane Doe')).toBe('/dashboard/credentials?q=Jane+Doe'.replace('+', '%20'));
    expect(searchHref('  IG-1 ')).toBe('/dashboard/credentials?q=IG-1');
    expect(searchHref('a&b=c#x')).toBe('/dashboard/credentials?q=a%26b%3Dc%23x');
  });
  it('empty opens the unfiltered list', () => {
    expect(searchHref('   ')).toBe('/dashboard/credentials');
  });
});

describe('shell source (no component renderer in this project)', () => {
  const src = readFileSync(new URL('../components/dashboard-shell.tsx', import.meta.url), 'utf8');
  it('sets aria-current, reads /ready, uses shell helpers and sign-out-everywhere', () => {
    expect(src).toContain("aria-current={current ? 'page' : undefined}");
    expect(src).toContain("'/ready'");
    expect(readFileSync(new URL('../components/top-search.tsx', import.meta.url), 'utf8')).toContain('searchHref(text)');
    expect(src).toContain('logoutEverywhere');
    expect(src).toContain('writeCollapsed');
  });
  it('makes the scrolling main area the containing block, so hidden inputs cannot stretch the page', () => {
    expect(src).toMatch(/<main className="relative [^"]*overflow-y-auto/);
  });
  it('makes no external requests and no inline styles', () => {
    for (const f of ['../components/dashboard-shell.tsx', '../components/icons.tsx']) {
      const s = readFileSync(new URL(f, import.meta.url), 'utf8');
      expect(s).not.toMatch(/src="https?:/);
      expect(s).not.toMatch(/style=\{/);
    }
  });
});
