import { describe, expect, it } from 'vitest';
import { ghostFontSize } from './studio';

// An empty slot's placeholder label must fit inside its own box (it used to run over the element beside it).
describe('ghostFontSize', () => {
  it('shrinks the label to fit a narrow logo slot', () => {
    const label = 'Logo (empty)';
    const width = 12;
    const size = ghostFontSize(label, width, 12);
    expect(label.length * size * 0.55).toBeLessThanOrEqual(width);
  });
  it('never exceeds 2.4 mm or half the box height', () => {
    expect(ghostFontSize('Logo', 80, 40)).toBe(2.4);
    expect(ghostFontSize('Logo', 80, 3)).toBe(1.5);
  });
  it('has a readable floor for tiny boxes (the canvas clips the rest)', () => {
    expect(ghostFontSize('A very long placeholder label', 2, 2)).toBe(0.8);
  });
});
