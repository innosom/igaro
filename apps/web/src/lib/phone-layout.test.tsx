import { renderToStaticMarkup } from 'react-dom/server';
import { isValidElement, type ReactElement, type ReactNode } from 'react';
import { describe, expect, it, vi } from 'vitest';
import type { CredentialType } from './dash-types';
import type { PlatformInstitution } from './platform';
import { tapButtonFull, tapSelect } from './phone';
import { CredentialCards, type CredentialRow } from '@/app/dashboard/holders/[id]/credential-cards';
import { TypeCards } from '@/app/dashboard/types/type-cards';
import { InstitutionCards, truncateKid } from '@/app/dashboard/platform/institution-cards';
import { TapCheckbox } from '@/components/holders/tap-checkbox';
import { TopSearch } from '@/components/top-search';

/** Finds the first element of a rendered tree (without a DOM) whose type matches. */
function findByType(node: ReactNode, type: string): ReactElement<Record<string, unknown>> | null {
  if (!isValidElement(node)) return null;
  const el = node as ReactElement<Record<string, unknown>>;
  if (el.type === type) return el;
  const kids = el.props.children as ReactNode;
  for (const k of Array.isArray(kids) ? kids : [kids]) {
    const hit = findByType(k, type);
    if (hit) return hit;
  }
  return null;
}

const creds: CredentialRow[] = [
  { id: 'c1', credentialNumber: 'STU-0001', type: { name: 'Student ID' }, status: 'ACTIVE', storedStatus: 'ACTIVE', issuedAt: '2026-01-02T00:00:00Z', expiresAt: '2027-01-02T00:00:00Z' },
  { id: 'c2', credentialNumber: 'STU-0002', type: { name: 'Library card' }, status: 'REVOKED', storedStatus: 'REVOKED', issuedAt: '2026-02-03T00:00:00Z', expiresAt: null },
];

describe('holder profile credentials as cards (below 640 px)', () => {
  it('renders one card per credential, hidden from 640 px, with a full-width "Send a new link" button', () => {
    const html = renderToStaticMarkup(<CredentialCards credentials={creds} archived={false} onSendLink={() => undefined} />);
    expect(html).toContain('class="space-y-3 sm:hidden"');
    expect(html.match(/<li /g)).toHaveLength(2);
    for (const t of ['STU-0001', 'Student ID', 'ACTIVE', '2026-01-02', '2027-01-02', 'REVOKED', 'Library card']) expect(html).toContain(t);
    expect(html).toContain('/dashboard/credentials/c1');
    // Only the ACTIVE credential can get a new link, and the button is at least 44 px tall and full width on phones.
    expect(html.match(/Send a new link/g)).toHaveLength(1);
    expect(html).toContain(tapButtonFull);
    expect(tapButtonFull).toContain('max-sm:min-h-11');
    expect(tapButtonFull).toContain('max-sm:w-full');
  });

  it('shows no link button for an archived holder, and passes the credential on click', () => {
    expect(renderToStaticMarkup(<CredentialCards credentials={creds} archived onSendLink={() => undefined} />)).not.toContain('Send a new link');
    const onSendLink = vi.fn();
    const tree = CredentialCards({ credentials: creds, archived: false, onSendLink });
    const button = findByType(tree, 'button');
    (button?.props.onClick as () => void)();
    expect(onSendLink).toHaveBeenCalledWith({ id: 'c1', number: 'STU-0001' });
  });
});

const types: CredentialType[] = [
  {
    id: 't1',
    code: 'STUDENT_ID',
    name: 'Student ID',
    kind: 'ID_CARD',
    attributes: [
      { key: 'course', label: 'Course', type: 'string', required: true },
      { key: 'year', label: 'Year', type: 'number', required: false },
    ],
    defaultValidityDays: null,
    defaultGroupId: 'g1',
    credentialCount: 0,
  },
  { id: 't2', code: 'DIPLOMA', name: 'Diploma', kind: 'CERTIFICATE', attributes: [], defaultValidityDays: 365, credentialCount: 4 },
];
const groupOptions = [
  { value: '', label: 'No default group' },
  { value: 'g1', label: 'Staff' },
];

describe('credential types as cards (below 640 px)', () => {
  const html = renderToStaticMarkup(<TypeCards items={types} groupOptions={groupOptions} onDefaultGroup={() => undefined} onDelete={() => undefined} />);

  it('shows name, code, kind and attributes as wrapped chips, and hides from 640 px', () => {
    expect(html).toContain('sm:hidden');
    for (const t of ['Student ID', 'STUDENT_ID', 'ID card', 'Certificate', 'Course', 'Year']) expect(html).toContain(t);
    expect(html).toContain('flex flex-wrap gap-1.5');
  });

  it('has a full-width default group select that is 44 px tall on phones, with its selection', () => {
    expect(html).toMatch(/<select id="dgc-t1"[^>]*class="[^"]*max-sm:min-h-11/);
    expect(html).toContain('block w-full');
    expect(tapSelect).toBe('max-sm:min-h-11');
    expect(html).toContain('<option value="g1" selected="">Staff</option>');
  });

  it('offers Delete only for a type with no credentials', () => {
    expect(html.match(/>Delete</g)).toHaveLength(1);
  });
});

