// Pure helpers for the holders screens (T-084): list filters and query, selection, group tabs, bulk jobs, profile history.
// No React, no network except where a client is injected. Group names and every other API string are shown as text only.

import { ApiError, describeError } from './api';
import { buildQuery } from './dashboard';
import type { Holder, HolderGroup } from './dash-types';

// ---- Group colours ----

export const GROUP_COLOURS = ['slate', 'blue', 'teal', 'green', 'amber', 'orange', 'red', 'violet'] as const;
export type GroupColour = (typeof GROUP_COLOURS)[number];

/**
 * Swatch classes (complete strings so Tailwind generates them). The swatch is decoration only: the group name is always
 * printed next to it in Ink, so contrast of the name never depends on the group colour and colour is never the signal.
 */
const SWATCH: Record<GroupColour, string> = {
  slate: 'bg-[#64748b]',
  blue: 'bg-[#2563eb]',
  teal: 'bg-[#0d9488]',
  green: 'bg-[#16a34a]',
  amber: 'bg-[#f5a524]',
  orange: 'bg-[#ea580c]',
  red: 'bg-[#dc2626]',
  violet: 'bg-[#7c3aed]',
};

export function isGroupColour(v: unknown): v is GroupColour {
  return typeof v === 'string' && (GROUP_COLOURS as readonly string[]).includes(v);
}
/** An unknown colour from the API falls back to slate. */
export function swatchClass(colour: string | null | undefined): string {
  return SWATCH[isGroupColour(colour) ? colour : 'slate'];
}

export const SUGGESTED_SETS: { label: string; names: string[] }[] = [
  { label: 'School: Students, Staff, Alumni', names: ['Students', 'Staff', 'Alumni'] },
  { label: 'Clinic: Staff, Doctors, Nurses, Interns', names: ['Staff', 'Doctors', 'Nurses', 'Interns'] },
];

export const GROUP_PRIVACY_NOTE = 'Groups are for your records only. They never appear on the card or the public page.';

export function validateGroupName(name: string): string | undefined {
  const n = name.trim();
  if (!n) return 'A group name is required.';
  if (n.length > 60) return 'The name must be 60 characters or fewer.';
  return undefined;
}

/** Reorders by moving one id one step; returns the new full id order (the API wants every id exactly once). */
export function moveId(ids: string[], id: string, dir: -1 | 1): string[] {
  const i = ids.indexOf(id);
  const j = i + dir;
  if (i < 0 || j < 0 || j >= ids.length) return ids;
  const out = [...ids];
  [out[i], out[j]] = [out[j]!, out[i]!];
  return out;
}

/** The sentence the delete confirmation shows; the count comes from the loaded list and is confirmed again by the API. */
export function deleteGroupText(name: string, holderCount: number): string {
  const who =
    holderCount === 0
      ? 'No holders are in it.'
      : `${holderCount} ${holderCount === 1 ? 'holder' : 'holders'} will keep existing with no group.`;
  return `Delete the group "${name}"? ${who} Credentials are not affected.`;
}

// ---- List filters ----

export type SortKey = 'name' | 'externalId' | 'createdAt' | 'credentialCount';
export type SortOrder = 'asc' | 'desc';
export const SORT_LABEL: Record<SortKey, string> = {
  name: 'Name',
  externalId: 'External ID',
  createdAt: 'Date added',
  credentialCount: 'Credentials',
};
export const PAGE_SIZE = 50;
export const MAX_BULK = 1000;

export interface HolderFilters {
  q: string;
  /** '' = all, 'none' = no group, otherwise a group id. */
  group: string;
  photo: '' | 'missing' | 'present';
  credentials: '' | 'none' | 'problem' | 'any';
  archived: boolean;
  sort: SortKey;
  order: SortOrder;
}

export const DEFAULT_FILTERS: HolderFilters = {
  q: '',
  group: '',
  photo: '',
  credentials: '',
  archived: false,
  sort: 'createdAt',
  order: 'desc',
};

function filterParams(f: HolderFilters): Record<string, string | undefined> {
  return {
    q: f.q,
    group: f.group,
    photo: f.photo,
    credentials: f.credentials,
    archived: f.archived ? 'true' : undefined,
    sort: f.sort,
    order: f.order,
  };
}

export function listQuery(f: HolderFilters, page: number, limit = PAGE_SIZE): string {
  return buildQuery({ ...filterParams(f), limit, offset: Math.max(0, page) * limit });
}

/** Same filters and sort, no paging (the export endpoint rejects limit/offset), as the JSON body of POST /holders/export. */
export function exportBody(f: HolderFilters): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(filterParams(f))) if (v !== undefined && v !== '') out[k] = v;
  return out;
}

