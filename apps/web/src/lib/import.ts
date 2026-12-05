// Pure helpers for the import screens (no React, no network). Limits mirror ADR 0033 / 0060; the API stays authoritative.

export const MAX_SHEET_BYTES = 2 * 1024 * 1024;
export const MAX_ZIP_BYTES = 50 * 1024 * 1024;
export const MAX_ROWS = 1000;
export const POLL_INTERVAL_MS = 3000;

export interface ImportRowError {
  column?: string;
  code: string;
  message: string;
}
export type RowStatus = 'READY' | 'ERROR' | 'NO_PHOTO';
export interface PreviewRow {
  row: number;
  line?: number;
  status?: RowStatus;
  photoFile?: string | null;
  ok: boolean;
  holderExists: boolean;
  group?: string | null;
  errors: ImportRowError[];
  /** Not sent by the API yet (see the T-087 report); shown when present. */
  fullName?: string;
  externalId?: string;
}
export interface ImportPreview {
  dryRun?: boolean;
  totalRows: number;
  validRows: number;
  errorRows: number;
  counts?: { rows: number; ready: number; needFixing: number; missingPhoto: number };
  photos: { provided: boolean; matched: number; unmatched: number };
  groups?: { name: string; rows: number; exists: boolean }[];
  noGroupRows?: number;
  createMissingGroups?: boolean;
  warnings?: { code: string; column?: string; message: string }[];
  rows: PreviewRow[];
}
export interface ImportBatch {
  id: string;
  filename: string;
  status: string;
  totalRows: number;
  importedRows: number;
  errorRows: number;
  skippedRows?: number;
  pendingRows: number;
  counts?: { pending: number; imported: number; failed: number; skipped: number };
  problemRows?: number;
  createdAt: string;
  completedAt: string | null;
  errors: { row: number; error: string }[];
}
export interface HistoryItem {
  id: string;
  filename: string;
  createdBy?: string | null;
  createdAt: string;
  completedAt: string | null;
  status: string;
  totalRows: number;
  issued: number;
  skipped: number;
  failed: number;
  pending: number;
}

// ---- steps --------------------------------------------------------------------------------------------------

export const STEP_LABELS = ['Add files', 'Check', 'Import', 'Done'] as const;
export type Phase = 'files' | 'checked' | 'running' | 'done';

/** Zero-based index of the current step in the progress bar. */
export function stepIndex(phase: Phase): number {
  return phase === 'files' ? 0 : phase === 'checked' ? 1 : phase === 'running' ? 2 : 3;
}

export type StepState = 'done' | 'current' | 'todo';
export function stepStates(phase: Phase): { label: string; state: StepState }[] {
  const cur = stepIndex(phase);
  return STEP_LABELS.map((label, i) => ({
    label,
    // The last step is complete as soon as it is reached.
    state: i < cur || (phase === 'done' && i === cur) ? 'done' : i === cur ? 'current' : 'todo',
  }));
}

export function isTerminalStatus(status: string): boolean {
  return status === 'COMPLETED' || status === 'FAILED';
}

// ---- files --------------------------------------------------------------------------------------------------

type FileLike = { name: string; size: number };

export function isXlsx(name: string): boolean {
  return name.toLowerCase().endsWith('.xlsx');
}

export function validateSheetFile(f: FileLike | null | undefined): string | undefined {
  if (!f) return 'Choose a spreadsheet.';
  const n = f.name.toLowerCase();
  if (!n.endsWith('.xlsx') && !n.endsWith('.csv')) return 'The spreadsheet must be an Excel (.xlsx) or CSV (.csv) file.';
  if (f.size <= 0) return 'The spreadsheet is empty.';
  if (f.size > MAX_SHEET_BYTES) return 'The spreadsheet is larger than 2 MB.';
  return undefined;
}

