import { describe, expect, it } from 'vitest';
import { cloneTemplate, getBuiltIn, type Template } from '@igaro/card-design/browser';
import {
  alignMany,
  applyBoxes,
  boxOf,
  cycleId,
  distribute,
  marqueeSelect,
  movable,
  pruneSelection,
  rectFromPoints,
  reorder,
  selectAll,
  toggleId,
  toggleLock,
  translateGroup,
  unionBox,
  type Placed,
} from './studio-arrange';

const canvas = { width: 85.6, height: 54 };
const tpl = (): Template => cloneTemplate(getBuiltIn('id-classic')!.template);
const order = (t: Template): string[] => t.front.elements.map((e) => e.id);
const P = (id: string, x: number, y: number, w: number, h: number): Placed => ({ id, box: { x, y, width: w, height: h } });

describe('stacking order', () => {
  it('bring forward and send backward swap with the neighbour', () => {
    const t = tpl();
    const ids = order(t);
    const fwd = reorder(t, 'front', [ids[1]!], 'forward');
    expect(order(fwd).slice(0, 3)).toEqual([ids[0], ids[2], ids[1]]);
    const back = reorder(fwd, 'front', [ids[1]!], 'backward');
    expect(order(back)).toEqual(ids);
  });
  it('front and back move the selection to the ends keeping its inner order', () => {
    const t = tpl();
    const ids = order(t);
    const f = reorder(t, 'front', [ids[1]!, ids[3]!], 'front');
    expect(order(f).slice(-2)).toEqual([ids[1], ids[3]]);
    const b = reorder(t, 'front', [ids[2]!, ids[4]!], 'back');
    expect(order(b).slice(0, 2)).toEqual([ids[2], ids[4]]);
    expect(order(b).sort()).toEqual([...ids].sort());
  });
  it('a block of selected elements moves one place as a block, and the ends do nothing', () => {
    const t = tpl();
    const ids = order(t);
    const r = reorder(t, 'front', [ids[1]!, ids[2]!], 'forward');
    expect(order(r).slice(0, 4)).toEqual([ids[0], ids[3], ids[1], ids[2]]);
    expect(reorder(t, 'front', [ids.at(-1)!], 'forward')).toBe(t);
    expect(reorder(t, 'front', [ids[0]!], 'backward')).toBe(t);
    expect(reorder(t, 'front', [ids[0]!], 'back')).toBe(t);
    expect(reorder(t, 'front', [ids.at(-1)!], 'front')).toBe(t);
  });
  it('never changes positions or sizes', () => {
    const t = tpl();
    const r = reorder(t, 'front', [order(t)[0]!], 'front');
    for (const e of r.front.elements) expect(boxOf(e)).toEqual(boxOf(t.front.elements.find((x) => x.id === e.id)!));
  });
});

describe('align', () => {
  it('one box aligns to the card (safe area edges, centre lines)', () => {
    const [a] = alignMany([P('a', 20, 20, 10, 10)], 'left', canvas);
    expect(a!.box.x).toBe(3);
    expect(alignMany([P('a', 20, 20, 10, 10)], 'center', canvas)[0]!.box.x).toBeCloseTo(37.8, 5);
    expect(alignMany([P('a', 20, 20, 10, 10)], 'bottom', canvas)[0]!.box.y).toBe(41);
  });
  it('several boxes align to the edges of the whole selection', () => {
    const items = [P('a', 10, 5, 10, 10), P('b', 30, 20, 20, 8), P('c', 25, 40, 5, 5)];
    const u = unionBox(items.map((i) => i.box));
    expect(u).toEqual({ x: 10, y: 5, width: 40, height: 40 });
    expect(alignMany(items, 'left', canvas).map((i) => i.box.x)).toEqual([10, 10, 10]);
    expect(alignMany(items, 'right', canvas).map((i) => i.box.x)).toEqual([40, 30, 45]);
    expect(alignMany(items, 'center', canvas).map((i) => i.box.x)).toEqual([25, 20, 27.5]);
    expect(alignMany(items, 'top', canvas).map((i) => i.box.y)).toEqual([5, 5, 5]);
    expect(alignMany(items, 'bottom', canvas).map((i) => i.box.y)).toEqual([35, 37, 40]);
    expect(alignMany(items, 'middle', canvas).map((i) => i.box.y)).toEqual([20, 21, 22.5]);
  });
  it('keeps every size', () => {
    const items = [P('a', 10, 5, 10, 12.5), P('b', 30, 20, 20, 8)];
    for (const r of alignMany(items, 'right', canvas)) {
      const o = items.find((i) => i.id === r.id)!;
      expect([r.box.width, r.box.height]).toEqual([o.box.width, o.box.height]);
    }
  });
});

