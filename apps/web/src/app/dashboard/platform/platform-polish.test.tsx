// T-102: relative times and invite state colours on the platform admin screens, theme check, 375 px layout.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { alerts, detail } from '@/lib/platform-fixtures';
import { contrastRatio } from '@/lib/verify';
import { InviteText } from './institution-cards';
import { AlertsList, AlertsStrip } from './platform-parts';
import { AdminsCard, HistoryCard, KeyCard } from './institutions/[id]/detail-parts';

const noop = () => undefined;
const RAW_UTC = /\d{4}-\d{2}-\d{2} \d{2}:\d{2}(:\d{2})? UTC/;
const adminsHtml = renderToStaticMarkup(<AdminsCard admins={detail.admins} busyId={null} onResend={noop} />);
const keyHtml = renderToStaticMarkup(<KeyCard keys={detail.keys} activeKid="kid-abc" />);
const historyHtml = renderToStaticMarkup(<HistoryCard detail={detail} />);

describe('detail page times use the relative-time helper', () => {
  it('admins: invited and accepted are <time datetime> with a title', () => {
    expect(adminsHtml).toMatch(/invited <time dateTime="2026-11-02T00:00:00Z"[^>]*title="[^"]+"/i);
    expect(adminsHtml).toMatch(/accepted <time dateTime="2026-11-04T00:00:00Z"[^>]*title="[^"]+"/i);
    expect(adminsHtml).not.toMatch(RAW_UTC);
  });
  it('signing key: created is a <time> element with a title', () => {
    expect(keyHtml.match(/<time /g)).toHaveLength(2);
    expect(keyHtml).toMatch(/created <time dateTime="2026-11-01T00:00:00Z"[^>]*title="[^"]+"/i);
    expect(keyHtml).not.toMatch(RAW_UTC);
  });
  it('history: every row has a <time> element with a title', () => {
    expect(historyHtml.match(/<time /g)!.length).toBeGreaterThanOrEqual(2);
    expect(historyHtml.match(/<time [^>]*title="[^"]+"/g)!.length).toBe(historyHtml.match(/<time /g)!.length);
    expect(historyHtml).not.toMatch(RAW_UTC);
  });
  it('alerts strip and list use <time> with a title', () => {
    expect(renderToStaticMarkup(<AlertsStrip alerts={alerts} open={false} onToggle={noop} />)).toMatch(/<time [^>]*title="[^"]+"/);
    const list = renderToStaticMarkup(<AlertsList alerts={alerts} />);
    expect(list.match(/<time /g)).toHaveLength(alerts.length);
    expect(list).not.toMatch(RAW_UTC);
  });
});

describe('invite states', () => {
  it('accepted is normal text (Ink token), pending is muted, expired is Ink text with an icon, none a pill or status colour', () => {
    const a = renderToStaticMarkup(<InviteText state="ACCEPTED" />);
    const p = renderToStaticMarkup(<InviteText state="PENDING" />);
    const e = renderToStaticMarkup(<InviteText state="EXPIRED" />);
    expect(a).toContain('text-ink');
    expect(a).not.toContain('<svg');
    expect(p).toContain('text-muted');
    expect(e).toContain('text-ink');
    expect(e).toContain('<svg');
    expect(e).toContain('aria-hidden="true"');
    expect(e).toContain('Invite expired');
    for (const h of [a, p, e]) {
      expect(h).not.toMatch(/text-(ok|warn|bad|expired|superseded)\b|bg-|rounded|border/);
    }
  });
  it('detail Admins card shows the three states in the right tone', () => {
    expect(adminsHtml).toMatch(/data-invite="expired"/);
    expect(adminsHtml).toMatch(/data-invite="muted" class="[^"]*text-muted[^"]*">Pending</);
    expect(adminsHtml).toMatch(/data-invite="normal" class="[^"]*text-ink[^"]*">Accepted</);
    expect(adminsHtml).not.toMatch(/text-(ok|warn)\b/);
  });
});

describe('theme check', () => {
  const css = readFileSync(join(__dirname, '../../globals.css'), 'utf8');
  const tokens = (sel: string): Record<string, string> => {
    const start = css.indexOf(`${sel} {`);
    const body = css.slice(start, css.indexOf('}', start));
    return Object.fromEntries([...body.matchAll(/--([\w-]+):\s*(#[0-9a-f]{6});/gi)].map((m) => [m[1], m[2]]));
  };
  const themes: [string, Record<string, string>][] = [
    ['light', tokens(':root')],
    ['dark', tokens('.dark')],
    ['system (OS dark)', { ...tokens(':root'), ...tokens('  .theme-system') }],
  ];
  for (const [name, t] of themes) {
    it(`${name}: ink and muted text have at least 4.5:1 on the panel`, () => {
      expect(contrastRatio(t.ink!, t.panel!)).toBeGreaterThanOrEqual(4.5);
      expect(contrastRatio(t.muted!, t.panel!)).toBeGreaterThanOrEqual(4.5);
    });
  }
  it('light uses Ink #17181C and Stone #6B6862; dark uses Paper #F6F3EC', () => {
    expect(themes[0]![1].ink!.toLowerCase()).toBe('#17181c');
    expect(themes[0]![1].muted!.toLowerCase()).toBe('#6b6862');
    expect(themes[1]![1].ink!.toLowerCase()).toBe('#f6f3ec');
  });
});

describe('375 px layout of the detail cards', () => {
  it('long emails and key ids wrap, rows wrap, buttons are full width and 44 px on phones', () => {
    expect(adminsHtml).toContain('break-all');
    expect(adminsHtml).toContain('flex-wrap');
    expect(adminsHtml).toContain('max-sm:w-full');
    expect(adminsHtml).toContain('max-sm:min-h-11');
    expect(keyHtml).toContain('break-all');
    expect(keyHtml).toContain('flex-wrap');
    expect(historyHtml).toContain('break-words');
  });
  it('no fixed widths or non-wrapping text that could scroll sideways', () => {
    for (const h of [adminsHtml, keyHtml, historyHtml]) {
      expect(h).not.toMatch(/\bw-\[\d+px\]|\bmin-w-\[|whitespace-nowrap|overflow-x-scroll/);
    }
  });
});