/**
 * The export is a POST (it is audit-logged and counts against a quota), so it is downloaded with fetch and a blob
 * rather than a link. Returns the CSV and its file name.
 */
export async function downloadExport(
  client: { postForFile: (path: string, body: unknown) => Promise<{ blob: Blob; filename: string | null }> },
  f: HolderFilters,
): Promise<{ blob: Blob; filename: string }> {
  const r = await client.postForFile('/holders/export', exportBody(f));
  return { blob: r.blob, filename: r.filename ?? 'holders.csv' };
}

/** A fresh Idempotency-Key for one confirmed bulk action: a retry of the same click is the same job, a new click is new. */
export function newIdempotencyKey(): string {
  const c = globalThis.crypto;
  if (c && typeof c.randomUUID === 'function') return c.randomUUID();
  const b = new Uint8Array(16);
  c.getRandomValues(b);
  return Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
}

/** Headers for a bulk-job POST. */
export const idempotencyHeaders = (key: string = newIdempotencyKey()): Record<string, string> => ({ 'Idempotency-Key': key });

/** The id of the job that already does this work, from a 409 DUPLICATE_BULK_JOB, or null. */
export function duplicateJobId(err: unknown): string | null {
  if (!(err instanceof ApiError) || err.code !== 'DUPLICATE_BULK_JOB') return null;
  const id = (err.body as { error?: { jobId?: unknown } } | undefined)?.error?.jobId;
  return typeof id === 'string' ? id : null;
}

/** Clicking a sortable header: same column flips the order, a new column starts ascending (dates start newest first). */
export function nextSort(f: Pick<HolderFilters, 'sort' | 'order'>, key: SortKey): { sort: SortKey; order: SortOrder } {
  if (f.sort === key) return { sort: key, order: f.order === 'asc' ? 'desc' : 'asc' };
  return { sort: key, order: key === 'createdAt' || key === 'credentialCount' ? 'desc' : 'asc' };
}
export function ariaSort(f: Pick<HolderFilters, 'sort' | 'order'>, key: SortKey): 'ascending' | 'descending' | 'none' {
  return f.sort !== key ? 'none' : f.order === 'asc' ? 'ascending' : 'descending';
}

export function pageCount(total: number, limit = PAGE_SIZE): number {
  return Math.max(1, Math.ceil(total / limit));
}
/** "Showing 51-100 of 230". */
export function rangeText(total: number, shown: number, page: number, limit = PAGE_SIZE): string {
  if (total === 0 || shown === 0) return `Showing 0 of ${total}`;
  const from = page * limit + 1;
  return `Showing ${from}-${from + shown - 1} of ${total}`;
}

// ---- Group tabs ----

export interface GroupCounts {
  all: number;
  none: number;
  groups: { groupId: string; count: number }[];
}
export interface GroupTabModel {
  /** '' = All, 'none' = No group, otherwise the group id. */
  value: string;
  label: string;
  count: number;
  colour?: string;
}

export function buildTabs(groups: HolderGroup[], counts: GroupCounts | undefined): GroupTabModel[] {
  const byId = new Map((counts?.groups ?? []).map((g) => [g.groupId, g.count]));
  return [
    { value: '', label: 'All', count: counts?.all ?? 0 },
    ...groups.map((g) => ({ value: g.id, label: g.name, count: byId.get(g.id) ?? 0, colour: g.colour })),
    { value: 'none', label: 'No group', count: counts?.none ?? 0 },
  ];
}

// ---- Selection ----

export function toggleOne(sel: ReadonlySet<string>, id: string): Set<string> {
  const out = new Set(sel);
  if (out.has(id)) out.delete(id);
  else out.add(id);
  return out;
}
export type PageSelection = 'none' | 'some' | 'all';
export function pageSelection(sel: ReadonlySet<string>, pageIds: string[]): PageSelection {
  if (pageIds.length === 0) return 'none';
  const n = pageIds.filter((id) => sel.has(id)).length;
  return n === 0 ? 'none' : n === pageIds.length ? 'all' : 'some';
}
/** Header checkbox: select the page when not all of it is selected, otherwise clear the page. Other pages are kept. */
export function togglePage(sel: ReadonlySet<string>, pageIds: string[]): Set<string> {
  const out = new Set(sel);
  if (pageSelection(sel, pageIds) === 'all') for (const id of pageIds) out.delete(id);
  else for (const id of pageIds) out.add(id);
  return out;
}

