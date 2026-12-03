// Credential import intake (T-043, ADR 0033): POST /credentials/import and GET /credentials/import/:id.
//
// This module only VALIDATES and RECORDS. It never signs and never creates holders or credentials: the batch worker
// (T-044) consumes the job and calls the single-issue code path. Flow: limits -> parse CSV (own RFC 4180 parser) and ZIP
// (own defensive reader) -> validate every row against the institution's types (buildAttributes, the same code as single
// issuance) -> dry run answers a preview and writes nothing; a real run stores the sources under the institution, writes
// import_batches + import_rows + audit in ONE tenant transaction and enqueues an ids-only job after commit.
//
// The institution comes from the session only. Cell contents, file names and ZIP entry names are client data: they are
// never echoed in errors or logs, and the audit entry carries counts and hashes only.
import { buildAttributes, isIsoSeconds } from './credentials.js';
import { isUuid } from './db.js';
import { AppError } from './errors.js';
import { MAX_GROUPS, parseGroupName } from './holder-groups.js';
import { parseHolderBody } from './holders.js';
import type { AttributeDef } from './credential-types.js';

export interface ImportLimits {
  maxCsvBytes: number;
  maxZipBytes: number;
  maxRows: number;
  maxZipEntries: number;
  maxPhotoBytes: number;
  maxZipUncompressedBytes: number;
  maxColumns: number;
  maxCellChars: number;
  /** Batches PENDING/PROCESSING (created in the last 24 h) allowed at once per institution. */
  maxActiveBatches: number;
  /** .xlsx (T-086, ADR 0060): cap on the TOTAL uncompressed size of the workbook package, and on its number of parts. */
  maxXlsxUncompressedBytes: number;
  maxXlsxEntries: number;
}

export const DEFAULT_IMPORT_LIMITS: ImportLimits = {
  maxCsvBytes: 2 * 1024 * 1024,
  maxZipBytes: 50 * 1024 * 1024,
  maxRows: 1000,
  maxZipEntries: 1000,
  maxPhotoBytes: 2 * 1024 * 1024,
  maxZipUncompressedBytes: 200 * 1024 * 1024,
  maxColumns: 40,
  maxCellChars: 1000,
  maxActiveBatches: 3,
  maxXlsxUncompressedBytes: 20 * 1024 * 1024,
  maxXlsxEntries: 100,
};

export interface ImportRateLimit {
  max: number;
  windowSeconds: number;
}
export const DEFAULT_IMPORT_RATE_LIMIT: ImportRateLimit = { max: 30, windowSeconds: 3600 };

// `group` (T-083, ADR 0057) is a core column: a credential type attribute with the key `group` can no longer be imported
// from a CSV column (the column always means the holder group).
const CORE_COLUMNS = ['fullName', 'externalId', 'email', 'credentialType', 'expiresAt', 'group'] as const;
const REQUIRED_COLUMNS = ['fullName', 'externalId', 'credentialType'] as const;
// A cell that starts like this is a spreadsheet formula when someone re-opens the data in Excel/Sheets.
const FORMULA_START = /^[=+\-@\t\r]/;

