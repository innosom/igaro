// T-136 / T-138: an institution that has left iGARO sees one plain notice and no change buttons.
// These tests RENDER the real components (react-dom/server, the same way the other web tests do; testing-library and
// a DOM are not set up in this app) for a left and a normal institution. No browser is run, so 375 px is checked
// through the phone classes in the rendered markup.
import { renderToStaticMarkup } from 'react-dom/server';
import type { ReactElement } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { QuickActions } from '@/app/dashboard/overview-cards';
import { AttentionCard } from '@/app/dashboard/overview-cards';
import { HoldersView } from '@/app/dashboard/holders/holders';
import { TypesView } from '@/app/dashboard/types/types-view';
import { TypeCards } from '@/app/dashboard/types/type-cards';
import { KeysView } from '@/app/dashboard/keys/keys-view';
import { CredentialCards } from '@/app/dashboard/holders/[id]/credential-cards';
import { ChangePageGate, InstitutionLeftProvider, WriteOnly } from '@/components/institution-left';
import { CHANGE_PAGES, LEFT_NOTICE, institutionHasLeft, isChangePage } from '@/lib/left';
import { MAIN_NAV, SETTINGS_NAV } from '@/lib/shell';

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push() {}, replace() {} }),
  usePathname: () => '/dashboard',
  useParams: () => ({}),
  useSearchParams: () => new URLSearchParams(),
}));

const html = (left: boolean, el: ReactElement) =>
  renderToStaticMarkup(<InstitutionLeftProvider left={left}>{el}</InstitutionLeftProvider>);

describe('the shared check', () => {
  it('is true only for an institution admin whose institution has left', () => {
    expect(institutionHasLeft({ institution: { left: true } })).toBe(true);
    expect(institutionHasLeft({ institution: { left: false } })).toBe(false);
    expect(institutionHasLeft({ institution: {} })).toBe(false);
    expect(institutionHasLeft({ institution: null })).toBe(false);
    expect(institutionHasLeft(null)).toBe(false);
  });

  it('knows the pages that only change data, with or without a trailing slash or sub-path', () => {
    for (const p of CHANGE_PAGES) {
      expect(isChangePage(p), p).toBe(true);
      expect(isChangePage(p + '/'), p).toBe(true);
    }
    for (const p of ['/dashboard', '/dashboard/credentials', '/dashboard/credentials/abc', '/dashboard/holders', '/dashboard/keys', '/dashboard/audit', '/dashboard/importer', '']) {
      expect(isChangePage(p), p).toBe(false);
    }
  });

  it('WriteOnly hides its children for a left institution and shows them otherwise', () => {
    expect(html(false, <WriteOnly><button>Change</button></WriteOnly>)).toContain('Change');
    expect(html(true, <WriteOnly><button>Change</button></WriteOnly>)).not.toContain('Change');
    // No provider at all means a normal institution.
    expect(renderToStaticMarkup(<WriteOnly><b>x</b></WriteOnly>)).toContain('<b>x</b>');
  });

  it('keeps the menu entries it hides in one list: Issue and Import are change pages', () => {
    const changeNav = [...MAIN_NAV, ...SETTINGS_NAV].filter((n) => isChangePage(n.href)).map((n) => n.label);
    expect(changeNav).toEqual(expect.arrayContaining(['Issue', 'Import']));
    expect(MAIN_NAV.find((n) => n.href === '/dashboard/credentials')).toBeDefined();
    expect(isChangePage('/dashboard/credentials')).toBe(false);
  });
});

