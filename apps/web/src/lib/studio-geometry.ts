// Geometry for the design editor (T-078): snapping, grid, drag, resize, align. Pure functions in millimetres, so they are
// unit-tested without a browser. Every result is rounded to 0.01 mm (the template format allows no more) and kept
// inside the trim box.

export interface Box {
  x: number;
  y: number;
  width: number;
  height: number;
}
export interface Size {
  width: number;
  height: number;
}

export const GRID_STEPS = [0.5, 1, 2, 5] as const;
export const DEFAULT_GRID = 1;
export const SNAP_THRESHOLD_MM = 1.2;
export const MIN_BOX_MM = 1;
/** The safe area: text and faces stay this far from the trim edge (also the bleed width, ADR 0049). */
export const SAFE_MARGIN_MM = 3;
export const BLEED_MM = 3;

export const round2 = (v: number): number => Math.round(v * 100) / 100;

export function snapToGrid(v: number, grid: number): number {
  return grid > 0 ? round2(Math.round(v / grid) * grid) : round2(v);
}

export function clampBox(b: Box, canvas: Size): Box {
  const width = round2(Math.min(Math.max(b.width, 0.01), canvas.width));
  const height = round2(Math.min(Math.max(b.height, 0.01), canvas.height));
  return {
    x: round2(Math.min(Math.max(b.x, 0), canvas.width - width)),
    y: round2(Math.min(Math.max(b.y, 0), canvas.height - height)),
    width,
    height,
  };
}

export interface SnapOptions {
  /** Grid step in mm; 0 turns grid snapping off. */
  grid: number;
  /** Snap to the canvas edges, centre lines, safe-area lines and the edges/centres of the other elements. */
  guides: boolean;
  others: readonly Box[];
  canvas: Size;
  threshold?: number;
}

export interface SnapResult {
  /** Offsets to add to the box so it lands on the nearest line (0 when nothing is near). */
  dx: number;
  dy: number;
  /** Lines that were hit, for drawing (mm). */
  vLines: number[];
  hLines: number[];
}

/** Candidate vertical (x) and horizontal (y) lines a box may snap to. */
export function guideLines(canvas: Size, others: readonly Box[]): { xs: number[]; ys: number[] } {
  const xs = [0, SAFE_MARGIN_MM, canvas.width / 2, canvas.width - SAFE_MARGIN_MM, canvas.width];
  const ys = [0, SAFE_MARGIN_MM, canvas.height / 2, canvas.height - SAFE_MARGIN_MM, canvas.height];
  for (const o of others) {
    xs.push(o.x, o.x + o.width / 2, o.x + o.width);
    ys.push(o.y, o.y + o.height / 2, o.y + o.height);
  }
  return { xs, ys };
}

function nearest(points: number[], lines: number[], threshold: number): { delta: number; line: number } | null {
  let best: { delta: number; line: number } | null = null;
  for (const p of points) {
    for (const l of lines) {
      const d = l - p;
      if (Math.abs(d) <= threshold && (best === null || Math.abs(d) < Math.abs(best.delta))) best = { delta: d, line: l };
    }
  }
  return best;
}

/** How far a box (a moving edge set) should shift to sit on a guide line; guides win over the grid when one is close. */
export function snapBox(b: Box, o: SnapOptions): SnapResult {
  const t = o.threshold ?? SNAP_THRESHOLD_MM;
  let dx = 0;
  let dy = 0;
  const vLines: number[] = [];
  const hLines: number[] = [];
  if (o.guides) {
    const { xs, ys } = guideLines(o.canvas, o.others);
    const sx = nearest([b.x, b.x + b.width / 2, b.x + b.width], xs, t);
    const sy = nearest([b.y, b.y + b.height / 2, b.y + b.height], ys, t);
    if (sx) {
      dx = sx.delta;
      vLines.push(sx.line);
    }
    if (sy) {
      dy = sy.delta;
      hLines.push(sy.line);
    }
  }
  if (o.grid > 0) {
    if (!vLines.length) dx = snapToGrid(b.x, o.grid) - b.x;
    if (!hLines.length) dy = snapToGrid(b.y, o.grid) - b.y;
  }
  return { dx, dy, vLines, hLines };
}

/** Move `start` by a pointer delta, then snap and clamp. */
export function moveBox(start: Box, dxMm: number, dyMm: number, o: SnapOptions): { box: Box; snap: SnapResult } {
  const raw = { ...start, x: start.x + dxMm, y: start.y + dyMm };
  const snap = snapBox(raw, o);
  const box = clampBox({ ...raw, x: raw.x + snap.dx, y: raw.y + snap.dy }, o.canvas);
  return { box, snap };
}

export type Handle = 'nw' | 'ne' | 'sw' | 'se';

/**
 * Resize from a corner. With `ratio` (height / width) the box keeps its shape (the QR is square, the photo is 4:5).
 * The opposite corner stays where it is.
 */
