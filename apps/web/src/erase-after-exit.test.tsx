// T-141 (ADR 0089 D3 and D5, acceptance E29 and E30): the erased-after-freeze notice on /v/:token and the erase-dialog
// warning of a left institution. Exact texts. 375 px checks assert the phone classes (no browser is run here).
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import VerifyPage from '@/app/v/[token]/page';
import { EraseHolderDialog } from '@/components/holders/erase-dialog';
import { InstitutionLeftProvider } from '@/components/institution-left';
import { eraseAfterExitWarning, frozenAtOf } from '@/lib/left';
import { ERASED_LINE } from '@/lib/verify';

vi.mock('next/headers', () => ({
  headers: async () => new Headers(),
  cookies: async () => ({ get: () => undefined }),
}));

const TOKEN = 'Xq3AbCdEfGhIjKlMnOpQrS';
const APOS = '&#x27;'; // React escapes the apostrophe in static markup
const esc = (t: string) => t.replaceAll("'", APOS);
afterEach(() => vi.unstubAllGlobals());

const GENERIC =
  'This institution no longer uses iGARO. Its final status list was made on 30 June 2031; since then the institution cannot suspend, revoke or reissue credentials.';
const ERASED_AFTER =
  "This institution no longer uses iGARO. Its final status list was made on 30 June 2031. The holder's data was erased later, on 2 July 2031, at the institution's request, which revoked this credential. That list was not changed: it does not show the erasure and may still show this credential as active. The status on this page is the current one.";
const WARNING =
  "Your institution has left iGARO. Erasing still revokes this holder's active credentials on the live check, but your final status list (made on 2031-06-30) cannot change: offline checks with that list can still show them as active.";

const inst = { name: 'Tolmo Society', slug: 'tolmo', cardTitle: null, primaryColor: '#112233', secondaryColor: '#445566' };
const left = (over: Record<string, unknown> = {}) => ({
  notice: 'INSTITUTION_NO_LONGER_ON_IGARO',
  reason: 'INSTITUTION_EXIT',
  statusFrozenAt: '2031-06-30T12:00:00Z',
  ...over,
});
const erased = (over: Record<string, unknown> = {}) => ({
  result: 'REVOKED',
  warning: null,
  institution: inst,
  holder: null,
  type: { code: 'ID', name: 'ID', kind: 'ID_CARD' },
  status: 'REVOKED',
  issuedAt: '2026-01-01T00:00:00Z',
  expiresAt: null,
  supersededBy: null,
  erasedAt: '2031-07-02T09:00:00Z',
  proof: { signedBy: 'Tolmo Society', kid: 'k1', anchorStatus: 'NOT_ANCHORED', payloadErased: true },
  institutionLeft: left({ erasedAfterFreeze: true }),
  ...over,
});
const normal = (over: Record<string, unknown> = {}) => ({
  ...erased({ result: 'REVOKED', erasedAt: null, holder: { fullName: 'Ada Obi', attributes: {} } }),
  proof: { signedBy: 'Tolmo Society', kid: 'k1', anchorStatus: 'NOT_ANCHORED', payloadErased: false },
  institutionLeft: left({ erasedAfterFreeze: false }),
  ...over,
});
async function renderV(body: unknown): Promise<string> {
  vi.stubGlobal('fetch', async () => new Response(JSON.stringify(body), { status: 200 }));
  return renderToStaticMarkup(await VerifyPage({ params: Promise.resolve({ token: TOKEN }) }));
}
const noteOf = (html: string) => /<p role="note" data-institution-left[^>]*>[\s\S]*?<\/p>/.exec(html)![0];