describe('a change page opened by address', () => {
  for (const path of CHANGE_PAGES) {
    it(`${path} shows the plain notice instead of the page for a left institution`, () => {
      const out = renderToStaticMarkup(
        <ChangePageGate left path={path}><form data-the-page="true"><button>Save</button></form></ChangePageGate>,
      );
      expect(out).toContain(LEFT_NOTICE);
      expect(out).toContain('data-left-gate="true"');
      expect(out).not.toContain('data-the-page');
      expect(out).not.toContain('<form');
      expect(out).toContain('href="/dashboard"');
    });

    it(`${path} renders the page for a normal institution`, () => {
      const out = renderToStaticMarkup(
        <ChangePageGate left={false} path={path}><form data-the-page="true"><button>Save</button></form></ChangePageGate>,
      );
      expect(out).toContain('data-the-page');
      expect(out).not.toContain(LEFT_NOTICE);
    });
  }

  it('does not hide read pages for a left institution', () => {
    for (const path of ['/dashboard', '/dashboard/credentials', '/dashboard/credentials/abc', '/dashboard/holders', '/dashboard/holders/h1', '/dashboard/types', '/dashboard/keys', '/dashboard/audit']) {
      const out = renderToStaticMarkup(<ChangePageGate left path={path}><p data-the-page="true">read</p></ChangePageGate>);
      expect(out, path).toContain('data-the-page');
      expect(out, path).not.toContain(LEFT_NOTICE);
    }
  });

  it('shows the notice once, is not a status colour, and the way back is a 44 px tap target (375 px)', () => {
    const out = renderToStaticMarkup(<ChangePageGate left path="/dashboard/import"><p>x</p></ChangePageGate>);
    expect(out.split(LEFT_NOTICE).length - 1).toBe(1);
    expect(out).toContain('border-line-strong bg-subtle text-ink');
    expect(out).not.toMatch(/bad|warn|ok-soft/);
    const link = /<a [^>]*>/.exec(out)![0];
    expect(link).toContain('min-h-11');
    expect(out).not.toMatch(/\bw-\[\d+px\]|min-w-\[|whitespace-nowrap/);
  });
});

describe('overview quick actions', () => {
  it('offers Issue, Import, Add holder and Branding to a normal institution', () => {
    const out = html(false, <QuickActions />);
    for (const h of ['/dashboard/credentials/new', '/dashboard/import', '/dashboard/holders', '/dashboard/branding']) expect(out).toContain(`href="${h}"`);
  });
  it('offers none of them to a left institution', () => {
    const out = html(true, <QuickActions />);
    for (const h of ['/dashboard/credentials/new', '/dashboard/import', '/dashboard/holders', '/dashboard/branding']) expect(out).not.toContain(`href="${h}"`);
  });
  it('wraps on a phone (375 px)', () => {
    expect(html(false, <QuickActions />)).toContain('flex flex-wrap');
  });
});

describe('needs your attention', () => {
  const attention = { importsToFix: { count: 2 }, holdersWithoutPhoto: { count: 3 } };
  it('drops the link to the import page for a left institution and keeps the other links', () => {
    const normal = html(false, <AttentionCard attention={attention} />);
    const left = html(true, <AttentionCard attention={attention} />);
    expect(normal).toContain('href="/dashboard/import"');
    expect(left).not.toContain('href="/dashboard/import"');
    expect(left).toContain('rows to fix');
    expect(left).toContain('href="/dashboard/holders?photo=missing"');
  });
});

describe('holders list', () => {
  it('shows New holder and Manage groups to a normal institution, and keeps the export in both cases', () => {
    const normal = html(false, <HoldersView />);
    expect(normal).toContain('New holder');
    expect(normal).toContain('Manage groups');
    expect(normal).toContain('Export CSV');
  });
  it('hides New holder and Manage groups for a left institution but keeps Export CSV', () => {
    const left = html(true, <HoldersView />);
    expect(left).not.toContain('New holder');
    expect(left).not.toContain('Manage groups');
    expect(left).toContain('Export CSV');
    expect(left).toContain('Holders');
  });
});

describe('credential types', () => {
  const t = { id: 't1', code: 'ID', name: 'Staff ID', kind: 'ID_CARD' as const, attributes: [], defaultValidityDays: null, defaultGroupId: null, credentialCount: 0 };
  const cards = (left: boolean) =>
    html(left, <TypeCards items={[t]} groupOptions={[{ value: '', label: 'None' }]} onDefaultGroup={() => {}} onDelete={() => {}} />);

  it('a normal institution can delete an unused type and change its default group', () => {
    const out = cards(false);
    expect(out).toContain('Delete');
    expect(out).not.toMatch(/<select[^>]*disabled/);
  });
  it('a left institution cannot: no Delete, group select disabled, the type is still listed', () => {
    const out = cards(true);
    expect(out).not.toContain('Delete');
    expect(out).toMatch(/<select[^>]*disabled/);
    expect(out).toContain('Staff ID');
  });
  it('cards keep the phone classes (375 px): full-width 44 px buttons and selects', () => {
    const out = cards(false);
    expect(out).toContain('max-sm:min-h-11');
    expect(out).toContain('sm:hidden');
  });
  it('the page hides New type for a left institution', () => {
    expect(html(false, <TypesView />)).toContain('New type');
    expect(html(true, <TypesView />)).not.toContain('New type');
  });
});

describe('signing keys', () => {
  it('shows Rotate key to a normal institution and not to a left one', () => {
    expect(html(false, <KeysView />)).toContain('Rotate key');
    const left = html(true, <KeysView />);
    expect(left).not.toContain('Rotate key');
    expect(left).toContain('Signing keys');
  });
});

describe('holder credential cards', () => {
  const row = { id: 'c1', credentialNumber: 'IG-1', type: { name: 'Staff ID' }, status: 'ACTIVE', storedStatus: 'ACTIVE', issuedAt: null, expiresAt: null };
  const cards = (left: boolean) => html(left, <CredentialCards credentials={[row]} archived={false} onSendLink={() => {}} />);
  it('offers "Send a new link" to a normal institution only', () => {
    expect(cards(false)).toContain('Send a new link');
    const out = cards(true);
    expect(out).not.toContain('Send a new link');
    expect(out).toContain('IG-1');
  });
  it('the send-link button is a full-width 44 px target on a phone (375 px)', () => {
    expect(cards(false)).toContain('max-sm:min-h-11 max-sm:w-full');
  });
});
