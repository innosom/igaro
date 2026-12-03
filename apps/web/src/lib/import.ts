// Pure helpers for the CSV + ZIP import screen (no React, no network). Limits mirror ADR 0033;
// the API stays authoritative.

export const MAX_CSV_BYTES = 2 * 1024 * 1024;
export const MAX_ZIP_BYTES = 50 * 1024 * 1024;
export const POLL_INTERVAL_MS = 3000;

export interface ImportRowError {
  column?: string;
  code: string;
  message: string;
}
export interface ImportPreview {
  dryRun?: boolean;
  totalRows: number;
  validRows: number;
  errorRows: number;
  photos: { provided: boolean; matched: number; unmatched: number };
  /** T-083: valid rows per resulting group; `exists:false` means the group will be created. */
  groups?: { name: string; rows: number; exists: boolean }[];
  noGroupRows?: number;
  createMissingGroups?: boolean;
  rows: { row: number; ok: boolean; holderExists: boolean; group?: string | null; errors: ImportRowError[] }[];
}
export interface ImportBatch {
  id: string;
  filename: string;
  status: string;
  totalRows: number;
  importedRows: number;
  errorRows: number;
  pendingRows: number;
  createdAt: string;
  completedAt: string | null;
  errors: { row: number; error: string }[];
}

type FileLike = { name: string; size: number };

function checkFile(f: FileLike, ext: string, max: number, label: string): string | undefined {
  if (!f.name.toLowerCase().endsWith(ext)) return `${label} must be a ${ext} file.`;
  if (f.size <= 0) return `${label} is empty.`;
  if (f.size > max) return `${label} is larger than ${Math.round(max / (1024 * 1024))} MB.`;
  return undefined;
}

export function validateCsvFile(f: FileLike | null | undefined): string | undefined {
  if (!f) return 'Choose a CSV file.';
  return checkFile(f, '.csv', MAX_CSV_BYTES, 'The CSV file');
}

/** Number of PHOTO_REQUIRED row errors in a preview. */
export function countPhotoRequired(preview: ImportPreview): number {
  let n = 0;
  for (const r of preview.rows) if (r.errors.some((e) => e.code === 'PHOTO_REQUIRED')) n++;
  return n;
}

/** One summary line when rows need photos and no ZIP was chosen; undefined otherwise. */
export function photoZipHint(preview: ImportPreview | null, zipChosen: boolean): string | undefined {
  if (!preview || zipChosen) return undefined;
  const n = countPhotoRequired(preview);
  if (n === 0) return undefined;
  return `${n} row(s) are for people who have no photo yet. Choose a photos ZIP (files named externalId.jpg) and check the file again.`;
}

/** Query for the import calls. `createMissingGroups` is only sent when ticked; the dry run adds `dryRun=true`. */
export function importQuery(o: { dryRun: boolean; createMissingGroups: boolean }): string {
  const p: string[] = [];
  if (o.dryRun) p.push('dryRun=true');
  if (o.createMissingGroups) p.push('createMissingGroups=true');
  return p.length ? `?${p.join('&')}` : '';
}

export function countUnknownGroup(preview: ImportPreview): number {
  let n = 0;
  for (const r of preview.rows) if (r.errors.some((e) => e.code === 'UNKNOWN_GROUP')) n++;
  return n;
}

/** Hint under the errors when rows name a group that does not exist and the option is off. */
export function unknownGroupHint(preview: ImportPreview | null, createMissing: boolean): string | undefined {
  if (!preview || createMissing) return undefined;
  const n = countUnknownGroup(preview);
  if (n === 0) return undefined;
  return `${n} row(s) name a group that does not exist. Fix the names, or tick "Create missing groups" and check the file again.`;
}

/** One line per group for the preview: counts of valid rows, and which groups will be created. */
export function groupCountLines(preview: ImportPreview): { label: string; rows: number; willCreate: boolean }[] {
  const out = (preview.groups ?? []).map((g) => ({ label: g.name, rows: g.rows, willCreate: !g.exists }));
  if (preview.noGroupRows) out.push({ label: 'No group', rows: preview.noGroupRows, willCreate: false });
  return out;
}

/** Preview rows for the table, capped for rendering (the full list is in the file). */
export function previewTableRows(preview: ImportPreview, cap = 100) {
  return preview.rows.slice(0, cap).map((r) => ({
    row: r.row,
    ok: r.ok,
    holder: r.holderExists ? 'Existing' : 'New',
    group: r.group ?? '',
    problems: r.errors.length,
  }));
}

/** The ZIP file may be left out; rows for people with no photo yet then fail with PHOTO_REQUIRED. */
export function validateZipFile(f: FileLike | null | undefined): string | undefined {
  return f ? checkFile(f, '.zip', MAX_ZIP_BYTES, 'The photos ZIP') : undefined;
}

export function isTerminalStatus(status: string): boolean {
  return status === 'COMPLETED' || status === 'FAILED';
}

/** The real run is allowed only after a clean preview. */
export function canStartImport(preview: ImportPreview | null, busy: boolean): boolean {
  return !!preview && preview.errorRows === 0 && preview.totalRows > 0 && !busy;
}

/** Flattens a preview into table rows (one per error), capped for rendering. */
export function previewErrorRows(
  preview: ImportPreview,
  cap = 200,
): { row: number; column: string; code: string; message: string }[] {
  const out: { row: number; column: string; code: string; message: string }[] = [];
  for (const r of preview.rows) {
    for (const e of r.errors) {
      if (out.length >= cap) return out;
      out.push({ row: r.row, column: e.column ?? '', code: e.code, message: e.message });
    }
  }
  return out;
}

/** Reads `preview` out of a 422 IMPORT_VALIDATION_FAILED body; undefined if absent or malformed. */
export function previewFromErrorBody(body: unknown): ImportPreview | undefined {
  const p = (body as { preview?: unknown } | undefined)?.preview as Partial<ImportPreview> | undefined;
  if (!p || typeof p.totalRows !== 'number' || typeof p.errorRows !== 'number' || !Array.isArray(p.rows)) {
    return undefined;
  }
  return p as ImportPreview;
}