export interface RowError {
  column?: string;
  code: string;
  message: string;
}
/** READY = will be imported; NO_PHOTO = only the photo is missing; ERROR = something in the row needs fixing. */
export type RowStatus = 'READY' | 'ERROR' | 'NO_PHOTO';
export interface RowResult {
  row: number;
  /** The row number as the admin sees it in the spreadsheet (the header is line 1). */
  line: number;
  status: RowStatus;
  /** The ZIP file the row's photo was matched to, when it was. */
  photoFile?: string | null;
  ok: boolean;
  holderExists: boolean;
  errors: RowError[];
  /** The group the holder will be in after the import (CSV value, else the holder's current group, else the type's default). */
  group?: string | null;
  /** The name and external ID as written in the file (trimmed, capped), so the check table can name the row. */
  fullName?: string;
  externalId?: string;
}
/** What import_rows.data holds for a valid row: normalised values the worker feeds to the issuance path. */
export interface ImportRowData {
  fullName: string;
  externalId: string;
  email: string | null;
  credentialType: string;
  attributes: Record<string, string>;
  expiresAt?: string;
  /** Where the photo comes from: the uploaded ZIP, or a photo the existing holder already has. */
  photo: 'zip' | 'holder';
  /** Group name from the CSV `group` column (the existing group's own spelling when it matches). Absent = no column value. */
  group?: string;
  /** The group did not exist at intake and the import was started with createMissingGroups: create it if still missing. */
  createGroup?: true;
}
export interface GroupCount {
  name: string;
  /** Valid rows that end up in this group. */
  rows: number;
  /** False = the group does not exist yet and createMissingGroups will create it. */
  exists: boolean;
}
export interface ColumnWarning {
  code: string;
  /** The heading as written in the file. */
  column?: string;
  message: string;
}
export interface Preview {
  dryRun: boolean;
  totalRows: number;
  /** Rows that are READY. */
  validRows: number;
  /** Rows that are not READY (ERROR + NO_PHOTO): importing "all" is refused while this is above 0. */
  errorRows: number;
  counts: { rows: number; ready: number; needFixing: number; missingPhoto: number };
  warnings: ColumnWarning[];
  rowsToImport?: 'all' | 'ready';
  photos: { provided: number; matched: number; unmatched: number };
  /** Valid rows per resulting group, in order of first appearance. */
  groups: GroupCount[];
  /** Valid rows that end up with no group. */
  noGroupRows: number;
  createMissingGroups: boolean;
  rows: RowResult[];
}

export interface TypeInfo {
  id: string;
  code: string;
  schema: unknown;
  defs: AttributeDef[];
  /** Name of the type's default group, when it has one. */
  defaultGroup?: string | null;
}
export interface ExistingHolder {
  fullName: string;
  hasPhoto: boolean;
  archived?: boolean;
  /** Name of the holder's current group. */
  groupName?: string | null;
}
export interface GroupOptions {
  /** The institution's groups by lower-cased name -> the group's own spelling. */
  existing: ReadonlyMap<string, string>;
  createMissing: boolean;
}

export const fileError =(code: string, message: string, status = 400) => new AppError(status, code, message);

const nfc = (s: string) => s.normalize('NFC');

export interface ValidateOptions {
  /** Credential type code applied to rows with no type of their own (the import form's type picker). */
  defaultType?: string;
  /** Lower-cased-NFC photo key -> the ZIP entry's own file name, for the preview. */
  photoFiles?: ReadonlyMap<string, string>;
  /** False when no photo ZIP was uploaded (only changes the wording of the missing-photo message). */
  zipProvided?: boolean;
  /** `${recordIndex}:${columnIndex}` of spreadsheet cells that hold a formula: each affected row is an error. */
  formulas?: ReadonlySet<string>;
}

// The example row in the downloadable template starts its Full name with this; it is refused if left in the file.
export const EXAMPLE_PREFIX = 'Example: ';
const EXAMPLE_NAME = /^example:\s/i;

/** Plain-language replacements for the error text of shared parsers. */
const PLAIN: Record<string, string> = {
  INVALID_EMAIL: 'Email is not valid',
  INVALID_FULL_NAME: 'Full name is required (1-200 characters)',
  INVALID_EXTERNAL_ID: 'External ID must be 1-100 characters',
  INVALID_GROUP_NAME: 'Group name is not valid',
};
const COLUMN_LABEL: Record<string, string> = {
  fullName: 'Full name',
  externalId: 'External ID',
  email: 'Email',
  credentialType: 'Credential type',
  expiresAt: 'Expiry date',
  group: 'Group',
};

/** An expiry as a UTC ISO timestamp: accepts YYYY-MM-DD (read as midnight UTC, the format spreadsheets give) or the API's full form. */
export function parseExpiry(v: string): string | undefined {
  if (isIsoSeconds(v)) return v;
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(v);
  if (!m) return undefined;
  const iso = `${v}T00:00:00Z`;
  const d = new Date(iso);
  if (Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== v) return undefined;
  return iso;
}

/** Case-, space-, underscore- and hyphen-insensitive form of a heading. */
export const normaliseHeading = (h: string): string => h.normalize('NFC').toLowerCase().replace(/[\s_\-\u00a0]+/g, '');

const STANDARD_HEADINGS: Record<string, string[]> = {
  fullName: ['fullName', 'Full name'],
  externalId: ['externalId', 'External ID'],
  email: ['email', 'Email'],
  credentialType: ['credentialType', 'Credential type'],
  expiresAt: ['expiresAt', 'Expiry date', 'Expires at'],
  group: ['group', 'Group'],
};

