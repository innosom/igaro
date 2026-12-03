// Minimal, defensive .xlsx reader for credential imports (T-086, ADR 0060). It reads CELL VALUES of the FIRST sheet only.
// Nothing is ever evaluated: a cell that carries a formula (<f>) is reported so the row can be refused, and its cached value
// is never trusted as input. No library, no network, nothing written to disk.
//
// Hardening: the package is opened with the defensive ZIP reader (declared sizes capped before any inflation, entry count
// capped, real inflated size must equal the declared one); workbooks with macros, macro sheets, ActiveX or embedded
// objects are refused; XML with a DOCTYPE/ENTITY declaration is refused (no entity expansion, no external references);
// row, column and cell-length limits are the same as for CSV. Errors carry a fixed code and never any cell content.
import { readZip, ZipError, type ZipEntry } from './import-zip.js';

export type XlsxErrorCode =
  | 'XLSX_INVALID'
  | 'XLSX_UNSUPPORTED'
  | 'XLSX_MACROS'
  | 'XLSX_TOO_LARGE'
  | 'XLSX_TOO_MANY_ROWS'
  | 'XLSX_TOO_MANY_COLUMNS'
  | 'XLSX_CELL_TOO_LONG';

export class XlsxError extends Error {
  constructor(
    readonly code: XlsxErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'XlsxError';
  }
}

export interface XlsxLimits {
  /** Maximum number of records including the header. */
  maxRecords: number;
  maxColumns: number;
  maxCellChars: number;
  maxEntries: number;
  /** Cap on the TOTAL declared uncompressed size of the package (zip-bomb guard). */
  maxUncompressedBytes: number;
}

export interface XlsxSheet {
  /** Records of string cells; the first is the header. Fully blank rows are dropped. Short rows are padded to the widest row. */
  records: string[][];
  /** `${recordIndex}:${columnIndex}` of every cell that holds a formula. Their values in `records` are empty. */
  formulas: Set<string>;
}

const bad = (m = 'The Excel file is not a valid .xlsx workbook') => new XlsxError('XLSX_INVALID', m);

// ---------------------------------------------------------------------------------------------- tiny XML tokenizer

interface Tag {
  kind: 'open' | 'close' | 'self';
  name: string; // local name (namespace prefix dropped)
  attrs: Record<string, string>; // keys keep their prefix, e.g. r:id
}
type Token = Tag | { kind: 'text'; text: string };

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
function unescapeXml(s: string): string {
  if (!s.includes('&')) return s;
  return s.replace(/&(#x[0-9a-fA-F]{1,6}|#\d{1,7}|[a-z]{2,4});/g, (m, e: string) => {
    if (e.startsWith('#x')) return safeCode(parseInt(e.slice(2), 16), m);
    if (e.startsWith('#')) return safeCode(parseInt(e.slice(1), 10), m);
    return ENTITIES[e] ?? m;
  });
}
function safeCode(n: number, fallback: string): string {
  if (!Number.isInteger(n) || n < 0 || n > 0x10ffff || (n >= 0xd800 && n <= 0xdfff)) return fallback;
  return String.fromCodePoint(n);
}

