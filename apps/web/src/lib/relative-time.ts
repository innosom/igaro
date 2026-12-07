// T-095: display-only time helpers for the dashboard. Pure functions: `now`, `locale` and `timeZone` are always passed in,
// so they are testable. The viewer's locale and time zone are read in the browser only (see components/relative-time.tsx)
// and are never sent to the server.

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

/** Entries older than this many calendar days show an absolute date such as "6 Dec". */
export const RELATIVE_MAX_DAYS = 7;
/** Consecutive entries by the same actor with the same action within this window are shown as one line. */
export const GROUP_WINDOW_MS = 10 * MINUTE;
export const RECENT_MAX_LINES = 8;

export interface TimeOptions {
  locale?: string | string[];
  timeZone?: string;
}

const capitalise = (s: string, locale?: string | string[]) => (s ? s.charAt(0).toLocaleUpperCase(locale) + s.slice(1) : s);

/** Calendar year/month/day of an instant in a time zone, as a day number (so day differences ignore DST and hours). */
function dayNumber(d: Date, timeZone?: string): { day: number; year: number } {
  const parts = new Intl.DateTimeFormat('en-US', { timeZone, year: 'numeric', month: 'numeric', day: 'numeric' }).formatToParts(d);
  const get = (t: string) => Number(parts.find((p) => p.type === t)?.value);
  const year = get('year');
  return { day: Math.round(Date.UTC(year, get('month') - 1, get('day')) / 86_400_000), year };
}

/** Absolute short date: "6 Dec" (the year is added when it is not the current year in that time zone). */
export function formatShortDate(iso: string, now: Date, { locale, timeZone }: TimeOptions = {}): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return 'Unknown';
  const sameYear = dayNumber(d, timeZone).year === dayNumber(now, timeZone).year;
  return new Intl.DateTimeFormat(locale, { timeZone, day: 'numeric', month: 'short', ...(sameYear ? {} : { year: 'numeric' }) }).format(d);
}

/** Exact local date and time for the tooltip, e.g. "6 Dec 2026, 18:39 UTC". */
export function formatExact(iso: string, { locale, timeZone }: TimeOptions = {}): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return 'Unknown';
  return new Intl.DateTimeFormat(locale, {
    timeZone,
    year: 'numeric',
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    timeZoneName: 'short',
  }).format(d);
}

/**
 * "Just now", "5 minutes ago", "2 hours ago", "Yesterday", "3 days ago", then "6 Dec" after 7 days.
 * Day counts are calendar days in the viewer's time zone. A time in the future (clock skew) reads as "now".
 */
export function formatRelative(iso: string, now: Date, { locale, timeZone }: TimeOptions = {}): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return 'Unknown';
  const diff = now.getTime() - d.getTime();
  const rtf = new Intl.RelativeTimeFormat(locale, { numeric: 'auto' });
  if (diff < MINUTE) return capitalise(rtf.format(0, 'second'), locale);
  if (diff < HOUR) return capitalise(rtf.format(-Math.floor(diff / MINUTE), 'minute'), locale);
  if (diff < 24 * HOUR) return capitalise(rtf.format(-Math.floor(diff / HOUR), 'hour'), locale);
  const days = dayNumber(now, timeZone).day - dayNumber(d, timeZone).day;
  if (days <= RELATIVE_MAX_DAYS) return capitalise(rtf.format(-Math.max(days, 1), 'day'), locale);
  return formatShortDate(iso, now, { locale, timeZone });
}

export interface GroupableEntry {
  at: string;
  action: string;
  actorName: string | null;
  text: string;
}

export interface GroupedEntry<T extends GroupableEntry> {
  entry: T;
  count: number;
}

/**
 * Display-only grouping of an audit list (newest first or any order). An entry joins the open group when it has the same
 * actor, the same action and the same sentence (so two different targets are never merged) and lies within 10 minutes
 * of the group's first entry. Only consecutive entries group. The result is cut to `max` lines.
 */
export function groupRecent<T extends GroupableEntry>(entries: T[], max = RECENT_MAX_LINES): GroupedEntry<T>[] {
  const out: (GroupedEntry<T> & { anchor: number })[] = [];
  for (const e of entries) {
    const t = new Date(e.at).getTime();
    const last = out[out.length - 1];
    if (
      last &&
      last.entry.actorName === e.actorName &&
      last.entry.action === e.action &&
      last.entry.text === e.text &&
      Number.isFinite(t) &&
      Math.abs(last.anchor - t) <= GROUP_WINDOW_MS
    ) {
      last.count += 1;
    } else {
      out.push({ entry: e, count: 1, anchor: t });
    }
  }
  return out.slice(0, max).map(({ entry, count }) => ({ entry, count }));
}

export const groupedText = (g: GroupedEntry<GroupableEntry>): string => (g.count > 1 ? `${g.entry.text} · ${g.count} times` : g.entry.text);
