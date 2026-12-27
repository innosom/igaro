// HTML of a card or certificate from a resolved design (T-077, ADR 0052 (b)). Pure: no I/O.
//
// Everything is positioned in CSS millimetres from the top-left corner of the trim box, so the screen layout (PNG) and
// the print layout (PDF, scale 1) are the same document. Text shrinks to fit through FIT_SCRIPT, which the renderer runs
// through the DevTools protocol (the document itself carries no script and a `script-src 'none'` CSP); the fitted sizes
// are then fixed in the DOM, so the PDF prints exactly what the PNG shows.
//
// Escaping: every string is passed through esc(); numbers are re-formatted from finite values; colours and font ids come
// from closed sets (#rrggbb, FONT_IDS). The QR is always the last element of the front page and is made only from the
// verify URL (assertVerifyUrl) - a template has no way to change it.
import { CANVAS_SIZES_MM, MIN_TEXT_RATIO, contrastRatio, type Canvas, type Layout, type Placed, type PlacedText, type Template } from '@igaro/card-design';
import { cssFontStack } from './card-fonts.js';
import {
  ASSET_BLEED_MM,
  CARD_CSP,
  PAGE_GAP_MM,
  assertVerifyUrl,
  dataUrl,
  esc,
  printSpec,
  qrSvg,
  safeColor,
  type CardImage,
} from './card-template.js';

export interface DesignImages {
  logo: CardImage | null;
  logoDark: CardImage | null;
  photo: CardImage | null;
  /** Processed BACKGROUND assets (PNG at 300 dpi: CR80 includes 3 mm bleed on each side, A4 none). */
  frontBg: CardImage | null;
  backBg: CardImage | null;
}

export interface DesignHtmlInput {
  template: Template;
  layout: Layout;
  /** Page title (institution name). */
  title: string;
  verifyUrl: string;
  images: DesignImages;
  /** Print bleed in mm (CR80 only, 0-5); the PNG never has a bleed. */
  bleedMm: number;
  /** @font-face rules from the font loader (data: URIs). */
  fontCss: string;
  /** Heading and body family stacks are resolved per element; this is the default for anything unstyled. */
  defaultFont: string;
  /** Diagonal "SAMPLE - NOT VALID" across every page (previews only). */
  watermark: string | null;
  /** Name of the page-level side colours is resolved by the caller (hex). */
  frontColor: string;
  backColor: string;
}

const num = (n: number): string => {
  if (!Number.isFinite(n)) throw new Error('non-finite number in card layout');
  return String(Math.round(n * 100) / 100);
};
const mm = (n: number): string => `${num(n)}mm`;
const pos = (b: { x: number; y: number; width: number; height: number }): string =>
  `left:${mm(b.x)};top:${mm(b.y)};width:${mm(b.width)};height:${mm(b.height)}`;

const SILHOUETTE =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 80 100" preserveAspectRatio="xMidYMax slice" aria-hidden="true"><rect width="80" height="100" fill="#e5e7eb"/><circle cx="40" cy="38" r="16" fill="#9ca3af"/><path d="M8 100c0-22 14-34 32-34s32 12 32 34z" fill="#9ca3af"/></svg>';

