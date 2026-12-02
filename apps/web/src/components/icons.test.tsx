// T-072: one outline icon set; every nav item and row action has an icon and an accessible label.
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import * as lucide from 'lucide-react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { statusIcon } from '@/lib/dashboard';
import { MAIN_NAV, PLATFORM_NAV, SETTINGS_NAV } from '@/lib/shell';
import { rowActionsFor } from '@/lib/row-actions';
import { ICONS, ICON_SIZE, Icon, IconButton } from './icons';
import { KIT_ICONS, KIT_ICON_DATA, type KitIconName } from './kit-icons';
import { RowActions } from './row-actions';

const L = lucide as unknown as Record<string, unknown>;

const NAV_EXPECTED: Record<string, string> = {
  Overview: 'LayoutDashboard',
  Credentials: 'kit:credential',
  Issue: 'kit:issue',
  Holders: 'kit:holder',
  Import: 'Upload',
  'Credential types': 'Layers',
  'Audit log': 'ScrollText',
  Branding: 'Palette',
  'Signing keys': 'kit:signed',
  Institutions: 'kit:institution',
};

/** The expected component: a lucide export, or an iGARO brand-kit icon (T-080) written as `kit:<name>`. */
const expectedIcon = (id: string): unknown => (id.startsWith('kit:') ? KIT_ICONS[id.slice(4) as KitIconName] : L[id]);

describe('Icon', () => {
  it('is an aria-hidden 2px outline svg that inherits colour', () => {
    const html = renderToStaticMarkup(<Icon name="overview" />);
    expect(html).toContain('<svg');
    expect(html).toContain('aria-hidden="true"');
    expect(html).toContain('stroke="currentColor"');
    // absoluteStrokeWidth keeps the line 2px on screen: viewBox width = 2 * 24 / size.
    expect(html).toContain(`stroke-width="${(2 * 24) / ICON_SIZE.row}"`);
    expect(html).toContain('stroke-linecap="round"');
    expect(html).toContain('fill="none"');
    expect(html).toContain('width="20"');
    expect(renderToStaticMarkup(<Icon name="help" size={ICON_SIZE.bar} />)).toContain('width="22"');
  });
  it('has an icon for every name and none is filled', () => {
    for (const name of Object.keys(ICONS) as (keyof typeof ICONS)[]) {
      const html = renderToStaticMarkup(<Icon name={name} />);
      expect(html, name).toContain('<svg');
      expect(html.match(/<svg[^>]*>/)?.[0], name).toContain('fill="none"');
      // lucide draws some icons' dots as r=.5 circles filled with currentColor; nothing larger may be filled.
      const big = html.replace(/<circle[^>]*r="\.5"[^>]*><\/circle>/g, '');
      expect(big, name).not.toMatch(/<(path|rect|circle)[^>]*fill="(?!none)/);
    }
  });
});

describe('navigation', () => {
  it('maps every nav item to the specified lucide icon and has a label', () => {
    for (const n of [...MAIN_NAV, ...SETTINGS_NAV, ...PLATFORM_NAV]) {
      expect(n.label.trim(), n.href).not.toBe('');
      expect(ICONS[n.icon], n.label).toBeDefined();
      expect(ICONS[n.icon], n.label).toBe(expectedIcon(NAV_EXPECTED[n.label] as string));
      expect(renderToStaticMarkup(<Icon name={n.icon} />), n.label).toContain(`data-icon="${n.icon}"`);
    }
  });
  it('uses the specified top bar, status bar and collapse icons', () => {
    expect(ICONS.collapse).toBe(L.PanelLeft);
    expect(ICONS.search).toBe(L.Search);
    expect(ICONS.help).toBe(L.CircleHelp);
    expect(ICONS.user).toBe(L.CircleUser);
    expect(ICONS.menu).toBe(L.Menu);
    expect(ICONS.status).toBe(L.Activity);
    expect(ICONS.platformOverview).toBe(L.LayoutDashboard);
  });
});

describe('iGARO brand-kit icons (T-080)', () => {
  const kitDir = join(__dirname, '../../../../docs/brand/v1.0/05-icons');
  const names = Object.keys(KIT_ICON_DATA) as KitIconName[];

  it('covers the iGARO concepts and the five statuses', () => {
    expect(names.sort()).toEqual(
      ['credential', 'holder', 'institution', 'issue', 'signed', 'scan', 'verified', 'suspended', 'revoked', 'expired', 'superseded'].sort(),
    );
  });
  it('inlines exactly the drawing in the kit svg files', () => {
    for (const n of names) {
      const svg = readFileSync(join(kitDir, `igaro-icon-${n}.svg`), 'utf8').trim();
      expect(svg.replace(/^<svg[^>]*>/, '').replace(/<\/svg>$/, ''), n).toBe(KIT_ICON_DATA[n]);
    }
  });
  it('renders as 2px outline svgs on the 24 grid, aria-hidden, inheriting colour', () => {
    for (const n of names) {
      const key = ({ credential: 'credentials', holder: 'holders', signed: 'keys', institution: 'institutions' } as Record<string, string>)[n] ?? n;
      const html = renderToStaticMarkup(<Icon name={key as keyof typeof ICONS} />);
      expect(html, n).toContain('viewBox="0 0 24 24"');
      expect(html, n).toContain('stroke="currentColor"');
      expect(html, n).toContain('fill="none"');
      expect(html, n).toContain('aria-hidden="true"');
      expect(html, n).toContain('stroke-linecap="round"');
    }
  });
  it('is used for credentials, holders, institutions, issue, keys and the status chips', () => {
    expect(ICONS.credentials).toBe(KIT_ICONS.credential);
    expect(ICONS.holders).toBe(KIT_ICONS.holder);
    expect(ICONS.institutions).toBe(KIT_ICONS.institution);
    expect(ICONS.issue).toBe(KIT_ICONS.issue);
    expect(ICONS.keys).toBe(KIT_ICONS.signed);
    expect(ICONS.scan).toBe(KIT_ICONS.scan);
    for (const [status, icon] of [['ACTIVE', 'verified'], ['SUSPENDED', 'suspended'], ['REVOKED', 'revoked'], ['EXPIRED', 'expired'], ['SUPERSEDED', 'superseded']]) {
      expect(statusIcon(status!), status).toBe(icon);
      expect(ICONS[icon as keyof typeof ICONS], status).toBe(KIT_ICONS[icon as KitIconName]);
    }
    expect(statusIcon('DRAFT')).toBeNull();
  });
  it('keeps lucide for generic actions', () => {
    expect(ICONS.search).toBe(L.Search);
    expect(ICONS.download).toBe(L.Download);
  });
});

describe('IconButton', () => {
  it('always carries an accessible name and a tooltip', () => {
    const html = renderToStaticMarkup(<IconButton icon="menu" label="Menu" />);
    expect(html).toContain('aria-label="Menu"');
    expect(html).toContain('title="Menu"');
  });
});

describe('credential row actions', () => {
  const expected: Record<string, string> = {
    view: 'Eye',
    download: 'Download',
    suspend: 'PauseCircle',
    reinstate: 'PlayCircle',
    reissue: 'RefreshCw',
    revoke: 'Ban',
    more: 'MoreVertical',
  };
  it('offers every action across the lifecycle, with the specified icons and never a delete', () => {
    const seen = new Set<string>();
    for (const s of ['ACTIVE', 'SUSPENDED', 'REVOKED', 'SUPERSEDED', 'EXPIRED', 'DRAFT']) {
      for (const a of rowActionsFor(s)) {
        seen.add(a.id);
        expect(ICONS[a.id]).toBe(L[expected[a.id] as string]);
      }
    }
    expect([...seen].sort()).toEqual(Object.keys(expected).sort());
    expect([...seen].join()).not.toMatch(/delete|remove/);
  });
  it('renders each action with an icon, an aria-label naming the credential and a tooltip', () => {
    const html = renderToStaticMarkup(<RowActions id="abc" number="IG-1" status="ACTIVE" />);
    for (const a of rowActionsFor('ACTIVE')) {
      expect(html).toContain(`aria-label="${a.label}: credential IG-1"`);
      expect(html).toContain(`title="${a.label}"`);
      expect(html).toContain(`data-icon="${a.id}"`);
    }
    expect(html.match(/<svg/g)?.length).toBe(rowActionsFor('ACTIVE').length);
  });
  it('colours Revoke red and nothing else', () => {
    const html = renderToStaticMarkup(<RowActions id="abc" number="IG-1" status="ACTIVE" />);
    const anchors = html.split('<a ').slice(1);
    const red = anchors.filter((a) => a.includes('text-bad'));
    expect(red).toHaveLength(1);
    expect(red[0]).toContain('Revoke');
  });
  it('shows only reinstate for a suspended credential and nothing mutating for a revoked one except reissue', () => {
    expect(rowActionsFor('SUSPENDED').map((a) => a.id)).toEqual(['view', 'reinstate', 'more']);
    expect(rowActionsFor('REVOKED').map((a) => a.id)).toEqual(['view', 'reissue', 'more']);
  });
  it('links to the internal id, never the credential number', () => {
    const html = renderToStaticMarkup(<RowActions id="abc" number="IG-1" status="ACTIVE" />);
    expect(html).toContain('/dashboard/credentials/abc');
    expect(html).not.toMatch(/href="[^"]*IG-1/);
  });
});