/** Longest tag (from '<' to '>') accepted. Real spreadsheet tags are a few hundred characters. */
const MAX_TAG_CHARS = 64 * 1024;
const isNameStart = (c: number): boolean => (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95;
const isNameChar = (c: number): boolean => isNameStart(c) || (c >= 48 && c <= 57) || c === 58 || c === 46 || c === 45;
const isWs = (c: number): boolean => c === 32 || c === 9 || c === 10 || c === 13;

/** Linear attribute scanner: every character is looked at a bounded number of times (no regex backtracking). */
function scanAttrs(s: string, from: number, out: Record<string, string>): void {
  const n = s.length;
  let i = from;
  while (i < n) {
    while (i < n && !isNameStart(s.charCodeAt(i))) i++;
    if (i >= n) return;
    const ns = i;
    while (i < n && isNameChar(s.charCodeAt(i))) i++;
    const key = s.slice(ns, i);
    while (i < n && isWs(s.charCodeAt(i))) i++;
    if (s.charCodeAt(i) !== 61) continue; // not name="..." : move on from here
    i++;
    while (i < n && isWs(s.charCodeAt(i))) i++;
    const q = s.charCodeAt(i);
    if (q !== 34 && q !== 39) continue;
    const end = s.indexOf(q === 34 ? '"' : "'", i + 1);
    if (end < 0) return;
    out[key] = unescapeXml(s.slice(i + 1, end));
    i = end + 1;
  }
}

function* tokenize(xml: string): Generator<Token> {
  if (/<!DOCTYPE|<!ENTITY/i.test(xml.slice(0, 4096)) || xml.includes('<!ENTITY')) throw bad();
  let i = 0;
  const n = xml.length;
  while (i < n) {
    const lt = xml.indexOf('<', i);
    if (lt < 0) {
      if (xml.slice(i).trim() !== '') yield { kind: 'text', text: unescapeXml(xml.slice(i)) };
      return;
    }
    if (lt > i) yield { kind: 'text', text: unescapeXml(xml.slice(i, lt)) };
    if (xml.startsWith('<!--', lt)) {
      const e = xml.indexOf('-->', lt + 4);
      if (e < 0) throw bad();
      i = e + 3;
    } else if (xml.startsWith('<![CDATA[', lt)) {
      const e = xml.indexOf(']]>', lt + 9);
      if (e < 0) throw bad();
      yield { kind: 'text', text: xml.slice(lt + 9, e) };
      i = e + 3;
    } else if (xml.startsWith('<?', lt)) {
      const e = xml.indexOf('?>', lt + 2);
      if (e < 0) throw bad();
      i = e + 2;
    } else if (xml.startsWith('<!', lt)) {
      throw bad();
    } else {
      const e = xml.indexOf('>', lt + 1);
      if (e < 0) throw bad();
      if (e - lt > MAX_TAG_CHARS) throw bad();
      let body = xml.slice(lt + 1, e);
      const closing = body.startsWith('/');
      const self = body.endsWith('/');
      if (closing) body = body.slice(1);
      if (self) body = body.slice(0, -1);
      const m = /^([A-Za-z_][\w:.-]*)/.exec(body);
      if (!m) throw bad();
      const full = m[1]!;
      const name = full.includes(':') ? full.slice(full.indexOf(':') + 1) : full;
      const attrs: Record<string, string> = {};
      if (!closing) scanAttrs(body, full.length, attrs);
      yield { kind: closing ? 'close' : self ? 'self' : 'open', name, attrs };
      i = e + 1;
    }
  }
}

// ---------------------------------------------------------------------------------------------------- package parts

const text = (e: ZipEntry | undefined): string | undefined => {
  if (!e) return undefined;
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(e.read());
  } catch {
    throw bad();
  }
};

/** Shared strings: concatenated <t> of each <si>, skipping phonetic runs (<rPh>). */
function readSharedStrings(xml: string | undefined, maxChars: number, maxCount: number): string[] {
  if (!xml) return [];
  const out: string[] = [];
  let cur: string | null = null;
  let inT = false;
  let ph = 0;
  for (const t of tokenize(xml)) {
    if (t.kind === 'text') {
      if (cur !== null && inT && ph === 0) {
        cur += t.text;
        if (cur.length > maxChars) throw new XlsxError('XLSX_CELL_TOO_LONG', 'A cell is too long');
      }
      continue;
    }
    if (t.name === 'si') {
      if (t.kind === 'open') cur = '';
      else if (t.kind === 'self') {
        out.push('');
        if (out.length > maxCount) throw new XlsxError('XLSX_TOO_LARGE', 'The workbook is too large');
      }
      else if (t.kind === 'close' && cur !== null) {
        out.push(cur);
        cur = null;
        if (out.length > maxCount) throw new XlsxError('XLSX_TOO_LARGE', 'The workbook is too large');
      }
    } else if (t.name === 'rPh') ph += t.kind === 'open' ? 1 : t.kind === 'close' ? -1 : 0;
    else if (t.name === 't') inT = t.kind === 'open';
  }
  return out;
}

