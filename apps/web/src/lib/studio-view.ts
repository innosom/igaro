// View controls for the design editor (T-079, ADR 0054): zoom steps, and the announcements read out by screen readers.
// Zoom is a multiple of "fit" (1 = the preview fills its column); "actual" is the printed size on screen.

export const ZOOM_STEPS = [0.25, 0.5, 0.75, 1, 1.25, 1.5, 2, 3, 4] as const;
export type Zoom = number | 'actual';

export const MIN_ZOOM = ZOOM_STEPS[0];
export const MAX_ZOOM = ZOOM_STEPS[ZOOM_STEPS.length - 1]!;

/** One step in or out. From "actual" it starts from fit. Stays within 25%..400%. */
export function stepZoom(z: Zoom, dir: 1 | -1): number {
  const cur = z === 'actual' ? 1 : z;
  if (dir === 1) return ZOOM_STEPS.find((s) => s > cur + 1e-9) ?? MAX_ZOOM;
  return [...ZOOM_STEPS].reverse().find((s) => s < cur - 1e-9) ?? MIN_ZOOM;
}

/** Ctrl+scroll: up (negative deltaY) zooms in. */
export const wheelDir = (deltaY: number): 1 | -1 => (deltaY < 0 ? 1 : -1);

export const zoomLabel = (z: Zoom): string => (z === 'actual' ? 'Actual size' : `${Math.round(z * 100)}%`);

/** Width of the preview in CSS: a percentage of the column, or the physical size in millimetres. */
export function zoomWidth(z: Zoom, viewWidthMm: number): string {
  return z === 'actual' ? `${viewWidthMm}mm` : `${Math.round(z * 10000) / 100}%`;
}

/** Sentence for the aria-live region after an undo/redo ("Undone: move Holder name"). */
export const announceUndo = (label: string | null): string => (label ? `Undone: ${label}` : 'Nothing to undo');
export const announceRedo = (label: string | null): string => (label ? `Redone: ${label}` : 'Nothing to redo');
