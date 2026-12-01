// Strict save-time validation of `igaro.card-design.v1` (ADR 0052 (b), "Validation: on save"). Pure: the caller loads
// the facts (assets, attribute keys) and passes them in. Closed objects: unknown or missing properties, forbidden keys,
// non-finite numbers, out-of-range lengths and unsafe text all produce an issue; nothing from the input is echoed back.
import { isFontId } from './fonts.js';
import { HEX_RE } from './contrast.js';
import {
  CANVASES,
  CANVAS_SIZES_MM,
  DATE_FORMATS,
  ELEMENT_TYPES,
  SCHEMA_ID,
  THEME_REFS,
  canvasKind,
  type AssetInfo,
  type Element,
  type ElementType,
  type Issue,
  type Kind,
  type Side,
  type Template,
} from './types.js';

export const MAX_TEMPLATE_BYTES = 64 * 1024;
export const MAX_ELEMENTS_PER_SIDE = 80;
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const ID_RE = /^[a-z0-9-]{1,40}$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
export const ATTRIBUTE_KEY_RE = /^[a-z][A-Za-z0-9]{0,49}$/;

/** Hundredths of a millimetre as an integer: all geometry comparisons use these, never floats. */
export const hm = (v: number): number => Math.round(v * 100);

export interface SaveContext {
  kind: Kind;
  /** Facts about every asset id the template references (missing key = unknown or foreign asset). */
  assets: ReadonlyMap<string, AssetInfo>;
  /** Attribute keys of the credential type for a type-scoped design; null for a kind-wide design. */
  attributeKeys: readonly string[] | null;
}

export interface SaveResult {
  /** Present only when `issues` is empty. */
  template: Template | null;
  issues: Issue[];
}

const isObj = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);

/** Asset ids a (possibly invalid) template references; tolerant of any shape. */
export function collectAssetIds(input: unknown): string[] {
  const out = new Set<string>();
  if (!isObj(input)) return [];
  for (const s of ['front', 'back']) {
    const side = input[s];
    if (isObj(side) && typeof side.backgroundAssetId === 'string' && UUID_RE.test(side.backgroundAssetId)) {
      out.add(side.backgroundAssetId.toLowerCase());
    }
  }
  return [...out];
}

// --- text safety -----------------------------------------------------------------------------------------------

// Control characters and bidi/format controls, built from code points (no literal invisible characters in source).
const BAD_RANGES: [number, number][] = [
  [0x00, 0x1f], [0x7f, 0x9f], [0x61c, 0x61c], [0x200e, 0x200f], [0x2028, 0x2029],
  [0x202a, 0x202e], [0x2066, 0x2069], [0xfeff, 0xfeff],
];
const hex4 = (n: number): string => '\\u' + n.toString(16).padStart(4, '0');
const CONTROL_OR_BIDI = new RegExp(`[${BAD_RANGES.map(([a, b]) => `${hex4(a)}-${hex4(b)}`).join('')}]`);
// Ideographic and fullwidth full stops, which NFKC leaves or maps to a dot.
const DOT_LOOKALIKES = new RegExp(`[${hex4(0x3002)}${hex4(0xff0e)}${hex4(0xff61)}]`, 'g');

const URLISH = [
  /[a-z][a-z0-9+.-]*:\/\//i,
  /\bwww\./i,
  /\b(?:mailto|data|javascript|file|ftp|tel|sms):/i,
  /[a-z0-9-]+(?:\.[a-z0-9-]+)*\.[a-z]{2,}\b/i,
];

export function containsUrl(s: string): boolean {
  const n = s.normalize('NFKC').replace(DOT_LOOKALIKES, '.');
  return URLISH.some((re) => re.test(n));
}

// --- primitive checks ------------------------------------------------------------------------------------------

class Collector {
  readonly issues: Issue[] = [];
  add(path: string, code: string, elementId?: string): void {
    this.issues.push(elementId === undefined ? { path, code } : { path, code, elementId });
  }
}

type Check = (v: unknown, path: string, c: Collector) => void;

const finite = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
const decimalsOk = (v: number, d: number): boolean => Math.abs(Math.round(v * 10 ** d) - v * 10 ** d) < 1e-6;

