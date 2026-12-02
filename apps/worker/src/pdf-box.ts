// Exact print page size (T-067). Chrome rounds the paper size it is given up to whole device pixels (a CR80 card
// comes out about 0.36 mm too tall), which a print shop would see as a wrong trim size. The layout fills exactly
// the requested size, so the surplus is empty: shrink every page's /MediaBox to the requested size, keeping the top
// left corner (PDF's origin is bottom-left, so the bottom and right edges are cut). T-077: a card with a back side
// has two pages, so every MediaBox is fitted, not only the first.
//
// The edit is made in place and padded with spaces to the same byte length, so every xref offset stays valid.
// A box that is not where or how we expect it is left unchanged.
const PT_PER_MM = 72 / 25.4;
const MEDIA_BOX = /\/MediaBox(\s*)\[\s*([-\d.]+)\s+([-\d.]+)\s+([-\d.]+)\s+([-\d.]+)\s*\]/g;

export function fitPdfMediaBox(pdf: Buffer, widthMm: number, heightMm: number): Buffer {
  const text = pdf.toString('latin1'); // 1 char = 1 byte, so offsets map back to the buffer
  const w = widthMm * PT_PER_MM;
  const h = heightMm * PT_PER_MM;
  const num = (n: number): string => String(Math.round(n * 100) / 100);
  let out: Buffer | undefined;
  for (const m of text.matchAll(MEDIA_BOX)) {
    const [x0, y0, x1, y1] = [m[2], m[3], m[4], m[5]].map(Number) as [number, number, number, number];
    // only ever shrink, and only by a small amount (rounding), never grow a page
    if (!(x1 - x0 >= w) || !(y1 - y0 >= h) || x1 - x0 - w > 5 || y1 - y0 - h > 5) continue;
    const inner = `${num(x0)} ${num(y1 - h)} ${num(x0 + w)} ${num(y1)}`;
    const original = m[0].slice(m[0].indexOf('['));
    if (inner.length > original.length - 2) continue;
    out ??= Buffer.from(pdf);
    out.write(`/MediaBox${m[1]}[${inner.padEnd(original.length - 2, ' ')}]`, m.index, 'latin1');
  }
  return out ?? pdf;
}