describe('distribute', () => {
  it('spaces three boxes with equal gaps, keeping the outer two', () => {
    const r = distribute([P('a', 0, 0, 10, 5), P('b', 12, 0, 10, 5), P('c', 50, 0, 10, 5)], 'horizontal', canvas);
    const x = (id: string) => r.find((i) => i.id === id)!.box.x;
    expect(x('a')).toBe(0);
    expect(x('c')).toBe(50);
    expect(x('b')).toBe(25); // gaps of 15 mm
  });
  it('works by position, not by the order given, and vertically', () => {
    const r = distribute([P('c', 0, 40, 5, 10), P('a', 0, 0, 5, 10), P('b', 0, 5, 5, 10)], 'vertical', canvas);
    expect(r.map((i) => [i.id, i.box.y])).toEqual([
      ['c', 40],
      ['a', 0],
      ['b', 20],
    ]);
  });
  it('needs three; fewer are left alone', () => {
    const two = [P('a', 0, 0, 10, 5), P('b', 12, 0, 10, 5)];
    expect(distribute(two, 'horizontal', canvas)).toEqual(two);
  });
});

describe('selection', () => {
  it('shift+click toggles, select all, prune', () => {
    expect(toggleId(['a'], 'b')).toEqual(['a', 'b']);
    expect(toggleId(['a', 'b'], 'a')).toEqual(['b']);
    const t = tpl();
    expect(selectAll(t, 'front')).toEqual(order(t));
    const sel = ['x-missing', order(t)[0]!];
    expect(pruneSelection(sel, t, 'front')).toEqual([order(t)[0]]);
    const same = [order(t)[0]!];
    expect(pruneSelection(same, t, 'front')).toBe(same);
  });
  it('marquee selects what it touches; shift adds', () => {
    const t = tpl();
    const els = t.front.elements;
    const all = marqueeSelect(els, rectFromPoints(-5, -5, 100, 100));
    expect(all).toHaveLength(els.length);
    const e0 = els[0]!;
    const one = marqueeSelect(els, { x: e0.x + 0.1, y: e0.y + 0.1, width: 0.2, height: 0.2 });
    expect(one).toContain(e0.id);
    expect(marqueeSelect(els, rectFromPoints(0, 0, 0.001, 0.001), ['keep'], true)).toContain('keep');
    expect(rectFromPoints(10, 10, 4, 2)).toEqual({ x: 4, y: 2, width: 6, height: 8 });
  });
  it('Tab cycles forward and back; without wrap it lets focus leave at the ends', () => {
    const ids = ['a', 'b', 'c'];
    expect(cycleId(ids, 'a', 1)).toBe('b');
    expect(cycleId(ids, 'b', -1)).toBe('a');
    expect(cycleId(ids, 'c', 1)).toBeNull();
    expect(cycleId(ids, 'a', -1)).toBeNull();
    expect(cycleId(ids, 'c', 1, true)).toBe('a');
    expect(cycleId(ids, 'a', -1, true)).toBe('c');
    expect(cycleId(ids, null, 1)).toBe('a');
    expect(cycleId(ids, null, -1)).toBe('c');
    expect(cycleId([], null, 1)).toBeNull();
  });
});

describe('moving and locking', () => {
  it('moves a group together and stops it at the card edge without squeezing it', () => {
    const g = [P('a', 10, 10, 10, 10), P('b', 60, 10, 10, 10)];
    const r = translateGroup(g, 30, 0, canvas);
    expect(r.map((i) => i.box.x)).toEqual([25.6, 75.6]); // b stops at the right edge (85.6), a keeps its 50 mm gap
    expect(r[1]!.box.x - r[0]!.box.x).toBeCloseTo(50, 5);
    expect(translateGroup(g, -50, -50, canvas).map((i) => [i.box.x, i.box.y])).toEqual([
      [0, 0],
      [50, 0],
    ]);
  });
  it('locked elements are not movable', () => {
    const t = tpl();
    const ids = order(t);
    const m = movable(t, 'front', ids.slice(0, 3), new Set([ids[1]!]));
    expect(m.map((i) => i.id)).toEqual([ids[0], ids[2]]);
  });
  it('lock toggles: lock all, or unlock when all are locked', () => {
    const a = toggleLock(new Set(), ['x', 'y']);
    expect([...a].sort()).toEqual(['x', 'y']);
    expect(toggleLock(a, ['x', 'y']).size).toBe(0);
    expect([...toggleLock(new Set(['x']), ['x', 'y'])].sort()).toEqual(['x', 'y']);
  });
  it('applyBoxes only touches changed elements', () => {
    const t = tpl();
    const e = t.front.elements[0]!;
    expect(applyBoxes(t, 'front', [{ id: e.id, box: boxOf(e) }])).toBe(t);
    const moved = applyBoxes(t, 'front', [{ id: e.id, box: { ...boxOf(e), x: e.x + 1 } }]);
    expect(moved.front.elements[0]!.x).toBe(e.x + 1);
    expect(moved.front.elements[1]).toBe(t.front.elements[1]);
  });
});
