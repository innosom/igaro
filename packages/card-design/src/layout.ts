// Layout engine (ADR 0052 (b), T-077): template + theme + data -> the list of things to draw, in z-order, as plain data.
// Pure: no I/O, no HTML, no fonts. The worker turns the result into a page, the dashboard (T-078) can draw the same
// list. Nothing here can reach a token or a signed field other than the display values it is handed: the QR carries
// no data of its own, the renderer builds its URL (ADR 0052 R2).
import { matchBuiltIn, withoutLogoSpace } from './builtins.js';
import { fontChain, type FontId } from './fonts.js';
import { luminance } from './contrast.js';
import { resolveColour } from './publish.js';
import { hm } from './validate.js';
import type { DateFormat, Element, Side, Template, TextProps, Theme } from './types.js';

export interface CardTheme extends Theme {
  headingFont: FontId;
  bodyFont: FontId;
}

/** Display values only. Strings are NOT escaped here (the HTML layer escapes every one). */
export interface CardData {
  institutionName: string;
  cardTitle: string | null;
  typeName: string;
  holderName: string;
  idNumber: string | null;
  credentialNumber: string;
  issuedAt: string | null;
  expiresAt: string | null;
  attributes: Record<string, string>;
  /** attribute key -> human label (display only). */
  attributeLabels: Record<string, string>;
  /** Host shown in "Verify only at <host>". */
  verifyHost: string;
  has: { logo: boolean; logoDark: boolean; photo: boolean };
}