const MAX_FORMAT_CHARS = 255;

/** Linear scan: true when the format has d/m/y/h/s outside "quoted", [bracketed] and backslash-escaped parts. */
function formatHasDate(code: string): boolean {
  const n = code.length;
  let i = 0;
  while (i < n) {
    const c = code[i]!;
    if (c === '"') {
      const e = code.indexOf('"', i + 1);
      if (e < 0) return false;
      i = e + 1;
    } else if (c === '[') {
      const e = code.indexOf(']', i + 1);
      if (e < 0) return false;
      i = e + 1;
    } else if (c === '\\') i += 2;
    else if ('dmyhsDMYHS'.includes(c)) return true;
    else i++;
  }
  return false;
}

/** Which cell style indexes are dates (built-in date formats, or a custom format containing d/m/y/h/s outside quotes). */
function readDateStyles(xml: string | undefined): Set<number> {
  const dates = new Set<number>();
  if (!xml) return dates;
  const custom = new Map<number, string>();
  const customIsDate = new Map<number, boolean>();
  let inXfs = false;
  let xfIndex = 0;
  for (const t of tokenize(xml)) {
    if (t.kind === 'text') continue;
    if (t.name === 'numFmt' && t.attrs.numFmtId && t.attrs.formatCode !== undefined) {
      if (t.attrs.formatCode.length > MAX_FORMAT_CHARS) throw bad();
      custom.set(Number(t.attrs.numFmtId), t.attrs.formatCode);
    } else if (t.name === 'cellXfs') inXfs = t.kind === 'open';
    else if (t.name === 'xf' && inXfs && t.kind !== 'close') {
      const id = Number(t.attrs.numFmtId ?? '0');
      const builtin = (id >= 14 && id <= 22) || (id >= 45 && id <= 47) || (id >= 27 && id <= 36) || (id >= 50 && id <= 58);
      let isCustom = customIsDate.get(id);
      if (isCustom === undefined) {
        const code = custom.get(id);
        isCustom = code !== undefined && formatHasDate(code);
        customIsDate.set(id, isCustom);
      }
      if (builtin || isCustom) dates.add(xfIndex);
      xfIndex += 1;
    }
  }
  return dates;
}

function firstSheetPath(wb: string, rels: string): { path: string; date1904: boolean } {
  let rid: string | undefined;
  let date1904 = false;
  for (const t of tokenize(wb)) {
    if (t.kind === 'text') continue;
    if (t.name === 'workbookPr' && /^(1|true)$/i.test(t.attrs.date1904 ?? '')) date1904 = true;
    if (t.name === 'sheet' && rid === undefined && t.kind !== 'close') rid = t.attrs['r:id'];
  }
  if (!rid) throw bad();
  let target: string | undefined;
  for (const t of tokenize(rels)) {
    if (t.kind !== 'text' && t.name === 'Relationship' && t.attrs.Id === rid) target = t.attrs.Target;
  }
  if (!target || /^[a-z][a-z0-9+.-]*:/i.test(target)) throw bad(); // external targets are never followed
  const path = target.startsWith('/') ? target.slice(1) : `xl/${target}`;
  const parts: string[] = [];
  for (const seg of path.split('/')) {
    if (seg === '..') parts.pop();
    else if (seg !== '.' && seg !== '') parts.push(seg);
  }
  return { path: parts.join('/'), date1904 };
}

/** Excel serial -> ISO date (YYYY-MM-DD). Serial 60 (the phantom 1900-02-29) and impossible values are returned as plain text. */
function serialToIso(serial: string, date1904: boolean): string | null {
  const v = Number(serial);
  if (!Number.isFinite(v) || v < 1 || v > 2958465) return null;
  const days = Math.floor(v);
  if (!date1904 && days === 60) return null;
  const epoch = date1904 ? Date.UTC(1904, 0, 1) : Date.UTC(1899, 11, 30);
  const adjust = !date1904 && days < 60 ? 1 : 0;
  const d = new Date(epoch + (days + adjust) * 86400000);
  return d.toISOString().slice(0, 10);
}

