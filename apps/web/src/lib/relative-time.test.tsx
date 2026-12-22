import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { RelativeTime } from '@/components/relative-time';
import { RecentCard } from '@/app/dashboard/overview-cards';
import { formatExact, formatRelative, formatShortDate, groupedText, groupRecent } from './relative-time';

const now = new Date('2026-12-07T12:00:00Z');
const ago = (ms: number) => new Date(now.getTime() - ms).toISOString();
const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const utc = { locale: 'en-GB', timeZone: 'UTC' };

describe('formatRelative thresholds', () => {
  it('reads minutes, hours, yesterday and days', () => {
    expect(formatRelative(ago(10_000), now, utc)).toBe('Now');
    expect(formatRelative(ago(5 * MIN), now, utc)).toBe('5 minutes ago');
    expect(formatRelative(ago(59 * MIN), now, utc)).toBe('59 minutes ago');
    expect(formatRelative(ago(2 * HOUR), now, utc)).toBe('2 hours ago');
    expect(formatRelative(ago(23 * HOUR), now, utc)).toBe('23 hours ago');
    expect(formatRelative(ago(30 * HOUR), now, utc)).toBe('Yesterday');
    expect(formatRelative(ago(3 * DAY), now, utc)).toBe('3 days ago');
    expect(formatRelative(ago(7 * DAY), now, utc)).toBe('7 days ago');
  });
  it('switches to an absolute date after 7 days', () => {
    expect(formatRelative('2026-11-29T23:00:00Z', now, utc)).toBe('29 Nov');
    expect(formatRelative('2026-12-06T18:39:00Z', new Date('2026-12-20T09:00:00Z'), utc)).toBe('6 Dec');
  });
  it('adds the year for another year, and treats the future and bad input safely', () => {
    expect(formatShortDate('2025-12-06T10:00:00Z', now, utc)).toBe('6 Dec 2025');
    expect(formatRelative(new Date(now.getTime() + 20_000).toISOString(), now, utc)).toBe('Now');
    expect(formatRelative('nope', now, utc)).toBe('Unknown');
  });
});

describe('formatRelative future', () => {
  const ahead = (ms: number) => new Date(now.getTime() + ms).toISOString();
  it('mirrors the past: minutes, hours, tomorrow, days, then the short date', () => {
    expect(formatRelative(ahead(5 * MIN), now, utc)).toBe('In 5 minutes');
    expect(formatRelative(ahead(3 * HOUR), now, utc)).toBe('In 3 hours');
    expect(formatRelative(ahead(30 * HOUR), now, utc)).toBe('Tomorrow');
    expect(formatRelative(ahead(3 * DAY), now, utc)).toBe('In 3 days');
    expect(formatRelative(ahead(7 * DAY), now, utc)).toBe('In 7 days');
    expect(formatRelative(ahead(30 * DAY), now, utc)).toMatch(/^\d+ \w{3}( \d{4})?$/);
  });
  it('keeps the exact time for the title', () => {
    expect(formatExact(ahead(7 * DAY), utc)).toMatch(/\d{2}:\d{2}/);
  });
});

describe('time zones', () => {
  it('counts calendar days in the viewer time zone', () => {
    const at = '2026-12-06T08:00:00Z'; // 28 hours before now
    expect(formatRelative(at, now, { locale: 'en-GB', timeZone: 'UTC' })).toBe('Yesterday');
    // Auckland (UTC+13): 6 Dec 21:00 local, now is 8 Dec 01:00 local, two calendar days apart.
    expect(formatRelative(at, now, { locale: 'en-GB', timeZone: 'Pacific/Auckland' })).toBe('2 days ago');
    // Los Angeles (UTC-8): 5 Dec 19:00 local vs 7 Dec 04:00 local for the next case; UTC alone would say 2 days.
    expect(formatRelative('2026-12-05T03:00:00Z', now, { locale: 'en-GB', timeZone: 'America/Los_Angeles' })).toBe('3 days ago');
  });
  it('shows the absolute date in the viewer time zone', () => {
    const later = new Date('2026-12-20T00:00:00Z');
    expect(formatRelative('2026-12-06T23:30:00Z', later, { locale: 'en-GB', timeZone: 'UTC' })).toBe('6 Dec');
    expect(formatRelative('2026-12-06T23:30:00Z', later, { locale: 'en-GB', timeZone: 'Asia/Tokyo' })).toBe('7 Dec');
  });
  it('gives the exact local date and time with the zone name', () => {
    expect(formatExact('2026-12-06T18:39:00Z', utc)).toContain('18:39');
    expect(formatExact('2026-12-06T18:39:00Z', { locale: 'en-GB', timeZone: 'Asia/Tokyo' })).toContain('03:39');
    expect(formatExact('2026-12-06T18:39:00Z', { locale: 'en-GB', timeZone: 'Asia/Tokyo' })).toContain('7 Dec');
  });
  it('uses the viewer locale', () => {
    expect(formatRelative(ago(2 * HOUR), now, { locale: 'fr', timeZone: 'UTC' })).toMatch(/2 heures/);
  });
});