/** The photos ZIP is optional. */
export function validateZipFile(f: FileLike | null | undefined): string | undefined {
  if (!f) return undefined;
  if (!f.name.toLowerCase().endsWith('.zip')) return 'The photos file must be a .zip file.';
  if (f.size <= 0) return 'The photos file is empty.';
  if (f.size > MAX_ZIP_BYTES) return 'The photos file is larger than 50 MB.';
  return undefined;
}

/** Counts data rows in CSV text (quote-aware; blank lines ignored; the header is not counted). */
export function countCsvRows(text: string): number {
  let rows = 0;
  let inQuotes = false;
  let hasContent = false;
  const flush = () => {
    if (hasContent) rows++;
    hasContent = false;
  };
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (c === '"') {
      inQuotes = !inQuotes;
      hasContent = true;
    } else if ((c === '\n' || c === '\r') && !inQuotes) {
      flush();
    } else if (c !== ',' && c !== ' ' && c !== '\t' && c !== '﻿') {
      hasContent = true;
    } else if (c === ',' && inQuotes) hasContent = true;
  }
  flush();
  return Math.max(0, rows - 1);
}

export function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${Math.round(n / 1024)} KB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}

/** "HAC-001.jpg" style hint from a real external ID of the institution when there is one. */
export function examplePhotoName(externalId: string | null | undefined): string {
  const id = (externalId ?? '').trim();
  const safe = /^[A-Za-z0-9][A-Za-z0-9._-]{0,39}$/.test(id) ? id : 'HAC-001';
  return `${safe}.jpg`;
}

/** The line shown under a chosen file: its name's size plus the count once known. */
export function fileSummary(f: FileLike, count: number | null, unit: 'person' | 'photo'): string {
  const base = formatBytes(f.size);
  if (count === null) return base;
  const noun = unit === 'person' ? (count === 1 ? 'person' : 'people') : count === 1 ? 'photo' : 'photos';
  return `${count} ${noun}, ${base}`;
}

// ---- credential type: template columns -----------------------------------------------------------------------

export interface TypeLike {
  code: string;
  name: string;
  attributes: { key: string; label: string; required: boolean }[];
}

/** Columns of the template for a type, as the person sees them: required first, then optional. */
export function templateColumns(t: TypeLike | undefined): { required: string[]; optional: string[] } {
  if (!t) return { required: [], optional: [] };
  return {
    required: ['Full name', 'External ID', ...t.attributes.filter((a) => a.required).map((a) => a.label)],
    optional: ['Email', 'Group', 'Expiry date', ...t.attributes.filter((a) => !a.required).map((a) => a.label)],
  };
}

export function templatePath(code: string, kind: 'xlsx' | 'csv'): string {
  return `/credential-types/${encodeURIComponent(code)}/import-template.${kind}`;
}
export function templateFileName(code: string, kind: 'xlsx' | 'csv'): string {
  return `${code.toLowerCase().replace(/[^a-z0-9._-]+/g, '-')}-import-template.${kind}`;
}

// ---- API calls -----------------------------------------------------------------------------------------------

export function importQuery(o: {
  dryRun: boolean;
  credentialType?: string;
  createMissingGroups: boolean;
  rowsToImport?: 'ready';
}): string {
  const p: string[] = [];
  if (o.dryRun) p.push('dryRun=true');
  if (o.credentialType) p.push(`credentialType=${encodeURIComponent(o.credentialType)}`);
  if (o.createMissingGroups) p.push('createMissingGroups=true');
  if (o.rowsToImport) p.push(`rowsToImport=${o.rowsToImport}`);
  return p.length ? `?${p.join('&')}` : '';
}

/** Reads `preview` out of a 422 body; undefined if absent or malformed. */
export function previewFromErrorBody(body: unknown): ImportPreview | undefined {
  const p = (body as { preview?: unknown } | undefined)?.preview as Partial<ImportPreview> | undefined;
  if (!p || typeof p.totalRows !== 'number' || typeof p.errorRows !== 'number' || !Array.isArray(p.rows)) return undefined;
  return p as ImportPreview;
}

