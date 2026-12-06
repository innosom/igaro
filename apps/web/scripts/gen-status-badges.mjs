// Generates the three status badges the brand kit does not have (VERIFICATION FAILED, NOT FOUND, VALID WITH WARNING)
// in the kit's badge style: 56px-high pill, white 2.6px outline icon at (18,16), uppercase Urbanist label drawn as
// outlined paths (no font needed to display it), white on the status colour. Output: apps/web/public/brand/status/.
// Run: node apps/web/scripts/gen-status-badges.mjs   (check: add --check; compares to the committed files)
// Self-calibrating: it first rebuilds the kit's VERIFIED badge label and refuses to continue unless it matches.
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import process from 'node:process';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const kit = resolve(root, '../../docs/brand/v1.0');
const ttf = readFileSync(resolve(kit, '09-fonts/Urbanist/Urbanist-ExtraBold.ttf'));
const dv = new DataView(ttf.buffer, ttf.byteOffset, ttf.byteLength);

const tables = {};
for (let i = 0, n = dv.getUint16(4); i < n; i++) {
  const o = 12 + i * 16;
  tables[ttf.toString('latin1', o, o + 4)] = dv.getUint32(o + 8);
}
const locaLong = dv.getInt16(tables.head + 50) === 1;
const numHM = dv.getUint16(tables.hhea + 34);

function cmapLookup(code) {
  const base = tables.cmap;
  for (let i = 0, n = dv.getUint16(base + 2); i < n; i++) {
    const plat = dv.getUint16(base + 4 + i * 8);
    const enc = dv.getUint16(base + 6 + i * 8);
    if (!((plat === 3 && enc === 1) || plat === 0)) continue;
    const st = base + dv.getUint32(base + 8 + i * 8);
    if (dv.getUint16(st) !== 4) continue;
    const segX2 = dv.getUint16(st + 6);
    const ends = st + 14;
    const starts = ends + segX2 + 2;
    const deltas = starts + segX2;
    const ranges = deltas + segX2;
    for (let s = 0; s < segX2 / 2; s++) {
      if (code > dv.getUint16(ends + s * 2)) continue;
      if (code < dv.getUint16(starts + s * 2)) return 0;
      const ro = dv.getUint16(ranges + s * 2);
      if (ro === 0) return (code + dv.getInt16(deltas + s * 2)) & 0xffff;
      const g = dv.getUint16(ranges + s * 2 + ro + (code - dv.getUint16(starts + s * 2)) * 2);
      return g === 0 ? 0 : (g + dv.getInt16(deltas + s * 2)) & 0xffff;
    }
  }
  return 0;
}

function glyphContours(gid) {
  const off = locaLong ? dv.getUint32(tables.loca + gid * 4) : dv.getUint16(tables.loca + gid * 2) * 2;
  const next = locaLong ? dv.getUint32(tables.loca + gid * 4 + 4) : dv.getUint16(tables.loca + gid * 2 + 2) * 2;
  if (off === next) return [];
  let p = tables.glyf + off;
  const nc = dv.getInt16(p);
  if (nc < 0) throw new Error('composite glyphs are not needed for capital letters');
  p += 10;
  const ends = [];
  for (let i = 0; i < nc; i++, p += 2) ends.push(dv.getUint16(p));
  const total = ends[nc - 1] + 1;
  p += 2 + dv.getUint16(p);
  const flags = [];
  while (flags.length < total) {
    const f = dv.getUint8(p++);
    flags.push(f);
    if (f & 8) for (let r = dv.getUint8(p++); r > 0; r--) flags.push(f);
  }
  const coords = (shortBit, sameBit) => {
    const out = [];
    let v = 0;
    for (const f of flags) {
      if (f & shortBit) {
        const d = dv.getUint8(p++);
        v += f & sameBit ? d : -d;
      } else if (!(f & sameBit)) {
        v += dv.getInt16(p);
        p += 2;
      }
      out.push(v);
    }
    return out;
  };
  const xs = coords(2, 16);
  const ys = coords(4, 32);
  const contours = [];
  let s = 0;
  for (const e of ends) {
    const pts = [];
    for (let i = s; i <= e; i++) pts.push({ x: xs[i], y: ys[i], on: !!(flags[i] & 1) });
    contours.push(pts);
    s = e + 1;
  }
  return contours;
}

const advance = (gid) => dv.getUint16(tables.hmtx + Math.min(gid, numHM - 1) * 4);
const cap = (() => {
  const c = glyphContours(cmapLookup(69)).flat();
  return Math.max(...c.map((q) => q.y));
})();