export interface Box {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface PlacedText extends Box {
  kind: 'text';
  id: string;
  /** One entry per line of an attribute list, otherwise a single entry. */
  lines: string[];
  list: boolean;
  /** Concrete font id (heading/body already resolved) and its fallback chain. */
  font: FontId;
  fontChain: FontId[];
  size: number;
  /** Smallest size the fitter may shrink to before it truncates with an ellipsis. */
  minSize: number;
  weight: 400 | 700;
  color: string;
  align: TextProps['align'];
  verticalAlign: TextProps['verticalAlign'];
  uppercase: boolean;
  fill: string | null;
  maxLines: number;
  /** Holder name (T-112): shrink on one line to the floor, then wrap word by word (up to maxLines), ellipsis last. */
  wrapName: boolean;
}
export interface PlacedLogo extends Box {
  kind: 'logo';
  id: string;
  variant: 'default' | 'dark';
}
export interface PlacedPhoto extends Box {
  kind: 'photo';
  id: string;
  frame: 'rect' | 'rounded' | 'circle';
  border: string | null;
  /** False = draw the neutral placeholder (no photo, or its hash did not match the signed one). */
  present: boolean;
}
export interface PlacedRect extends Box {
  kind: 'rect';
  id: string;
  fill: string | null;
  stroke: string | null;
  strokeWidth: number;
  radius: number;
}
export interface PlacedLine extends Box {
  kind: 'line';
  id: string;
  color: string;
}
export interface PlacedQr extends Box {
  kind: 'qr';
  id: string;
  color: string;
}
export type Placed = PlacedText | PlacedLogo | PlacedPhoto | PlacedRect | PlacedLine | PlacedQr;

/** Floor of the shrink-to-fit: the larger of 5 pt and 60 % of the designed size (ADR 0052). */
export const minFitSize = (size: number): number => Math.max(5, Math.round(size * 0.6 * 10) / 10);

/** A holder name may always wrap onto a second line (T-112). */
export const NAME_MIN_LINES = 2;

const MONTHS = [
  'January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December',
];

/** Format an ISO date (only its first 10 characters are read). null when it is not a real calendar date. */
export function formatDate(iso: string | null, f: DateFormat): string | null {
  const m = iso ? /^(\d{4})-(\d{2})-(\d{2})/.exec(iso) : null;
  if (!m) return null;
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const d = Number(m[3]);
  const real = new Date(Date.UTC(y, mo - 1, d));
  if (mo < 1 || mo > 12 || real.getUTCFullYear() !== y || real.getUTCMonth() !== mo - 1 || real.getUTCDate() !== d) return null;
  if (f === 'DD/MM/YYYY') return `${m[3]}/${m[2]}/${m[1]}`;
  if (f === 'D MMMM YYYY') return `${d} ${MONTHS[mo - 1]} ${y}`;
  return `${m[1]}-${m[2]}-${m[3]}`;
}

const LABEL_MAX = 60;
const withLabel = (label: string | null, value: string): string => (label ? `${label.slice(0, LABEL_MAX)}: ${value}` : value);

const boxOf = (e: Element): Box => ({ x: e.x, y: e.y, width: e.width, height: e.height });
const contains = (o: Box, i: Box): boolean =>
  hm(i.x) >= hm(o.x) && hm(i.y) >= hm(o.y) && hm(i.x + i.width) <= hm(o.x + o.width) && hm(i.y + i.height) <= hm(o.y + o.height);

/** Luminance under which a light-on-dark logo is wanted (ADR 0052 (a) "Logos"). */
export const DARK_FILL_LUMINANCE = 0.179;

function textLines(e: Element, data: CardData): { lines: string[]; list: boolean } | null {
  const one = (v: string | null): { lines: string[]; list: boolean } | null => (v && v.trim() !== '' ? { lines: [v], list: false } : null);
  switch (e.type) {
    case 'institutionName':
      return one(data.institutionName);
    case 'cardTitle':
      // The ADR 0050 card showed the type name when the institution set no card title; keep that.
      return one(data.cardTitle?.trim() || data.typeName);
    case 'typeName':
      return one(data.typeName);
    case 'holderName':
      return one(data.holderName);
    case 'idNumber':
      return data.idNumber ? one(withLabel(e.label, data.idNumber)) : null;
    case 'credentialNumber':
      return one(withLabel(e.label, data.credentialNumber));
    case 'issuedAt': {
      const d = formatDate(data.issuedAt, e.dateFormat);
      return d ? one(withLabel(e.label, d)) : null;
    }
    case 'expiresAt': {
      const d = formatDate(data.expiresAt, e.dateFormat);
      return d ? one(withLabel(e.label, d)) : null;
    }
    case 'signedBy':
      return one(`Signed digitally by ${data.institutionName}`);
    case 'verifyNotice':
      return one(`Verify only at ${data.verifyHost}`);
    case 'text':
      return one(e.content);
    case 'attribute': {
      if (!Object.hasOwn(data.attributes, e.key)) return null;
      const v = data.attributes[e.key]!;
      if (v.trim() === '') return null;
      const label = Object.hasOwn(data.attributeLabels, e.key) ? data.attributeLabels[e.key]! : e.key;
      return one(e.showLabel ? withLabel(label, v) : v);
    }
    case 'attributeList': {
      const skip = new Set(e.exclude);
      const lines = Object.entries(data.attributes)
        .filter(([k, v]) => !skip.has(k) && v.trim() !== '')
        .slice(0, e.max)
        .map(([k, v]) => withLabel(Object.hasOwn(data.attributeLabels, k) ? data.attributeLabels[k]! : k, v));
      return lines.length > 0 ? { lines: lines.slice(0, e.maxLines), list: true } : null;
    }
    default:
      return null;
  }
}

function placeSide(side: Side, theme: CardTheme, data: CardData, front: boolean): Placed[] {
  const out: Placed[] = [];
  let qr: Placed | null = null;
  side.elements.forEach((e, i) => {
    if (e.hidden && e.type !== 'qr') return;
    const b = boxOf(e);
    switch (e.type) {
      case 'rect':
        out.push({ kind: 'rect', id: e.id, ...b, fill: e.fill === null ? null : resolveColour(e.fill, theme), stroke: e.stroke === null ? null : resolveColour(e.stroke, theme), strokeWidth: e.strokeWidth, radius: e.radius });
        return;
      case 'line':
        out.push({ kind: 'line', id: e.id, ...b, color: resolveColour(e.color, theme) });
        return;
      case 'photo':
        out.push({ kind: 'photo', id: e.id, ...b, frame: e.frame, border: e.borderColor === null ? null : resolveColour(e.borderColor, theme), present: data.has.photo });
        return;
      case 'logo': {
        if (!data.has.logo && !data.has.logoDark) return;
        let variant: 'default' | 'dark' = e.variant;
        if (variant === 'default' && data.has.logoDark) {
          // Light-on-dark logo where the fill under it is dark: the topmost earlier rect that holds the box, else the
          // plain side colour. Over a background image the fill is unknown, so the chosen variant stays.
          let under: string | null = null;
          for (let j = i - 1; j >= 0; j--) {
            const r = side.elements[j]!;
            if (!r.hidden && r.type === 'rect' && r.fill !== null && contains(boxOf(r), b)) {
              under = resolveColour(r.fill, theme);
              break;
            }
          }
          if (under === null && side.backgroundAssetId === null) under = resolveColour(side.backgroundColor, theme);
          if (under !== null && luminance(under) < DARK_FILL_LUMINANCE) variant = 'dark';
        }
        if (variant === 'dark' && !data.has.logoDark) variant = 'default';
        if (variant === 'default' && !data.has.logo) variant = 'dark';
        out.push({ kind: 'logo', id: e.id, ...b, variant });
        return;
      }
      case 'qr':
        // Only on the front (save validation guarantees it); always drawn last, hidden is never honoured.
        if (front) qr = { kind: 'qr', id: e.id, ...b, color: resolveColour(e.color, theme) };
        return;
      default: {
        const t = textLines(e, data);
        if (!t) return;
        const text = e as Element & TextProps;
        const font: FontId = text.font === 'heading' ? theme.headingFont : text.font === 'body' ? theme.bodyFont : text.font;
        out.push({
          kind: 'text',
          id: e.id,
          ...b,
          ...t,
          font,
          fontChain: fontChain(font),
          size: text.size,
          minSize: minFitSize(text.size),
          weight: text.weight,
          color: resolveColour(text.color, theme),
          align: text.align,
          verticalAlign: text.verticalAlign,
          uppercase: text.uppercase,
          fill: text.fill === null ? null : resolveColour(text.fill, theme),
          maxLines: e.type === 'holderName' ? Math.max(text.maxLines, NAME_MIN_LINES) : text.maxLines,
          wrapName: e.type === 'holderName',
        });
      }
    }
  });
  if (qr) out.push(qr); // the QR is always drawn last, on top of everything the template has
  return out;
}

export interface Layout {
  front: Placed[];
  back: Placed[] | null;
}

/** Resolve a template for one credential (or for sample data). Deterministic. */
export function layoutTemplate(t: Template, theme: CardTheme, data: CardData, opts?: { builtInId?: string | null }): Layout {
  // Built-in layouts only (T-147): with no logo of either kind the header texts close the empty logo space.
  // T-148 B: a saved design identical to a shipped built-in counts as that built-in (one rule for worker, preview, studio).
  if (!data.has.logo && !data.has.logoDark) {
    const bid = opts?.builtInId ?? matchBuiltIn(t);
    if (bid) t = withoutLogoSpace(bid, t);
  }
  return { front: placeSide(t.front, theme, data, true), back: t.back ? placeSide(t.back, theme, data, false) : null };
}
