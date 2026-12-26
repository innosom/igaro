// T-127: platform "Data export" card, the one-line institution note, the /continuity developers link, 375 px checks.
// 375 px checks assert the phone classes (no browser is run here).
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import ContinuityPage from '@/app/continuity/page';
import { ExportConfirm, ExportPanel } from '@/app/dashboard/platform/institutions/[id]/export-card';
import { ApiError } from '@/lib/api';
import { formatRelative } from '@/lib/relative-time';
import {
  EXPORT_FAIL_CODES,
  countsText,
  EXPORT_NOTE_FOR_INSTITUTIONS,
  downloadExport,
  exportProblem,
  failText,
  fetchExportStatus,
  formatBytes,
  parseExportStatus,
  requestExport,
  type ExportStatus,
} from '@/lib/export';

vi.mock('next/headers', () => ({ headers: async () => new Headers(), cookies: async () => ({ get: () => undefined }) }));

const noop = () => undefined;
const SIGNED = 'https://files.example.test/exports/x.zip?X-Amz-Signature=SECRETSIG';
const panel = (status: ExportStatus | null, over: Partial<Parameters<typeof ExportPanel>[0]> = {}) =>
  renderToStaticMarkup(<ExportPanel status={status} problem={null} busy={false} downloading={false} onExport={noop} onDownload={noop} {...over} />);

const READY: ExportStatus = {
  exportId: 'e1',
  status: 'READY',
  fileName: 'igaro-export-alpha-20261222T100000Z.zip',
  bytes: 5_242_880,
  sha256: 'a'.repeat(64),
  counts: { holders: 12, credentials: 40 },
  generatedAt: '2026-12-22T10:00:00Z',
  expiresAt: '2026-12-29T10:00:00Z',
};

describe('export card states', () => {
  it('none: invites the first export, no download button', () => {
    const h = panel(null);
    expect(h).toContain('data-export-status="NONE"');
    expect(h).toContain('Export all data');
    expect(h).not.toContain('Download');
  });
  it('queued: says so and disables the button', () => {
    const h = panel({ exportId: 'e1', status: 'QUEUED' });
    expect(h).toContain('Queued.');
    expect(h).toMatch(/<button[^>]*disabled=""[^>]*>Export all data/);
    expect(h).not.toContain('>Download<');
  });
  it('ready: file name, size, fingerprint, counts, times and a Download button', () => {
    const h = panel(READY);
    for (const t of ['Ready.', READY.fileName!, '5 MB', 'a'.repeat(64), '12 holders', '40 credentials', 'Made:', 'Expires:', '<time', '>Download<']) expect(h).toContain(t);
  });
  it('failed: one plain sentence per fixed code, and unknown codes fall back', () => {
    for (const code of EXPORT_FAIL_CODES) {
      const h = panel({ exportId: 'e1', status: 'FAILED', code });
      expect(h).toContain('Failed.');
      expect(h).toContain(failText(code).slice(0, 30));
      expect(h).not.toContain(code);
    }
    expect(new Set(EXPORT_FAIL_CODES.map(failText)).size).toBe(4);
    expect(failText('SOMETHING_NEW')).toBe(failText('EXPORT_FAILED'));
  });
  it('expired: says so and offers a new export, no download', () => {
    const h = panel({ exportId: 'e1', status: 'EXPIRED' });
    expect(h).toContain('Expired.');
    expect(h).not.toContain('>Download<');
    expect(h).not.toMatch(/<button[^>]*disabled=""[^>]*>Export all data/);
  });
  it('429 says when to try again; 503 EXPORT_UNAVAILABLE says it is not set up', () => {
    const rl = exportProblem(new ApiError(429, 'RATE_LIMITED', 'x', { error: { retryAfterSeconds: 1800 } }));
    expect(rl.kind).toBe('rate-limited');
    expect(rl.text).toContain('Try again in about 30 minutes');
    expect(exportProblem(new ApiError(429, 'RATE_LIMITED', 'x')).text).toContain('within the hour');
    const un = exportProblem(new ApiError(503, 'EXPORT_UNAVAILABLE', 'x'));
    expect(un.kind).toBe('unavailable');
    expect(un.text).toContain('not available');
    expect(panel(null, { problem: rl })).toContain('role="alert"');
    expect(panel(null, { problem: un })).toContain('not available');
    expect(exportProblem(new Error('boom')).text).toBe('Something went wrong. Please try again.');
  });
  it('parses only the documented shape', () => {
    expect(parseExportStatus({ exportId: 'e', status: 'NOPE' })).toBeNull();
    expect(parseExportStatus(null)).toBeNull();
    expect(parseExportStatus({ exportId: 'e', status: 'READY', counts: { a: 1, b: 'x' } })?.counts).toEqual({ a: 1 });
    expect(formatBytes(500)).toBe('500 B');
  });
});

