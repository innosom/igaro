// Downloadable import templates (T-086, ADR 0060): one header row built from the credential type's attributes plus the
// standard columns, and one example row clearly marked as an example. Tenant data never goes in: the file is built from
// the type definition only. Cell values written to the CSV are formula-safe; the .xlsx uses inline strings only (no
// formulas, no macros, no external parts).
import { crc32, deflateRawSync } from 'node:zlib';
import { EXAMPLE_PREFIX } from './credential-import.js';
import { csvCell } from './holders.js';
import type { AttributeDef } from './credential-types.js';

export interface TemplateColumn {
  heading: string;
  /** What the column means: a standard column or the attribute key. */
  key: string;
  required: boolean;
  example: string;
  note: string;
}

const exampleFor = (d: AttributeDef): string => (d.type === 'date' ? '2026-01-31' : d.type === 'number' ? '1' : `Example ${d.label}`.slice(0, 60));
const noteFor = (d: AttributeDef): string => (d.type === 'date' ? 'Date like 2026-01-31' : d.type === 'number' ? 'A number' : 'Text');

/** Required columns first, then the optional ones (Email, Group, Expiry date and the optional attributes). */
export function templateColumns(defs: readonly AttributeDef[]): TemplateColumn[] {
  const req = defs.filter((d) => d.required);
  const opt = defs.filter((d) => !d.required);
  const attr = (d: AttributeDef): TemplateColumn => ({
    heading: d.label,
    key: d.key,
    required: d.required,
    example: exampleFor(d),
    note: noteFor(d),
  });
  return [
    { heading: 'Full name', key: 'fullName', required: true, example: `${EXAMPLE_PREFIX}Amina Ali (delete this row)`, note: 'Text, up to 200 characters' },
    { heading: 'External ID', key: 'externalId', required: true, example: 'EX-001', note: 'Your own ID for the person; the photo file is named after it (EX-001.jpg)' },
    ...req.map(attr),
    { heading: 'Email', key: 'email', required: false, example: 'amina.ali@example.org', note: 'Optional; used to send the credential link' },
    { heading: 'Group', key: 'group', required: false, example: '', note: 'Optional; must be an existing group (or tick "create missing groups")' },
    { heading: 'Expiry date', key: 'expiresAt', required: false, example: '', note: 'Optional; a future date like 2027-01-31' },
    ...opt.map(attr),
  ];
}

export function templateCsv(defs: readonly AttributeDef[]): string {
  const cols = templateColumns(defs);
  const lines = [cols.map((c) => csvCell(c.heading)).join(','), cols.map((c) => csvCell(c.example)).join(',')];
  return `${String.fromCharCode(0xfeff)}${lines.join('\r\n')}\r\n`;
}

// ------------------------------------------------------------------------------------------------ tiny xlsx writer

const xmlEscape = (s: string): string =>
  // eslint-disable-next-line no-control-regex
  s.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

const colName = (i: number): string => {
  let n = i + 1;
  let s = '';
  while (n > 0) {
    s = String.fromCharCode(65 + ((n - 1) % 26)) + s;
    n = Math.floor((n - 1) / 26);
  }
  return s;
};

