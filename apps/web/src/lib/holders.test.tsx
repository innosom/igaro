import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { ApiError } from './api';
import type { HolderGroup } from './dash-types';
import {
  DEFAULT_FILTERS,
  GROUP_COLOURS,
  MAX_BULK,
  ariaSort,
  buildTabs,
  deleteGroupText,
  downloadExport,
  duplicateJobId,
  exportBody,
  idempotencyHeaders,
  newIdempotencyKey,
  fetchMatchingIds,
  historyLabel,
  historyReason,
  holderErrorText,
  isJobTerminal,
  issueHref,
  jobPercent,
  jobSummary,
  linkable,
  listQuery,
  moveId,
  nextSort,
  pageCount,
  pageSelection,
  pollJob,
  rangeText,
  reasonText,
  selectAllOffer,
  swatchClass,
  toggleOne,
  togglePage,
  validateGroupName,
  type BulkJob,
} from './holders';
import { GroupTag } from '@/components/holders/group-tag';

const job = (over: Partial<BulkJob> = {}): BulkJob => ({
  id: 'j1',
  kind: 'ISSUE',
  status: 'RUNNING',
  total: 4,
  counts: { pending: 1, done: 2, skipped: 1, failed: 0 },
  items: [],
  ...over,
});

describe('list query', () => {
  it('sends only the filters that are set, with sort and paging', () => {
    expect(listQuery(DEFAULT_FILTERS, 0)).toBe('?sort=createdAt&order=desc&limit=50&offset=0');
    const q = listQuery({ ...DEFAULT_FILTERS, q: 'ann', group: 'none', photo: 'missing', credentials: 'problem', archived: true }, 2);
    const p = new URLSearchParams(q);
    expect(p.get('q')).toBe('ann');
    expect(p.get('group')).toBe('none');
    expect(p.get('photo')).toBe('missing');
    expect(p.get('credentials')).toBe('problem');
    expect(p.get('archived')).toBe('true');
    expect(p.get('offset')).toBe('100');
  });
  it('exports the same filters without paging, as a POST body', () => {
    const body = exportBody({ ...DEFAULT_FILTERS, group: 'g1', q: 'a b' });
    expect(body).toMatchObject({ group: 'g1', q: 'a b' });
    expect(body).not.toHaveProperty('limit');
    expect(body).not.toHaveProperty('offset');
    expect(exportBody(DEFAULT_FILTERS)).not.toHaveProperty('archived');
    expect(exportBody({ ...DEFAULT_FILTERS, archived: true }).archived).toBe('true');
  });
  it('downloads the export with a POST (fetch and blob), never a link', async () => {
    const blob = new Blob(['x']);
    const postForFile = vi.fn(async () => ({ blob, filename: null }));
    const r = await downloadExport({ postForFile }, { ...DEFAULT_FILTERS, group: 'g1' });
    expect(postForFile).toHaveBeenCalledWith('/holders/export', expect.objectContaining({ group: 'g1' }));
    expect(r).toEqual({ blob, filename: 'holders.csv' });
    expect((await downloadExport({ postForFile: async () => ({ blob, filename: 'a.csv' }) }, DEFAULT_FILTERS)).filename).toBe('a.csv');
  });
  it('makes a fresh Idempotency-Key for each confirmed bulk action and finds the job of a duplicate', () => {
    const a = newIdempotencyKey();
    const b = newIdempotencyKey();
    expect(a).not.toBe(b);
    expect(a).toMatch(/^[\x21-\x7e]{8,128}$/); // what the API accepts
    expect(idempotencyHeaders()['Idempotency-Key']).toMatch(/^[\x21-\x7e]{8,128}$/);
    expect(idempotencyHeaders('k')).toEqual({ 'Idempotency-Key': 'k' });
    expect(idempotencyHeaders()['Idempotency-Key']).not.toBe(idempotencyHeaders()['Idempotency-Key']);
    const dup = new ApiError(409, 'DUPLICATE_BULK_JOB', 'x', { error: { code: 'DUPLICATE_BULK_JOB', jobId: 'job-1' } });
    expect(duplicateJobId(dup)).toBe('job-1');
    expect(duplicateJobId(new ApiError(409, 'OTHER', 'x', { error: { jobId: 'job-1' } }))).toBeNull();
    expect(duplicateJobId(new Error('x'))).toBeNull();
    expect(holderErrorText(dup)).toMatch(/already running/);
  });
  it('flips or starts the sort and reports aria-sort', () => {
    expect(nextSort({ sort: 'name', order: 'asc' }, 'name')).toEqual({ sort: 'name', order: 'desc' });
    expect(nextSort({ sort: 'name', order: 'desc' }, 'externalId')).toEqual({ sort: 'externalId', order: 'asc' });
    expect(nextSort({ sort: 'name', order: 'asc' }, 'credentialCount')).toEqual({ sort: 'credentialCount', order: 'desc' });
    expect(ariaSort({ sort: 'name', order: 'asc' }, 'name')).toBe('ascending');
    expect(ariaSort({ sort: 'name', order: 'desc' }, 'name')).toBe('descending');
    expect(ariaSort({ sort: 'name', order: 'desc' }, 'externalId')).toBe('none');
  });
  it('counts pages and words the range', () => {
    expect(pageCount(0)).toBe(1);
    expect(pageCount(101)).toBe(3);
    expect(rangeText(230, 50, 1)).toBe('Showing 51-100 of 230');
    expect(rangeText(0, 0, 0)).toBe('Showing 0 of 0');
  });
});