describe('T-129 expiry, counts and tap targets', () => {
  it('Expires reads "In 7 days" for a file made 0 days ago (fixed now)', () => {
    // RelativeTime fills its label in the browser (effect); this is the exact call it makes, with a fixed now.
    const now = new Date('2026-12-22T10:00:00Z');
    expect(formatRelative(READY.expiresAt!, now, { locale: 'en-GB', timeZone: 'UTC' })).toBe('In 7 days');
    expect(formatRelative(READY.generatedAt!, now, { locale: 'en-GB', timeZone: 'UTC' })).toBe('Now');
    const h = panel(READY);
    expect(h).toMatch(/Expires: <\/dt><dd class="inline"><time dateTime="2026-12-29T10:00:00Z" title="[^"]+"/);
  });
  it('singular and plural count labels', () => {
    expect(countsText({ credentialTypes: 1, keys: 1, holders: 1, photosMissing: 0 })).toBe('1 credential type, 1 key, 1 holder, 0 photos missing');
    expect(countsText({ credentialTypes: 2, keys: 0, holders: 12, photosMissing: 1 })).toBe('2 credential types, 0 keys, 12 holders, 1 photo missing');
    expect(countsText({ auditEntries: 1, categories: 1, batches: 1 })).toBe('1 audit entry, 1 category, 1 batch');
    expect(countsText({ auditEntries: 2, category: 3 })).toBe('2 audit entries, 3 categories');
    expect(panel({ ...READY, counts: { holders: 1, keys: 1, credentialTypes: 1, photosMissing: 0 } })).toContain('1 holder, 1 key, 1 credential type, 0 photos missing');
  });
  it('every button on the platform institution page is 44 px (min-h-11) at all widths', () => {
    const dir = join(__dirname, 'app/dashboard/platform/institutions/[id]');
    expect(readFileSync(join(dir, 'detail-view.tsx'), 'utf8')).toContain('flex flex-wrap gap-3 [&>button]:min-h-11');
    expect(readFileSync(join(__dirname, 'components/studio/modal.tsx'), 'utf8')).toContain('[&>button]:min-h-11');
    const parts = readFileSync(join(dir, 'detail-parts.tsx'), 'utf8');
    expect(parts.match(/<button/g)?.length).toBe(parts.match(/min-h-11/g)?.length);
    const h = panel(READY);
    expect(h.match(/<button/g)?.length).toBe(2);
    // T-144: the shared button class carries the phone minimum itself; the wrapper adds it for every width.
    expect(h.match(/max-sm:min-h-11/g)?.length).toBe(2);
    expect(h).not.toMatch(/overflow-x|w-\[\d+px\]/);
  });
});

describe('confirm dialog', () => {
  it('explains personal data, the named contact and the DPA; closed renders nothing', () => {
    const h = renderToStaticMarkup(<ExportConfirm open name="Alpha University" onConfirm={noop} onCancel={noop} />);
    for (const t of ['role="alertdialog"', 'Export all data for Alpha University?', 'personal data', 'named contact', 'Data Processing Agreement', 'Cancel']) expect(h).toContain(t);
    expect(h).toContain('max-h-[calc(100dvh-2rem)]');
    expect(renderToStaticMarkup(<ExportConfirm open={false} name="A" onConfirm={noop} onCancel={noop} />)).toBe('');
  });
});

