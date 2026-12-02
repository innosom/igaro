// Publish rules (ADR 0052 (b), "Validation: on publish"). Run on a schema-valid template with a concrete theme.
// On save the same findings are returned as warnings; on publish any finding refuses with 409 DESIGN_NOT_PUBLISHABLE.
import { MIN_TEXT_RATIO, contrastRatio, luminance, onColour, ratioFromLuminance } from './contrast.js';
import { hm } from './validate.js';
import {
  CANVAS_SIZES_MM,
  type AssetInfo,
  type Colour,
  type Element,
  type Issue,
  type Kind,
  type LuminanceGrid,
  type Side,
  type Template,
  type Theme,
} from './types.js';

export const MIN_QR_MM = 20;
export const MIN_QR_EDGE_MM = 1;

export function resolveColour(c: Colour, theme: Theme): string {
  switch (c) {
    case 'theme.primary':
      return theme.primaryColor;
    case 'theme.secondary':
      return theme.secondaryColor;
    case 'theme.accent':
      return theme.accentColor;
    case 'theme.text':
      return theme.textColor;
    case 'theme.background':
      return theme.backgroundColor;
    case 'theme.onPrimary':
      return onColour(theme.primaryColor);
    case 'theme.onSecondary':
      return onColour(theme.secondaryColor);
    case 'theme.onAccent':
      return onColour(theme.accentColor);
    default:
      return c;
  }
}

export interface PublishContext {
  kind: Kind;
  theme: Theme;
  assets: ReadonlyMap<string, AssetInfo>;
}

type TextEl = Extract<Element, { color: Colour; size: number }>;
const isText = (e: Element): e is TextEl => 'size' in e && 'color' in e && 'maxLines' in e;

interface Box {
  x: number;
  y: number;
  w: number;
  h: number;
}
const box = (e: Element): Box => ({ x: hm(e.x), y: hm(e.y), w: hm(e.width), h: hm(e.height) });
const intersects = (a: Box, b: Box): boolean =>
  a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h; // touching edges do not intersect
const contains = (outer: Box, inner: Box): boolean =>
  inner.x >= outer.x && inner.y >= outer.y && inner.x + inner.w <= outer.x + outer.w && inner.y + inner.h <= outer.y + outer.h;

/** Luminances (0..1) the text could sit on: min and max of every grid cell under the box. null = grid unusable. */
function gridLuminances(g: LuminanceGrid, b: Box): number[] | null {
  const n = g.cols * g.rows;
  if (!(g.cellMm > 0) || g.min.length !== n || g.max.length !== n) return null;
  const cell = hm(g.cellMm);
  const c0 = Math.max(0, Math.floor(b.x / cell));
  const c1 = Math.min(g.cols - 1, Math.ceil((b.x + b.w) / cell) - 1);
  const r0 = Math.max(0, Math.floor(b.y / cell));
  const r1 = Math.min(g.rows - 1, Math.ceil((b.y + b.h) / cell) - 1);
  const out: number[] = [];
  for (let r = r0; r <= r1; r++) {
    for (let col = c0; col <= c1; col++) {
      out.push(g.min[r * g.cols + col]! / 10000, g.max[r * g.cols + col]! / 10000);
    }
  }
  return out.length > 0 ? out : null;
}

function sideIssues(side: 'front' | 'back', s: Side, ctx: PublishContext, out: Issue[]): void {
  const { theme } = ctx;
  const bgSide = resolveColour(s.backgroundColor, theme);
  const asset = s.backgroundAssetId ? ctx.assets.get(s.backgroundAssetId.toLowerCase()) : undefined;
  s.elements.forEach((el, i) => {
    if (el.hidden || !isText(el)) return;
    const path = `${side}.elements[${i}]`;
    const fg = resolveColour(el.color, theme);
    const fgL = luminance(fg);
    const b = box(el);
    let ok = true;
    if (el.fill !== null) {
      ok = contrastRatio(fg, resolveColour(el.fill, theme)) >= MIN_TEXT_RATIO;
    } else {
      let under: string | null = null;
      for (let j = i - 1; j >= 0; j--) {
        const r = s.elements[j]!;
        if (!r.hidden && r.type === 'rect' && r.fill !== null && contains(box(r), b)) {
          under = resolveColour(r.fill, theme);
          break;
        }
      }
      if (under !== null) ok = contrastRatio(fg, under) >= MIN_TEXT_RATIO;
      else if (asset) {
        const lums = asset.luminanceGrid ? gridLuminances(asset.luminanceGrid, b) : null;
        if (!lums) {
          out.push({ path, code: 'LOW_CONTRAST', elementId: el.id }); // cannot prove contrast over an image
          return;
        }
        ok = lums.every((l) => ratioFromLuminance(fgL, l) >= MIN_TEXT_RATIO);
      } else ok = contrastRatio(fg, bgSide) >= MIN_TEXT_RATIO;
    }
    if (!ok) out.push({ path, code: 'LOW_CONTRAST', elementId: el.id });
  });
}

