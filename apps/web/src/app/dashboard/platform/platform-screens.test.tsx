import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { alerts, detail, institutions, stats } from '@/lib/platform-fixtures';
import { InstitutionCards, InstitutionTable, truncateKid } from './institution-cards';
import { AlertsList, AlertsStrip, PlatformStatTiles } from './platform-parts';
import { ReactivateDialog, RenameDialog, SuspendDialog } from './status-dialogs';
import { AdminsCard, HistoryCard, KeyCard, Toast, TitleRow } from './institutions/[id]/detail-parts';

const noop = () => undefined;

describe('stat tiles', () => {
  it('renders four tiles, 2x2 on phones, with no red outline at zero forgery alerts', () => {
    const html = renderToStaticMarkup(<PlatformStatTiles stats={stats} />);
    expect(html).toContain('grid-cols-2');
    expect(html.match(/<li /g)).toHaveLength(4);
    for (const t of ['Institutions', '4 active, 1 suspended', 'Credentials', '80 active, 8 revoked', 'Scans in 7 days', 'Forgery alerts in 30 days']) {
      expect(html).toContain(t);
    }
    expect(html).not.toContain('data-alert');
    expect(html).not.toContain('border-bad-line');
  });
  it('outlines the forgery tile in red, with words, when above zero', () => {
    const html = renderToStaticMarkup(<PlatformStatTiles stats={{ ...stats, failedVerifications: { last30Days: 2 } }} />);
    expect(html.match(/data-alert="true"/g)).toHaveLength(1);
    expect(html).toMatch(/data-tile="forgery"[^>]*class="[^"]*border-bad-line/);
    expect(html).toContain('Altered or forged credentials detected');
  });
});

describe('alerts strip and list', () => {
  it('shows the newest alert and View all', () => {
    const html = renderToStaticMarkup(<AlertsStrip alerts={alerts} open={false} onToggle={noop} />);
    expect(html).toContain('Verification failed');
    expect(html).toContain('Alpha University');
    expect(html).toContain('STU-0001');
    expect(html).toContain('>View all<');
    expect(html).toContain('max-sm:min-h-11');
  });
  it('says all good and hides the button with no alerts', () => {
    const html = renderToStaticMarkup(<AlertsStrip alerts={[]} open={false} onToggle={noop} />);
    expect(html).toContain('No failed verifications');
    expect(html).not.toContain('View all');
  });
  it('lists every alert with time, institution, credential number and result, and no link on the number', () => {
    const html = renderToStaticMarkup(<AlertsList alerts={alerts} />);
    expect(html.match(/<li /g)).toHaveLength(2);
    for (const t of ['Key compromised', 'Beta College', 'beta-college', 'Credential unknown', 'Credential STU-0001', '<time']) expect(html).toContain(t);
    expect(html).not.toContain('<a ');
  });
});