/** Whether "select all N matching" is offered, and why not. */
export function selectAllOffer(
  sel: ReadonlySet<string>,
  pageIds: string[],
  total: number,
): { show: boolean; tooMany: boolean } {
  const show = total > pageIds.length && pageSelection(sel, pageIds) === 'all' && sel.size < total;
  return { show, tooMany: show && total > MAX_BULK };
}

interface IdClient {
  get<T>(path: string): Promise<T>;
}
/** Collects every holder id matching the filters by paging the list (200 per request). Refuses more than MAX_BULK. */
export async function fetchMatchingIds(c: IdClient, f: HolderFilters, total: number): Promise<string[]> {
  if (total > MAX_BULK) throw new Error(`Narrow the filter to ${MAX_BULK} holders or fewer.`);
  const ids: string[] = [];
  for (let offset = 0; offset < total; offset += 200) {
    const r = await c.get<{ items: { id: string }[] }>(
      `/holders${buildQuery({ ...filterParams(f), limit: 200, offset })}`,
    );
    if (r.items.length === 0) break;
    for (const h of r.items) ids.push(h.id);
  }
  return ids;
}

export function selectionText(count: number): string {
  return `${count} ${count === 1 ? 'holder' : 'holders'} selected`;
}

// ---- Bulk jobs ----

export type JobStatus = 'PENDING' | 'RUNNING' | 'COMPLETED' | 'FAILED';
export interface BulkJob {
  id: string;
  kind: 'ISSUE' | 'NEW_LINKS';
  status: JobStatus;
  total: number;
  counts: { pending: number; done: number; skipped: number; failed: number };
  items: {
    holderId: string;
    fullName: string | null;
    erased?: boolean;
    status: 'PENDING' | 'DONE' | 'SKIPPED' | 'FAILED';
    reasonCode: string | null;
    credentialId?: string | null;
    linksSent?: number | null;
  }[];
}
export const JOB_POLL_MS = 2000;
export const isJobTerminal = (s: string): boolean => s === 'COMPLETED' || s === 'FAILED';

/** Percent of items that are no longer pending, 0-100. */
export function jobPercent(j: Pick<BulkJob, 'total' | 'counts'>): number {
  if (j.total <= 0) return 0;
  const finished = j.counts.done + j.counts.skipped + j.counts.failed;
  return Math.min(100, Math.round((finished / j.total) * 100));
}

const REASONS: Record<string, string> = {
  HOLDER_ARCHIVED: 'The holder is archived.',
  PHOTO_REQUIRED: 'No photo yet. An ID card needs one.',
  NOT_FOUND: 'The holder could not be found.',
  INSTITUTION_SUSPENDED: 'Your institution is suspended.',
  NO_ACTIVE_KEY: 'There is no active signing key.',
  MISSING_ATTRIBUTE: 'A required attribute is missing.',
  INVALID_ATTRIBUTE_VALUE: 'An attribute value is not valid.',
  NO_ACTIVE_CREDENTIAL: 'No active or suspended credential to send a link for.',
  HOLDER_EMAIL_REQUIRED: 'The holder has no email address.',
  CREDENTIAL_NOT_LINKABLE: 'The credential cannot get a new link.',
  RATE_LIMITED: 'Skipped: a link was sent too recently. Try again later.',
  PARTIAL_RATE_LIMITED: 'Sent, but some credentials were skipped by the hourly limit.',
  QUEUE_UNAVAILABLE: 'The email service was not available. Try again.',
  ITEM_REJECTED: 'The service refused this holder. Nothing was changed.',
  HOLDER_NOT_FOUND: 'The holder could not be found.',
  HOLDER_ERASED: 'The holder was erased.',
};
/** Reason codes are a fixed vocabulary; anything else is shown generically (never the raw code as trusted HTML). */
export function reasonText(code: string | null | undefined): string {
  if (!code) return '';
  return REASONS[code] ?? 'Not completed.';
}

export function jobSummary(j: BulkJob): string {
  const verb = j.kind === 'ISSUE' ? 'issued' : 'sent';
  const parts = [`${j.counts.done} ${verb}`];
  if (j.counts.skipped) parts.push(`${j.counts.skipped} skipped`);
  if (j.counts.failed) parts.push(`${j.counts.failed} failed`);
  if (j.counts.pending) parts.push(`${j.counts.pending} waiting`);
  return `${parts.join(', ')} of ${j.total}`;
}