describe('group tabs', () => {
  const groups = [
    { id: 'a', name: 'Students', colour: 'blue' },
    { id: 'b', name: 'Staff', colour: 'teal' },
  ] as HolderGroup[];
  it('builds All, each group and No group with the API counts', () => {
    const tabs = buildTabs(groups, { all: 9, none: 2, groups: [{ groupId: 'a', count: 5 }] });
    expect(tabs.map((t) => [t.value, t.label, t.count])).toEqual([
      ['', 'All', 9],
      ['a', 'Students', 5],
      ['b', 'Staff', 0],
      ['none', 'No group', 2],
    ]);
  });
  it('copes with counts that have not loaded', () => {
    expect(buildTabs([], undefined).map((t) => t.count)).toEqual([0, 0]);
  });
  it('validates names and reorders', () => {
    expect(validateGroupName('  ')).toMatch(/required/);
    expect(validateGroupName('x'.repeat(61))).toMatch(/60/);
    expect(validateGroupName('Alumni')).toBeUndefined();
    expect(moveId(['a', 'b', 'c'], 'c', -1)).toEqual(['a', 'c', 'b']);
    expect(moveId(['a', 'b', 'c'], 'a', -1)).toEqual(['a', 'b', 'c']);
    expect(moveId(['a', 'b'], 'zz', 1)).toEqual(['a', 'b']);
  });
  it('confirms the holder count before delete', () => {
    expect(deleteGroupText('Staff', 3)).toContain('3 holders will keep existing with no group');
    expect(deleteGroupText('Staff', 1)).toContain('1 holder will');
    expect(deleteGroupText('Staff', 0)).toContain('No holders');
  });
  it('has a swatch for every colour and falls back for an unknown one', () => {
    for (const c of GROUP_COLOURS) expect(swatchClass(c)).toMatch(/^bg-\[#/);
    expect(swatchClass('chartreuse')).toBe(swatchClass('slate'));
    expect(swatchClass(undefined)).toBe(swatchClass('slate'));
  });
});

describe('GroupTag', () => {
  it('renders the group name as escaped text and keeps the swatch decorative', () => {
    const html = renderToStaticMarkup(<GroupTag group={{ name: '<img src=x onerror=alert(1)>', colour: 'red' }} />);
    expect(html).not.toContain('<img');
    expect(html).toContain('&lt;img src=x onerror=alert(1)&gt;');
    expect(html).toContain('aria-hidden="true"');
    expect(html).not.toContain('style=');
  });
  it('says "No group" when there is none', () => {
    expect(renderToStaticMarkup(<GroupTag group={null} />)).toContain('No group');
  });
});

describe('selection', () => {
  const ids = ['a', 'b', 'c'];
  it('toggles one and the page, keeping other pages', () => {
    const s = toggleOne(new Set(['z']), 'a');
    expect([...s].sort()).toEqual(['a', 'z']);
    expect(toggleOne(s, 'a').has('a')).toBe(false);
    expect(pageSelection(new Set(), ids)).toBe('none');
    expect(pageSelection(new Set(['a']), ids)).toBe('some');
    expect(pageSelection(new Set(ids), ids)).toBe('all');
    expect(pageSelection(new Set(), [])).toBe('none');
    const all = togglePage(new Set(['z', 'a']), ids);
    expect([...all].sort()).toEqual(['a', 'b', 'c', 'z']);
    const none = togglePage(all, ids);
    expect([...none]).toEqual(['z']);
  });
  it('offers "select all N matching" only when the page is full-selected and more match', () => {
    expect(selectAllOffer(new Set(ids), ids, 10)).toEqual({ show: true, tooMany: false });
    expect(selectAllOffer(new Set(['a']), ids, 10).show).toBe(false);
    expect(selectAllOffer(new Set(ids), ids, 3).show).toBe(false);
    expect(selectAllOffer(new Set(ids), ids, MAX_BULK + 1)).toEqual({ show: true, tooMany: true });
    expect(selectAllOffer(new Set(Array.from({ length: 10 }, (_, i) => `h${i}`)), ids, 10).show).toBe(false);
  });
  it('collects every matching id by paging, and refuses over 1000', async () => {
    const get = vi.fn(async (path: string) => {
      const offset = Number(new URLSearchParams(path.split('?')[1]).get('offset'));
      const n = Math.min(200, 450 - offset);
      return { items: Array.from({ length: n }, (_, i) => ({ id: `h${offset + i}` })) };
    });
    const out = await fetchMatchingIds({ get } as never, { ...DEFAULT_FILTERS, group: 'g' }, 450);
    expect(out).toHaveLength(450);
    expect(get).toHaveBeenCalledTimes(3);
    expect(get.mock.calls[0]![0]).toContain('group=g');
    await expect(fetchMatchingIds({ get } as never, DEFAULT_FILTERS, 1001)).rejects.toThrow(/1000/);
  });
});

describe('bulk jobs', () => {
  it('computes progress and a summary', () => {
    expect(jobPercent(job())).toBe(75);
    expect(jobPercent(job({ total: 0 }))).toBe(0);
    expect(jobSummary(job())).toBe('2 issued, 1 skipped, 1 waiting of 4');
    expect(jobSummary(job({ kind: 'NEW_LINKS', counts: { pending: 0, done: 3, skipped: 0, failed: 1 }, total: 4 }))).toBe('3 sent, 1 failed of 4');
    expect(isJobTerminal('COMPLETED')).toBe(true);
    expect(isJobTerminal('RUNNING')).toBe(false);
  });
  it('words skipped reasons and never echoes an unknown code', () => {
    expect(reasonText('PHOTO_REQUIRED')).toMatch(/photo/i);
    expect(reasonText('HOLDER_ARCHIVED')).toMatch(/archived/);
    expect(reasonText('<script>')).toBe('Not completed.');
    expect(reasonText(null)).toBe('');
  });
  it('polls until the job is terminal and stops when told', async () => {
    const snaps = [job(), job(), job({ status: 'COMPLETED', counts: { pending: 0, done: 3, skipped: 1, failed: 0 } })];
    const get = vi.fn<(path: string) => Promise<BulkJob>>(async () => snaps.shift()!);
    const seen: string[] = [];
    const sleep = vi.fn(async () => undefined);
    const last = await pollJob({ get } as never, 'j 1', (j) => seen.push(j.status), { sleep });
    expect(last?.status).toBe('COMPLETED');
    expect(seen).toEqual(['RUNNING', 'RUNNING', 'COMPLETED']);
    expect(sleep).toHaveBeenCalledTimes(2);
    expect(get.mock.calls[0]![0]).toBe('/holders/bulk/jobs/j%201');

    const signal = { stopped: false };
    const get2 = vi.fn(async () => {
      signal.stopped = true;
      return job();
    });
    expect(await pollJob({ get: get2 } as never, 'j', () => undefined, { signal, sleep })).toBeNull();
  });
});

describe('errors, links and profile text', () => {
  it('maps known codes and falls back to the generic text', () => {
    expect(holderErrorText(new ApiError(409, 'HOLDER_ARCHIVED', 'x'))).toMatch(/Archived holders/);
    expect(holderErrorText(new ApiError(409, 'DUPLICATE_GROUP_NAME', 'x'))).toMatch(/already exists/);
    expect(holderErrorText(new ApiError(429, 'RATE_LIMITED', 'x'))).toMatch(/Too many/);
    expect(holderErrorText(new Error('boom'))).toMatch(/Something went wrong/);
  });
  it('allows a new link only for active or suspended credentials', () => {
    expect(linkable('ACTIVE')).toBe(true);
    expect(linkable('SUSPENDED')).toBe(true);
    expect(linkable('REVOKED')).toBe(false);
    expect(linkable('SUPERSEDED')).toBe(false);
  });
  it('words history entries and shows only a string reason', () => {
    expect(historyLabel('credential.revoked')).toBe('Credential revoked');
    expect(historyLabel('something.else')).toBe('something.else');
    expect(historyReason({ reason: 'Lost card' })).toBe('Lost card');
    expect(historyReason({ reason: 5 })).toBeNull();
    expect(historyReason(null)).toBeNull();
  });
  it('prefills the issue form with the holder id, encoded', () => {
    expect(issueHref('a b')).toBe('/dashboard/credentials/new?holderId=a%20b');
  });
});
