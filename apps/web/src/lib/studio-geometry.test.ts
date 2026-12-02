import { describe, expect, it } from 'vitest';
import {
  alignBox,
  alignToBox,
  clampBox,
  guideLines,
  keyDelta,
  moveBox,
  nudgeBox,
  nudgeSize,
  pxToMm,
  resizeBox,
  snapBox,
  snapToGrid,
  type Box,
} from './studio-geometry';

const canvas = { width: 85.6, height: 54 };
const free = { grid: 0, guides: false, others: [] as Box[], canvas };

describe('grid and clamp', () => {
  it('snaps to the grid and rounds to 0.01 mm', () => {
    expect(snapToGrid(10.4, 1)).toBe(10);
    expect(snapToGrid(10.6, 1)).toBe(11);
    expect(snapToGrid(10.26, 0.5)).toBe(10.5);
    expect(snapToGrid(10.123456, 0)).toBe(10.12);
  });
  it('keeps a box inside the trim box', () => {
    expect(clampBox({ x: -5, y: 70, width: 20, height: 10 }, canvas)).toEqual({ x: 0, y: 44, width: 20, height: 10 });
    expect(clampBox({ x: 80, y: 0, width: 20, height: 10 }, canvas).x).toBe(65.6);
    const big = clampBox({ x: 0, y: 0, width: 500, height: 500 }, canvas);
    expect(big.width).toBe(85.6);
    expect(big.height).toBe(54);
  });
});

describe('move with snapping', () => {
  it('snaps to the grid when no guide is near', () => {
    const r = moveBox({ x: 10, y: 10, width: 20, height: 10 }, 5.3, 4.2, { ...free, grid: 1 });
    expect(r.box.x).toBe(15);
    expect(r.box.y).toBe(14);
  });
  it('snaps to another element edge and reports the line', () => {
    const other: Box = { x: 40, y: 5, width: 20, height: 10 };
    const r = moveBox({ x: 10, y: 30, width: 20, height: 10 }, 29.5, 0, { ...free, guides: true, others: [other] });
    expect(r.box.x).toBe(40); // left edge on the other's left edge
    expect(r.snap.vLines).toContain(40);
  });
  it('snaps to the centre line of the card', () => {
    const r = moveBox({ x: 10, y: 10, width: 20, height: 10 }, 22.5, 0, { ...free, guides: true });
    expect(r.box.x + r.box.width / 2).toBeCloseTo(42.8, 2);
  });
  it('snaps to the safe-area line', () => {
    expect(guideLines(canvas, []).xs).toContain(3);
    const r = moveBox({ x: 10, y: 10, width: 20, height: 10 }, -6.5, 0, { ...free, guides: true });
    expect(r.box.x).toBe(3);
  });
  it('does not snap when far from every line and the grid is off', () => {
    const s = snapBox({ x: 20.7, y: 17.3, width: 10, height: 4 }, { ...free, guides: true });
    expect(s.vLines).toEqual([]);
    expect(s.dx).toBe(0);
  });
  it('never leaves the card', () => {
    const r = moveBox({ x: 10, y: 10, width: 20, height: 10 }, 500, 500, free);
    expect(r.box.x + r.box.width).toBeLessThanOrEqual(85.6);
    expect(r.box.y + r.box.height).toBeLessThanOrEqual(54);
  });
});

describe('resize', () => {
  const start: Box = { x: 10, y: 10, width: 20, height: 10 };
  it('moves the bottom-right corner and keeps the opposite one', () => {
    const b = resizeBox(start, 'se', 5, 3, { ...free, grid: 1 });
    expect(b).toEqual({ x: 10, y: 10, width: 25, height: 13 });
  });
  it('moves the top-left corner and keeps the bottom-right', () => {
    const b = resizeBox(start, 'nw', -4, -2, free);
    expect(b.x + b.width).toBe(30);
    expect(b.y + b.height).toBe(20);
    expect(b.width).toBe(24);
  });
  it('has a minimum size', () => {
    const b = resizeBox(start, 'se', -100, -100, free);
    expect(b.width).toBeGreaterThanOrEqual(1);
    expect(b.height).toBeGreaterThanOrEqual(1);
  });
  it('keeps a square for the QR code (height equals width exactly)', () => {
    const b = resizeBox({ x: 10, y: 10, width: 22, height: 22 }, 'se', 6, 1, free, 1);
    expect(b.width).toBe(b.height);
    expect(b.width).toBeGreaterThanOrEqual(28);
  });
  it('keeps the 4:5 shape for the photo', () => {
    const b = resizeBox({ x: 5, y: 5, width: 20, height: 25 }, 'se', 4, 0, free, 1.25);
    expect(Math.abs(b.height - b.width * 1.25)).toBeLessThan(0.02);
  });
  it('is held inside the card', () => {
    const b = resizeBox(start, 'se', 500, 500, free);
    expect(b.x + b.width).toBeLessThanOrEqual(85.6 + 1e-9);
    expect(b.y + b.height).toBeLessThanOrEqual(54 + 1e-9);
  });
});

describe('align', () => {
  const b: Box = { x: 20, y: 20, width: 10, height: 6 };
  it('aligns to the safe area and the centre lines', () => {
    expect(alignBox(b, 'left', canvas).x).toBe(3);
    expect(alignBox(b, 'right', canvas).x).toBe(72.6);
    expect(alignBox(b, 'top', canvas).y).toBe(3);
    expect(alignBox(b, 'bottom', canvas).y).toBe(45);
    expect(alignBox(b, 'center', canvas).x).toBe(37.8);
    expect(alignBox(b, 'middle', canvas).y).toBe(24);
  });
  it('aligns to another element', () => {
    const t: Box = { x: 40, y: 10, width: 30, height: 20 };
    expect(alignToBox(b, t, 'left', canvas).x).toBe(40);
    expect(alignToBox(b, t, 'right', canvas).x).toBe(60);
    expect(alignToBox(b, t, 'center', canvas).x).toBe(50);
    expect(alignToBox(b, t, 'middle', canvas).y).toBe(17);
  });
});

describe('keyboard', () => {
  it('maps arrow keys to one grid step', () => {
    expect(keyDelta('ArrowRight', 2)).toEqual({ dx: 2, dy: 0 });
    expect(keyDelta('ArrowUp', 1)).toEqual({ dx: 0, dy: -1 });
    expect(keyDelta('ArrowLeft', 0)).toEqual({ dx: -0.5, dy: 0 });
    expect(keyDelta('a', 1)).toBeNull();
  });
  it('nudges and resizes inside the card', () => {
    expect(nudgeBox({ x: 1, y: 1, width: 10, height: 5 }, -3, -3, canvas)).toEqual({ x: 0, y: 0, width: 10, height: 5 });
    const s = nudgeSize({ x: 10, y: 10, width: 20, height: 20 }, 2, 0, canvas, 1);
    expect(s.width).toBe(22);
    expect(s.height).toBe(22);
    const t = nudgeSize({ x: 80, y: 10, width: 5, height: 5 }, 10, 0, canvas, null);
    expect(t.x + t.width).toBeLessThanOrEqual(85.6);
  });
  it('converts pointer pixels to millimetres', () => {
    expect(pxToMm(100, 600, 85.6)).toBeCloseTo(14.27, 2);
    expect(pxToMm(10, 0, 85.6)).toBe(0);
  });
});
