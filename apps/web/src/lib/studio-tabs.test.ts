import { describe, expect, it } from 'vitest';
import { STUDIO_TABS, nextTab } from './studio-tabs';

describe('studio tabs', () => {
  it('has Theme, ID card and Certificate in that order', () => {
    expect(STUDIO_TABS.map((t) => t.label)).toEqual(['Theme', 'ID card', 'Certificate']);
  });
  it('moves with the arrow keys and wraps', () => {
    expect(nextTab('theme', 'ArrowRight')).toBe('id');
    expect(nextTab('certificate', 'ArrowRight')).toBe('theme');
    expect(nextTab('theme', 'ArrowLeft')).toBe('certificate');
    expect(nextTab('id', 'Home')).toBe('theme');
    expect(nextTab('id', 'End')).toBe('certificate');
    expect(nextTab('id', 'Enter')).toBeNull();
  });
});
