import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { attentionLines, barHeights, checklist, showGettingStarted, type GettingStartedFlags, type OverviewData } from './overview';
import {
  AttentionCard,
  GettingStartedCard,
  QuickActions,
  RecentCard,
  ScanCard,
  StatusTiles,
} from '@/app/dashboard/overview-cards';

const flags = (o: Partial<GettingStartedFlags> = {}): GettingStartedFlags => ({
  logoUploaded: false,
  themeChanged: false,
  credentialType: false,
  holder: false,
  publishedCardDesign: false,
  credentialIssued: false,
  dismissed: false,
  ...o,
});

const daily = Array.from({ length: 30 }, (_, i) => ({ day: `2026-11-${String(i + 1).padStart(2, '0')}`, count: i === 29 ? 10 : i % 3 }));
const scans: OverviewData['scans'] = { last7Days: 12, last30Days: 40, daily, revokedSuspendedOrExpired: 3, verificationFailed: 1 };

describe('attentionLines', () => {
  it('is empty when nothing is present or counts are zero', () => {
    expect(attentionLines({})).toEqual([]);
    expect(attentionLines({ expiringSoon: { count: 0, days: 30 } })).toEqual([]);
  });
  it('links straight to a single credential or batch and to the list otherwise', () => {
    const one = attentionLines({ failedEmails: { count: 1, days: 14, credentialId: 'c 1' }, importsToFix: { count: 1, batchId: 'b1' } });
    expect(one[0]?.href).toBe('/dashboard/credentials/c%201');
    expect(one[1]?.href).toBe('/dashboard/import?batch=b1');
    const many = attentionLines({ failedCards: { count: 3 }, importsToFix: { count: 2 } });
    expect(many.map((l) => l.href)).toEqual(['/dashboard/credentials', '/dashboard/import']);
  });
  it('covers photos, expiring and keys', () => {
    const l = attentionLines({ expiringSoon: { count: 2, days: 30 }, holdersWithoutPhoto: { count: 1 }, signingKeyAge: { ageDays: 340 } });
    expect(l.map((x) => x.href)).toEqual(['/dashboard/credentials?status=ACTIVE&expiring=30', '/dashboard/holders?photo=missing', '/dashboard/keys']);
    expect(l[0]?.text).toBe('2 credentials expire within 30 days.');
    expect(l[1]?.text).toBe('1 holder has no photo.');
    expect(l[2]?.text).toContain('11 months');
  });
});

describe('barHeights', () => {
  it('scales to the busiest day and keeps small days visible', () => {
    expect(barHeights([{ count: 0 }, { count: 1 }, { count: 100 }])).toEqual([0, 4, 100]);
    expect(barHeights([{ count: 0 }, { count: 0 }])).toEqual([0, 0]);
  });
});

describe('getting started', () => {
  it('counts progress and hides when all done or dismissed', () => {
    expect(checklist(flags({ holder: true, logoUploaded: true })).percent).toBe(33);
    expect(showGettingStarted(flags())).toBe(true);
    expect(showGettingStarted(flags({ dismissed: true }))).toBe(false);
    const all = flags({ logoUploaded: true, themeChanged: true, credentialType: true, holder: true, publishedCardDesign: true, credentialIssued: true });
    expect(showGettingStarted(all)).toBe(false);
  });
});