// ---- preview: tiles, row status, tabs -------------------------------------------------------------------------

export function previewCounts(p: ImportPreview): { rows: number; ready: number; needFixing: number; missingPhoto: number } {
  if (p.counts) return p.counts;
  // Older response: derive from the rows when they carry a status, else from the totals.
  if (p.rows.some((r) => r.status)) {
    let ready = 0;
    let fix = 0;
    let photo = 0;
    for (const r of p.rows) {
      const s = rowStatus(r).kind;
      if (s === 'ready') ready++;
      else if (s === 'photo') photo++;
      else fix++;
    }
    return { rows: p.totalRows, ready, needFixing: fix, missingPhoto: photo };
  }
  return { rows: p.totalRows, ready: p.validRows, needFixing: p.errorRows, missingPhoto: 0 };
}

export function tiles(p: ImportPreview): { label: string; value: number; tone: 'neutral' | 'ok' | 'bad' | 'warn' }[] {
  const c = previewCounts(p);
  return [
    { label: 'Rows', value: c.rows, tone: 'neutral' },
    { label: 'Ready', value: c.ready, tone: 'ok' },
    { label: 'Need fixing', value: c.needFixing, tone: 'bad' },
    { label: 'Missing photo', value: c.missingPhoto, tone: 'warn' },
  ];
}

export type RowKind = 'ready' | 'fix' | 'photo';
export interface RowStatusInfo {
  kind: RowKind;
  /** Text label; colour is never the only signal. */
  label: string;
  /** Plain-language message from the API (or a default). */
  message: string;
}

export function rowStatus(r: PreviewRow): RowStatusInfo {
  const first = r.errors[0]?.message;
  const status: RowStatus = r.status ?? (r.ok ? 'READY' : r.errors.some((e) => e.code === 'PHOTO_REQUIRED') ? 'NO_PHOTO' : 'ERROR');
  if (status === 'READY') return { kind: 'ready', label: 'Ready', message: r.holderExists ? 'Ready. This person already exists.' : 'Ready' };
  if (status === 'NO_PHOTO') return { kind: 'photo', label: 'Missing photo', message: first ?? 'No photo found for this row' };
  return { kind: 'fix', label: 'Needs fixing', message: r.errors.map((e) => e.message).join('. ') || 'This row needs fixing' };
}

export type Tab = 'all' | 'problems';
export function filterRows(rows: PreviewRow[], tab: Tab): PreviewRow[] {
  return tab === 'all' ? rows : rows.filter((r) => rowStatus(r).kind !== 'ready');
}
export function tabLabels(p: ImportPreview): { id: Tab; label: string }[] {
  const c = previewCounts(p);
  return [
    { id: 'all', label: `All (${c.rows})` },
    { id: 'problems', label: `Problems (${c.needFixing + c.missingPhoto})` },
  ];
}

/** Name and ID shown for a row; falls back to the photo's file name or the row number when the API sends neither. */
export function rowIdentity(r: PreviewRow): { name: string; id: string } {
  const stem = r.photoFile ? (r.photoFile.split('/').pop() ?? '').replace(/\.[^.]+$/, '') : '';
  return { name: r.fullName?.trim() || `Row ${r.line ?? r.row}`, id: r.externalId?.trim() || stem || 'Not shown' };
}

export function initials(name: string): string {
  const parts = name.replace(/^Row \d+$/, '').trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return '?';
  return (parts[0]![0]! + (parts.length > 1 ? parts[parts.length - 1]![0]! : '')).toUpperCase();
}

/** Rows rendered at once (the rest are in the problems file). */
export const ROW_CAP = 200;

