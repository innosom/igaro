import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { deflateRawSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import {
  countCsvRows,
  examplePhotoName,
  fileSummary,
  filterRows,
  hasProblems,
  historyRows,
  historyStatus,
  importButton,
  importQuery,
  initials,
  leftOutNote,
  previewCounts,
  previewFromErrorBody,
  progressPercent,
  resultSummary,
  rowIdentity,
  rowStatus,
  stepStates,
  tabLabels,
  templateColumns,
  templatePath,
  tiles,
  validateSheetFile,
  validateZipFile,
  type ImportBatch,
  type ImportPreview,
  type PreviewRow,
} from './import';
import { extractEntry, findPhoto, indexPhotos, openPhotoZip, photoBytes, photoKey, readZipIndex } from './zip-reader';

const row = (over: Partial<PreviewRow> = {}): PreviewRow => ({ row: 1, line: 2, status: 'READY', ok: true, holderExists: false, errors: [], ...over });
const preview = (over: Partial<ImportPreview> = {}): ImportPreview => ({
  totalRows: 3,
  validRows: 1,
  errorRows: 2,
  counts: { rows: 3, ready: 1, needFixing: 1, missingPhoto: 1 },
  photos: { provided: true, matched: 1, unmatched: 0 },
  rows: [
    row(),
    row({ row: 2, line: 3, status: 'ERROR', ok: false, errors: [{ code: 'INVALID_EMAIL', message: 'Email is not valid' }] }),
    row({ row: 3, line: 4, status: 'NO_PHOTO', ok: false, errors: [{ code: 'PHOTO_REQUIRED', message: 'No photo: HAC-014.jpg is not in the ZIP' }] }),
  ],
  ...over,
});

describe('steps', () => {
  it('marks done, current and todo', () => {
    expect(stepStates('files').map((s) => s.state)).toEqual(['current', 'todo', 'todo', 'todo']);
    expect(stepStates('checked').map((s) => s.state)).toEqual(['done', 'current', 'todo', 'todo']);
    expect(stepStates('running').map((s) => s.state)).toEqual(['done', 'done', 'current', 'todo']);
    expect(stepStates('done').map((s) => s.state)).toEqual(['done', 'done', 'done', 'done']);
    expect(stepStates('files').map((s) => s.label)).toEqual(['Add files', 'Check', 'Import', 'Done']);
  });
});

describe('files', () => {
  it('accepts xlsx and csv only, with size limits', () => {
    expect(validateSheetFile(null)).toMatch(/Choose/);
    expect(validateSheetFile({ name: 'a.xlsx', size: 5 })).toBeUndefined();
    expect(validateSheetFile({ name: 'A.CSV', size: 5 })).toBeUndefined();
    expect(validateSheetFile({ name: 'a.xls', size: 5 })).toMatch(/Excel/);
    expect(validateSheetFile({ name: 'a.csv', size: 0 })).toMatch(/empty/);
    expect(validateSheetFile({ name: 'a.csv', size: 3 * 1024 * 1024 })).toMatch(/2 MB/);
  });
  it('treats the zip as optional', () => {
    expect(validateZipFile(null)).toBeUndefined();
    expect(validateZipFile({ name: 'p.rar', size: 5 })).toMatch(/\.zip/);
    expect(validateZipFile({ name: 'p.zip', size: 60 * 1024 * 1024 })).toMatch(/50 MB/);
  });
  it('counts csv rows, quote aware, ignoring blank lines', () => {
    expect(countCsvRows('a,b\n1,2\n3,"x\ny"\n\n')).toBe(2);
    expect(countCsvRows('﻿a,b\r\n1,2\r\n')).toBe(1);
    expect(countCsvRows('')).toBe(0);
  });
  it('summarises a file and builds the photo example', () => {
    expect(fileSummary({ name: 'a', size: 2048 }, 3, 'person')).toBe('3 people, 2 KB');
    expect(fileSummary({ name: 'a', size: 100 }, 1, 'photo')).toBe('1 photo, 100 B');
    expect(fileSummary({ name: 'a', size: 100 }, null, 'photo')).toBe('100 B');
    expect(examplePhotoName('STU-0042')).toBe('STU-0042.jpg');
    expect(examplePhotoName('../x y')).toBe('HAC-001.jpg');
    expect(examplePhotoName(null)).toBe('HAC-001.jpg');
  });
});

describe('type columns, template and query', () => {
  const t = {
    code: 'ID_CARD',
    name: 'ID card',
    attributes: [
      { key: 'dept', label: 'Department', required: true },
      { key: 'room', label: 'Room', required: false },
    ],
  };
  it('lists required then optional columns by label', () => {
    expect(templateColumns(t)).toEqual({
      required: ['Full name', 'External ID', 'Department'],
      optional: ['Email', 'Group', 'Expiry date', 'Room'],
    });
    expect(templateColumns(undefined)).toEqual({ required: [], optional: [] });
    expect(templatePath('ID CARD', 'xlsx')).toBe('/credential-types/ID%20CARD/import-template.xlsx');
  });
  it('builds the query', () => {
    expect(importQuery({ dryRun: true, credentialType: 'A B', createMissingGroups: true })).toBe(
      '?dryRun=true&credentialType=A%20B&createMissingGroups=true',
    );
    expect(importQuery({ dryRun: false, credentialType: 'X', createMissingGroups: false, rowsToImport: 'ready' })).toBe(
      '?credentialType=X&rowsToImport=ready',
    );
    expect(importQuery({ dryRun: false, createMissingGroups: false })).toBe('');
  });
  it('reads a preview from a 422 body', () => {
    expect(previewFromErrorBody({ preview: preview() })?.totalRows).toBe(3);
    expect(previewFromErrorBody({ preview: { totalRows: 'x' } })).toBeUndefined();
    expect(previewFromErrorBody(undefined)).toBeUndefined();
  });
});

describe('preview', () => {
  it('maps row status to a label, kind and plain message', () => {
    const [a, b, c] = preview().rows;
    expect(rowStatus(a!)).toMatchObject({ kind: 'ready', label: 'Ready' });
    expect(rowStatus(b!)).toEqual({ kind: 'fix', label: 'Needs fixing', message: 'Email is not valid' });
    expect(rowStatus(c!)).toEqual({ kind: 'photo', label: 'Missing photo', message: 'No photo: HAC-014.jpg is not in the ZIP' });
    expect(rowStatus(row({ status: undefined, ok: false, errors: [{ code: 'PHOTO_REQUIRED', message: 'm' }] })).kind).toBe('photo');
    expect(rowStatus(row({ status: 'ERROR', ok: false, errors: [] })).message).toMatch(/needs fixing/);
  });
  it('builds tiles, tabs and filters', () => {
    expect(tiles(preview()).map((t) => [t.label, t.value])).toEqual([
      ['Rows', 3],
      ['Ready', 1],
      ['Need fixing', 1],
      ['Missing photo', 1],
    ]);
    expect(tabLabels(preview()).map((t) => t.label)).toEqual(['All (3)', 'Problems (2)']);
    expect(filterRows(preview().rows, 'problems').map((r) => r.row)).toEqual([2, 3]);
    expect(filterRows(preview().rows, 'all')).toHaveLength(3);
  });
  it('derives counts when the API sends none', () => {
    const p = preview({ counts: undefined });
    expect(previewCounts(p)).toEqual({ rows: 3, ready: 1, needFixing: 1, missingPhoto: 1 });
    const old = preview({ counts: undefined, rows: [{ row: 1, ok: true, holderExists: false, errors: [] }] });
    expect(previewCounts(old)).toEqual({ rows: 3, ready: 1, needFixing: 2, missingPhoto: 0 });
  });
  it('disables the import button with a reason when nothing is ready', () => {
    expect(importButton(preview(), false)).toEqual({ label: 'Import 1 ready row', disabled: false });
    const none = preview({ counts: { rows: 2, ready: 0, needFixing: 2, missingPhoto: 0 } });
    const b = importButton(none, false);
    expect(b.disabled).toBe(true);
    expect(b.reason).toMatch(/No rows are ready/);
    expect(importButton(null, false).disabled).toBe(true);
    expect(importButton(preview({ counts: { rows: 5, ready: 5, needFixing: 0, missingPhoto: 0 } }), false).label).toBe('Import 5 ready rows');
    expect(importButton(preview(), true).disabled).toBe(true);
  });
  it('notes rows left out and problems', () => {
    expect(leftOutNote(preview())).toMatch(/2 rows will be left out/);
    expect(leftOutNote(preview({ counts: { rows: 1, ready: 1, needFixing: 0, missingPhoto: 0 } }))).toBeUndefined();
    expect(hasProblems(preview())).toBe(true);
  });
  it('identifies rows without developer wording', () => {
    expect(rowIdentity(row({ fullName: ' Ada ', externalId: 'A-1' }))).toEqual({ name: 'Ada', id: 'A-1' });
    expect(rowIdentity(row({ photoFile: 'photos/HAC-001.jpg' }))).toEqual({ name: 'Row 2', id: 'HAC-001' });
    expect(initials('Ada Lovelace')).toBe('AL');
    expect(initials('Row 4')).toBe('?');
  });
});

describe('progress, result and history', () => {
  const batch = (over: Partial<ImportBatch> = {}): ImportBatch => ({
    id: 'b',
    filename: 'f.xlsx',
    status: 'COMPLETED',
    totalRows: 10,
    importedRows: 7,
    errorRows: 1,
    skippedRows: 2,
    pendingRows: 0,
    createdAt: '2026-12-01T10:00:00Z',
    completedAt: null,
    errors: [],
    ...over,
  });
  it('computes the percent', () => {
    expect(progressPercent(null)).toBe(0);
    expect(progressPercent(batch({ status: 'PROCESSING', importedRows: 2, errorRows: 0, skippedRows: 0 }))).toBe(20);
    expect(progressPercent(batch())).toBe(100);
  });
  it('summarises the result', () => {
    expect(resultSummary(batch())).toMatchObject({ tone: 'warn', headline: 'Done: 7 issued. 3 rows were left out; download them to fix and import again.', hasProblems: true });
    expect(resultSummary(batch({ importedRows: 10, errorRows: 0, skippedRows: 0 }))).toMatchObject({ tone: 'ok', hasProblems: false });
    expect(resultSummary(batch({ importedRows: 1, errorRows: 0, skippedRows: 0 })).headline).toBe('1 credential was issued.');
    expect(resultSummary(batch({ status: 'FAILED', importedRows: 0 })).tone).toBe('bad');
  });
  it('maps past imports', () => {
    expect(historyStatus({ status: 'PENDING', skipped: 0, failed: 0 }).label).toBe('Waiting');
    expect(historyStatus({ status: 'PROCESSING', skipped: 0, failed: 0 }).label).toBe('Importing');
    expect(historyStatus({ status: 'COMPLETED', skipped: 0, failed: 0 })).toEqual({ label: 'Done', tone: 'ok' });
    expect(historyStatus({ status: 'COMPLETED', skipped: 1, failed: 0 }).tone).toBe('warn');
    expect(historyStatus({ status: 'FAILED', skipped: 0, failed: 0 }).tone).toBe('bad');
    const [h] = historyRows([
      { id: 'i', filename: 'a.csv', createdBy: 'ann@x.org', createdAt: 'c', completedAt: null, status: 'COMPLETED', totalRows: 9, issued: 6, skipped: 2, failed: 1, pending: 0 },
    ]);
    expect(h).toMatchObject({ id: 'i', statusLabel: 'Done, some left out', issued: 6, notImported: 3, total: 9, by: 'ann@x.org' });
  });
});

// A tiny ZIP writer for the tests: one stored and one deflated entry (CRC is not checked by the reader).
function makeZip(files: { name: string; data: Uint8Array; deflate?: boolean }[]): ArrayBuffer {
  const parts: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;
  for (const f of files) {
    const name = Buffer.from(f.name);
    const body = f.deflate ? deflateRawSync(f.data) : Buffer.from(f.data);
    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0);
    lh.writeUInt16LE(f.deflate ? 8 : 0, 8);
    lh.writeUInt32LE(body.length, 18);
    lh.writeUInt32LE(f.data.length, 22);
    lh.writeUInt16LE(name.length, 26);
    parts.push(lh, name, body);
    const ch = Buffer.alloc(46);
    ch.writeUInt32LE(0x02014b50, 0);
    ch.writeUInt16LE(f.deflate ? 8 : 0, 10);
    ch.writeUInt32LE(body.length, 20);
    ch.writeUInt32LE(f.data.length, 24);
    ch.writeUInt16LE(name.length, 28);
    ch.writeUInt32LE(offset, 42);
    central.push(ch, name);
    offset += 30 + name.length + body.length;
  }
  const cd = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(cd.length, 12);
  end.writeUInt32LE(offset, 16);
  const all = Buffer.concat([...parts, cd, end]);
  return all.buffer.slice(all.byteOffset, all.byteOffset + all.byteLength) as ArrayBuffer;
}