const colIndex = (ref: string): number => {
  const m = /^([A-Z]{1,3})\d+$/.exec(ref);
  if (!m) throw bad();
  let n = 0;
  for (const ch of m[1]!) n = n * 26 + (ch.charCodeAt(0) - 64);
  return n - 1;
};

/** Read the first sheet of an .xlsx. Throws XlsxError only. */
export function readXlsx(buf: Buffer, limits: XlsxLimits): XlsxSheet {
  let entries: ZipEntry[];
  try {
    entries = readZip(buf, {
      maxEntries: limits.maxEntries,
      maxEntryBytes: limits.maxUncompressedBytes,
      maxTotalBytes: limits.maxUncompressedBytes,
      nested: true,
    });
  } catch (e) {
    if (e instanceof ZipError) {
      if (e.code === 'ZIP_TOO_LARGE' || e.code === 'ZIP_ENTRY_TOO_LARGE' || e.code === 'ZIP_TOO_MANY_ENTRIES') {
        throw new XlsxError('XLSX_TOO_LARGE', 'The workbook is too large when unpacked');
      }
      if (e.code === 'ZIP_UNSUPPORTED') throw new XlsxError('XLSX_UNSUPPORTED', 'This workbook uses an unsupported format; save it again as .xlsx');
      throw bad();
    }
    throw e;
  }
  const byName = new Map<string, ZipEntry>();
  for (const e of entries) byName.set(e.name.toLowerCase(), e);
  const get = (n: string) => byName.get(n.toLowerCase());

  // Macros and active content: refuse by part name and by declared content type.
  for (const name of byName.keys()) {
    if (/(^|\/)vbaproject|^xl\/(macrosheets|dialogsheets|activex|embeddings)\//.test(name)) {
      throw new XlsxError('XLSX_MACROS', 'Workbooks with macros are not accepted; save a copy as .xlsx without macros');
    }
  }
  const ct = text(get('[Content_Types].xml'));
  if (ct === undefined) throw bad();
  if (/macroEnabled|vbaProject|ms-office\.vbaProject/i.test(ct)) {
    throw new XlsxError('XLSX_MACROS', 'Workbooks with macros are not accepted; save a copy as .xlsx without macros');
  }
  if (!/spreadsheetml\.sheet\.main\+xml/.test(ct)) throw bad();

  const wb = text(get('xl/workbook.xml'));
  const rels = text(get('xl/_rels/workbook.xml.rels'));
  if (wb === undefined || rels === undefined) throw bad();
  const { path, date1904 } = firstSheetPath(wb, rels);
  const sheetEntry = get(path);
  if (!sheetEntry) throw bad();

  const shared = readSharedStrings(text(get('xl/sharedStrings.xml')), limits.maxCellChars, 200_000);
  const dateStyles = readDateStyles(text(get('xl/styles.xml')));
  const sheetXml = text(sheetEntry)!;

  const rows: { cells: Map<number, string>; formulas: Set<number> }[] = [];
  let curRow: { cells: Map<number, string>; formulas: Set<number> } | null = null;
  let cell: { col: number; type: string; style: number; hasFormula: boolean; v: string; inline: string; isDate: boolean } | null = null;
  let tag: 'v' | 't' | null = null;
  let ph = 0;
  let nextCol = 0;
  let width = 0;
  const finishCell = () => {
    if (!cell || !curRow) return;
    let value: string;
    if (cell.hasFormula) {
      curRow.formulas.add(cell.col);
      value = '';
    } else if (cell.type === 's') {
      const idx = Number(cell.v);
      if (!Number.isInteger(idx) || idx < 0 || idx >= shared.length) throw bad();
      value = shared[idx]!;
    } else if (cell.type === 'inlineStr') value = cell.inline;
    else if (cell.type === 'b') value = cell.v.trim() === '1' ? 'TRUE' : 'FALSE';
    else if (cell.type === 'd') value = cell.v.trim().slice(0, 10);
    else if (cell.type === 'n' || cell.type === '') {
      const iso = cell.isDate ? serialToIso(cell.v.trim(), date1904) : null;
      value = iso ?? cell.v.trim();
    } else value = cell.v; // str, e (error text): plain text
    if (value.length > limits.maxCellChars) throw new XlsxError('XLSX_CELL_TOO_LONG', 'A cell is too long');
    if (cell.col >= limits.maxColumns && (value.trim() !== '' || cell.hasFormula)) {
      throw new XlsxError('XLSX_TOO_MANY_COLUMNS', 'Too many columns');
    }
    if (value !== '' || cell.hasFormula) {
      curRow.cells.set(cell.col, value);
      width = Math.max(width, cell.col + 1);
    }
    cell = null;
  };

  for (const t of tokenize(sheetXml)) {
    if (t.kind === 'text') {
      if (cell && ph === 0) {
        if (tag === 'v') cell.v += t.text;
        else if (tag === 't') cell.inline += t.text;
        if (cell.v.length > limits.maxCellChars * 2 || cell.inline.length > limits.maxCellChars * 2) {
          throw new XlsxError('XLSX_CELL_TOO_LONG', 'A cell is too long');
        }
      }
      continue;
    }
    switch (t.name) {
      case 'row':
        if (t.kind === 'close') {
          if (curRow) rows.push(curRow);
          curRow = null;
          if (rows.length > limits.maxRecords + 200) throw new XlsxError('XLSX_TOO_MANY_ROWS', 'Too many rows');
        } else {
          curRow = { cells: new Map(), formulas: new Set() };
          nextCol = 0;
          if (t.kind === 'self') {
            rows.push(curRow);
            curRow = null;
            if (rows.length > limits.maxRecords + 200) throw new XlsxError('XLSX_TOO_MANY_ROWS', 'Too many rows');
          }
        }
        break;
      case 'c':
        if (t.kind === 'close') finishCell();
        else if (curRow) {
          const ref = t.attrs.r;
          const col = ref ? colIndex(ref) : nextCol;
          nextCol = col + 1;
          const style = Number(t.attrs.s ?? '0');
          cell = { col, type: t.attrs.t ?? '', style, hasFormula: false, v: '', inline: '', isDate: dateStyles.has(style) };
          if (t.kind === 'self') finishCell();
        }
        break;
      case 'f':
        if (cell && t.kind !== 'close') cell.hasFormula = true;
        break;
      case 'v':
        tag = t.kind === 'open' ? 'v' : null;
        break;
      case 't':
        tag = t.kind === 'open' ? 't' : null;
        break;
      case 'rPh':
        ph += t.kind === 'open' ? 1 : t.kind === 'close' ? -1 : 0;
        break;
      default:
        break;
    }
  }

  const records: string[][] = [];
  const formulas = new Set<string>();
  for (const r of rows) {
    if (r.cells.size === 0) continue; // blank row
    const rec = Array.from({ length: width }, (_, c) => r.cells.get(c) ?? '');
    if (rec.every((v) => v.trim() === '') && r.formulas.size === 0) continue;
    for (const c of r.formulas) formulas.add(`${records.length}:${c}`);
    records.push(rec);
    if (records.length > limits.maxRecords) throw new XlsxError('XLSX_TOO_MANY_ROWS', 'Too many rows');
  }
  if (records.length > 0) {
    // Drop trailing empty columns (Excel often keeps formatted-but-empty cells) so rows match the header width.
    let last = records[0]!.length;
    while (last > 0 && records.every((r) => (r[last - 1] ?? '').trim() === '') && ![...formulas].some((k) => Number(k.split(':')[1]) === last - 1)) last--;
    if (last < records[0]!.length) for (const r of records) r.length = last;
  }
  return { records, formulas };
}
