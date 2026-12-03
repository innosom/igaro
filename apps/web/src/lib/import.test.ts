import { describe, expect, it } from 'vitest';
import {
  canStartImport,
  groupCountLines,
  importQuery,
  previewTableRows,
  unknownGroupHint,
  countPhotoRequired,
  photoZipHint,
  isTerminalStatus,
  previewErrorRows,
  previewFromErrorBody,
  validateCsvFile,
  validateZipFile,
  type ImportPreview,
} from './import';

const preview = (over: Partial<ImportPreview> = {}): ImportPreview => ({
  totalRows: 2,
  validRows: 2,
  errorRows: 0,
  photos: { provided: true, matched: 2, unmatched: 0 },
  rows: [],
  ...over,
});

describe('import file checks', () => {
  it('requires a csv', () => {
    expect(validateCsvFile(null)).toMatch(/Choose/);
    expect(validateCsvFile({ name: 'a.txt', size: 5 })).toMatch(/\.csv/);
    expect(validateCsvFile({ name: 'a.csv', size: 0 })).toMatch(/empty/);
    expect(validateCsvFile({ name: 'a.csv', size: 3 * 1024 * 1024 })).toMatch(/larger/);
    expect(validateCsvFile({ name: 'a.CSV', size: 10 })).toBeUndefined();
  });
  it('zip is optional', () => {
    expect(validateZipFile(null)).toBeUndefined();
    expect(validateZipFile({ name: 'p.rar', size: 5 })).toMatch(/\.zip/);
    expect(validateZipFile({ name: 'p.zip', size: 60 * 1024 * 1024 })).toMatch(/larger/);
    expect(validateZipFile({ name: 'p.zip', size: 5 })).toBeUndefined();
  });
});

describe('status and preview', () => {
  it('knows terminal states', () => {
    expect(isTerminalStatus('COMPLETED')).toBe(true);
    expect(isTerminalStatus('FAILED')).toBe(true);
    expect(isTerminalStatus('PENDING')).toBe(false);
    expect(isTerminalStatus('PROCESSING')).toBe(false);
  });
  it('enables start only for a clean non-empty preview', () => {
    expect(canStartImport(null, false)).toBe(false);
    expect(canStartImport(preview(), false)).toBe(true);
    expect(canStartImport(preview(), true)).toBe(false);
    expect(canStartImport(preview({ errorRows: 1 }), false)).toBe(false);
    expect(canStartImport(preview({ totalRows: 0 }), false)).toBe(false);
  });
  it('flattens errors with a cap', () => {
    const p = preview({
      errorRows: 1,
      rows: [
        { row: 1, ok: true, holderExists: false, errors: [] },
        {
          row: 2,
          ok: false,
          holderExists: false,
          errors: [{ column: 'email', code: 'BAD', message: 'm' }, { code: 'X', message: 'n' }],
        },
      ],
    });
    expect(previewErrorRows(p)).toEqual([
      { row: 2, column: 'email', code: 'BAD', message: 'm' },
      { row: 2, column: '', code: 'X', message: 'n' },
    ]);
    expect(previewErrorRows(p, 1)).toHaveLength(1);
  });
  it('reads a 422 preview defensively', () => {
    expect(previewFromErrorBody({ preview: preview() })?.totalRows).toBe(2);
    expect(previewFromErrorBody({ preview: { totalRows: 'x' } })).toBeUndefined();
    expect(previewFromErrorBody(undefined)).toBeUndefined();
  });
});

describe('photo required summary', () => {
  const withErr = preview({
    errorRows: 2,
    rows: [
      { row: 2, errors: [{ code: 'PHOTO_REQUIRED', message: 'm' }] },
      { row: 3, errors: [{ code: 'PHOTO_REQUIRED', message: 'm' }, { code: 'BAD', message: 'x' }] },
    ] as ImportPreview['rows'],
  });
  it('counts PHOTO_REQUIRED errors', () => {
    expect(countPhotoRequired(withErr)).toBe(2);
    expect(countPhotoRequired(preview())).toBe(0);
  });
  it('hints only when no ZIP is chosen', () => {
    expect(photoZipHint(withErr, false)).toMatch(/2 row\(s\).*photos ZIP/);
    expect(photoZipHint(withErr, true)).toBeUndefined();
    expect(photoZipHint(null, false)).toBeUndefined();
    expect(photoZipHint(preview(), false)).toBeUndefined();
  });
});

describe('import groups (T-084)', () => {
  const withGroups = preview({
    errorRows: 1,
    groups: [
      { name: 'Students', rows: 3, exists: true },
      { name: 'Alumni', rows: 1, exists: false },
    ],
    noGroupRows: 2,
    rows: [
      { row: 2, ok: true, holderExists: true, group: 'Students', errors: [] },
      { row: 3, ok: false, holderExists: false, group: null, errors: [{ column: 'group', code: 'UNKNOWN_GROUP', message: 'Unknown group: X' }] },
    ],
  });
  it('builds the query for dry run and real run', () => {
    expect(importQuery({ dryRun: true, createMissingGroups: false })).toBe('?dryRun=true');
    expect(importQuery({ dryRun: true, createMissingGroups: true })).toBe('?dryRun=true&createMissingGroups=true');
    expect(importQuery({ dryRun: false, createMissingGroups: true })).toBe('?createMissingGroups=true');
    expect(importQuery({ dryRun: false, createMissingGroups: false })).toBe('');
  });
  it('lists per-group counts, marking groups that will be created', () => {
    expect(groupCountLines(withGroups)).toEqual([
      { label: 'Students', rows: 3, willCreate: false },
      { label: 'Alumni', rows: 1, willCreate: true },
      { label: 'No group', rows: 2, willCreate: false },
    ]);
    expect(groupCountLines(preview())).toEqual([]);
  });
  it('hints about unknown groups only while the option is off', () => {
    expect(unknownGroupHint(withGroups, false)).toMatch(/1 row\(s\).*Create missing groups/);
    expect(unknownGroupHint(withGroups, true)).toBeUndefined();
    expect(unknownGroupHint(preview(), false)).toBeUndefined();
  });
  it('maps rows for the preview table with the group column', () => {
    expect(previewTableRows(withGroups)).toEqual([
      { row: 2, ok: true, holder: 'Existing', group: 'Students', problems: 0 },
      { row: 3, ok: false, holder: 'New', group: '', problems: 1 },
    ]);
    expect(previewTableRows(withGroups, 1)).toHaveLength(1);
  });
});