describe('cards', () => {
  it('quick actions are four links with Issue first', () => {
    const html = renderToStaticMarkup(<QuickActions />);
    expect(html.match(/<a /g)).toHaveLength(4);
    expect(html.indexOf('Issue')).toBeLessThan(html.indexOf('Import'));
    expect(html).toContain('/dashboard/branding');
  });
  it('tiles show total and five statuses', () => {
    const html = renderToStaticMarkup(<StatusTiles counts={{ total: 9, byStatus: { ACTIVE: 5, REVOKED: 1 } }} />);
    expect(html).toContain('Credentials: 9 total');
    for (const s of ['ACTIVE', 'SUSPENDED', 'REVOKED', 'SUPERSEDED', 'EXPIRED']) expect(html).toContain(s);
    expect(html).not.toContain('DRAFT');
  });
  it('TOTAL is a branded pill shaped like the status pills, with the kit credential icon', () => {
    const html = renderToStaticMarkup(<StatusTiles counts={{ total: 9, byStatus: {} }} />);
    const total = html.match(/<span data-testid="total-chip"[^>]*class="([^"]*)"/)?.[1] ?? '';
    for (const c of ['rounded-full', 'border', 'px-2.5', 'py-0.5', 'text-xs', 'font-bold', 'whitespace-nowrap', 'border-ink', 'bg-panel', 'text-ink']) expect(total).toContain(c);
    expect(total).not.toMatch(/dark:/);
    expect(html).toContain('TOTAL');
    expect(html).toContain('<rect x="3" y="5" width="18" height="14" rx="3"');
    // two tiles per row at 375 px
    expect(html).toContain('grid-cols-2');
  });
  it('attention card shows the all-good message', () => {
    expect(renderToStaticMarkup(<AttentionCard attention={{}} />)).toContain('All good. Nothing needs your attention.');
    expect(renderToStaticMarkup(<AttentionCard attention={{ holdersWithoutPhoto: { count: 2 } }} />)).not.toContain('All good');
  });
  it('scan card has 30 bars, an accessible table, the kit pills and the privacy note', () => {
    const html = renderToStaticMarkup(<ScanCard scans={scans} />);
    expect(html.match(/data-bar=/g)).toHaveLength(30);
    expect(html.match(/<tr>/g)).toHaveLength(31);
    expect(html).toContain('<caption>Scans per day, last 30 days</caption>');
    expect(html).toContain('aria-hidden="true" data-testid="scan-bars"');
    for (const w of ['REVOKED', 'SUSPENDED', 'EXPIRED']) expect(html).toContain(`alt="${w}"`);
    expect(html).toContain('data-icon="shield-alert"');
    expect(html).toContain('Counts only. iGARO never records who scanned.');
    expect(html).toContain('bg-igaro-amber');
  });
  it('scan card empty state has no chart', () => {
    const html = renderToStaticMarkup(<ScanCard scans={{ ...scans, last7Days: 0, last30Days: 0, daily: daily.map((d) => ({ ...d, count: 0 })) }} />);
    expect(html).toContain('No scans yet');
    expect(html).not.toContain('data-bar=');
  });
  it('recent card lists lines with See all, and an empty state', () => {
    const r = [{ at: '2026-12-01T10:00:00Z', action: 'credential.revoked', actorName: 'Ada', target: null, text: 'Ada revoked 2026-000003' }];
    const html = renderToStaticMarkup(<RecentCard recent={r} />);
    expect(html).toContain('Ada revoked 2026-000003');
    expect(html).toContain('href="/dashboard/audit"');
    expect(renderToStaticMarkup(<RecentCard recent={[]} />)).toContain('No activity yet');
  });
  it('getting started card shows progress, links for open items and Hide this', () => {
    const html = renderToStaticMarkup(<GettingStartedCard flags={flags({ holder: true })} onHide={() => undefined} />);
    expect(html).toContain('role="progressbar"');
    expect(html).toContain('aria-valuenow="1"');
    expect(html).toContain('1 of 6 done');
    expect(html).toContain('Hide this');
    expect(html).toContain('href="/dashboard/types"');
    expect(html).not.toContain('href="/dashboard/holders"');
  });
  it('never renders hash-like or token fields', () => {
    const html = renderToStaticMarkup(<ScanCard scans={scans} />) + renderToStaticMarkup(<RecentCard recent={[]} />);
    expect(html.toLowerCase()).not.toMatch(/iphash|ip_hash|useragent|token/);
  });
});