describe('E29: verify page, erased after the final list', () => {
  it('shows REVOKED, the erased line and the erased-after notice, not the generic one', async () => {
    const html = await renderV(erased());
    expect(html).toContain('/brand/status/status-revoked.svg');
    expect(html).toContain(esc(ERASED_LINE));
    expect(noteOf(html)).toContain(esc(ERASED_AFTER));
    expect(html).not.toContain(GENERIC);
    expect(html).not.toContain('cannot change');
    expect(html).toContain('href="/continuity"');
  });

  it('uses the same notice for SUPERSEDED, and keeps the replacement link', async () => {
    const next = 'Nx9AbCdEfGhIjKlMnOpQrS';
    const html = await renderV(erased({ result: 'SUPERSEDED', status: 'SUPERSEDED', supersededBy: next }));
    expect(noteOf(html)).toContain(esc(ERASED_AFTER));
    expect(html).toContain(`href="/v/${next}"`);
  });

  it('a left institution\'s other credentials, and an erasure before the list, get the new generic notice', async () => {
    for (const body of [normal(), erased({ institutionLeft: left({ erasedAfterFreeze: false }) }), erased({ institutionLeft: left() })]) {
      const html = await renderV(body);
      expect(noteOf(html)).toContain(GENERIC);
      expect(html).not.toContain('The holder' + APOS + 's data was erased later');
      expect(html).not.toContain('cannot change');
    }
  });

  it('a missing or non-boolean erasedAfterFreeze is false (generic notice)', async () => {
    for (const v of ['true', 1, null, 'yes']) {
      expect(noteOf(await renderV(erased({ institutionLeft: left({ erasedAfterFreeze: v }) })))).toContain(GENERIC);
    }
  });

  it('works at 375 px: single column, 44 px link, wrapping text, no fixed widths, noindex', async () => {
    const html = await renderV(erased());
    const note = noteOf(html);
    expect(html).toContain('max-w-xl');
    expect(note).toMatch(/<a [^>]*min-h-11/);
    expect(note).not.toMatch(/\bw-\[|whitespace-nowrap/);
    expect(note).toContain('border-igaro-ink bg-white');
    expect(/class="([^"]*)"/.exec(note)![1]).not.toMatch(/green|red|amber|yellow|emerald|rose/);
    const page = readFileSync(join(__dirname, 'app/v/[token]/page.tsx'), 'utf8');
    expect(page).toMatch(/robots: \{ index: false/);
    expect(page).toContain("referrer: 'no-referrer'");
  });
});

describe('E30: erase dialog of a left institution', () => {
  const holder = { id: 'h1', fullName: 'Amina Yusuf', credentials: [{ id: 'c1', credentialNumber: 'STU-1', storedStatus: 'ACTIVE' }] };
  const dialog = (frozenAt: string | null) =>
    renderToStaticMarkup(
      <InstitutionLeftProvider left={frozenAt !== null} frozenAt={frozenAt}>
        <EraseHolderDialog holder={holder} onClose={() => undefined} onErased={() => undefined} />
      </InstitutionLeftProvider>,
    );

  it('shows the exact D5 warning with the list date, above the confirmation, and still allows erasing', () => {
    const html = dialog('2031-06-30T12:00:00Z');
    expect(WARNING).toBe(eraseAfterExitWarning('2031-06-30'));
    expect(html).toContain(esc(WARNING));
    expect(html).toContain('data-erase-after-exit');
    expect(html.indexOf(esc(WARNING))).toBeLessThan(html.indexOf('Why is this holder being erased?'));
    expect(html).toContain('Erase holder permanently');
    expect(html).toContain('name="erase-reason"');
    expect(html).toContain('type="password"');
  });

  it('a normal institution\'s dialog has no such warning', () => {
    for (const html of [dialog(null), renderToStaticMarkup(<EraseHolderDialog holder={holder} onClose={() => undefined} onErased={() => undefined} />)]) {
      expect(html).not.toContain('data-erase-after-exit');
      expect(html).not.toContain('has left iGARO');
    }
  });

  it('reads the date only from a left institution with a real statusFrozenAt', () => {
    expect(frozenAtOf({ institution: { left: true, statusFrozenAt: '2031-06-30T12:00:00Z' } })).toBe('2031-06-30T12:00:00Z');
    expect(frozenAtOf({ institution: { left: true, statusFrozenAt: null } })).toBeNull();
    expect(frozenAtOf({ institution: { left: true, statusFrozenAt: 'soon' } })).toBeNull();
    expect(frozenAtOf({ institution: { left: false, statusFrozenAt: '2031-06-30T12:00:00Z' } })).toBeNull();
    expect(frozenAtOf({ institution: null })).toBeNull();
    expect(frozenAtOf(null)).toBeNull();
  });

  it('works at 375 px and in dark mode: wrapping text on theme tokens, bottom sheet, full-width 44 px buttons', () => {
    const html = dialog('2031-06-30T12:00:00Z');
    const note = /<p role="note" data-erase-after-exit[^>]*>/.exec(html)![0];
    expect(note).toContain('break-words');
    expect(note).toContain('bg-subtle');
    expect(note).toContain('text-ink');
    expect(note).not.toMatch(/\bw-\[|whitespace-nowrap|bg-white|text-black/);
    expect(html).toContain('max-sm:min-h-11');
    expect(html).toContain('max-sm:w-full');
    expect(html).toContain('flex-col-reverse');
  });
});
