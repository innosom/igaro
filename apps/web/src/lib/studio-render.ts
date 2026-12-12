// Drawing helpers for the live preview (T-078). The preview is an approximation of the worker's render (the exact render
// is the "Exact preview" button); these helpers only decide how the SVG is laid out. Pure.

export const PT_TO_MM = 25.4 / 72;
export const LINE_HEIGHT = 1.2;

export interface FittedText {
  /** Final font size in points. */
  size: number;
  lines: string[];
  truncated: boolean;
}

/** Average glyph width as a fraction of the font size: a rough figure that works for Latin text in all bundled fonts. */
const AVG_GLYPH = 0.56;

/**
 * Shrink text to fit its box (not below `minSize`), then truncate with an ellipsis, like the renderer (ADR 0052). Widths are
 * estimated, so the live preview can differ from the real render by a character or two.
 */
export function fitText(lines: readonly string[], widthMm: number, heightMm: number, size: number, minSize: number, maxLines: number): FittedText {
  const cap = Math.max(1, maxLines);
  const src = lines.slice(0, cap);
  let s = size;
  const fits = (pt: number): boolean => {
    const em = pt * PT_TO_MM;
    const perLine = Math.max(1, Math.floor(widthMm / (em * AVG_GLYPH)));
    return src.length * em * LINE_HEIGHT <= heightMm + 1e-6 && src.every((l) => [...l].length <= perLine);
  };
  while (s > minSize && !fits(s)) s = Math.max(minSize, Math.round((s - 0.5) * 10) / 10);
  const em = s * PT_TO_MM;
  const perLine = Math.max(1, Math.floor(widthMm / (em * AVG_GLYPH)));
  const rows = Math.max(1, Math.floor(heightMm / (em * LINE_HEIGHT) + 1e-6));
  let truncated = false;
  let out = src.slice(0, rows).map((l) => {
    const chars = [...l];
    if (chars.length <= perLine) return l;
    truncated = true;
    return chars.slice(0, Math.max(1, perLine - 1)).join('').trimEnd() + '…';
  });
  if (src.length > rows) {
    truncated = true;
    out = out.slice(0, rows);
  }
  return { size: s, lines: out, truncated };
}

/** Greedy word wrap by estimated glyph count; a word longer than a line is split. */
function wrapWords(text: string, perLine: number): string[] {
  const out: string[] = [];
  let cur = '';
  for (const word of text.split(/\s+/).filter(Boolean)) {
    let w = word;
    while ([...w].length > perLine) {
      if (cur) {
        out.push(cur);
        cur = '';
      }
      out.push([...w].slice(0, perLine).join(''));
      w = [...w].slice(perLine).join('');
    }
    if (!w) continue;
    if (!cur) cur = w;
    else if ([...cur].length + 1 + [...w].length <= perLine) cur += ` ${w}`;
    else {
      out.push(cur);
      cur = w;
    }
  }
  if (cur) out.push(cur);
  return out;
}

/**
 * Holder name (T-112), same order as the renderer: one line shrunk to the floor, then 2, 3 ... lines (wrapping at spaces),
 * each shrunk from the designed size to the floor; ellipsis only when nothing fits.
 */
export function fitName(text: string, widthMm: number, heightMm: number, size: number, minSize: number, maxLines: number): FittedText {
  const cap = Math.max(1, maxLines);
  const metrics = (pt: number) => {
    const em = pt * PT_TO_MM;
    return { em, perLine: Math.max(1, Math.floor(widthMm / (em * AVG_GLYPH))) };
  };
  for (let n = 1; n <= cap; n++) {
    let s = size;
    for (;;) {
      const { em, perLine } = metrics(s);
      const lines = wrapWords(text, perLine);
      if (lines.length <= n && lines.length * em * LINE_HEIGHT <= heightMm + 1e-6) return { size: s, lines, truncated: false };
      if (s <= minSize) break;
      s = Math.max(minSize, Math.round((s - 0.25) * 100) / 100);
    }
  }
  const { em, perLine } = metrics(minSize);
  const rows = Math.max(1, Math.min(cap, Math.floor(heightMm / (em * LINE_HEIGHT) + 1e-6)));
  const lines = wrapWords(text, perLine).slice(0, rows);
  const last = [...(lines[lines.length - 1] ?? '')];
  lines[lines.length - 1] = last.slice(0, Math.max(1, perLine - 1)).join('').trimEnd() + '…';
  return { size: minSize, lines, truncated: true };
}

/** Baseline y (mm) of line `i` for a text block in a box. */
export function baselineY(top: number, height: number, sizePt: number, count: number, i: number, v: 'top' | 'middle' | 'bottom'): number {
  const em = sizePt * PT_TO_MM;
  const lh = em * LINE_HEIGHT;
  const total = count * lh;
  const start = v === 'top' ? top : v === 'middle' ? top + (height - total) / 2 : top + height - total;
  return start + i * lh + lh / 2 + em * 0.35;
}

/** x (mm) and SVG text-anchor for a horizontal alignment, with a small inner padding like the renderer. */
export function anchorX(left: number, width: number, align: 'left' | 'center' | 'right', pad = 0.4): { x: number; anchor: 'start' | 'middle' | 'end' } {
  if (align === 'center') return { x: left + width / 2, anchor: 'middle' };
  if (align === 'right') return { x: left + width - pad, anchor: 'end' };
  return { x: left + pad, anchor: 'start' };
}

/**
 * A fixed decorative module pattern for the preview QR (NOT a real code: the real one is drawn by the renderer from the
 * verification URL, and the preview never carries a token). 25 x 25 modules with three finder squares.
 */
export const QR_MODULES = 25;
export function previewQrModules(): boolean[][] {
  const grid: boolean[][] = [];
  let seed = 0x2f6e2b1;
  const rnd = (): number => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed / 0x100000000;
  };
  const inFinder = (r: number, c: number): boolean => {
    const f = (r0: number, c0: number): boolean => r >= r0 && r < r0 + 7 && c >= c0 && c < c0 + 7;
    return f(0, 0) || f(0, QR_MODULES - 7) || f(QR_MODULES - 7, 0);
  };
  const finderOn = (r: number, c: number): boolean => {
    const loc = (r0: number, c0: number): boolean | null => {
      const rr = r - r0;
      const cc = c - c0;
      if (rr < 0 || rr > 6 || cc < 0 || cc > 6) return null;
      const ring = Math.max(Math.abs(rr - 3), Math.abs(cc - 3));
      return ring !== 2;
    };
    return loc(0, 0) ?? loc(0, QR_MODULES - 7) ?? loc(QR_MODULES - 7, 0) ?? false;
  };
  for (let r = 0; r < QR_MODULES; r++) {
    const row: boolean[] = [];
    for (let c = 0; c < QR_MODULES; c++) row.push(inFinder(r, c) ? finderOn(r, c) : rnd() < 0.5);
    grid.push(row);
  }
  return grid;
}

/** Grid line spacing that stays at least `minPx` apart on screen, as a multiple of the grid step. */
export function gridSpacing(grid: number, pxPerMm: number, minPx = 6): number {
  if (grid <= 0 || pxPerMm <= 0) return 0;
  return grid * Math.max(1, Math.ceil(minPx / (grid * pxPerMm)));
}