const inst = (over: Partial<PlatformInstitution> = {}): PlatformInstitution => ({
  id: 'i1',
  name: 'Example University',
  slug: 'example-uni',
  status: 'ACTIVE',
  createdAt: '2026-03-04T00:00:00Z',
  updatedAt: '2026-03-04T00:00:00Z',
  activeKid: 'igaro-example-uni-2026-0123456789abcdef',
  ...over,
});
const baseProps = {
  busy: false,
  suspending: null,
  reason: '',
  onReason: () => undefined,
  onStartSuspend: () => undefined,
  onCancelSuspend: () => undefined,
  onSetStatus: () => undefined,
};

describe('platform institutions as cards (below 640 px)', () => {
  it('shows name, slug, status, a truncated key id with a copy button, and a full-width action', () => {
    const html = renderToStaticMarkup(<InstitutionCards {...baseProps} items={[inst(), inst({ id: 'i2', name: 'Other', status: 'SUSPENDED', activeKid: null })]} />);
    expect(html).toContain('sm:hidden');
    for (const t of ['Example University', 'example-uni', 'ACTIVE', 'SUSPENDED']) expect(html).toContain(t);
    const kid = 'igaro-example-uni-2026-0123456789abcdef';
    expect(html).toContain(`>${truncateKid(kid)}<`);
    expect(html).not.toContain(`>${kid}<`);
    expect(html).toContain(`aria-label="Copy key id ${kid}"`);
    expect(html).toMatch(/aria-label="Copy key id[^>]*class="[^"]*h-11 w-11/);
    expect(html).toContain('>Suspend<');
    expect(html).toContain('>Reactivate<');
    expect(html).toContain(tapButtonFull);
  });

  it('keeps short key ids whole and asks for a reason before suspending', () => {
    expect(truncateKid('short-kid')).toBe('short-kid');
    const html = renderToStaticMarkup(<InstitutionCards {...baseProps} suspending="i1" items={[inst()]} />);
    expect(html).toContain('Reason for suspending Example University');
    expect(html).toContain('Confirm suspend');
  });
});

describe('top bar search below 480 px', () => {
  it('is an icon button of at least 44x44 px that only shows below 480 px', () => {
    const html = renderToStaticMarkup(<TopSearch onGo={() => undefined} />);
    expect(html).toMatch(/<button[^>]*aria-label="Search credentials"[^>]*aria-expanded="false"/);
    expect(html).toMatch(/<button[^>]*class="[^"]*h-11 w-11[^"]*min-\[480px\]:hidden/);
  });

  it('keeps the field hidden on phones until opened, and inline from 480 px', () => {
    const html = renderToStaticMarkup(<TopSearch onGo={() => undefined} />);
    expect(html).toMatch(/<form[^>]*class="hidden [^"]*min-\[480px\]:flex/);
  });

  it('opens as a full-width field over the bar with a Close button', () => {
    const html = renderToStaticMarkup(<TopSearch onGo={() => undefined} defaultOpen />);
    expect(html).toMatch(/<button[^>]*aria-expanded="true"/);
    expect(html).toMatch(/<form[^>]*class="[^"]*max-\[479px\]:absolute max-\[479px\]:inset-0/);
    expect(html).toContain('max-[479px]:bg-igaro-amber');
    expect(html).toContain('aria-label="Close search"');
    expect(html).toContain('type="search"');
  });
});

describe('holder card checkbox tap target', () => {
  it('sits in a 44x44 px label below md, with a 20 px checkbox', () => {
    const html = renderToStaticMarkup(<TapCheckbox label="Select Ann" checked={false} onChange={() => undefined} />);
    expect(html).toMatch(/^<label class="[^"]*\bh-11 w-11\b/);
    expect(html).toContain('md:h-auto md:w-auto');
    expect(html).toMatch(/<input[^>]*type="checkbox"[^>]*aria-label="Select Ann"/);
    expect(html).toMatch(/<input[^>]*class="[^"]*\bh-5 w-5\b/);
  });

  it('can be ticked: change calls the handler, and the checked state renders', () => {
    const onChange = vi.fn();
    const input = findByType(TapCheckbox({ label: 'Select Ann', checked: false, onChange }), 'input');
    expect(input).not.toBeNull();
    (input?.props.onChange as () => void)();
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(renderToStaticMarkup(<TapCheckbox label="Select Ann" checked onChange={onChange} />)).toContain('checked=""');
  });
});
