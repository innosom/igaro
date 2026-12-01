// SVG sanitiser for design.asset.process (T-076, ADR 0052 (d) "Safety rules", threat model rows 17-23).
//
// A small strict XML tokenizer (no entities beyond the five predefined and numeric references, no DOCTYPE, no processing
// instructions) feeds a rejection pass and an allow-list. The result is RE-SERIALISED from our own tree, so what Chrome
// rasterises is never the uploaded text. Chrome also loads it as an <img> (no script, no external loads) with no network.
//
// Outcomes are fixed codes only: SVG_UNSAFE (a forbidden construct was found), SVG_INVALID (not well-formed or not
// usable), IMAGE_TOO_LARGE (over 1 MB). Parser detail is never returned.

export const SVG_NS = 'http://www.w3.org/2000/svg';
export const SVG_MAX_BYTES = 1024 * 1024;
export const SVG_MAX_DEPTH = 50;
export const SVG_MAX_NODES = 10_000;
export const SVG_MAX_USE = 200;

export type SvgFailure = 'SVG_INVALID' | 'SVG_UNSAFE' | 'IMAGE_TOO_LARGE';
export type SvgResult = { ok: true; svg: string; width: number; height: number } | { ok: false; code: SvgFailure };

class Reject extends Error {
  constructor(readonly code: SvgFailure) {
    super(code);
  }
}
const invalid = (): never => {
  throw new Reject('SVG_INVALID');
};
const unsafe = (): never => {
  throw new Reject('SVG_UNSAFE');
};

/** Elements that are refused outright (compared lower-case on the local name, whatever the prefix). */
const FORBIDDEN_ELEMENTS = new Set([
  'script', 'foreignobject', 'iframe', 'embed', 'object', 'image', 'feimage',
  'animate', 'animatemotion', 'animatetransform', 'animatecolor', 'set', 'handler', 'listener',
]);

const ELEMENTS = new Set([
  'svg', 'g', 'defs', 'symbol', 'use', 'path', 'rect', 'circle', 'ellipse', 'line', 'polyline', 'polygon',
  'text', 'tspan', 'textPath', 'linearGradient', 'radialGradient', 'stop', 'pattern', 'clipPath', 'mask', 'marker',
  'filter', 'feBlend', 'feColorMatrix', 'feComponentTransfer', 'feComposite', 'feConvolveMatrix', 'feDiffuseLighting',
  'feDisplacementMap', 'feDistantLight', 'feDropShadow', 'feFlood', 'feFuncA', 'feFuncB', 'feFuncG', 'feFuncR',
  'feGaussianBlur', 'feMerge', 'feMergeNode', 'feMorphology', 'feOffset', 'fePointLight', 'feSpecularLighting',
  'feSpotLight', 'feTile', 'feTurbulence', 'style',
]);

const ATTRIBUTES = new Set([
  'id', 'class', 'style', 'transform', 'd', 'x', 'y', 'x1', 'x2', 'y1', 'y2', 'cx', 'cy', 'r', 'rx', 'ry', 'fx', 'fy', 'fr',
  'width', 'height', 'points', 'viewBox', 'preserveAspectRatio', 'fill', 'fill-opacity', 'fill-rule', 'stroke',
  'stroke-width', 'stroke-opacity', 'stroke-linecap', 'stroke-linejoin', 'stroke-miterlimit', 'stroke-dasharray',
  'stroke-dashoffset', 'opacity', 'clip-path', 'clip-rule', 'mask', 'filter', 'marker-start', 'marker-mid', 'marker-end',
  'font-family', 'font-size', 'font-style', 'font-weight', 'font-variant', 'font-stretch', 'letter-spacing', 'word-spacing',
  'text-anchor', 'text-decoration', 'dominant-baseline', 'alignment-baseline', 'baseline-shift', 'writing-mode',
  'direction', 'unicode-bidi', 'display', 'visibility', 'overflow', 'color', 'stop-color', 'stop-opacity', 'offset',
  'gradientUnits', 'gradientTransform', 'spreadMethod', 'patternUnits', 'patternContentUnits', 'patternTransform',
  'clipPathUnits', 'maskUnits', 'maskContentUnits', 'markerWidth', 'markerHeight', 'markerUnits', 'refX', 'refY', 'orient',
  'dx', 'dy', 'rotate', 'textLength', 'lengthAdjust', 'startOffset', 'mix-blend-mode', 'isolation', 'shape-rendering',
  'image-rendering', 'text-rendering', 'color-interpolation', 'color-interpolation-filters', 'filterUnits',
  'primitiveUnits', 'in', 'in2', 'result', 'stdDeviation', 'mode', 'type', 'values', 'k1', 'k2', 'k3', 'k4', 'operator',
  'flood-color', 'flood-opacity', 'lighting-color', 'radius', 'scale', 'xChannelSelector', 'yChannelSelector',
  'tableValues', 'slope', 'intercept', 'amplitude', 'exponent', 'baseFrequency', 'numOctaves', 'seed', 'stitchTiles',
  'surfaceScale', 'diffuseConstant', 'specularConstant', 'specularExponent', 'kernelMatrix', 'order', 'divisor', 'bias',
  'targetX', 'targetY', 'edgeMode', 'kernelUnitLength', 'preserveAlpha', 'azimuth', 'elevation', 'z', 'pointsAtX',
  'pointsAtY', 'pointsAtZ', 'limitingConeAngle', 'paint-order', 'vector-effect', 'transform-origin',
]);