function sheetXml(rows: string[][], widths: number[]): string {
  const body = rows
    .map(
      (r, ri) =>
        `<row r="${ri + 1}">` +
        r.map((v, ci) => (v === '' ? '' : `<c r="${colName(ci)}${ri + 1}" t="inlineStr"${ri === 0 ? ' s="1"' : ''}><is><t xml:space="preserve">${xmlEscape(v)}</t></is></c>`)).join('') +
        `</row>`,
    )
    .join('');
  const cols = widths.map((w, i) => `<col min="${i + 1}" max="${i + 1}" width="${w}" customWidth="1"/>`).join('');
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><cols>${cols}</cols><sheetData>${body}</sheetData></worksheet>`;
}

function zipStore(files: { name: string; data: Buffer }[]): Buffer {
  const locals: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;
  for (const f of files) {
    const name = Buffer.from(f.name, 'utf8');
    const body = deflateRawSync(f.data);
    const crc = crc32(f.data);
    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0);
    lh.writeUInt16LE(20, 4);
    lh.writeUInt16LE(0x800, 6);
    lh.writeUInt16LE(8, 8);
    lh.writeUInt32LE(crc, 14);
    lh.writeUInt32LE(body.length, 18);
    lh.writeUInt32LE(f.data.length, 22);
    lh.writeUInt16LE(name.length, 26);
    const local = Buffer.concat([lh, name, body]);
    const ch = Buffer.alloc(46);
    ch.writeUInt32LE(0x02014b50, 0);
    ch.writeUInt16LE(20, 4);
    ch.writeUInt16LE(20, 6);
    ch.writeUInt16LE(0x800, 8);
    ch.writeUInt16LE(8, 10);
    ch.writeUInt32LE(crc, 16);
    ch.writeUInt32LE(body.length, 20);
    ch.writeUInt32LE(f.data.length, 24);
    ch.writeUInt16LE(name.length, 28);
    ch.writeUInt32LE(offset, 42);
    central.push(Buffer.concat([ch, name]));
    locals.push(local);
    offset += local.length;
  }
  const cd = Buffer.concat(central);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(files.length, 8);
  eocd.writeUInt16LE(files.length, 10);
  eocd.writeUInt32LE(cd.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cd, eocd]);
}

export function templateXlsx(defs: readonly AttributeDef[]): Buffer {
  const cols = templateColumns(defs);
  const main = sheetXml([cols.map((c) => c.heading), cols.map((c) => c.example)], cols.map((c) => Math.max(14, Math.min(40, c.heading.length + 6))));
  const guide = sheetXml(
    [['Column', 'Key', 'Required', 'What to enter'], ...cols.map((c) => [c.heading, c.key, c.required ? 'Yes' : 'No', c.note])],
    [24, 20, 10, 70],
  );
  const X = (s: string) => Buffer.from(s, 'utf8');
  const NS = 'http://schemas.openxmlformats.org/';
  return zipStore([
    {
      name: '[Content_Types].xml',
      data: X(
        `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="${NS}package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/><Override PartName="/xl/worksheets/sheet2.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/><Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/></Types>`,
      ),
    },
    {
      name: '_rels/.rels',
      data: X(
        `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="${NS}package/2006/relationships"><Relationship Id="rId1" Type="${NS}officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>`,
      ),
    },
    {
      name: 'xl/workbook.xml',
      data: X(
        `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><workbook xmlns="${NS}spreadsheetml/2006/main" xmlns:r="${NS}officeDocument/2006/relationships"><sheets><sheet name="Import" sheetId="1" r:id="rId1"/><sheet name="Columns" sheetId="2" r:id="rId2"/></sheets></workbook>`,
      ),
    },
    {
      name: 'xl/_rels/workbook.xml.rels',
      data: X(
        `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="${NS}package/2006/relationships"><Relationship Id="rId1" Type="${NS}officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Type="${NS}officeDocument/2006/relationships/worksheet" Target="worksheets/sheet2.xml"/><Relationship Id="rId3" Type="${NS}officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>`,
      ),
    },
    {
      name: 'xl/styles.xml',
      data: X(
        `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><styleSheet xmlns="${NS}spreadsheetml/2006/main"><fonts count="2"><font><sz val="11"/><name val="Calibri"/></font><font><b/><sz val="11"/><name val="Calibri"/></font></fonts><fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills><borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders><cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs><cellXfs count="2"><xf numFmtId="49" fontId="0" fillId="0" borderId="0" xfId="0"/><xf numFmtId="49" fontId="1" fillId="0" borderId="0" xfId="0"/></cellXfs></styleSheet>`,
      ),
    },
    { name: 'xl/worksheets/sheet1.xml', data: X(main) },
    { name: 'xl/worksheets/sheet2.xml', data: X(guide) },
  ]);
}