/**
 * Map each heading of the file to a canonical column (a core column name or an attribute key; '' = ignored column).
 * Matching ignores case, spaces, underscores and hyphens, on attribute labels or keys and on the standard columns.
 * Unknown headings become a warning (the column is ignored); a repeated column or a missing required column is a file error.
 */
export function resolveHeader(
  rawHeader: readonly string[],
  types: readonly TypeInfo[],
  hasDefaultType: boolean,
): { columns: string[]; warnings: ColumnWarning[] } {
  const lookup = new Map<string, string>();
  const add = (heading: string, canonical: string) => {
    const k = normaliseHeading(heading);
    if (k !== '' && !lookup.has(k)) lookup.set(k, canonical);
  };
  for (const [canonical, names] of Object.entries(STANDARD_HEADINGS)) for (const n of names) add(n, canonical);
  for (const t of types) for (const d of t.defs) add(d.key, d.key);
  for (const t of types) for (const d of t.defs) add(d.label, d.key);

  const columns: string[] = [];
  const warnings: ColumnWarning[] = [];
  const seen = new Set<string>();
  for (const [i, raw] of rawHeader.entries()) {
    const h = raw.trim();
    if (h === '') {
      columns.push('');
      continue;
    }
    const canonical = lookup.get(normaliseHeading(h));
    if (canonical === undefined) {
      columns.push('');
      warnings.push({ code: 'UNKNOWN_COLUMN', column: h.slice(0, 100), message: `Column ${i + 1} "${h.slice(0, 100)}" is not recognised and will be ignored` });
      continue;
    }
    if (seen.has(canonical)) throw fileError('DUPLICATE_COLUMN', `The file has the column "${COLUMN_LABEL[canonical] ?? canonical}" more than once`);
    seen.add(canonical);
    columns.push(canonical);
  }
  const missing = REQUIRED_COLUMNS.filter((r) => !seen.has(r) && !(r === 'credentialType' && hasDefaultType)).map((r) => COLUMN_LABEL[r]!);
  if (missing.length > 0) throw fileError('MISSING_COLUMN', `The file is missing required column(s): ${missing.join(', ')}`);
  return { columns, warnings };
}