interface Node {
  name: string; // local name
  ns: string | null;
  attrs: [string, string][]; // raw (decoded) attributes incl. prefixed names
  children: (Node | string)[];
  keep: boolean;
}

const END_TAG = /<\/([^\s>]{1,100})\s*>/y;
const START_TAG = /<([^\s/>]{1,100})/y;
const ATTR = /([^\s=/>"'<]{1,100})\s*=\s*(?:"([^"<]*)"|'([^'<]*)')/y;
const NAME = /^[A-Za-z_][A-Za-z0-9._:-]{0,99}$/;

function decodeEntities(s: string): string {
  return s.replace(/&(#x[0-9a-fA-F]{1,6}|#[0-9]{1,7}|amp|lt|gt|quot|apos);?/g, (m, e: string) => {
    if (!m.endsWith(';')) return invalid();
    if (e === 'amp') return '&';
    if (e === 'lt') return '<';
    if (e === 'gt') return '>';
    if (e === 'quot') return '"';
    if (e === 'apos') return "'";
    const cp = e[1] === 'x' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
    if (!(cp === 9 || cp === 10 || cp === 13 || (cp >= 0x20 && cp <= 0xd7ff) || (cp >= 0xe000 && cp <= 0xfffd) || (cp >= 0x10000 && cp <= 0x10ffff))) {
      return invalid();
    }
    return String.fromCodePoint(cp);
  });
}
/** After entity decoding no bare ampersand may remain (an undefined entity is not well-formed). */
const noBareAmp = (s: string): string => (/&/.test(s.replace(/&(?:#x[0-9a-fA-F]+|#[0-9]+|amp|lt|gt|quot|apos);/g, '')) ? invalid() : s);

/** Control characters other than tab/LF/CR are not allowed in XML 1.0 (also inside CDATA). */
function checkChars(out: string): string {
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(out)) invalid();
  return out;
}

function decodeText(raw: string): string {
  noBareAmp(raw);
  return checkChars(decodeEntities(raw));
}

// Whitespace, controls, zero-width and line-separator characters that browsers ignore inside a URL scheme.
// eslint-disable-next-line no-control-regex
const STRIP_FOR_SCHEME = new RegExp('[\\u0000-\\u0020\\u007f-\\u00a0\\u200b-\\u200f\\u2028\\u2029\\ufeff]+', 'g');

/** True when a value contains a scheme we never allow, however it is spaced or entity-encoded. */
function hasForbiddenScheme(value: string): boolean {
  const flat = value.replace(STRIP_FOR_SCHEME, '').toLowerCase();
  return /(^|[^a-z0-9])(javascript|vbscript|data):/.test(flat);
}

/** CSS (style attribute, style element, or any presentation attribute) must not reference anything but #fragments. */
function checkCssLike(value: string, css: boolean): void {
  if (hasForbiddenScheme(value)) unsafe();
  // CSS text is ASCII here: case folding (toLowerCase) can change string length for characters such as U+0130, which
  // would misalign any index taken on a folded copy. Every search below runs on the ORIGINAL string with /i regexes.
  // eslint-disable-next-line no-control-regex
  if (css && /[^\u0009\u000a\u000d\u0020-\u007e]/.test(value)) unsafe();
  if (css && value.includes('\\')) unsafe(); // CSS escapes can hide url( and @import
  if (/@import/i.test(value)) unsafe();
  for (const m of value.matchAll(/@([a-zA-Z-]+)/g)) if (css && m[1]!.toLowerCase() !== 'media') unsafe();
  if (/expression\s*\(|-moz-binding|behavior\s*:|image-set\s*\(|(^|[^a-z-])src\s*\(|cross-fade\s*\(|element\s*\(/i.test(value)) unsafe();
  for (const m of value.matchAll(/url\(/gi)) {
    const i = m.index;
    const end = value.indexOf(')', i);
    if (end < 0) return unsafe();
    const inner = value.slice(i + 4, end).trim().replace(/^(["'])(.*)\1$/s, '$2').trim();
    if (!/^#[A-Za-z0-9_.:-]+$/.test(inner)) unsafe();
  }
}

interface Tok {
  src: string;
  pos: number;
}

function parse(src: string): Node {
  // Constructs that are refused wherever they appear, including inside comments and CDATA.
  if (/<!\s*(DOCTYPE|ENTITY|ELEMENT|ATTLIST|NOTATION)/i.test(src)) unsafe();
  const t: Tok = { src, pos: 0 };
  // Optional XML declaration, first thing in the file. Any other processing instruction is refused.
  const decl = /^\s*<\?xml(?=[\s?])[^>]*\?>/.exec(src);
  if (decl) t.pos = decl[0].length;
  const stack: Node[] = [];
  const nsStack: Map<string, string>[] = [];
  let root = null as Node | null;
  let nodes = 0;
  const byId = new Map<string, Node>();
  const allIds = new Set<string>();
  const uses: Node[] = [];

  const resolve = (qname: string, declared: Map<string, string>, isAttr: boolean): { ns: string | null; local: string } => {
    const i = qname.indexOf(':');
    if (i < 0) return { ns: isAttr ? null : (declared.get('') ?? null), local: qname };
    const prefix = qname.slice(0, i);
    const local = qname.slice(i + 1);
    if (prefix === 'xml') return { ns: 'http://www.w3.org/XML/1998/namespace', local };
    return { ns: declared.get(prefix) ?? invalid(), local };
  };

  while (t.pos < src.length) {
    if (src[t.pos] !== '<') {
      const end = src.indexOf('<', t.pos);
      const raw = src.slice(t.pos, end < 0 ? src.length : end);
      t.pos = end < 0 ? src.length : end;
      if (stack.length === 0) {
        if (raw.trim() !== '') invalid(); // text outside the root element
        continue;
      }
      stack[stack.length - 1]!.children.push(decodeText(raw));
      continue;
    }
    if (src.startsWith('<?', t.pos)) return unsafe(); // a processing instruction other than the leading xml declaration
    if (src.startsWith('<!--', t.pos)) {
      const end = src.indexOf('-->', t.pos + 4);
      if (end < 0) invalid();
      if (src.slice(t.pos + 4, end).includes('--')) invalid();
      t.pos = end + 3;
      continue;
    }
    if (src.startsWith('<![CDATA[', t.pos)) {
      const end = src.indexOf(']]>', t.pos);
      if (end < 0 || stack.length === 0) return invalid();
      stack[stack.length - 1]!.children.push(checkChars(src.slice(t.pos + 9, end)));
      t.pos = end + 3;
      continue;
    }
    if (src.startsWith('<!', t.pos)) return unsafe();
    if (src.startsWith('</', t.pos)) {
      END_TAG.lastIndex = t.pos;
      const m = END_TAG.exec(src);
      const open = stack.pop();
      nsStack.pop();
      if (!m || !open || m[1] !== (open as Node & { qname?: string }).qname) return invalid();
      t.pos += m[0].length;
      continue;
    }
    // Start tag.
    START_TAG.lastIndex = t.pos;
    const m = START_TAG.exec(src);
    if (!m || !NAME.test(m[1]!)) return invalid();
    const qname = m[1]!;
    let p = t.pos + m[0].length;
    const attrs: [string, string][] = [];
    const seen = new Set<string>();
    let selfClose = false;
    for (;;) {
      while (p < src.length && /\s/.test(src[p]!)) p++;
      if (p >= src.length) return invalid();
      if (src[p] === '>') {
        p++;
        break;
      }
      if (src[p] === '/' && src[p + 1] === '>') {
        selfClose = true;
        p += 2;
        break;
      }
      ATTR.lastIndex = p;
      const am = ATTR.exec(src);
      if (!am || !NAME.test(am[1]!) || (p > 0 && !/\s/.test(src[p - 1]!) && src[p - 1] !== '"' && src[p - 1] !== "'")) return invalid();
      if (seen.has(am[1]!)) return invalid();
      seen.add(am[1]!);
      attrs.push([am[1]!, decodeText(am[2] ?? am[3] ?? '').replace(/[\t\n\r]/g, ' ')]);
      p += am[0].length;
    }
    t.pos = p;
    nodes += 1;
    if (nodes > SVG_MAX_NODES) invalid();
    if (stack.length >= SVG_MAX_DEPTH) invalid();

    const declared = new Map(nsStack.length ? nsStack[nsStack.length - 1]! : []);
    for (const [k, v] of attrs) {
      if (k === 'xmlns') declared.set('', v);
      else if (k.startsWith('xmlns:')) declared.set(k.slice(6), v);
    }
    const { ns, local } = resolve(qname, declared, false);
    const node: Node & { qname?: string } = { name: local, ns, attrs, children: [], keep: false };
    node.qname = qname;
    // Rejection rules apply to every element, kept or not.
    if (FORBIDDEN_ELEMENTS.has(local.toLowerCase())) unsafe();
    for (const [k, v] of attrs) {
      const kl = (k.includes(':') ? k.slice(k.indexOf(':') + 1) : k).toLowerCase();
      if (kl.startsWith('on')) unsafe();
      if (kl === 'href') {
        if (!/^#[A-Za-z0-9_.:-]+$/.test(v)) unsafe();
      } else if (!k.startsWith('xmlns')) {
        if (v.includes('\\')) unsafe(); // a CSS escape (\75 rl() can hide url(, @import or a scheme in any value
        checkCssLike(v, kl === 'style');
      } else if (hasForbiddenScheme(v)) unsafe();
    }
    node.keep = ns === SVG_NS && ELEMENTS.has(local);
    // Ids must be unique across ALL elements (kept or dropped): a decoy id on a dropped element cannot shadow a real one.
    const idAttr = attrs.find(([k]) => k === 'id');
    if (idAttr) {
      if (allIds.has(idAttr[1])) invalid();
      allIds.add(idAttr[1]);
      if (node.keep) byId.set(idAttr[1], node);
    }
    if (attrs.filter(([k]) => k === 'href' || k.endsWith(':href')).length > 1) invalid(); // one href at most
    if (local === 'use') {
      uses.push(node);
      if (uses.length > SVG_MAX_USE) invalid();
    }

    if (stack.length === 0) {
      if (root) invalid(); // a second root element
      root = node;
      if (!(ns === SVG_NS && local === 'svg')) invalid();
    } else {
      stack[stack.length - 1]!.children.push(node);
    }
    if (!selfClose) {
      stack.push(node);
      nsStack.push(declared);
    }
  }
  if (stack.length > 0 || !root) return invalid();
  // <use> amplification ("billion laughs" by reference): a use may not point at a use or at anything containing one.
  const containsUse = (n: Node): boolean => n.name === 'use' || n.children.some((c) => typeof c !== 'string' && containsUse(c));
  for (const u of uses) {
    const href = u.attrs.find(([k]) => k === 'href' || k.endsWith(':href'))?.[1];
    const target = href ? byId.get(href.slice(1)) : undefined;
    if (target && containsUse(target)) unsafe();
  }
  return root;
}

const escText = (s: string): string => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const escAttr = (s: string): string => escText(s).replace(/"/g, '&quot;');

function serialise(n: Node, isRoot: boolean, rootAttrs?: [string, string][]): string {
  const attrs: string[] = [];
  const list = isRoot && rootAttrs ? rootAttrs : n.attrs;
  for (const [k, v] of list) {
    if (k.startsWith('xmlns')) continue;
    const local = k.includes(':') ? k.slice(k.indexOf(':') + 1) : k;
    if (k === 'xml:space') continue;
    if (local === 'href') {
      if (n.name === 'use' || n.name === 'textPath' || n.name.endsWith('Gradient') || n.name === 'pattern' || n.name === 'filter') attrs.push(`href="${escAttr(v)}"`);
      continue;
    }
    if (k.includes(':') || !ATTRIBUTES.has(k)) continue;
    if (k === 'style') checkCssLike(v, true);
    attrs.push(`${k}="${escAttr(v)}"`);
  }
  const isStyle = n.name === 'style';
  const textOk = isStyle || n.name === 'text' || n.name === 'tspan' || n.name === 'textPath';
  let body = '';
  if (isStyle) {
    // A style element holds text only (comments and CDATA are merged into it; any child element is refused). All of it is
    // joined FIRST and checked ONCE, then written escaped, so Chrome's XML parser decodes exactly the text that was checked
    // and no split (comment, CDATA, entity) can hide url( or @import.
    if (n.children.some((c) => typeof c !== 'string')) unsafe();
    const css = n.children.join('');
    checkCssLike(css, true);
    body = escText(css);
  } else {
    for (const c of n.children) {
      if (typeof c === 'string') {
        if (textOk) body += escText(c);
      } else if (c.keep) body += serialise(c, false);
    }
  }
  const tag = n.name;
  return `<${tag}${isRoot ? ` xmlns="${SVG_NS}"` : ''}${attrs.length ? ' ' + attrs.join(' ') : ''}>${body}</${tag}>`;
}

const UNIT_PX: Record<string, number> = { '': 1, px: 1, pt: 96 / 72, pc: 16, mm: 96 / 25.4, cm: 96 / 2.54, in: 96 };
function length(v: string | undefined): number | null {
  if (v === undefined) return null;
  const m = /^\s*([0-9]*\.?[0-9]+(?:[eE][-+]?[0-9]+)?)\s*(px|pt|pc|mm|cm|in)?\s*$/.exec(v);
  if (!m) return null; // %, em, auto and anything else: fall back to the viewBox
  const n = Number(m[1]) * UNIT_PX[m[2] ?? '']!;
  return Number.isFinite(n) && n > 0 ? n : null;
}

/**
 * Sanitise an uploaded SVG. On success `svg` is a fresh document (allow-listed elements and attributes only) whose root has
 * explicit pixel width and height and a viewBox, so it scales to any size; `width`/`height` are that intrinsic size.
 */
export function sanitiseSvg(bytes: Buffer): SvgResult {
  if (bytes.length > SVG_MAX_BYTES) return { ok: false, code: 'IMAGE_TOO_LARGE' };
  try {
    let text: string;
    try {
      text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    } catch {
      return { ok: false, code: 'SVG_INVALID' };
    }
    text = text.replace(/^\uFEFF/, '');
    const root = parse(text);
    const get = (k: string): string | undefined => root.attrs.find(([n]) => n === k)?.[1];
    let w = length(get('width'));
    let h = length(get('height'));
    const vb = get('viewBox')
      ?.trim()
      .split(/[\s,]+/)
      .map(Number);
    const hasVb = vb !== undefined && vb.length === 4 && vb.every(Number.isFinite) && vb[2]! > 0 && vb[3]! > 0;
    if (hasVb) {
      if (w === null && h === null) {
        w = vb[2]!;
        h = vb[3]!;
      } else if (w === null) w = h! * (vb[2]! / vb[3]!);
      else if (h === null) h = w * (vb[3]! / vb[2]!);
    }
    if (w === null || h === null || w > 100_000 || h > 100_000 || w < 0.01 || h < 0.01) return { ok: false, code: 'SVG_INVALID' };
    const attrs = root.attrs.filter(([k]) => k !== 'width' && k !== 'height' && k !== 'viewBox');
    attrs.push(['width', String(Math.round(w * 1000) / 1000)], ['height', String(Math.round(h * 1000) / 1000)]);
    attrs.push(['viewBox', hasVb ? vb.join(' ') : `0 0 ${Math.round(w * 1000) / 1000} ${Math.round(h * 1000) / 1000}`]);
    return { ok: true, svg: serialise(root, true, attrs), width: w, height: h };
  } catch (e) {
    if (e instanceof Reject) return { ok: false, code: e.code };
    return { ok: false, code: 'SVG_INVALID' }; // never the error text
  }
}
