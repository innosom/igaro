// Test helpers (T-076): encode real PNGs, a QR background, and build small PDFs. Test use only.
import { deflateSync } from 'node:zlib';
import qrcode from 'qrcode-generator';

function crc32(buf: Buffer): number {
  let c = ~0;
  for (const b of buf) {
    c ^= b;
    for (let k = 0; k < 8; k++) c = c & 1 ? (c >>> 1) ^ 0xedb88320 : c >>> 1;
  }
  return ~c >>> 0;
}
export const pngChunk = (type: string, data: Buffer): Buffer => {
  const t = Buffer.from(type, 'latin1');
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([t, data])));
  return Buffer.concat([len, t, data, crc]);
};

/** RGBA PNG from a per-pixel function. */
export function encodePng(w: number, h: number, px: (x: number, y: number) => [number, number, number, number], extra: Buffer[] = []): Buffer {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  const raw = Buffer.alloc((w * 4 + 1) * h);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const [r, g, b, a] = px(x, y);
      const o = y * (w * 4 + 1) + 1 + x * 4;
      raw[o] = r; raw[o + 1] = g; raw[o + 2] = b; raw[o + 3] = a;
    }
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk('IHDR', ihdr),
    ...extra,
    pngChunk('IDAT', deflateSync(raw)),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

export const solid = (w: number, h: number, rgb: [number, number, number], extra: Buffer[] = []): Buffer =>
  encodePng(w, h, () => [rgb[0], rgb[1], rgb[2], 255], extra);

/** A white image of w x h with a real, decodable QR code (modules of `scale` px) in the middle. */
export function qrImage(w: number, h: number, text: string, scale: number): Buffer {
  const qr = qrcode(0, 'M');
  qr.addData(text);
  qr.make();
  const n = qr.getModuleCount();
  const size = (n + 8) * scale; // 4 modules of quiet zone on every side
  const x0 = Math.floor((w - size) / 2);
  const y0 = Math.floor((h - size) / 2);
  return encodePng(w, h, (x, y) => {
    const mx = Math.floor((x - x0) / scale) - 4;
    const my = Math.floor((y - y0) / scale) - 4;
    const dark = mx >= 0 && my >= 0 && mx < n && my < n && qr.isDark(my, mx);
    return dark ? [0, 0, 0, 255] : [255, 255, 255, 255];
  });
}

export interface PdfOptions {
  /** Page size in points. */
  width?: number;
  height?: number;
  pages?: number;
  /** Document-level JavaScript (OpenAction) and a JavaScript link annotation. */
  javascript?: boolean;
  /** Add an /Encrypt entry to the trailer. */
  encrypt?: boolean;
  /** Fill colour of the page rectangle, 0..1 RGB. */
  rgb?: [number, number, number];
}

/** A small valid PDF with a coloured page (and, on request, JavaScript or an /Encrypt entry). */
export function buildPdf(o: PdfOptions = {}): Buffer {
  const w = o.width ?? 612;
  const h = o.height ?? 792;
  const pages = o.pages ?? 1;
  const [r, g, b] = o.rgb ?? [0.1, 0.4, 0.8];
  const objs: string[] = [];
  const add = (body: string): number => objs.push(body);
  const js = o.javascript ? ' /OpenAction << /S /JavaScript /JS (app.alert\\(1\\);) >>' : '';
  // 1 catalog, 2 pages, 3 content, 4 first page; further pages reuse the content
  add(`<< /Type /Catalog /Pages 2 0 R${js} >>`);
  const kids = Array.from({ length: pages }, (_, i) => `${4 + i} 0 R`).join(' ');
  add(`<< /Type /Pages /Kids [${kids}] /Count ${pages} >>`);
  const stream = `${r} ${g} ${b} rg 0 0 ${w} ${h} re f 1 1 1 rg ${w / 4} ${h / 4} ${w / 2} ${h / 2} re f`;
  add(`<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`);
  for (let i = 0; i < pages; i++) {
    const annot = o.javascript && i === 0 ? ' /Annots [<< /Type /Annot /Subtype /Link /Rect [0 0 100 100] /A << /S /JavaScript /JS (app.alert\\(2\\);) >> >>]' : '';
    add(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${w} ${h}] /Contents 3 0 R /Resources << >>${annot} >>`);
  }
  let out = '%PDF-1.4\n';
  const offsets: number[] = [];
  objs.forEach((body, i) => {
    offsets.push(out.length);
    out += `${i + 1} 0 obj\n${body}\nendobj\n`;
  });
  const xref = out.length;
  out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n`;
  for (const off of offsets) out += `${String(off).padStart(10, '0')} 00000 n \n`;
  out += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R${o.encrypt ? ' /Encrypt << /Filter /Standard /V 1 /R 2 /O (x) /U (y) /P -4 >>' : ''} >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(out, 'latin1');
}