function placedHtml(p: Placed, input: DesignHtmlInput, qr: string): string {
  switch (p.kind) {
    case 'rect': {
      const stroke = p.stroke ? `border:${mm(p.strokeWidth)} solid ${safeColor(p.stroke, '#000000')};` : '';
      const fill = p.fill ? `background:${safeColor(p.fill, '#ffffff')};` : '';
      return `<div class="el" data-id="${esc(p.id)}" style="${pos(p)};${fill}${stroke}border-radius:${mm(p.radius)}"></div>`;
    }
    case 'line':
      return `<div class="el" data-id="${esc(p.id)}" style="${pos(p)};background:${safeColor(p.color, '#000000')}"></div>`;
    case 'logo': {
      const img = (p.variant === 'dark' ? input.images.logoDark ?? input.images.logo : input.images.logo ?? input.images.logoDark);
      return img ? `<img class="el lg" data-id="${esc(p.id)}" alt="" src="${dataUrl(img)}" style="${pos(p)}">` : '';
    }
    case 'photo': {
      const radius = p.frame === 'rounded' ? '1.5mm' : '0';
      const border = p.border ? `box-shadow:inset 0 0 0 0.4mm ${safeColor(p.border, '#000000')};` : '';
      // A circle frame is a true circle of the box width, top-anchored in the 4:5 box.
      const geo = p.frame === 'circle' ? `left:${mm(p.x)};top:${mm(p.y)};width:${mm(p.width)};height:${mm(p.width)}` : pos(p);
      const round = p.frame === 'circle' ? 'border-radius:50%;' : `border-radius:${radius};`;
      const inner =
        p.present && input.images.photo
          ? `<img class="pi" alt="" src="${dataUrl(input.images.photo)}">`
          : `<div class="pi ph" aria-hidden="true">${SILHOUETTE}</div>`;
      return `<div class="el photo" data-id="${esc(p.id)}" style="${geo};${round}">${inner}${border ? `<i class="pb" style="${border}${round}"></i>` : ''}</div>`;
    }
    case 'qr':
      return `<div class="el qr" data-id="${esc(p.id)}" style="${pos(p)}">${qr}</div>`;
    case 'text':
      return textHtml(p);
  }
}

function textHtml(p: PlacedText): string {
  const justify = p.verticalAlign === 'top' ? 'flex-start' : p.verticalAlign === 'bottom' ? 'flex-end' : 'center';
  const fill = p.fill ? `background:${safeColor(p.fill, '#ffffff')};` : '';
  const cls = p.list ? 'tx list' : p.wrapName || p.maxLines > 1 ? 'tx multi' : 'tx one';
  const style = [
    `font-family:${cssFontStack(p.font)}`,
    `font-size:${num(p.size)}pt`,
    `font-weight:${p.weight}`,
    `color:${safeColor(p.color, '#000000')}`,
    `text-align:${p.align}`,
    p.uppercase ? 'text-transform:uppercase' : '',
  ]
    .filter(Boolean)
    .join(';');
  const body = p.list ? p.lines.map((l) => `<div class="li">${esc(l)}</div>`).join('') : esc(p.lines[0] ?? '');
  return `<div class="el t" data-id="${esc(p.id)}" data-size="${num(p.size)}" data-min="${num(p.minSize)}" data-lines="${p.maxLines}" data-list="${p.list ? 1 : 0}" data-name="${p.wrapName ? 1 : 0}" style="${pos(p)};${fill}justify-content:${justify}"><div class="${cls}" style="${style}">${body}</div></div>`;
}

function pageHtml(index: number, canvas: Canvas, side: 'front' | 'back', els: Placed[], bgColor: string, bg: CardImage | null, input: DesignHtmlInput, qr: string): string {
  const trim = CANVAS_SIZES_MM[canvas];
  const y = index * (trim.height + PAGE_GAP_MM);
  // A CR80 background carries 3 mm of bleed on every side (ADR 0052 (d)); an A4 one has none.
  const over = canvas.startsWith('CR80') ? ASSET_BLEED_MM : 0;
  const bgHtml = bg
    ? `<img class="bg" alt="" src="${dataUrl(bg)}" style="left:${mm(-over)};top:${mm(-over)};width:${mm(trim.width + 2 * over)};height:${mm(trim.height + 2 * over)}">`
    : '';
  const wm = input.watermark
    ? `<div class="wm" style="font-size:${num(Math.min(trim.width, trim.height) * 0.16 * 2.835)}pt">${esc(input.watermark)}</div>`
    : '';
  return `<section class="page" data-side="${side}" style="--y:${mm(y)};background:${safeColor(bgColor, '#ffffff')}"><div class="trim">${bgHtml}${els.map((e) => placedHtml(e, input, qr)).join('')}${wm}</div></section>`;
}