interface JobClient {
  get<T>(path: string): Promise<T>;
}
/** Polls until the job is terminal; reports each snapshot. Stops when `signal.stopped` becomes true. */
export async function pollJob(
  c: JobClient,
  jobId: string,
  onUpdate: (j: BulkJob) => void,
  o: { intervalMs?: number; sleep?: (ms: number) => Promise<void>; signal?: { stopped: boolean }; maxPolls?: number } = {},
): Promise<BulkJob | null> {
  const sleep = o.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const max = o.maxPolls ?? 900;
  for (let i = 0; i < max; i++) {
    if (o.signal?.stopped) return null;
    const j = await c.get<BulkJob>(`/holders/bulk/jobs/${encodeURIComponent(jobId)}`);
    if (o.signal?.stopped) return null;
    onUpdate(j);
    if (isJobTerminal(j.status)) return j;
    await sleep(o.intervalMs ?? JOB_POLL_MS);
  }
  return null;
}

/** Message for errors the bulk and link endpoints return, beyond the generic wording. */
export function bulkErrorText(code: string): string | null {
  switch (code) {
    case 'TOO_MANY_HOLDERS':
      return `You can choose up to ${MAX_BULK} holders at a time.`;
    case 'NO_HOLDERS':
      return 'There are no holders to act on.';
    case 'HOLDER_ARCHIVED':
      return 'Archived holders cannot receive credentials or links. Unarchive the holder first.';
    case 'HOLDER_EMAIL_REQUIRED':
      return 'This holder has no email address. Add one first.';
    case 'CREDENTIAL_NOT_LINKABLE':
      return 'Only active or suspended credentials can get a new link.';
    case 'INSTITUTION_SUSPENDED':
      return 'Your institution is suspended, so this is paused.';
    case 'QUEUE_UNAVAILABLE':
      return 'The service that sends and issues in the background is not available. Try again in a few minutes.';
    case 'DELIVERY_UNAVAILABLE':
      return 'Email delivery is not set up, so no link was sent.';
    case 'DUPLICATE_BULK_JOB':
      return 'The same job is already running. Showing its progress.';
    case 'DUPLICATE_GROUP_NAME':
      return 'A group with this name already exists.';
    case 'TOO_MANY_GROUPS':
      return 'You have reached the limit of 100 groups.';
    default:
      return null;
  }
}

/** User-facing text for an error from the holder endpoints: friendly wording for known codes, else the generic one. */
export function holderErrorText(err: unknown): string {
  if (err instanceof ApiError) {
    const t = bulkErrorText(err.code);
    if (t) return t;
  }
  return describeError(err);
}

export const NEW_LINK_WARNING =
  'This creates a new link and emails it to the holder. The old link stops working straight away.';

// ---- Profile ----

const ACTION_TEXT: Record<string, string> = {
  'holder.created': 'Holder created',
  'holder.updated': 'Holder details changed',
  'holder.group_changed': 'Group changed',
  'holder.archived': 'Holder archived',
  'holder.unarchived': 'Holder unarchived',
  'holder.photo_updated': 'Photo changed',
  'holder.erased': 'Holder erased',
  'credential.erased': 'Credential details erased',
  'credential.issued': 'Credential issued',
  'credential.suspended': 'Credential suspended',
  'credential.reinstated': 'Credential reinstated',
  'credential.revoked': 'Credential revoked',
  'credential.reissued': 'Credential reissued',
  'credential.holder_link_sent': 'New holder link sent',
};
/** Plain wording for an audit action; unknown actions are shown as the (text-only) action name. */
export function historyLabel(action: string): string {
  return ACTION_TEXT[action] ?? action;
}
/** The reason, when the entry has one, as plain text. */
export function historyReason(details: Record<string, unknown> | null | undefined): string | null {
  const r = details?.reason;
  return typeof r === 'string' && r ? r : null;
}

export function canIssueTo(h: Pick<Holder, 'archivedAt'>): boolean {
  return !h.archivedAt;
}
export const ARCHIVED_ISSUE_REASON = 'This holder is archived. Unarchive to issue a new credential.';
export const issueHref = (holderId: string): string => `/dashboard/credentials/new?holderId=${encodeURIComponent(holderId)}`;

/** Credentials that can get a new link (the API refuses the rest). */
export function linkable(status: string): boolean {
  return status === 'ACTIVE' || status === 'SUSPENDED';
}

// ---- Responsive table classes (rows become cards under the md breakpoint) ----

export const rtTable = 'block w-full text-left text-sm md:table';
export const rtHead = 'hidden md:table-header-group';
export const rtBody = 'block md:table-row-group';
export const rtRow = 'mb-3 block rounded-lg border border-line bg-panel p-3 md:mb-0 md:table-row md:rounded-none md:border-0 md:bg-transparent md:p-0';
export const rtCell =
  'block px-1 py-1 align-top before:mr-2 before:text-xs before:font-semibold before:text-muted before:content-[attr(data-label)] md:table-cell md:border-b md:border-line md:px-2 md:py-2 md:before:hidden';