/** Validate parsed CSV records. Pure apart from its inputs; unit-testable. Never throws for row problems. */
export function validateRows(
  records: string[][],
  types: TypeInfo[],
  holders: ReadonlyMap<string, ExistingHolder>,
  photoNames: ReadonlySet<string>,
  photoValid: ReadonlyMap<string, boolean>,
  groupOpts: GroupOptions = { existing: new Map(), createMissing: false },
  opts: ValidateOptions = {},
): {
  results: RowResult[];
  data: (ImportRowData | null)[];
  matched: Set<string>;
  groups: GroupCount[];
  noGroupRows: number;
  warnings: ColumnWarning[];
} {
  const { columns: header, warnings } = resolveHeader(records[0]!, types, opts.defaultType !== undefined);
  const defaultTypeDef = opts.defaultType === undefined ? undefined : types.find((t) => t.code === opts.defaultType);
  if (opts.defaultType !== undefined && !defaultTypeDef) throw fileError('UNKNOWN_CREDENTIAL_TYPE', 'Unknown credential type');
  const col = (cells: string[], name: string): string | undefined => {
    const i = header.indexOf(name);
    return i < 0 ? undefined : cells[i];
  };

  const results: RowResult[] = [];
  const data: (ImportRowData | null)[] = [];
  const seenExternal = new Map<string, number>();
  const matched = new Set<string>();
  // Groups the file asks for that do not exist yet (lower-cased -> first spelling), and the per-group tally of valid rows.
  const newGroups = new Map<string, string>();
  const tally = new Map<string, GroupCount>();
  let noGroupRows = 0;

  for (let n = 1; n < records.length; n++) {
    const cells = records[n]!;
    const errors: RowError[] = [];
    const fail = (code: string, message: string, column?: string) => errors.push({ ...(column ? { column } : {}), code, message });
    const label = (column: string): string =>
      COLUMN_LABEL[column] ?? types.flatMap((t) => t.defs).find((d) => d.key === column)?.label ?? column;
    const safe = <T>(column: string, fn: () => T): T | undefined => {
      try {
        return fn();
      } catch (e) {
        if (e instanceof AppError) fail(e.code, PLAIN[e.code] ?? e.message, column);
        else fail('INVALID_VALUE', `${label(column)} is not valid`, column);
        return undefined;
      }
    };
    const noFormula = (column: string, v: string): boolean => {
      if (FORMULA_START.test(v) || FORMULA_START.test(v.trimStart())) {
      fail('FORMULA_PREFIX', `${label(column)} must not start with = + - @ or a control character`, column);
        return false;
      }
      return true;
    };

    if (cells.length !== header.length) {
      results.push({
        row: n,
        line: n + 1,
        status: 'ERROR',
        ok: false,
        holderExists: false,
        errors: [{ code: 'COLUMN_COUNT', message: 'The row has the wrong number of columns' }],
      });
      data.push(null);
      continue;
    }

    let formulaFound = false;
    for (const [i, h] of header.entries()) {
      if (opts.formulas?.has(`${n}:${i}`) && !formulaFound) {
        formulaFound = true;
        fail('FORMULA_NOT_ALLOWED', 'Formulas are not allowed, paste values', h === '' ? undefined : h);
      }
    }
    const rawName = col(cells, 'fullName') ?? '';
    if (EXAMPLE_NAME.test(rawName.trim())) fail('EXAMPLE_ROW', 'This is the example row: delete it or replace it with a real person', 'fullName');
    const rawExt = col(cells, 'externalId') ?? '';
    const rawEmail = (col(cells, 'email') ?? '').trim();
    const rawType = (col(cells, 'credentialType') ?? '').trim();
    const rawExpires = (col(cells, 'expiresAt') ?? '').trim();

    const fullName = noFormula('fullName', rawName)
      ? safe('fullName', () => parseHolderBody({ fullName: rawName }, 'patch').fullName!)
      : undefined;
    let externalId: string | undefined;
    if (rawExt.trim() === '') fail('INVALID_EXTERNAL_ID', 'External ID is required', 'externalId');
    else if (noFormula('externalId', rawExt)) {
      externalId = safe('externalId', () => parseHolderBody({ externalId: rawExt }, 'patch').externalId ?? undefined);
    }
    const email = rawEmail === '' ? null : safe('email', () => parseHolderBody({ email: rawEmail }, 'patch').email ?? null);

    if (externalId !== undefined) {
      const first = seenExternal.get(externalId);
      if (first !== undefined) fail('DUPLICATE_EXTERNAL_ID', `Same ID as row ${first + 1}`, 'externalId');
      else seenExternal.set(externalId, n);
    }

    const type =
      rawType === ''
        ? defaultTypeDef
        : types.find((t) => (isUuid(rawType) ? t.id === rawType.toLowerCase() : t.code === rawType));
    if (!type) {
      fail('UNKNOWN_CREDENTIAL_TYPE', rawType === '' ? 'Credential type is required' : 'Unknown credential type', 'credentialType');
    }

    let attributes: Record<string, string> | undefined;
    if (type) {
      const supplied: Record<string, unknown> = {};
      for (const [i, h] of header.entries()) {
        if (h === '' || (CORE_COLUMNS as readonly string[]).includes(h)) continue;
        const v = cells[i] ?? '';
        if (v.trim() === '') continue;
        const def = type.defs.find((d) => d.key === h);
        if (!def) {
          fail('UNKNOWN_ATTRIBUTE', `${label(h)} does not belong to the credential type`, h);
          continue;
        }
        if (def.type === 'string' && !noFormula(h, v)) continue;
        supplied[h] = v;
      }
      if (errors.every((e) => e.code !== 'UNKNOWN_ATTRIBUTE' && e.code !== 'FORMULA_PREFIX')) {
        try {
          attributes = buildAttributes(type.schema, supplied);
        } catch (e) {
          // "Attribute program is required" -> "Programme is required": show the label the admin sees in the file.
          if (e instanceof AppError) fail(e.code, e.message.replace(/^Attribute ([\w-]+)/, (_m, k: string) => label(k)));
          else fail('INVALID_ATTRIBUTES', 'Invalid attributes');
        }
      }
    }

    let expiresAt: string | undefined;
    if (rawExpires !== '') {
      const iso = parseExpiry(rawExpires);
      if (iso !== undefined && Date.parse(iso) > Date.now()) expiresAt = iso;
      else fail('INVALID_EXPIRES_AT', 'Expiry date must be a future date like 2027-01-31', 'expiresAt');
    }

    // Group (T-083): must match an existing group case-insensitively, or be created when the import allows it.
    const rawGroup = (col(cells, 'group') ?? '').trim();
    let groupName: string | undefined;
    let createGroup = false;
    if (rawGroup !== '' && noFormula('group', rawGroup)) {
      const name = safe('group', () => parseGroupName(rawGroup));
      if (name !== undefined) {
        const key = name.toLowerCase();
        const have = groupOpts.existing.get(key) ?? newGroups.get(key);
        if (have !== undefined) {
          groupName = have;
          createGroup = !groupOpts.existing.has(key);
        } else if (!groupOpts.createMissing) {
          fail('UNKNOWN_GROUP', `Unknown group: ${name}`, 'group');
        } else if (groupOpts.existing.size + newGroups.size >= MAX_GROUPS) {
          fail('TOO_MANY_GROUPS', `An institution can have at most ${MAX_GROUPS} groups`, 'group');
        } else {
          newGroups.set(key, name);
          groupName = name;
          createGroup = true;
        }
      }
    }

    // Existing holder: reused by external id. A different name is refused rather than silently kept or overwritten.
    const existing = externalId === undefined ? undefined : holders.get(externalId);
    if (existing?.archived) fail('HOLDER_ARCHIVED', 'Holder is archived', 'externalId');
    if (existing && fullName !== undefined && nfc(existing.fullName) !== nfc(fullName)) {
      fail('HOLDER_NAME_MISMATCH', 'A holder with this external id already exists under a different name', 'externalId');
    }
    let photo: 'zip' | 'holder' | undefined;
    let photoFile: string | null = null;
    if (externalId !== undefined) {
      const key = nfc(externalId);
      if (photoNames.has(key)) {
        matched.add(key);
        photoFile = opts.photoFiles?.get(key) ?? null;
        if (photoValid.get(key) === true) photo = 'zip';
        else fail('PHOTO_INVALID', `The photo ${photoFile ?? 'file'} is not a valid JPEG image`, 'externalId');
      } else if (existing?.hasPhoto) photo = 'holder';
      else {
        fail(
          'PHOTO_REQUIRED',
          opts.zipProvided === false
            ? `No photo: ${externalId}.jpg was not uploaded (add a ZIP with the photos)`
            : `No photo: ${externalId}.jpg is not in the ZIP`,
          'externalId',
        );
      }
    }

    const ok = errors.length === 0;
    // Where the holder ends up: the file's group, else the group the holder already has (it keeps it), else the type's default.
    const resultGroup = groupName ?? existing?.groupName ?? type?.defaultGroup ?? null;
    const status: RowStatus = ok ? 'READY' : errors.every((e) => e.code === 'PHOTO_REQUIRED') ? 'NO_PHOTO' : 'ERROR';
    results.push({
      row: n,
      line: n + 1,
      status,
      photoFile,
      ok,
      holderExists: existing !== undefined,
      errors,
      group: resultGroup,
      // Only values that passed validation are echoed (never a formula-prefixed or otherwise refused cell).
      ...(fullName !== undefined ? { fullName } : {}),
      ...(externalId !== undefined ? { externalId } : {}),
    });
    if (ok) {
      if (resultGroup === null) noGroupRows += 1;
      else {
        const k = resultGroup.toLowerCase();
        const t = tally.get(k) ?? { name: resultGroup, rows: 0, exists: groupOpts.existing.has(k) || !newGroups.has(k) };
        t.rows += 1;
        tally.set(k, t);
      }
      data.push({
        ...(groupName !== undefined ? { group: groupName } : {}),
        ...(groupName !== undefined && createGroup ? { createGroup: true as const } : {}),
        fullName: fullName!,
        externalId: externalId!,
        email: email ?? null,
        credentialType: type!.code,
        attributes: attributes!,
        ...(expiresAt ? { expiresAt } : {}),
        photo: photo!,
      });
    } else data.push(null);
  }
  return { results, data, matched, groups: [...tally.values()], noGroupRows, warnings };
}