describe('zip reader', () => {
  const jpg = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);
  const buf = makeZip([
    { name: 'photos/HAC-001.jpg', data: jpg },
    { name: 'HAC-002.JPG', data: jpg, deflate: true },
    { name: '__MACOSX/._HAC-001.jpg', data: jpg },
    { name: 'notes.txt', data: new Uint8Array([1]) },
    { name: 'photos/', data: new Uint8Array() },
  ]);
  it('lists entries and photo keys', () => {
    const entries = readZipIndex(buf);
    expect(entries.map((e) => e.name)).toEqual(['photos/HAC-001.jpg', 'HAC-002.JPG', '__MACOSX/._HAC-001.jpg', 'notes.txt']);
    const idx = indexPhotos(entries);
    expect([...idx.keys()].sort()).toEqual(['hac-001', 'hac-002']);
    expect(photoKey('a/b/HAC-9.JPEG')).toBe('hac-9');
    expect(findPhoto(entries, idx, 'hac-002.jpg')?.name).toBe('HAC-002.JPG');
  });
  it('extracts stored and deflated photos', async () => {
    const entries = readZipIndex(buf);
    expect(Array.from((await extractEntry(buf, entries[0]!))!)).toEqual(Array.from(jpg));
    expect(Array.from((await extractEntry(buf, entries[1]!))!)).toEqual(Array.from(jpg));
    const zip = await openPhotoZip(new Blob([buf]));
    expect(zip?.photoCount).toBe(2);
    expect(await photoBytes(zip!, 'photos/HAC-001.jpg')).not.toBeNull();
    expect(await photoBytes(zip!, 'missing.jpg')).toBeNull();
  });
  it('caps sizes and survives junk', async () => {
    const entries = readZipIndex(buf);
    expect(await extractEntry(buf, entries[0]!, 4)).toBeNull();
    expect(await extractEntry(buf, entries[1]!, 4)).toBeNull();
    expect(readZipIndex(new ArrayBuffer(10))).toEqual([]);
    expect(readZipIndex(new Uint8Array(100).buffer)).toEqual([]);
    expect(readZipIndex(buf, 1)).toHaveLength(1);
    expect(await extractEntry(buf, { ...entries[0]!, offset: 5 })).toBeNull();
    expect(await extractEntry(buf, { ...entries[0]!, encrypted: true })).toBeNull();
  });
});

