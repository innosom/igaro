// T-106 (4): holder erasure UI (ADR 0069, acceptance E11, E11b, E22, E23), "Erased holder" labels, the verify page for an
// erased credential, and the reason-field hint. 375 px checks assert the phone classes (no browser is run here).
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '@/lib/api';
import {
  ERASED_HOLDER_LABEL,
  ERASE_REASONS,
  REASON_HINT,
  canConfirmErase,
  eraseDoneText,
  eraseErrorText,
  holderLabel,
  nameMatches,
  suspendedNumbers,
} from '@/lib/erasure';
import { rowActionsFor } from '@/lib/row-actions';
import { ERASED_LINE, ERASED_PROOF_TEXT, buildProofRows, parseVerifyResponse } from '@/lib/verify';
import { EraseDangerZone, EraseHolderDialog, ErasedNotice } from '@/components/holders/erase-dialog';
import { RowActions } from '@/components/row-actions';
import { Field } from '@/components/ui';
import VerifyPage from '@/app/v/[token]/page';

vi.mock('next/headers', () => ({
  headers: async () => new Headers(),
  cookies: async () => ({ get: () => undefined }),
}));

const web = join(__dirname, '..');
const text = (p: string) => readFileSync(join(web, p), 'utf8');
const TOKEN = 'Xq3AbCdEfGhIjKlMnOpQrS';
const NEXT = 'Nx9AbCdEfGhIjKlMnOpQrS';
const APOS = '&#x27;'; // React escapes the apostrophe in static markup

afterEach(() => vi.unstubAllGlobals());

const erasedBody = (over: Record<string, unknown> = {}) => ({
  result: 'REVOKED',
  warning: null,
  institution: { name: 'East Africa University', slug: 'eau', cardTitle: 'EAU', primaryColor: '#112233', secondaryColor: '#445566' },
  holder: null,
  type: { code: 'DEG', name: 'Degree', kind: 'CERT' },
  status: 'REVOKED',
  issuedAt: '2026-01-01T00:00:00.000Z',
  expiresAt: null,
  supersededBy: null,
  erasedAt: '2026-12-01T10:00:00Z',
  proof: { signedBy: 'East Africa University', kid: 'k1', anchorStatus: 'NOT_ANCHORED', payloadErased: true },
  ...over,
});

async function renderVerify(body: unknown): Promise<string> {
  vi.stubGlobal('fetch', async () => new Response(JSON.stringify(body), { status: 200 }));
  return renderToStaticMarkup(await VerifyPage({ params: Promise.resolve({ token: TOKEN }) }));
}