/** The primary button: label and, when it is off, the plain reason. */
export function importButton(p: ImportPreview | null, busy: boolean): { label: string; disabled: boolean; reason?: string } {
  const ready = p ? previewCounts(p).ready : 0;
  const label = ready === 1 ? 'Import 1 ready row' : `Import ${ready} ready rows`;
  if (busy) return { label, disabled: true };
  if (!p) return { label: 'Import', disabled: true, reason: 'Check your files first.' };
  if (ready === 0) return { label, disabled: true, reason: 'No rows are ready. Fix the file and replace it, then check again.' };
  return { label, disabled: false };
}

/** Whether to offer "Download rows to fix" in the preview. */
export function hasProblems(p: ImportPreview): boolean {
  const c = previewCounts(p);
  return c.needFixing + c.missingPhoto > 0;
}

/** One sentence under the table when some rows will be left out. */
export function leftOutNote(p: ImportPreview): string | undefined {
  const c = previewCounts(p);
  const n = c.needFixing + c.missingPhoto;
  if (n === 0 || c.ready === 0) return undefined;
  return `${n} ${n === 1 ? 'row' : 'rows'} will be left out. You can download them to fix and import later.`;
}

export function problemsFileName(batchId: string): string {
  return `rows-to-fix-${batchId.slice(0, 8)}.csv`;
}

// ---- progress and result --------------------------------------------------------------------------------------

export function progressPercent(b: ImportBatch | null): number {
  if (!b || b.totalRows <= 0) return 0;
  const skipped = b.skippedRows ?? b.counts?.skipped ?? 0;
  const done = b.importedRows + b.errorRows + skipped;
  return Math.max(0, Math.min(100, Math.round((done / b.totalRows) * 100)));
}

export interface ResultSummary {
  tone: 'ok' | 'warn' | 'bad';
  headline: string;
  issued: number;
  notImported: number;
  /** Rows to fix exist: offer the problems download. */
  hasProblems: boolean;
}

export function resultSummary(b: ImportBatch): ResultSummary {
  const skipped = b.skippedRows ?? b.counts?.skipped ?? 0;
  const failed = b.counts?.failed ?? b.errorRows;
  const notImported = skipped + failed;
  const issued = b.importedRows;
  if (b.status === 'FAILED' && issued === 0) {
    return { tone: 'bad', headline: 'The import could not be completed. Nothing was issued.', issued, notImported, hasProblems: notImported > 0 };
  }
  if (notImported === 0) {
    return { tone: 'ok', headline: `${issued} ${issued === 1 ? 'credential was' : 'credentials were'} issued.`, issued, notImported, hasProblems: false };
  }
  return {
    tone: 'warn',
    headline: `Done: ${issued} issued. ${notImported} ${notImported === 1 ? 'row was' : 'rows were'} left out; download them to fix and import again.`,
    issued,
    notImported,
    hasProblems: true,
  };
}

// ---- past imports ---------------------------------------------------------------------------------------------

export function historyStatus(h: Pick<HistoryItem, 'status' | 'skipped' | 'failed'>): { label: string; tone: 'ok' | 'warn' | 'bad' | 'neutral' } {
  switch (h.status) {
    case 'PENDING':
      return { label: 'Waiting', tone: 'neutral' };
    case 'PROCESSING':
      return { label: 'Importing', tone: 'neutral' };
    case 'FAILED':
      return { label: 'Failed', tone: 'bad' };
    case 'COMPLETED':
      return h.skipped + h.failed > 0 ? { label: 'Done, some left out', tone: 'warn' } : { label: 'Done', tone: 'ok' };
    default:
      return { label: 'Unknown', tone: 'neutral' };
  }
}

export function historyRows(items: HistoryItem[]) {
  return items.map((h) => {
    const s = historyStatus(h);
    return {
      id: h.id,
      filename: h.filename,
      createdAt: h.createdAt,
      statusLabel: s.label,
      tone: s.tone,
      issued: h.issued,
      notImported: h.skipped + h.failed,
      total: h.totalRows,
      by: h.createdBy ?? '',
    };
  });
}

export function formatWhen(iso: string): string {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? '' : d.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
}