describe('API calls and download', () => {
  it('request, status and download hit the documented routes; the URL only goes to save()', async () => {
    const calls: string[] = [];
    const client = {
      post: vi.fn(async (path: string) => {
        calls.push(`POST ${path}`);
        return path.endsWith('/download') ? { url: SIGNED, fileName: 'f.zip', expiresInSeconds: 300 } : { exportId: 'e1', status: 'QUEUED', queued: true };
      }),
      get: vi.fn(async (path: string) => {
        calls.push(`GET ${path}`);
        return READY;
      }),
    } as never;
    expect(await requestExport(client, 'inst 1')).toEqual({ exportId: 'e1', queued: true });
    expect((await fetchExportStatus(client, 'inst 1', 'e1')).status).toBe('READY');
    const logs = [vi.spyOn(console, 'log'), vi.spyOn(console, 'error'), vi.spyOn(console, 'warn')];
    const save = vi.fn();
    await downloadExport(client, 'inst 1', 'e1', save);
    expect(save).toHaveBeenCalledWith(SIGNED, 'f.zip');
    for (const l of logs) expect(l).not.toHaveBeenCalled();
    expect(calls).toEqual([
      'POST /institutions/inst%201/export',
      'GET /institutions/inst%201/export/e1',
      'POST /institutions/inst%201/export/e1/download',
    ]);
    expect(panel(READY, { downloading: true })).not.toContain('SECRETSIG');
    expect(panel(READY)).not.toMatch(/https?:\/\//);
  });
  it('refuses a missing or non-http URL and keeps it out of the error', async () => {
    const bad = { post: async () => ({ url: 'javascript:alert(1)' }), get: async () => ({}) } as never;
    const err = await downloadExport(bad, 'i', 'e', vi.fn()).catch((e: Error) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect(String((err as Error).message)).not.toContain('javascript');
  });
  it('passes through a 429 and a 503 from the request', async () => {
    const c = (e: ApiError) => ({ post: async () => Promise.reject(e), get: async () => ({}) }) as never;
    await expect(requestExport(c(new ApiError(429, 'RATE_LIMITED', 'm')), 'i')).rejects.toMatchObject({ status: 429 });
    await expect(requestExport(c(new ApiError(503, 'EXPORT_UNAVAILABLE', 'm')), 'i')).rejects.toMatchObject({ code: 'EXPORT_UNAVAILABLE' });
  });
});

describe('375 px: platform institution page card', () => {
  it('stacks, wraps long values, full-width 44 px buttons, no fixed widths or page scroll', () => {
    const h = panel(READY);
    expect(h).toContain('flex-wrap');
    expect(h).toContain('[&amp;&gt;button]:min-h-11');
    expect(h).toContain('[&amp;&gt;button]:max-sm:w-full');
    expect(h).toContain('break-all');
    expect(h).not.toMatch(/\bw-\[\d+px\]|\bmin-w-\[|whitespace-nowrap|<table/);
  });
  it('detail view mounts the card and the source has no console or storage of the URL', () => {
    const view = readFileSync(join(__dirname, 'app/dashboard/platform/institutions/[id]/detail-view.tsx'), 'utf8');
    expect(view).toContain('<ExportCard');
    const card = readFileSync(join(__dirname, 'app/dashboard/platform/institutions/[id]/export-card.tsx'), 'utf8');
    expect(card).not.toMatch(/console\./);
    expect(card).not.toMatch(/localStorage/);
  });
});

describe('institution note (no export button for institutions)', () => {
  it('shows the one line on the Settings page and no export call', () => {
    const src = readFileSync(join(__dirname, 'app/dashboard/keys/keys-view.tsx'), 'utf8');
    expect(src).toContain('EXPORT_NOTE_FOR_INSTITUTIONS');
    expect(src).not.toContain('/institutions/');
    expect(src).not.toMatch(/api\.[a-z]+\([^)]*export/);
    expect(EXPORT_NOTE_FOR_INSTITUTIONS).toBe('Need a full copy of your data? Ask iGARO and we will send an export to your named contact.');
  });
});

describe('/continuity', () => {
  it('links developers to /developers#snapshot and that anchor exists', async () => {
    const html = renderToStaticMarkup(await ContinuityPage());
    expect(html).toContain('href="/developers#snapshot"');
    expect(html).not.toContain('/developers#cli');
    const dev = readFileSync(join(__dirname, 'app/developers/page.tsx'), 'utf8');
    expect(dev).toContain('id="snapshot"');
  });
  it('375 px: the command block scrolls inside itself without breaking words', async () => {
    const html = renderToStaticMarkup(await ContinuityPage());
    const pre = html.match(/<pre [^>]*>/)?.[0] ?? '';
    expect(pre).toContain('overflow-x-auto');
    expect(pre).toMatch(/\bwhitespace-pre\b/);
    expect(pre).not.toMatch(/break-all|break-words/);
    expect(html).toContain('credential.json');
  });
  it('the archive README exists, holds no key and no placeholder key file', () => {
    const dir = join(__dirname, '../../../continuity');
    const md = readFileSync(join(dir, 'README.md'), 'utf8');
    expect(md).not.toMatch(/-----BEGIN|"publicKey"|[A-Za-z0-9+/]{43}=/);
    expect(md).toContain('--expect-sha256');
  });
});