describe('institutions list', () => {
  const cards = renderToStaticMarkup(<InstitutionCards items={institutions} />);
  const table = renderToStaticMarkup(<InstitutionTable items={institutions} />);

  it('cards: shown below 640 px only, one tappable (44 px) link per institution, no Suspend button', () => {
    expect(cards).toContain('sm:hidden');
    expect(cards.match(/<li>/g)).toHaveLength(4);
    expect(cards.match(/min-h-11/g)).toHaveLength(4);
    expect(cards).toContain('href="/dashboard/platform/institutions/i1"');
    for (const t of ['Alpha University', 'alpha-uni', 'ACTIVE', 'SUSPENDED']) expect(cards).toContain(t);
    expect(cards + table).not.toContain('Suspend<');
    expect(cards + table).not.toContain('Confirm suspend');
  });
  it('shows each invite state without status colours; expired is plain text with an icon', () => {
    for (const html of [cards, table]) {
      expect(html).toContain('Accepted');
      expect(html).toContain('>Pending<');
      expect(html).toContain('No admin');
      expect(html).toMatch(/data-invite="expired"[^>]*>.*?<\/svg>Invite expired</);
      const invites = html.match(/<span data-invite="[^>]*>/g) ?? [];
      expect(invites.length).toBeGreaterThanOrEqual(4);
      for (const tag of invites) expect(tag).not.toMatch(/text-(ok|warn|bad)\b/);
    }
  });
  it('table: hidden on phones, columns as specified, credentials count and Open link', () => {
    expect(table).toContain('max-sm:hidden');
    for (const h of ['>Name<', '>Status<', '>Admin invite<', '>Credentials<']) expect(table).toContain(h);
    expect(table).toContain('>12<');
    expect(table).toContain('>Open<');
    expect(table).toContain('min-h-11');
  });
  it('truncates long key ids', () => {
    expect(truncateKid('short-kid')).toBe('short-kid');
    expect(truncateKid('igaro-example-uni-2026-0123456789abcdef')).toContain('…');
  });
});

describe('institution detail', () => {
  it('title row has name, slug and status pill', () => {
    const html = renderToStaticMarkup(<TitleRow name="Gamma Institute" status="SUSPENDED" slug="gamma" />);
    expect(html).toContain('Gamma Institute');
    expect(html).toContain('SUSPENDED');
  });
  it('admins: Resend invite (primary amber) only for pending and expired', () => {
    const html = renderToStaticMarkup(<AdminsCard admins={detail.admins} busyId={null} onResend={noop} />);
    expect(html.match(/>Resend invite</g)).toHaveLength(2);
    expect(html).toContain('bg-btn-primary');
    expect(html).toContain('Invite expired');
    expect(html).toContain('Accepted');
    expect(html).toContain('max-sm:min-h-11');
  });
  it('admins: disables the buttons while one is sending', () => {
    const html = renderToStaticMarkup(<AdminsCard admins={detail.admins} busyId="a1" onResend={noop} />);
    expect(html).toContain('Sending...');
    expect(html.match(/disabled=""/g)).toHaveLength(2);
  });
  it('admins: empty state', () => {
    expect(renderToStaticMarkup(<AdminsCard admins={[]} busyId={null} onResend={noop} />)).toContain('no admin');
  });
  it('signing key card is view only', () => {
    const html = renderToStaticMarkup(<KeyCard keys={detail.keys} activeKid="kid-abc" />);
    expect(html).toContain('Active');
    expect(html).toContain('Retired');
    expect(html).not.toContain('<button');
  });
  it('history shows suspended with its reason, and no reactivated row if none', () => {
    const html = renderToStaticMarkup(<HistoryCard detail={detail} />);
    expect(html).toContain('Institution created');
    expect(html).toContain('Admin invited');
    expect(html).toContain('Reason: Unpaid');
    expect(html).not.toContain('Reactivated');
    expect(renderToStaticMarkup(<HistoryCard detail={{ ...detail, reactivatedAt: '2026-11-12T00:00:00Z' }} />)).toContain('Reactivated');
  });
  it('toast is a polite status region that fits a phone', () => {
    const html = renderToStaticMarkup(<Toast message="A new invite was sent" onClose={noop} />);
    expect(html).toContain('role="status"');
    expect(html).toContain('inset-x-4');
    expect(html).toContain('A new invite was sent');
  });
});

describe('rename dialog (T-113)', () => {
  const props = { open: true, oldName: 'Tolmo Society', value: 'Tolmô Society', onValue: noop, onConfirm: noop, onCancel: noop };
  const confirm = (html: string) => html.match(/<button[^>]*>Rename<\/button>/)?.[0] ?? '';

  it('shows the old name, the new name field and the redraw note', () => {
    const html = renderToStaticMarkup(<RenameDialog {...props} />);
    expect(html).toContain('Tolmo Society');
    expect(html).toContain('New name');
    expect(html).toContain('redrawn');
    expect(confirm(html)).not.toBe('');
    expect(confirm(html)).not.toContain('disabled=""');
  });
  it('blocks empty, too long and unchanged names', () => {
    for (const value of ['', '   ', 'x'.repeat(121), 'Tolmo Society']) {
      expect(confirm(renderToStaticMarkup(<RenameDialog {...props} value={value} />)), value).toContain('disabled=""');
    }
  });
  it('shows a visible error message for an invalid non-empty value', () => {
    expect(renderToStaticMarkup(<RenameDialog {...props} value={'x'.repeat(121)} />)).toContain('at most 120');
  });
  it('fits 375 px: capped width, scrolls inside, long names wrap, no fixed widths', () => {
    const html = renderToStaticMarkup(<RenameDialog {...props} oldName={'W'.repeat(120)} />);
    expect(html).toContain('max-h-[calc(100dvh-2rem)]');
    expect(html).toContain('w-full max-w-md');
    expect(html).toContain('break-words');
    expect(html).not.toMatch(/\bw-\[\d+px\]|whitespace-nowrap/);
  });
  it('closed renders nothing; History shows a rename', () => {
    expect(renderToStaticMarkup(<RenameDialog {...props} open={false} />)).toBe('');
    const h = renderToStaticMarkup(<HistoryCard detail={{ ...detail, renames: [{ from: 'A', to: 'B', at: '2026-12-01T00:00:00Z' }] }} />);
    expect(h).toContain('Renamed from');
  });
});

describe('suspend and reactivate dialogs', () => {
  const props = { open: true, name: 'Gamma Institute', slug: 'gamma', reason: 'Unpaid', typed: '', onReason: noop, onTyped: noop, onConfirm: noop, onCancel: noop };
  const confirmButton = (html: string) => html.match(/<button[^>]*>Suspend institution<\/button>/)?.[0] ?? '';

  it('explains the effect, asks for a reason and the slug', () => {
    const html = renderToStaticMarkup(<SuspendDialog {...props} />);
    expect(html).toContain('not be able to sign in');
    expect(html).toContain('valid, with warning');
    expect(html).toContain('Reason (saved in the audit log)');
    expect(html).toContain('Type gamma to confirm');
    expect(html).toContain('role="alertdialog"');
  });
  it('fits a phone: width capped to the screen and scrolls inside', () => {
    const html = renderToStaticMarkup(<SuspendDialog {...props} />);
    expect(html).toContain('max-h-[calc(100dvh-2rem)]');
    expect(html).toContain('w-full max-w-md');
    expect(html).toContain('p-4');
  });
  it('blocks a slug mismatch', () => {
    for (const typed of ['', 'gamm', 'GAMMA', 'gamma2']) {
      expect(confirmButton(renderToStaticMarkup(<SuspendDialog {...props} typed={typed} />)), typed).toContain('disabled=""');
    }
  });
  it('blocks an empty reason even with the right slug', () => {
    expect(confirmButton(renderToStaticMarkup(<SuspendDialog {...props} typed="gamma" reason="  " />))).toContain('disabled=""');
  });
  it('enables the button for the exact slug with a reason', () => {
    const b = confirmButton(renderToStaticMarkup(<SuspendDialog {...props} typed="gamma" />));
    expect(b).not.toBe('');
    expect(b).not.toContain('disabled=""');
  });
  it('closed dialogs render nothing; reactivate is a simple confirm', () => {
    expect(renderToStaticMarkup(<SuspendDialog {...props} open={false} />)).toBe('');
    const html = renderToStaticMarkup(<ReactivateDialog open name="Gamma Institute" onConfirm={noop} onCancel={noop} />);
    expect(html).toContain('>Reactivate<');
    expect(html).not.toContain('<input');
  });
});