/** Findings that block publishing. Empty array = publishable. */
export function publishIssues(t: Template, ctx: PublishContext): Issue[] {
  const out: Issue[] = [];
  const size = CANVAS_SIZES_MM[t.canvas];

  // QR rules (front only; save validation guarantees exactly one, on the front).
  const qrIndex = t.front.elements.findIndex((e) => e.type === 'qr');
  const qr = qrIndex >= 0 ? t.front.elements[qrIndex] : undefined;
  if (qr && qr.type === 'qr') {
    const path = `front.elements[${qrIndex}]`;
    const qb = box(qr);
    if (qb.w < MIN_QR_MM * 100) out.push({ path, code: 'QR_TOO_SMALL', elementId: qr.id });
    t.front.elements.forEach((e, i) => {
      if (i === qrIndex || e.hidden) return;
      if (intersects(qb, box(e))) out.push({ path: `front.elements[${i}]`, code: 'QR_OVERLAP', elementId: e.id });
    });
    const edge = MIN_QR_EDGE_MM * 100;
    if (qb.x < edge || qb.y < edge || hm(size.width) - (qb.x + qb.w) < edge || hm(size.height) - (qb.y + qb.h) < edge) {
      out.push({ path, code: 'QR_TOO_CLOSE_TO_EDGE', elementId: qr.id });
    }
    if (contrastRatio(resolveColour(qr.color, ctx.theme), '#ffffff') < MIN_TEXT_RATIO) {
      out.push({ path, code: 'QR_LOW_CONTRAST', elementId: qr.id });
    }
    const ni = t.front.elements.findIndex((e) => e.type === 'verifyNotice');
    if (ni < 0) {
      const bi = t.back ? t.back.elements.findIndex((e) => e.type === 'verifyNotice') : -1;
      if (bi >= 0) {
        out.push({ path: `back.elements[${bi}]`, code: 'NOTICE_NOT_WITH_QR', elementId: t.back!.elements[bi]!.id });
      }
    }
  }

  // The verification notice is a required, readable line (reviewer M2, T-075): nothing drawn after it (z-order) may sit on
  // it. A rect without a fill is transparent and does not count; touching edges are allowed. (The QR is drawn last, so a
  // QR on the notice is already QR_OVERLAP.)
  for (const side of ['front', 'back'] as const) {
    const els = t[side]?.elements ?? [];
    els.forEach((n, ni) => {
      if (n.type !== 'verifyNotice' || n.hidden) return;
      const nb = box(n);
      for (let j = ni + 1; j < els.length; j++) {
        const o = els[j]!;
        if (o.hidden || o.type === 'qr' || (o.type === 'rect' && o.fill === null)) continue;
        if (intersects(nb, box(o))) out.push({ path: `${side}.elements[${j}]`, code: 'NOTICE_COVERED', elementId: o.id });
      }
    });
  }

  // Required elements.
  const all = [...t.front.elements, ...(t.back?.elements ?? [])];
  const visible = (type: string, els: Element[]): boolean => els.some((e) => e.type === type && !e.hidden);
  for (const type of ['holderName', 'credentialNumber'] as const) {
    if (!visible(type, all)) out.push({ path: 'template', code: 'REQUIRED_ELEMENT_MISSING', elementId: type });
  }
  if (ctx.kind === 'ID_CARD' && !visible('photo', t.front.elements)) {
    out.push({ path: 'front', code: 'REQUIRED_ELEMENT_MISSING', elementId: 'photo' });
  }

  // Font sizes.
  for (const side of ['front', 'back'] as const) {
    const s = t[side];
    if (!s) continue;
    s.elements.forEach((e, i) => {
      if (e.hidden || !isText(e)) return;
      const strict = e.type === 'holderName' || e.type === 'credentialNumber' || e.type === 'verifyNotice';
      if (e.size < (strict ? 6 : 5)) out.push({ path: `${side}.elements[${i}]`, code: 'FONT_TOO_SMALL', elementId: e.id });
    });
    sideIssues(side, s, ctx, out);
  }
  return out;
}
