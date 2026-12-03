// Minimal .xlsx writer for tests only: shared strings like Excel writes them, optional formulas, date cells, and knobs to
// build hostile workbooks (macros, extra parts, a macro content type).
import { makeZip, type TestZipEntry } from './test-zip.js';

export type XCell = string | number | { f: string; v?: string } | { date: number } | null;

const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const col = (i: number) => String.fromCharCode(65 + i);

export interface XlsxOptions {
  /** Add xl/vbaProject.bin (a macro-enabled workbook saved under an .xlsx name). */
  vba?: boolean;
  /** Use the macro-enabled main content type. */
  macroContentType?: boolean;
  extraEntries?: TestZipEntry[];
  /** Raw sheet XML replaces the generated one. */
  sheetXml?: string;
  /** Declare a smaller uncompressed size for the shared strings part than it really inflates to (zip bomb trick). */
  lieSharedStrings?: number;
  /** Declare a DOCTYPE with an entity in the sheet. */
  doctype?: boolean;
  /** Raw xl/styles.xml replaces the generated one. */
  stylesXml?: string;
}

export function makeXlsx(rows: XCell[][], o: XlsxOptions = {}): Buffer {
  const strings: string[] = [];
  const sIndex = (s: string) => {
    let i = strings.indexOf(s);
    if (i < 0) i = strings.push(s) - 1;
    return i;
  };
  const body = rows
    .map(
      (r, ri) =>
        `<row r="${ri + 1}">` +
        r
          .map((c, ci) => {
            const ref = `${col(ci)}${ri + 1}`;
            if (c === null) return '';
            if (typeof c === 'string') return `<c r="${ref}" t="s"><v>${sIndex(c)}</v></c>`;
            if (typeof c === 'number') return `<c r="${ref}"><v>${c}</v></c>`;
            if ('f' in c) return `<c r="${ref}"${c.v !== undefined ? ' t="str"' : ''}><f>${esc(c.f)}</f>${c.v !== undefined ? `<v>${esc(c.v)}</v>` : ''}</c>`;
            return `<c r="${ref}" s="1"><v>${c.date}</v></c>`;
          })
          .join('') +
        `</row>`,
    )
    .join('');
  const NS = 'http://schemas.openxmlformats.org/';
  const main = o.macroContentType ? 'application/vnd.ms-excel.sheet.macroEnabled.main+xml' : 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml';
  const sheet =
    o.sheetXml ??
    `<?xml version="1.0" encoding="UTF-8"?>${o.doctype ? '<!DOCTYPE x [<!ENTITY a "aaaa">]>' : ''}<worksheet xmlns="${NS}spreadsheetml/2006/main"><sheetData>${body}</sheetData></worksheet>`;
  const entries: TestZipEntry[] = [
    { name: '[Content_Types].xml', data: Buffer.from(`<?xml version="1.0"?><Types xmlns="${NS}package/2006/content-types"><Override PartName="/xl/workbook.xml" ContentType="${main}"/></Types>`) },
    { name: '_rels/.rels', data: Buffer.from(`<?xml version="1.0"?><Relationships xmlns="${NS}package/2006/relationships"/>`) },
    {
      name: 'xl/workbook.xml',
      data: Buffer.from(`<?xml version="1.0"?><workbook xmlns="${NS}spreadsheetml/2006/main" xmlns:r="${NS}officeDocument/2006/relationships"><sheets><sheet name="First" sheetId="1" r:id="rId1"/><sheet name="Second" sheetId="2" r:id="rId2"/></sheets></workbook>`),
    },
    {
      name: 'xl/_rels/workbook.xml.rels',
      data: Buffer.from(`<?xml version="1.0"?><Relationships xmlns="${NS}package/2006/relationships"><Relationship Id="rId1" Type="x" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Type="x" Target="worksheets/sheet2.xml"/></Relationships>`),
    },
    {
      name: 'xl/styles.xml',
      data: Buffer.from(o.stylesXml ?? `<?xml version="1.0"?><styleSheet xmlns="${NS}spreadsheetml/2006/main"><cellXfs count="2"><xf numFmtId="0"/><xf numFmtId="14"/></cellXfs></styleSheet>`),
    },
    {
      name: 'xl/sharedStrings.xml',
      data: Buffer.from(`<?xml version="1.0"?><sst xmlns="${NS}spreadsheetml/2006/main">${strings.map((s) => `<si><t>${esc(s)}</t></si>`).join('')}</sst>`),
      ...(o.lieSharedStrings !== undefined ? { declaredSize: o.lieSharedStrings } : {}),
    },
    { name: 'xl/worksheets/sheet1.xml', data: Buffer.from(sheet) },
    // A second sheet that must never be read.
    { name: 'xl/worksheets/sheet2.xml', data: Buffer.from(`<?xml version="1.0"?><worksheet xmlns="${NS}spreadsheetml/2006/main"><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>SECOND SHEET</t></is></c></row></sheetData></worksheet>`) },
  ];
  if (o.vba) entries.push({ name: 'xl/vbaProject.bin', data: Buffer.from('not really a macro') });
  entries.push(...(o.extraEntries ?? []));
  return makeZip(entries);
}

/** Excel's serial number for a date (1900 system, valid from 1900-03-01). */
export const excelSerial = (isoDate: string): number => Math.round((Date.parse(`${isoDate}T00:00:00Z`) - Date.UTC(1899, 11, 30)) / 86400000);