describe('verification page for an erased credential (E11, E11b)', () => {
  it('shows the REVOKED badge, the erased line and the proof row, and no name, photo or ID', async () => {
    const html = await renderVerify(erasedBody());
    expect(html).toContain('REVOKED');
    expect(html).toContain('/brand/status/status-revoked.svg');
    expect(html).toContain(ERASED_LINE.replace("'", APOS));
    expect(html).toContain('Signed details');
    expect(html).toContain(ERASED_PROOF_TEXT.replaceAll("'", APOS));
    expect(html).toContain('Blockchain: ');
    expect(html).toContain('Not anchored');
    expect(html).toContain('Signed by East Africa University');
    expect(html).toContain('Degree');
    expect(html).not.toMatch(/<img[^>]+(photo|Photo of)/);
    expect(html).not.toContain('Holder</dt>');
    expect(html).not.toContain('ID number');
  });

  it('shows the erased line for SUPERSEDED too, with the link to the replacement', async () => {
    const html = await renderVerify(erasedBody({ result: 'SUPERSEDED', status: 'SUPERSEDED', supersededBy: NEXT }));
    expect(html).toContain('/brand/status/status-superseded.svg');
    expect(html).toContain(ERASED_LINE.replace("'", APOS));
    expect(html).toContain(`href="/v/${NEXT}"`);
  });

  it('a normal credential has no erased line and no erased proof row', async () => {
    const html = await renderVerify({
      ...erasedBody({ result: 'VERIFIED', status: 'ACTIVE', erasedAt: null }),
      holder: { fullName: 'Amina Yusuf', idNumber: 'X1', attributes: {} },
      proof: { signedBy: 'East Africa University', kid: 'k1', anchorStatus: 'NOT_ANCHORED', payloadErased: false },
    });
    expect(html).not.toContain(ERASED_LINE.replace("'", APOS));
    expect(html).not.toContain('Signed details');
    expect(html).toContain('Amina Yusuf');
  });

  it('never shows an erased credential as good, and never shows a name if one arrives anyway (fail closed)', async () => {
    for (const body of [
      erasedBody({ result: 'VERIFIED' }),
      erasedBody({ result: 'EXPIRED' }),
      erasedBody({ result: 'VALID_WITH_WARNING' }),
      erasedBody({ holder: { fullName: 'Amina Yusuf', idNumber: 'X1', attributes: {} } }),
    ]) {
      expect(parseVerifyResponse(body)).toBeNull();
      const html = await renderVerify(body);
      expect(html).toContain('CANNOT VERIFY RIGHT NOW');
      expect(html).not.toContain('Amina');
      expect(html).not.toContain('status-verified');
    }
  });

  it('the proof row is driven by proof.payloadErased only', () => {
    const d = parseVerifyResponse(erasedBody())!;
    expect(d.erased).toBe(true);
    expect(d.holder).toBeNull();
    expect(buildProofRows(d.proof).map((r) => r.id)).toEqual(['signature', 'payload', 'anchor']);
    expect(buildProofRows(d.proof)[1]).toMatchObject({ label: 'Signed details', ok: false });
    expect(buildProofRows({ ...d.proof!, payloadErased: false }).map((r) => r.id)).toEqual(['signature', 'anchor']);
  });

  it('keeps noindex, no-referrer and the 375 px page frame', () => {
    const page = text('src/app/v/[token]/page.tsx');
    expect(page).toMatch(/robots: \{ index: false/);
    expect(page).toContain("referrer: 'no-referrer'");
    expect(page).toContain('max-w-xl');
    expect(page).toContain('break-words');
    expect(page).toContain('break-all');
  });
});

describe('erase dialog (E22)', () => {
  const holder = {
    id: 'h1',
    fullName: 'Amina Yusuf',
    credentials: [
      { id: 'c1', credentialNumber: 'STU-1', storedStatus: 'ACTIVE' },
      { id: 'c2', credentialNumber: 'STU-2', storedStatus: 'ACTIVE' },
    ],
  };
  const html = renderToStaticMarkup(<EraseHolderDialog holder={holder} onClose={() => undefined} onErased={() => undefined} />);

  it('says it cannot be undone and that active credentials are revoked', () => {
    expect(html).toContain('This cannot be undone');
    expect(html).toContain('2 active credentials are revoked');
    expect(html).toContain('revoking is final');
  });

  it('offers exactly the three fixed reasons as radio buttons and no free text', () => {
    expect(ERASE_REASONS.map((r) => r.code)).toEqual(['HOLDER_REQUEST', 'RETENTION_PERIOD_ENDED', 'OTHER_LEGAL_GROUND']);
    expect(html.match(/type="radio"/g)).toHaveLength(3);
    for (const r of ERASE_REASONS) expect(html).toContain(`value="${r.code}"`);
    expect(html).not.toContain('<textarea');
  });

  it('needs the password and the typed name, and starts with the confirm button disabled', () => {
    expect(html).toContain('type="password"');
    expect(html).toContain('current-password');
    expect(html).toContain('Type the holder&#x27;s full name to confirm: Amina Yusuf');
    expect(html).toMatch(/<button type="submit" disabled=""[^>]*>Erase holder permanently/);
  });

  it('blocks a mismatched name, a missing password or reason, and accepts the right name in any case and spacing', () => {
    const ok = { typedName: 'Amina Yusuf', fullName: 'Amina Yusuf', password: 'pw', reasonCode: 'HOLDER_REQUEST' };
    expect(canConfirmErase(ok)).toBe(true);
    expect(canConfirmErase({ ...ok, typedName: '  amina   YUSUF ' })).toBe(true);
    expect(canConfirmErase({ ...ok, typedName: 'Amina Yusu' })).toBe(false);
    expect(canConfirmErase({ ...ok, typedName: 'Amina Yusuf Ali' })).toBe(false);
    expect(canConfirmErase({ ...ok, typedName: '' })).toBe(false);
    expect(canConfirmErase({ ...ok, password: '' })).toBe(false);
    expect(canConfirmErase({ ...ok, reasonCode: null })).toBe(false);
    expect(canConfirmErase({ ...ok, reasonCode: 'BECAUSE' })).toBe(false);
    expect(canConfirmErase({ ...ok, busy: true })).toBe(false);
    expect(nameMatches('anything', null)).toBe(false);
    // NFC: a decomposed "e with acute" equals the composed one
    expect(nameMatches('José', 'José')).toBe(true);
  });

  it('the dialog uses that same check for the confirm button and sends exactly password, confirmName, reasonCode', () => {
    const src = text('src/components/holders/erase-dialog.tsx');
    expect(src).toContain('canConfirmErase({ typedName, fullName: holder.fullName, password, reasonCode, busy })');
    expect(src).toContain('disabled={!ok}');
    expect(src).toMatch(/password,\s+confirmName: typedName,\s+reasonCode,/);
  });

  it('works at 375 px: bottom-sheet dialog, 44 px targets, full-width buttons, no fixed widths', () => {
    expect(html).toContain('min-h-11'); // radio rows
    expect(html).toContain('max-sm:min-h-11');
    expect(html).toContain('max-sm:w-full');
    expect(html).toContain('flex-col-reverse');
    const dialog = text('src/components/holders/dialog.tsx');
    expect(dialog).toContain('items-end');
    expect(dialog).toContain('overflow-y-auto');
    expect(dialog).toContain('max-sm:min-h-11');
    expect(html).not.toMatch(/\bw-\[\d+px\]/);
  });

  it('lists the suspended credentials from a 409, as links to their detail pages', () => {
    const err = new ApiError(409, 'HOLDER_HAS_SUSPENDED_CREDENTIALS', 'x', {
      error: { code: 'HOLDER_HAS_SUSPENDED_CREDENTIALS', credentialNumbers: ['STU-2', 7, 'STU-9'] },
    });
    expect(suspendedNumbers(err)).toEqual(['STU-2', 'STU-9']);
    expect(suspendedNumbers(new ApiError(409, 'HOLDER_ERASED', 'x'))).toBeNull();
    expect(eraseErrorText(err)).toMatch(/Reinstate them first/);
    const src = text('src/components/holders/erase-dialog.tsx');
    expect(src).toContain('Reinstate these credentials first');
    expect(src).toContain('/dashboard/credentials/${encodeURIComponent(id)}');
  });

  it('has clear texts for the other API errors and never echoes the API message for the known codes', () => {
    for (const code of [
      'PASSWORD_INVALID',
      'CONFIRMATION_MISMATCH',
      'HOLDER_ERASED',
      'CREDENTIAL_NOT_ERASABLE',
      'RATE_LIMITED',
      'RATE_LIMIT_UNAVAILABLE',
    ]) {
      expect(eraseErrorText(new ApiError(400, code, 'RAW SERVER TEXT'))).not.toContain('RAW SERVER TEXT');
    }
    expect(eraseDoneText({ id: 'h', erasedAt: 'x', credentials: { revoked: 1, erased: 2 }, storageCleanupQueued: true })).toContain(
      '1 credential was revoked',
    );
  });
});

describe('erased holder on the profile and in lists (E23)', () => {
  it('shows "Erased" with no personal data', () => {
    const html = renderToStaticMarkup(<ErasedNotice erasedAt="2026-12-01T10:00:00Z" />);
    expect(html).toContain('Erased');
    expect(html).toContain('cannot be restored');
    expect(html).not.toMatch(/Edit|Archive|Issue a credential|Erase holder/);
  });

  it('the profile hides photo, edit, archive, issue and link actions for an erased holder, and offers erase only to live ones', () => {
    const src = text('src/app/dashboard/holders/[id]/profile.tsx');
    expect(src).toContain('{erased && <ErasedNotice');
    expect(src).toContain('{!erased && (\n          <Card>');
    expect(src).toContain('{!erased && <EraseDangerZone');
    expect(src).toContain('{!erased && editing && (');
    expect(src).toContain('<PageTitle>{holderLabel(h)}</PageTitle>');
    expect(src).toContain('archived={!!h.archivedAt || erased}');
    // the danger action is the last card before the dialogs
    expect(src.indexOf('<Card title="History">')).toBeLessThan(src.indexOf('<EraseDangerZone'));
  });

  it('the danger zone is a full-width 44 px danger button on phones', () => {
    const html = renderToStaticMarkup(<EraseDangerZone onErase={() => undefined} />);
    expect(html).toContain('Erase holder');
    expect(html).toContain('max-sm:min-h-11');
    expect(html).toContain('max-sm:w-full');
    expect(html).toContain('bg-btn-danger');
  });

  it('labels an erased holder "Erased holder" in lists, bulk job pages, credential pages and the issue form', () => {
    expect(ERASED_HOLDER_LABEL).toBe('Erased holder');
    expect(holderLabel({ fullName: null, erasedAt: '2026-12-01T10:00:00Z' })).toBe('Erased holder');
    expect(holderLabel({ fullName: null, erased: true })).toBe('Erased holder');
    expect(holderLabel({ fullName: 'Amina Yusuf', erased: false })).toBe('Amina Yusuf');
    expect(text('src/app/dashboard/holders/holders.tsx')).toContain('{holderLabel(h)}');
    expect(text('src/components/holders/bulk.tsx')).toContain('{holderLabel(it)}');
    expect(text('src/app/dashboard/credentials/credential-list.tsx')).toContain('{holderLabel(r.holder)}');
    expect(text('src/app/dashboard/credentials/[id]/detail.tsx')).toContain('{holderLabel(c.holder)}');
    expect(text('src/app/dashboard/credentials/new/issue-form.tsx')).toContain('.filter((h) => !h.erasedAt)');
  });

  it('offers only View on an erased credential', () => {
    expect(rowActionsFor('REVOKED', true).map((a) => a.id)).toEqual(['view']);
    expect(rowActionsFor('REVOKED').map((a) => a.id)).toContain('reissue');
    const html = renderToStaticMarkup(<RowActions id="c1" number="STU-1" status="REVOKED" erased />);
    expect(html).toContain('View: credential STU-1');
    expect(html).not.toContain('Reissue');
  });
});

describe('reason hint', () => {
  it('is the exact wording and shows under a reason field', () => {
    expect(REASON_HINT).toBe("Don't include personal data; reasons are kept permanently in the audit log.");
    const html = renderToStaticMarkup(<Field id="reason" label="Reason" value="" onChange={() => undefined} hint={REASON_HINT} />);
    expect(html).toContain("Don&#x27;t include personal data; reasons are kept permanently in the audit log.");
    expect(html).toContain('aria-describedby="reason-hint"');
  });

  it('every revoke, suspend, reissue and reinstate reason field carries it', () => {
    for (const f of [
      'src/app/dashboard/credentials/[id]/detail.tsx',
      'src/app/dashboard/keys/keys-view.tsx',
      'src/app/dashboard/platform/status-dialogs.tsx',
    ]) {
      expect(text(f), f).toContain('hint={REASON_HINT}');
    }
  });
});