const r = (n) => String(Math.round(n * 1000) / 1000);

function contourPath(pts, tx, ty, k) {
  const X = (v) => r(tx + v * k);
  const Y = (v) => r(ty - v * k);
  // Rotate so the contour starts on an on-curve point, then walk with implied midpoints.
  let i0 = pts.findIndex((q) => q.on);
  let list;
  if (i0 < 0) {
    const m = { x: (pts[0].x + pts[1].x) / 2, y: (pts[0].y + pts[1].y) / 2, on: true };
    list = [m, ...pts.slice(1), pts[0]];
  } else list = [...pts.slice(i0), ...pts.slice(0, i0)];
  let d = `M${X(list[0].x)} ${Y(list[0].y)}`;
  for (let i = 1; i <= list.length; i++) {
    const q = list[i % list.length];
    if (q.on) {
      if (i === list.length) break;
      d += `L${X(q.x)} ${Y(q.y)}`;
    } else {
      const nx = list[(i + 1) % list.length];
      const end = nx.on ? nx : { x: (q.x + nx.x) / 2, y: (q.y + nx.y) / 2 };
      d += `Q${X(q.x)} ${Y(q.y)} ${X(end.x)} ${Y(end.y)}`;
      if (nx.on) i++;
    }
  }
  return d + 'Z';
}

const BASE = 35.7; // baseline y in the kit badges (cap top is 20.3)
const K = (BASE - 20.3) / cap;
const TEXT_X = 58.0; // kit label origin
const TRACK = 0.75; // letter spacing in px, calibrated against the kit VERIFIED label

function labelPath(text) {
  let x = TEXT_X;
  let d = '';
  for (const ch of text) {
    const gid = cmapLookup(ch.codePointAt(0));
    if (ch !== ' ') for (const c of glyphContours(gid)) d += contourPath(c, x, BASE, K);
    x += advance(gid) * K + TRACK;
  }
  return { d, end: x - TRACK };
}

// Calibration: our VERIFIED label must end where the kit's does (right edge of the D, about 157.66).
const probe = labelPath('VERIFIED');
const kitVerified = readFileSync(resolve(kit, '06-badges/status-verified.svg'), 'utf8');
const kitEnd = Math.max(...[...kitVerified.matchAll(/(\d+\.\d+)(?= \d)/g)].map((m) => Number(m[1])).filter((v) => v < 180));
if (Math.abs(probe.end - kitEnd) > 3) {
  throw new Error(`calibration failed: label ends at ${probe.end.toFixed(2)}, kit at ${kitEnd.toFixed(2)}`);
}

const ICONS = {
  alert: '<circle cx="12" cy="12" r="9"/><path d="M12 7.5V13M12 16.5v.01"/>',
  question: '<circle cx="12" cy="12" r="9"/><path d="M9.6 9.6a2.5 2.5 0 1 1 3.6 2.2C12.4 12.3 12 12.8 12 14M12 16.8v.01"/>',
  warning: '<path d="M12 4 21.5 19.5h-19z"/><path d="M12 10v4.5M12 17v.01"/>',
};
const BADGES = [
  ['verification-failed', 'VERIFICATION FAILED', '#B42318', 'alert'],
  ['not-found', 'NOT FOUND', '#5F5E5A', 'question'],
  ['valid-with-warning', 'VALID WITH WARNING', '#9A5B00', 'warning'],
];

const check = process.argv.includes('--check');
let drift = false;
for (const [file, word, colour, icon] of BADGES) {
  const { d, end } = labelPath(word);
  const w = Math.round((end + 24.5) * 100) / 100;
  const svg =
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${w.toFixed(2)} 56.00" width="${w.toFixed(2)}" height="56.00">` +
    `<title>iGARO status: ${word}</title><rect width="${w.toFixed(1)}" height="56" rx="28.0" fill="${colour}"/>` +
    `<g transform="translate(18 16) scale(1)" fill="none" stroke="#fff" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round">${ICONS[icon]}</g>` +
    `<path d="${d}" fill="#fff"/></svg>\n`;
  const out = resolve(root, `public/brand/status/status-${file}.svg`);
  if (check) {
    try {
      if (readFileSync(out, 'utf8') !== svg) drift = true;
    } catch {
      drift = true;
    }
  } else {
    mkdirSync(dirname(out), { recursive: true });
    writeFileSync(out, svg);
  }
}
if (drift) {
  process.stderr.write('Status badges differ from the generator. Run: node apps/web/scripts/gen-status-badges.mjs\n');
  process.exit(1);
}