const num =
  (min: number, max: number, decimals: number, code = 'OUT_OF_RANGE'): Check =>
  (v, p, c) => {
    if (!finite(v)) return c.add(p, 'INVALID_TYPE');
    if (v < min || v > max) return c.add(p, code);
    if (!decimalsOk(v, decimals)) c.add(p, 'TOO_MANY_DECIMALS');
  };
const int =
  (min: number, max: number): Check =>
  (v, p, c) => {
    if (!finite(v) || !Number.isInteger(v)) return c.add(p, 'INVALID_TYPE');
    if (v < min || v > max) c.add(p, 'OUT_OF_RANGE');
  };
const bool: Check = (v, p, c) => {
  if (typeof v !== 'boolean') c.add(p, 'INVALID_TYPE');
};
const oneOf =
  (vals: readonly unknown[], code = 'INVALID_VALUE'): Check =>
  (v, p, c) => {
    if (!vals.includes(v)) c.add(p, code);
  };
const colourOk = (v: unknown): boolean =>
  typeof v === 'string' && (HEX_RE.test(v) || (THEME_REFS as readonly string[]).includes(v));
const colour: Check = (v, p, c) => {
  if (!colourOk(v)) c.add(p, 'INVALID_COLOR');
};
const colourOrNull: Check = (v, p, c) => {
  if (v !== null && !colourOk(v)) c.add(p, 'INVALID_COLOR');
};
const font: Check = (v, p, c) => {
  if (v === 'heading' || v === 'body' || isFontId(v)) return;
  c.add(p, typeof v === 'string' ? 'UNKNOWN_FONT' : 'INVALID_TYPE');
};
const safeText =
  (min: number, max: number): Check =>
  (v, p, c) => {
    if (typeof v !== 'string') return c.add(p, 'INVALID_TYPE');
    const len = [...v].length;
    if (len < min || len > max) return c.add(p, 'OUT_OF_RANGE');
    if (CONTROL_OR_BIDI.test(v)) return c.add(p, 'INVALID_TEXT');
    if (containsUrl(v)) c.add(p, 'TEXT_CONTAINS_URL');
  };
const label: Check = (v, p, c) => {
  if (v === null) return;
  safeText(0, 60)(v, p, c);
};
const attrKey: Check = (v, p, c) => {
  if (typeof v !== 'string' || !ATTRIBUTE_KEY_RE.test(v)) c.add(p, 'INVALID_KEY');
};
const keyList: Check = (v, p, c) => {
  if (!Array.isArray(v)) return c.add(p, 'INVALID_TYPE');
  if (v.length > 30) return c.add(p, 'OUT_OF_RANGE');
  v.forEach((k, i) => attrKey(k, `${p}[${i}]`, c));
};

const TEXT_SPEC: Record<string, Check> = {
  font,
  size: num(4, 96, 1),
  weight: oneOf([400, 700]),
  color: colour,
  align: oneOf(['left', 'center', 'right']),
  verticalAlign: oneOf(['top', 'middle', 'bottom']),
  uppercase: bool,
  fill: colourOrNull,
  maxLines: int(1, 5),
};

const SPEC: Record<ElementType, Record<string, Check>> = {
  logo: { variant: oneOf(['default', 'dark']) },
  institutionName: TEXT_SPEC,
  cardTitle: TEXT_SPEC,
  typeName: TEXT_SPEC,
  holderName: TEXT_SPEC,
  idNumber: { ...TEXT_SPEC, label },
  credentialNumber: { ...TEXT_SPEC, label },
  attribute: { ...TEXT_SPEC, key: attrKey, showLabel: bool },
  attributeList: { ...TEXT_SPEC, exclude: keyList, max: int(1, 30) },
  issuedAt: { ...TEXT_SPEC, label, dateFormat: oneOf(DATE_FORMATS) },
  expiresAt: { ...TEXT_SPEC, label, dateFormat: oneOf(DATE_FORMATS) },
  signedBy: TEXT_SPEC,
  verifyNotice: TEXT_SPEC,
  text: { ...TEXT_SPEC, content: safeText(1, 300) },
  photo: { frame: oneOf(['rect', 'rounded', 'circle']), borderColor: colourOrNull },
  qr: { color: colour },
  rect: { fill: colourOrNull, stroke: colourOrNull, strokeWidth: num(0.1, 5, 2), radius: num(0, 20, 2) },
  line: { orientation: oneOf(['horizontal', 'vertical']), color: colour },
};