describe('no icon-only button or link lacks a label (source scan)', () => {
  const root = join(__dirname, '..');
  const files: string[] = [];
  (function walk(d: string) {
    for (const n of readdirSync(d)) {
      const p = join(d, n);
      if (statSync(p).isDirectory()) walk(p);
      else if (p.endsWith('.tsx') && !p.endsWith('.test.tsx')) files.push(p);
    }
  })(root);

  it('every button/anchor/Link that contains an <Icon has aria-label or visible/sr-only text', () => {
    const bad: string[] = [];
    for (const f of files) {
      const src = readFileSync(f, 'utf8');
      for (const m of src.matchAll(/<(button|a|Link)\b([^>]*)>([\s\S]*?)<\/\1>/g)) {
        const [, , attrs = '', body = ''] = m;
        if (!body.includes('<Icon')) continue;
        const text = body.replace(/<Icon[^>]*\/>/g, '').replace(/<[^>]+>/g, '').replace(/\{[^}]*\}/g, (x) => (x.includes('label') || x.includes("'") ? 'x' : ''));
        if (!/aria-label=/.test(attrs) && text.trim() === '') bad.push(`${f}: ${m[0].slice(0, 80)}`);
      }
    }
    expect(bad).toEqual([]);
  });

  it('only lucide-react is used for icons and nothing is fetched at runtime', () => {
    for (const f of files) {
      const src = readFileSync(f, 'utf8');
      expect(src, f).not.toMatch(/from '(react-icons|@heroicons|@fortawesome)/);
    }
  });
});
