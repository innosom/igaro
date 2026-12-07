// T-094: pure helpers for the Overview page (GET /overview, ADR 0064). No IP hashes, user agents or tokens exist in the
// response; nothing here adds any.

export interface OverviewAttention {
  expiringSoon?: { count: number; days: number };
  holdersWithoutPhoto?: { count: number };
  failedEmails?: { count: number; days: number; credentialId?: string };
  failedCards?: { count: number; credentialId?: string };
  importsToFix?: { count: number; batchId?: string };
  signingKeyAge?: { ageDays: number };
}

export interface OverviewRecent {
  at: string;
  action: string;
  actorName: string | null;
  target: { type: string; label: string } | null;
  text: string;
}

export interface GettingStartedFlags {
  logoUploaded: boolean;
  themeChanged: boolean;
  credentialType: boolean;
  holder: boolean;
  publishedCardDesign: boolean;
  credentialIssued: boolean;
  dismissed: boolean;
}

export interface OverviewData {
  generatedAt: string;
  counts: { total: number; byStatus: Record<string, number> };
  attention: OverviewAttention;
  scans: {
    last7Days: number;
    last30Days: number;
    daily: { day: string; count: number }[];
    revokedSuspendedOrExpired: number;
    verificationFailed: number;
  };
  recent: OverviewRecent[];
  gettingStarted: GettingStartedFlags;
}

export interface AttentionLine {
  key: string;
  text: string;
  href: string;
  linkLabel: string;
}

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

/** Only the non-zero items, each with a plain sentence and a link to the filtered page. */
export function attentionLines(a: OverviewAttention): AttentionLine[] {
  const out: AttentionLine[] = [];
  if (a.expiringSoon && a.expiringSoon.count > 0) {
    const { count, days } = a.expiringSoon;
    out.push({
      key: 'expiring',
      text: `${plural(count, 'credential expires', 'credentials expire')} within ${days} days.`,
      href: `/dashboard/credentials?status=ACTIVE&expiring=${encodeURIComponent(String(days))}`,
      linkLabel: 'View expiring credentials',
    });
  }
  if (a.holdersWithoutPhoto && a.holdersWithoutPhoto.count > 0) {
    const { count } = a.holdersWithoutPhoto;
    out.push({
      key: 'photos',
      text: `${plural(count, 'holder has', 'holders have')} no photo.`,
      href: '/dashboard/holders?photo=missing',
      linkLabel: 'View holders with no photo',
    });
  }
  if (a.failedEmails && a.failedEmails.count > 0) {
    const { count, credentialId } = a.failedEmails;
    out.push({
      key: 'emails',
      text: `${plural(count, 'email', 'emails')} could not be delivered.`,
      href: count === 1 && credentialId ? `/dashboard/credentials/${encodeURIComponent(credentialId)}` : '/dashboard/credentials',
      linkLabel: count === 1 ? 'Open the credential' : 'View credentials',
    });
  }
  if (a.failedCards && a.failedCards.count > 0) {
    const { count, credentialId } = a.failedCards;
    out.push({
      key: 'cards',
      text: `${plural(count, 'card', 'cards')} could not be drawn.`,
      href: count === 1 && credentialId ? `/dashboard/credentials/${encodeURIComponent(credentialId)}` : '/dashboard/credentials',
      linkLabel: count === 1 ? 'Open the credential' : 'View credentials',
    });
  }
  if (a.importsToFix && a.importsToFix.count > 0) {
    const { count, batchId } = a.importsToFix;
    out.push({
      key: 'imports',
      text: `${plural(count, 'import has', 'imports have')} rows to fix.`,
      href: count === 1 && batchId ? `/dashboard/import?batch=${encodeURIComponent(batchId)}` : '/dashboard/import',
      linkLabel: 'Fix the rows',
    });
  }
  if (a.signingKeyAge) {
    const months = Math.floor(a.signingKeyAge.ageDays / 30);
    out.push({
      key: 'key',
      text: `Your signing key is ${months} months old. Consider rotating it.`,
      href: '/dashboard/keys',
      linkLabel: 'Signing keys',
    });
  }
  return out;
}

/** Bar heights as whole percents of the busiest day (a day with scans never rounds below 4 so it stays visible). */
export function barHeights(daily: { count: number }[]): number[] {
  const max = Math.max(0, ...daily.map((d) => d.count));
  if (max === 0) return daily.map(() => 0);
  return daily.map((d) => (d.count === 0 ? 0 : Math.max(4, Math.round((d.count / max) * 100))));
}

export const dayLabel = (day: string): string => {
  const d = new Date(`${day}T00:00:00Z`);
  return Number.isNaN(d.getTime()) ? day : d.toLocaleDateString('en-GB', { month: 'short', day: 'numeric', timeZone: 'UTC' });
};

export interface ChecklistItem {
  key: keyof Omit<GettingStartedFlags, 'dismissed'>;
  label: string;
  href: string;
  done: boolean;
}

export function checklist(g: GettingStartedFlags): { items: ChecklistItem[]; done: number; total: number; percent: number } {
  const items: ChecklistItem[] = [
    { key: 'logoUploaded', label: 'Upload your logo', href: '/dashboard/branding', done: g.logoUploaded },
    { key: 'themeChanged', label: 'Choose your colours and fonts', href: '/dashboard/branding', done: g.themeChanged },
    { key: 'credentialType', label: 'Create a credential type', href: '/dashboard/types', done: g.credentialType },
    { key: 'holder', label: 'Add a holder', href: '/dashboard/holders', done: g.holder },
    { key: 'publishedCardDesign', label: 'Publish a card design', href: '/dashboard/branding', done: g.publishedCardDesign },
    { key: 'credentialIssued', label: 'Issue your first credential', href: '/dashboard/credentials/new', done: g.credentialIssued },
  ];
  const done = items.filter((i) => i.done).length;
  return { items, done, total: items.length, percent: Math.round((done / items.length) * 100) };
}

/** Shown until every step is done or the admin hid it. */
export const showGettingStarted = (g: GettingStartedFlags): boolean => !g.dismissed && checklist(g).done < 6;