const BOX_SPEC: Record<string, Check> = {
  id: (v, p, c) => {
    if (typeof v !== 'string' || !ID_RE.test(v)) c.add(p, 'INVALID_ID');
  },
  x: num(0, 1000, 2),
  y: num(0, 1000, 2),
  width: num(0, 1000, 2),
  height: num(0, 1000, 2),
};

/** Own keys must be exactly `required` plus (optionally) `optional`. Returns false if `v` is not an object. */
function closed(
  v: unknown,
  path: string,
  required: readonly string[],
  optional: readonly string[],
  c: Collector,
): v is Record<string, unknown> {
  if (!isObj(v)) {
    c.add(path, 'INVALID_TYPE');
    return false;
  }
  const keys = Object.keys(v);
  for (const k of keys) {
    if (FORBIDDEN_KEYS.has(k)) c.add(`${path}.${k}`, 'FORBIDDEN_KEY');
    else if (!required.includes(k) && !optional.includes(k)) c.add(`${path}.${k}`, 'UNKNOWN_PROPERTY');
  }
  for (const k of required) if (!keys.includes(k)) c.add(`${path}.${k}`, 'MISSING_PROPERTY');
  return true;
}

function parseElement(raw: unknown, path: string, c: Collector): void {
  if (!isObj(raw)) return c.add(path, 'INVALID_TYPE');
  const type = raw.type;
  if (typeof type !== 'string' || !(ELEMENT_TYPES as readonly string[]).includes(type)) {
    c.add(`${path}.type`, typeof type === 'string' ? 'UNKNOWN_ELEMENT_TYPE' : 'MISSING_PROPERTY');
    return;
  }
  const spec = SPEC[type as ElementType];
  const required = ['type', ...Object.keys(BOX_SPEC), ...Object.keys(spec)];
  const id = typeof raw.id === 'string' && ID_RE.test(raw.id) ? raw.id : undefined;
  const sub = new Collector();
  if (!closed(raw, path, required, ['hidden'], sub)) return;
  for (const [k, check] of Object.entries(BOX_SPEC)) if (k in raw) check(raw[k], `${path}.${k}`, sub);
  for (const [k, check] of Object.entries(spec)) if (k in raw) check(raw[k], `${path}.${k}`, sub);
  if ('hidden' in raw) bool(raw.hidden, `${path}.hidden`, sub);
  for (const i of sub.issues) c.add(i.path, i.code, id);
}

function parseSide(raw: unknown, path: string, c: Collector): void {
  if (!closed(raw, path, ['backgroundColor', 'backgroundAssetId', 'elements'], [], c)) return;
  if ('backgroundColor' in raw) colour(raw.backgroundColor, `${path}.backgroundColor`, c);
  if ('backgroundAssetId' in raw) {
    const a = raw.backgroundAssetId;
    if (a !== null && (typeof a !== 'string' || !UUID_RE.test(a))) c.add(`${path}.backgroundAssetId`, 'INVALID_ID');
  }
  if ('elements' in raw) {
    const els = raw.elements;
    if (!Array.isArray(els)) c.add(`${path}.elements`, 'INVALID_TYPE');
    else if (els.length > MAX_ELEMENTS_PER_SIDE) c.add(`${path}.elements`, 'TOO_MANY_ELEMENTS');
    else els.forEach((e, i) => parseElement(e, `${path}.elements[${i}]`, c));
  }
}

/** Closed-schema pass only (no cross-element rules). */
function parseShape(input: unknown, c: Collector): void {
  if (!closed(input, 'template', ['schema', 'canvas', 'front', 'back'], [], c)) return;
  if ('schema' in input && input.schema !== SCHEMA_ID) c.add('schema', 'UNKNOWN_SCHEMA');
  if ('canvas' in input && !(CANVASES as unknown[]).includes(input.canvas)) c.add('canvas', 'INVALID_CANVAS');
  if ('front' in input) parseSide(input.front, 'front', c);
  if ('back' in input && input.back !== null) parseSide(input.back, 'back', c);
}

// --- semantic rules on a schema-valid template ----------------------------------------------------------------