export function renderDesignHtml(input: DesignHtmlInput): string {
  assertVerifyUrl(input.verifyUrl);
  const canvas = input.template.canvas;
  const spec = printSpec(canvas, input.bleedMm);
  const trim = CANVAS_SIZES_MM[canvas];
  // The QR colour is the template's (validated for contrast at publish); the symbol is built from the URL only.
  const qrEl = input.layout.front.find((e) => e.kind === 'qr');
  // The QR sits on a white tile: a colour below 4.5:1 against it (a stale design, a theme change since publish) is drawn black.
  const wanted = qrEl && qrEl.kind === 'qr' ? safeColor(qrEl.color, '#000000') : '#000000';
  const qr = qrSvg(input.verifyUrl, contrastRatio(wanted, '#ffffff') >= MIN_TEXT_RATIO ? wanted : '#000000');

  const pages = [pageHtml(0, canvas, 'front', input.layout.front, input.frontColor, input.images.frontBg, input, qr)];
  if (input.layout.back) pages.push(pageHtml(1, canvas, 'back', input.layout.back, input.backColor, input.images.backBg, input, qr));

  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="${CARD_CSP}">
<meta name="referrer" content="no-referrer">
<title>${esc(input.title)}</title>
<style>
${input.fontCss}
@page { size: ${num(spec.widthMm)}mm ${num(spec.heightMm)}mm; margin: 0; }
* { box-sizing: border-box; margin: 0; padding: 0; }
:root { --bl: 0mm; }
html, body { background: #ffffff; font-family: ${input.defaultFont}; }
body { position: relative; width: ${num(trim.width)}mm; height: ${num(pages.length * (trim.height + PAGE_GAP_MM))}mm; }
.page { position: absolute; left: 0; top: var(--y); width: ${num(trim.width)}mm; height: ${num(trim.height)}mm; overflow: hidden; }
.trim { position: absolute; left: var(--bl); top: var(--bl); width: ${num(trim.width)}mm; height: ${num(trim.height)}mm; }
.el { position: absolute; }
.bg { position: absolute; display: block; }
.lg { object-fit: contain; display: block; }
.photo { overflow: hidden; background: #e5e7eb; }
.pi { width: 100%; height: 100%; object-fit: cover; object-position: center top; display: block; }
.ph svg { width: 100%; height: 100%; display: block; }
.pb { position: absolute; inset: 0; display: block; }
.qr svg { width: 100%; height: 100%; display: block; }
.t { display: flex; flex-direction: column; overflow: hidden; }
.tx { width: 100%; line-height: 1.2; overflow-wrap: anywhere; }
.tx.one, .li { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.tx.multi { overflow: hidden; display: -webkit-box; -webkit-box-orient: vertical; }
.wm { position: absolute; left: 0; top: 0; width: 100%; height: 100%; display: flex; align-items: center; justify-content: center; transform: rotate(-30deg); white-space: nowrap; font: 700 12pt "DejaVu Sans", "Liberation Sans", Arial, sans-serif; color: rgba(185, 28, 28, 0.55); text-shadow: 0 0 2px #ffffff; pointer-events: none; }
/* Print (PDF only): one page per side, page = trim + bleed, the trim box sits inside the bleed. */
@media print {
  :root { --bl: ${num(spec.bleedMm)}mm; }
  body { width: ${num(spec.widthMm)}mm; height: auto; }
  .page { position: relative; top: 0; width: ${num(spec.widthMm)}mm; height: ${num(spec.heightMm)}mm; break-after: page; page-break-after: always; }
  .page:last-child { break-after: auto; page-break-after: auto; }
}
</style></head>
<body>
${pages.join('\n')}
</body></html>`;
}

/**
 * Shrink-to-fit (ADR 0052): every text box tries its designed size, then smaller in 0.25 pt steps down to its floor
 * (the larger of 5 pt and 60 % of the size); at the floor, what still does not fit is truncated with an ellipsis (one
 * line: CSS text-overflow, several lines: line clamp). Evaluated as a constant string through the DevTools protocol.
 * Returns {shrunk, truncated} counts.
 */
export const FIT_SCRIPT = `(async () => {
  await document.fonts.ready;
  const PX = 96 / 72;
  let shrunk = 0, truncated = 0;
  // Real fractional widths (T-148): scrollWidth and clientWidth are whole numbers, so 76.16 px in 75.58 px looked equal.
  const textW = (n) => { const r = document.createRange(); r.selectNodeContents(n); return r.getBoundingClientRect().width; };
  const boxW = (n) => {
    const cs = getComputedStyle(n);
    return n.getBoundingClientRect().width - parseFloat(cs.paddingLeft || '0') - parseFloat(cs.paddingRight || '0') - parseFloat(cs.borderLeftWidth || '0') - parseFloat(cs.borderRightWidth || '0');
  };
  const wide = (n) => textW(n) > boxW(n) + 0.01;
  for (const el of document.querySelectorAll('.t')) {
    const tx = el.firstElementChild;
    if (!tx) continue;
    const size0 = parseFloat(el.dataset.size), min = parseFloat(el.dataset.min), maxLines = parseInt(el.dataset.lines, 10);
    const list = el.dataset.list === '1';
    if (el.dataset.name === '1') {
      // Holder name (T-112): one line shrunk to the floor first, then wrap at spaces (2, 3 ... lines), each shrunk from
      // the designed size to the floor; ellipsis (line clamp) only when even the last option does not fit.
      const bh = el.clientHeight;
      tx.style.display = 'block'; tx.style.webkitLineClamp = 'unset'; tx.style.overflowWrap = 'normal';
      const nfits = (L, sz) => {
        tx.style.fontSize = sz + 'pt';
        tx.style.whiteSpace = L === 1 ? 'nowrap' : 'normal';
        const h = sz * PX * 1.2;
        if (L === 1 ? wide(tx) : tx.scrollWidth > tx.clientWidth + 0.5) return false;
        return L === 1 ? h <= bh + 0.5 : tx.scrollHeight <= Math.min(bh, L * h) + 0.5;
      };
      let done = false;
      for (let L = 1; L <= maxLines && !done; L++) {
        let sz = size0;
        while (sz > min && !nfits(L, sz)) sz = Math.max(min, Math.round((sz - 0.25) * 100) / 100);
        if (nfits(L, sz)) { done = true; if (sz < size0) shrunk++; el.dataset.fitted = String(sz); el.dataset.fittedLines = String(L); }
      }
      if (!done) {
        truncated++; shrunk++;
        const h = min * PX * 1.2;
        tx.style.fontSize = min + 'pt'; tx.style.whiteSpace = 'normal'; tx.style.overflowWrap = 'anywhere';
        tx.style.display = '-webkit-box';
        tx.style.webkitLineClamp = String(Math.max(1, Math.min(maxLines, Math.floor(bh / h + 0.01))));
        el.dataset.fitted = String(min); el.dataset.fittedLines = String(maxLines);
      }
      continue;
    }
    const multi = !list && maxLines > 1;
    const boxH = el.clientHeight;
    if (multi) { tx.style.display = 'block'; tx.style.webkitLineClamp = 'unset'; }
    const linesFit = () => {
      if (list) return Array.from(tx.children).every((li) => !wide(li));
      return multi ? tx.scrollWidth <= tx.clientWidth + 0.5 : !wide(tx);
    };
    const fits = (s) => {
      tx.style.fontSize = s + 'pt';
      const lh = s * PX * 1.2;
      if (multi) return tx.scrollHeight <= boxH + 0.5 && tx.scrollHeight <= maxLines * lh + 0.5;
      const n = list ? tx.children.length : 1;
      return n * lh <= boxH + 0.5 && linesFit();
    };
    let s = size0;
    while (s > min && !fits(s)) s = Math.max(min, Math.round((s - 0.25) * 100) / 100);
    const ok = fits(s);
    if (s < size0) shrunk++;
    if (!ok) truncated++;
    const lh = s * PX * 1.2;
    if (multi) {
      tx.style.display = '-webkit-box';
      tx.style.webkitLineClamp = String(Math.max(1, Math.min(maxLines, Math.floor(boxH / lh + 0.01))));
    } else if (list) {
      const allowed = Math.max(1, Math.floor(boxH / lh + 0.01));
      Array.from(tx.children).slice(allowed).forEach((li) => li.remove());
    }
    el.dataset.fitted = String(s);
  }
  return { shrunk, truncated };
})()`;
