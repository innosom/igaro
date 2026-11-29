// Test helper (T-067): read page boxes out of a PDF without a PDF library. Chrome writes the page tree as plain
// objects, so scanning for /MediaBox is enough to assert the physical page size.
const PT_PER_MM = 72 / 25.4;

export interface PdfPage {
  /** MediaBox size in mm. */
  widthMm: number;
  heightMm: number;
}

export function pdfPages(pdf: Buffer): PdfPage[] {
  const text = pdf.toString('latin1');
  const out: PdfPage[] = [];
  for (const m of text.matchAll(/\/MediaBox\s*\[\s*([-\d.]+)\s+([-\d.]+)\s+([-\d.]+)\s+([-\d.]+)\s*\]/g)) {
    const [x0, y0, x1, y1] = [m[1], m[2], m[3], m[4]].map(Number) as [number, number, number, number];
    out.push({ widthMm: (x1 - x0) / PT_PER_MM, heightMm: (y1 - y0) / PT_PER_MM });
  }
  return out;
}