function* elementsOf(t: Template): Generator<{ side: 'front' | 'back'; el: Element; path: string }> {
  for (const side of ['front', 'back'] as const) {
    const s: Side | null = t[side];
    if (!s) continue;
    for (let i = 0; i < s.elements.length; i++) yield { side, el: s.elements[i]!, path: `${side}.elements[${i}]` };
  }
}

function semantic(t: Template, ctx: SaveContext, c: Collector): void {
  const size = CANVAS_SIZES_MM[t.canvas];
  if (canvasKind(t.canvas) !== ctx.kind) c.add('canvas', 'CANVAS_KIND_MISMATCH');
  if (t.back !== null && !t.canvas.startsWith('CR80')) c.add('back', 'BACK_NOT_ALLOWED');

  const ids = new Set<string>();
  let qrs = 0;
  let notices = 0;
  for (const { side, el, path } of elementsOf(t)) {
    if (ids.has(el.id)) c.add(`${path}.id`, 'DUPLICATE_ID', el.id);
    ids.add(el.id);
    if (hm(el.width) <= 0 || hm(el.height) <= 0) c.add(path, 'EMPTY_BOX', el.id);
    if (hm(el.x) + hm(el.width) > hm(size.width) || hm(el.y) + hm(el.height) > hm(size.height)) {
      c.add(path, 'OUT_OF_BOUNDS', el.id);
    }
    switch (el.type) {
      case 'qr':
        qrs += 1;
        if (side !== 'front') c.add(path, 'QR_ON_BACK', el.id);
        if (hm(el.width) !== hm(el.height)) c.add(path, 'QR_NOT_SQUARE', el.id);
        if (el.hidden) c.add(`${path}.hidden`, 'HIDDEN_REQUIRED', el.id);
        break;
      case 'verifyNotice':
        notices += 1;
        if (el.hidden) c.add(`${path}.hidden`, 'HIDDEN_REQUIRED', el.id);
        break;
      case 'photo':
        if (Math.abs(hm(el.height) - hm(el.width) * 1.25) > 10) c.add(path, 'PHOTO_RATIO', el.id);
        break;
      case 'line': {
        const thick = el.orientation === 'horizontal' ? el.height : el.width;
        if (thick < 0.1 || thick > 5) c.add(path, 'LINE_THICKNESS', el.id);
        break;
      }
      case 'attribute':
        if (ctx.attributeKeys && !ctx.attributeKeys.includes(el.key)) c.add(`${path}.key`, 'UNKNOWN_ATTRIBUTE', el.id);
        break;
      default:
    }
  }
  if (qrs !== 1) c.add('template', 'QR_COUNT');
  if (notices !== 1) c.add('template', 'NOTICE_COUNT');

  for (const side of ['front', 'back'] as const) {
    const s = t[side];
    if (!s || s.backgroundAssetId === null) continue;
    const a = ctx.assets.get(s.backgroundAssetId.toLowerCase());
    const p = `${side}.backgroundAssetId`;
    if (!a) c.add(p, 'ASSET_NOT_FOUND');
    else if (a.purpose !== 'BACKGROUND') c.add(p, 'ASSET_PURPOSE_MISMATCH');
    else if (a.status !== 'READY') c.add(p, 'ASSET_NOT_READY');
    else if (a.canvas !== t.canvas) c.add(p, 'ASSET_CANVAS_MISMATCH');
  }
}

/**
 * Validate a template for saving as a draft. Returns the typed template only when there are no issues. Publish rules
 * (QR size, overlap, contrast ...) are NOT here: see `publishIssues`, which the editor shows as warnings.
 */
export function validateTemplate(input: unknown, ctx: SaveContext): SaveResult {
  const c = new Collector();
  let bytes: number;
  try {
    bytes = Buffer.byteLength(JSON.stringify(input) ?? '', 'utf8');
  } catch {
    c.add('template', 'INVALID_TYPE');
    return { template: null, issues: c.issues };
  }
  if (bytes > MAX_TEMPLATE_BYTES) {
    c.add('template', 'TEMPLATE_TOO_LARGE');
    return { template: null, issues: c.issues };
  }
  parseShape(input, c);
  if (c.issues.length === 0) semantic(input as Template, ctx, c);
  return { template: c.issues.length === 0 ? (input as Template) : null, issues: c.issues };
}