export function resizeBox(start: Box, handle: Handle, dxMm: number, dyMm: number, o: SnapOptions, ratio: number | null = null): Box {
  const left = handle === 'nw' || handle === 'sw';
  const top = handle === 'nw' || handle === 'ne';
  const anchorX = left ? start.x + start.width : start.x;
  const anchorY = top ? start.y + start.height : start.y;
  let movingX = (left ? start.x : start.x + start.width) + dxMm;
  let movingY = (top ? start.y : start.y + start.height) + dyMm;

  // Snap the moving corner (grid or guide).
  const probe: Box = { x: movingX, y: movingY, width: 0, height: 0 };
  const s = snapBox(probe, o);
  movingX += s.dx;
  movingY += s.dy;

  let width = Math.max(Math.abs(movingX - anchorX), MIN_BOX_MM);
  let height = Math.max(Math.abs(movingY - anchorY), MIN_BOX_MM);
  if (ratio !== null) {
    // Follow the larger movement so the box does not jump.
    const byWidth = width * ratio >= height ? width : height / ratio;
    width = byWidth;
    height = byWidth * ratio;
  }
  const x = left ? anchorX - width : anchorX;
  const y = top ? anchorY - height : anchorY;
  let box = { x, y, width, height };
  // Keep inside the canvas by shrinking (never by moving the anchor).
  const maxW = left ? anchorX : o.canvas.width - anchorX;
  const maxH = top ? anchorY : o.canvas.height - anchorY;
  const f = Math.min(1, maxW / box.width, maxH / box.height);
  if (f < 1) {
    box = {
      x: left ? anchorX - box.width * f : anchorX,
      y: top ? anchorY - box.height * f : anchorY,
      width: box.width * f,
      height: box.height * f,
    };
  }
  return clampBox(box, o.canvas);
}

export type Align = 'left' | 'center' | 'right' | 'top' | 'middle' | 'bottom';
export const ALIGNS: readonly Align[] = ['left', 'center', 'right', 'top', 'middle', 'bottom'];

/** Align one box to the safe area (left/right/top/bottom) or to the centre lines of the canvas. */
export function alignBox(b: Box, align: Align, canvas: Size, margin = SAFE_MARGIN_MM): Box {
  switch (align) {
    case 'left':
      return clampBox({ ...b, x: margin }, canvas);
    case 'right':
      return clampBox({ ...b, x: canvas.width - margin - b.width }, canvas);
    case 'center':
      return clampBox({ ...b, x: (canvas.width - b.width) / 2 }, canvas);
    case 'top':
      return clampBox({ ...b, y: margin }, canvas);
    case 'bottom':
      return clampBox({ ...b, y: canvas.height - margin - b.height }, canvas);
    case 'middle':
      return clampBox({ ...b, y: (canvas.height - b.height) / 2 }, canvas);
  }
}

/** Align a box to another element's edge or centre (used for "align to selection"). */
export function alignToBox(b: Box, target: Box, align: Align, canvas: Size): Box {
  switch (align) {
    case 'left':
      return clampBox({ ...b, x: target.x }, canvas);
    case 'right':
      return clampBox({ ...b, x: target.x + target.width - b.width }, canvas);
    case 'center':
      return clampBox({ ...b, x: target.x + (target.width - b.width) / 2 }, canvas);
    case 'top':
      return clampBox({ ...b, y: target.y }, canvas);
    case 'bottom':
      return clampBox({ ...b, y: target.y + target.height - b.height }, canvas);
    case 'middle':
      return clampBox({ ...b, y: target.y + (target.height - b.height) / 2 }, canvas);
  }
}

/** Arrow keys move by one grid step (or 0.5 mm with no grid); Shift resizes instead of moving. */
export function keyDelta(key: string, grid: number): { dx: number; dy: number } | null {
  const step = grid > 0 ? grid : 0.5;
  switch (key) {
    case 'ArrowLeft':
      return { dx: -step, dy: 0 };
    case 'ArrowRight':
      return { dx: step, dy: 0 };
    case 'ArrowUp':
      return { dx: 0, dy: -step };
    case 'ArrowDown':
      return { dx: 0, dy: step };
    default:
      return null;
  }
}

/** Keyboard move: no snapping to guides (the step is the grid), clamped. */
export function nudgeBox(b: Box, dx: number, dy: number, canvas: Size): Box {
  return clampBox({ ...b, x: b.x + dx, y: b.y + dy }, canvas);
}

/** Keyboard resize from the bottom-right corner, keeping the ratio when one is required. */
export function nudgeSize(b: Box, dw: number, dh: number, canvas: Size, ratio: number | null): Box {
  let width = Math.max(b.width + dw, MIN_BOX_MM);
  let height = Math.max(b.height + dh, MIN_BOX_MM);
  if (ratio !== null) {
    width = Math.max(b.width + (dw !== 0 ? dw : dh / ratio), MIN_BOX_MM);
    height = width * ratio;
  }
  const f = Math.min(1, (canvas.width - b.x) / width, (canvas.height - b.y) / height);
  return clampBox({ ...b, width: width * f, height: height * f }, canvas);
}

/** Viewport conversion: a pointer movement in CSS pixels to millimetres for an SVG drawn `pxWidth` wide for `mmWidth`. */
export const pxToMm = (px: number, pxWidth: number, mmWidth: number): number => (pxWidth > 0 ? (px * mmWidth) / pxWidth : 0);
