import { describe, expect, it } from 'vitest';
import { MAX_ZOOM, MIN_ZOOM, announceRedo, announceUndo, stepZoom, wheelDir, zoomLabel, zoomWidth } from './studio-view';

describe('zoom', () => {
  it('steps through the list and stops at the ends', () => {
    expect(stepZoom(1, 1)).toBe(1.25);
    expect(stepZoom(1, -1)).toBe(0.75);
    expect(stepZoom(MAX_ZOOM, 1)).toBe(MAX_ZOOM);
    expect(stepZoom(MIN_ZOOM, -1)).toBe(MIN_ZOOM);
    expect(stepZoom(1.1, 1)).toBe(1.25);
    expect(stepZoom('actual', 1)).toBe(1.25);
  });
  it('wheel up zooms in', () => {
    expect(wheelDir(-120)).toBe(1);
    expect(wheelDir(120)).toBe(-1);
  });
  it('labels and widths', () => {
    expect(zoomLabel(1.5)).toBe('150%');
    expect(zoomLabel('actual')).toBe('Actual size');
    expect(zoomWidth(1, 91.6)).toBe('100%');
    expect(zoomWidth(0.25, 91.6)).toBe('25%');
    expect(zoomWidth('actual', 91.6)).toBe('91.6mm');
  });
  it('announces', () => {
    expect(announceUndo('move Holder name')).toBe('Undone: move Holder name');
    expect(announceUndo(null)).toBe('Nothing to undo');
    expect(announceRedo('delete Logo')).toBe('Redone: delete Logo');
  });
});
