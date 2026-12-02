// Selection, stacking order, align and distribute for the design editor (T-079, ADR 0054). Pure functions in millimetres.
// Element order in the template is the stacking order (first = back). Only positions change here, never sizes, so the QR
// stays square and the photo stays 4:5. The renderer always draws the QR last, whatever its place in the list.
import type { Element, Template } from '@igaro/card-design/browser';
import { alignBox, alignToBox, clampBox, round2, type Align, type Box, type Size } from './studio-geometry';
import { getSide, setElementBox, type SideName } from './studio';

export interface Placed {
  id: string;
  box: Box;
}

export const boxOf = (e: Pick<Element, 'x' | 'y' | 'width' | 'height'>): Box => ({ x: e.x, y: e.y, width: e.width, height: e.height });

// ---- Selection ----

/** Click adds nothing; Shift+click toggles one id in the selection. */
export function toggleId(selected: readonly string[], id: string): string[] {
  return selected.includes(id) ? selected.filter((s) => s !== id) : [...selected, id];
}

export const selectAll = (t: Template, side: SideName): string[] => (getSide(t, side)?.elements ?? []).map((e) => e.id);

/** Drop ids that no longer exist (after undo, delete, a side switch). Returns the same array when nothing changed. */
export function pruneSelection(selected: readonly string[], t: Template, side: SideName): string[] {
  const have = new Set(selectAll(t, side));
  const next = selected.filter((id) => have.has(id));
  return next.length === selected.length ? (selected as string[]) : next;
}

export const boxesIntersect = (a: Box, b: Box): boolean => a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height;

/** Normalise a drag from any corner into a box. */
export function rectFromPoints(x1: number, y1: number, x2: number, y2: number): Box {
  return { x: Math.min(x1, x2), y: Math.min(y1, y2), width: Math.abs(x2 - x1), height: Math.abs(y2 - y1) };
}

/** Ids of the elements the marquee touches. With `add`, the previous selection is kept (Shift+marquee). */
export function marqueeSelect(elements: readonly Element[], marquee: Box, previous: readonly string[] = [], add = false): string[] {
  const hit = elements.filter((e) => boxesIntersect(boxOf(e), marquee)).map((e) => e.id);
  return add ? [...new Set([...previous, ...hit])] : hit;
}

/**
 * Next or previous element for Tab / Shift+Tab. Without `wrap`, going past either end returns null so the browser can move
 * focus out of the editor (no keyboard trap).
 */
export function cycleId(ids: readonly string[], current: string | null, dir: 1 | -1, wrap = false): string | null {
  if (ids.length === 0) return null;
  const i = current === null ? -1 : ids.indexOf(current);
  if (i === -1) return dir === 1 ? ids[0]! : ids[ids.length - 1]!;
  const n = i + dir;
  if (n < 0 || n >= ids.length) return wrap ? ids[(n + ids.length) % ids.length]! : null;
  return ids[n]!;
}

// ---- Stacking order ----

export type Stack = 'forward' | 'backward' | 'front' | 'back';

/** Reorder the selected elements on one side. Returns the same template when nothing would change. */
export function reorder(t: Template, side: SideName, ids: readonly string[], how: Stack): Template {
  const s = getSide(t, side);
  if (!s) return t;
  const sel = new Set(ids);
  const els = [...s.elements];
  const n = els.length;
  if (how === 'front' || how === 'back') {
    const a = els.filter((e) => !sel.has(e.id));
    const b = els.filter((e) => sel.has(e.id));
    const next = how === 'front' ? [...a, ...b] : [...b, ...a];
    if (next.every((e, i) => e === els[i])) return t;
    return withElements(t, side, next);
  }
  let changed = false;
  if (how === 'forward') {
    for (let i = n - 2; i >= 0; i--) {
      if (sel.has(els[i]!.id) && !sel.has(els[i + 1]!.id)) {
        [els[i], els[i + 1]] = [els[i + 1]!, els[i]!];
        changed = true;
      }
    }
  } else {
    for (let i = 1; i < n; i++) {
      if (sel.has(els[i]!.id) && !sel.has(els[i - 1]!.id)) {
        [els[i], els[i - 1]] = [els[i - 1]!, els[i]!];
        changed = true;
      }
    }
  }
  return changed ? withElements(t, side, els) : t;
}

function withElements(t: Template, side: SideName, elements: Element[]): Template {
  return side === 'front' ? { ...t, front: { ...t.front, elements } } : t.back ? { ...t, back: { ...t.back, elements } } : t;
}