const e = (at: string, over: Partial<{ action: string; actorName: string | null; text: string }> = {}) => ({
  at,
  action: 'institution.updated',
  actorName: 'Ada',
  text: 'Ada updated the institution profile',
  ...over,
});

describe('groupRecent', () => {
  it('groups consecutive same actor and action within 10 minutes', () => {
    const g = groupRecent([e('2026-12-07T10:09:00Z'), e('2026-12-07T10:05:00Z'), e('2026-12-07T10:00:00Z')]);
    expect(g).toHaveLength(1);
    expect(g[0]!.count).toBe(3);
    expect(g[0]!.entry.at).toBe('2026-12-07T10:09:00Z');
    expect(groupedText(g[0]!)).toBe('Ada updated the institution profile · 3 times');
  });
  it('does not group a different actor, action or sentence', () => {
    expect(groupRecent([e('2026-12-07T10:05:00Z'), e('2026-12-07T10:04:00Z', { actorName: 'Bob', text: 'Bob updated the institution profile' })])).toHaveLength(2);
    expect(groupRecent([e('2026-12-07T10:05:00Z'), e('2026-12-07T10:04:00Z', { action: 'key.rotated' })])).toHaveLength(2);
    expect(groupRecent([e('2026-12-07T10:05:00Z', { text: 'Ada revoked 1' }), e('2026-12-07T10:04:00Z', { text: 'Ada revoked 2' })])).toHaveLength(2);
  });
  it('does not group more than 10 minutes apart (10 exactly still groups)', () => {
    expect(groupRecent([e('2026-12-07T10:10:00Z'), e('2026-12-07T10:00:00Z')])).toHaveLength(1);
    expect(groupRecent([e('2026-12-07T10:10:01Z'), e('2026-12-07T10:00:00Z')])).toHaveLength(2);
  });
  it('only groups consecutive entries and measures from the first entry of the group', () => {
    const other = e('2026-12-07T10:04:00Z', { action: 'key.rotated' });
    expect(groupRecent([e('2026-12-07T10:05:00Z'), other, e('2026-12-07T10:03:00Z')])).toHaveLength(3);
    expect(groupRecent([e('2026-12-07T10:20:00Z'), e('2026-12-07T10:12:00Z'), e('2026-12-07T10:05:00Z')]).map((x) => x.count)).toEqual([2, 1]);
  });
  it('treats two system entries (no actor) as the same actor, and caps lines at 8', () => {
    expect(groupRecent([e('2026-12-07T10:05:00Z', { actorName: null }), e('2026-12-07T10:04:00Z', { actorName: null })])).toHaveLength(1);
    const many = Array.from({ length: 12 }, (_, i) => e(`2026-12-0${(i % 7) + 1}T10:00:00Z`, { text: `t${i}` }));
    expect(groupRecent(many)).toHaveLength(8);
    expect(groupedText(groupRecent([e('2026-12-07T10:05:00Z')])[0]!)).toBe('Ada updated the institution profile');
  });
});

describe('rendering and hydration safety', () => {
  it('server render is deterministic (UTC, fixed locale) with datetime and title', () => {
    const html = renderToStaticMarkup(<RelativeTime iso="2026-12-06T18:39:00Z" />);
    expect(html).toContain('dateTime="2026-12-06T18:39:00Z"');
    expect(html).toContain('title="6 Dec 2026, 18:39 UTC"');
    expect(html).toContain('>6 Dec<');
    expect(html).not.toContain('2026-12-06 18:39:00 UTC');
    expect(renderToStaticMarkup(<RelativeTime iso="2026-12-06T18:39:00Z" />)).toBe(html);
  });
  it('recent card shows one grouped line with a count', () => {
    const r = ['10:09', '10:05', '10:00'].map((t) => ({ ...e(`2026-12-07T${t}:00Z`), target: null }));
    const html = renderToStaticMarkup(<RecentCard recent={r} />);
    expect(html).toContain('Ada updated the institution profile · 3 times');
    expect(html.match(/<li/g)).toHaveLength(1);
    expect(html).toContain('href="/dashboard/audit"');
  });
});