describe('no developer wording in the web source', () => {
  function walk(dir: string, out: string[] = []): string[] {
    for (const n of readdirSync(dir)) {
      const p = join(dir, n);
      if (statSync(p).isDirectory()) walk(p, out);
      else if (/\.(tsx?|css)$/.test(n) && !/\.test\./.test(n)) out.push(p);
    }
    return out;
  }
  it('has none of the old phrases', () => {
    const banned = ['CSV with one row per ' + 'credential', 'external' + 'Id.jpg'];
    for (const f of walk(join(__dirname, '..'))) {
      const text = readFileSync(f, 'utf8');
      for (const b of banned) expect(text.includes(b), `${f} contains "${b}"`).toBe(false);
    }
  });
});

describe('T-088 fixes', () => {
  it('shows the external ID of a row with a missing photo', () => {
    expect(rowIdentity(row({ fullName: 'Cy', externalId: 'C-3', status: 'NO_PHOTO' }))).toEqual({ name: 'Cy', id: 'C-3' });
  });
  it('a partial import is an amber notice, not an error', () => {
    const s = resultSummary({
      id: 'b', filename: 'f.xlsx', status: 'COMPLETED', totalRows: 6, importedRows: 3, errorRows: 1, skippedRows: 2,
      pendingRows: 0, createdAt: '2026-12-01T10:00:00Z', completedAt: null, errors: [],
    });
    expect(s.tone).toBe('warn');
    expect(s.headline).toBe('Done: 3 issued. 3 rows were left out; download them to fix and import again.');
    expect(s.headline).not.toMatch(/^Error/);
  });
});