// ---- Align and distribute ----

export const unionBox = (boxes: readonly Box[]): Box => {
  const x = Math.min(...boxes.map((b) => b.x));
  const y = Math.min(...boxes.map((b) => b.y));
  const r = Math.max(...boxes.map((b) => b.x + b.width));
  const bt = Math.max(...boxes.map((b) => b.y + b.height));
  return { x, y, width: r - x, height: bt - y };
};

/**
 * Align. With one box: to the card (left/right/top/bottom to the safe area, centre to the middle). With two or more: to the
 * edges or centre lines of the whole selection. Only positions change.
 */
export function alignMany(items: readonly Placed[], align: Align, canvas: Size): Placed[] {
  if (items.length === 0) return [];
  if (items.length === 1) return [{ id: items[0]!.id, box: alignBox(items[0]!.box, align, canvas) }];
  const target = unionBox(items.map((i) => i.box));
  return items.map((i) => ({ id: i.id, box: alignToBox(i.box, target, align, canvas) }));
}

export type Axis = 'horizontal' | 'vertical';

/** Equal gaps between three or more boxes along an axis; the two outermost stay where they are. Fewer than three: unchanged. */
export function distribute(items: readonly Placed[], axis: Axis, canvas: Size): Placed[] {
  if (items.length < 3) return items.map((i) => ({ ...i }));
  const h = axis === 'horizontal';
  const pos = (b: Box): number => (h ? b.x : b.y);
  const len = (b: Box): number => (h ? b.width : b.height);
  const sorted = [...items].sort((a, b) => pos(a.box) - pos(b.box));
  const first = sorted[0]!.box;
  const last = sorted[sorted.length - 1]!.box;
  const span = pos(last) + len(last) - pos(first);
  const gap = (span - sorted.reduce((s, i) => s + len(i.box), 0)) / (sorted.length - 1);
  let cursor = pos(first);
  const out = new Map<string, Box>();
  for (const it of sorted) {
    const b = h ? { ...it.box, x: round2(cursor) } : { ...it.box, y: round2(cursor) };
    out.set(it.id, clampBox(b, canvas));
    cursor += len(it.box) + gap;
  }
  return items.map((i) => ({ id: i.id, box: out.get(i.id)! }));
}

// ---- Moving ----

/** Move boxes together by (dx, dy), stopping the whole group at the card edge so they keep their places relative to each other. */
export function translateGroup(items: readonly Placed[], dx: number, dy: number, canvas: Size): Placed[] {
  if (items.length === 0) return [];
  const u = unionBox(items.map((i) => i.box));
  const cx = Math.min(Math.max(dx, -u.x), canvas.width - (u.x + u.width));
  const cy = Math.min(Math.max(dy, -u.y), canvas.height - (u.y + u.height));
  return items.map((i) => ({ id: i.id, box: { ...i.box, x: round2(i.box.x + cx), y: round2(i.box.y + cy) } }));
}

/** Write boxes back into the template (one new template object). Unchanged boxes keep the old element. */
export function applyBoxes(t: Template, side: SideName, items: readonly Placed[]): Template {
  let next = t;
  const els = getSide(t, side)?.elements ?? [];
  for (const it of items) {
    const e = els.find((x) => x.id === it.id);
    if (!e) continue;
    const b = boxOf(e);
    if (b.x === it.box.x && b.y === it.box.y && b.width === it.box.width && b.height === it.box.height) continue;
    next = setElementBox(next, side, it.id, it.box);
  }
  return next;
}

/** The placed boxes of the unlocked selected elements. Locked elements never move. */
export function movable(t: Template, side: SideName, ids: readonly string[], locked: ReadonlySet<string>): Placed[] {
  const sel = new Set(ids);
  return (getSide(t, side)?.elements ?? []).filter((e) => sel.has(e.id) && !locked.has(e.id)).map((e) => ({ id: e.id, box: boxOf(e) }));
}

/** Lock toggle: if every selected element is locked, unlock them; otherwise lock all of them. */
export function toggleLock(locked: ReadonlySet<string>, ids: readonly string[]): Set<string> {
  const next = new Set(locked);
  const allLocked = ids.length > 0 && ids.every((id) => locked.has(id));
  for (const id of ids) {
    if (allLocked) next.delete(id);
    else next.add(id);
  }
  return next;
}
