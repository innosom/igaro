import { describe, expect, it } from 'vitest';
import { QR_MODULES, anchorX, baselineY, fitName, fitText, gridSpacing, previewQrModules } from './studio-render';

describe('fitText', () => {
  it('leaves text that fits alone', () => {
    const f = fitText(['Alex Sample'], 40, 8, 10, 6, 1);
    expect(f).toEqual({ size: 10, lines: ['Alex Sample'], truncated: false });
  });
  it('shrinks before it truncates, never below the minimum', () => {
    const long = 'Alexandria Montgomery-Featherstonehaugh';
    const f = fitText([long], 30, 6, 12, 7.2, 1);
    expect(f.size).toBeLessThan(12);
    expect(f.size).toBeGreaterThanOrEqual(7.2);
  });
  it('truncates with an ellipsis once at the minimum size', () => {
    const f = fitText(['A very long holder name that cannot fit in this little box'], 20, 5, 12, 7.2, 1);
    expect(f.truncated).toBe(true);
    expect(f.lines[0]!.endsWith('…')).toBe(true);
    expect(f.size).toBe(7.2);
  });
  it('cuts lines past the maximum number of lines', () => {
    const f = fitText(['a', 'b', 'c', 'd'], 40, 40, 8, 5, 2);
    expect(f.lines).toEqual(['a', 'b']);
  });
});

describe('text placement', () => {
  it('anchors left, centre and right', () => {
    expect(anchorX(10, 40, 'left')).toEqual({ x: 10.4, anchor: 'start' });
    expect(anchorX(10, 40, 'center')).toEqual({ x: 30, anchor: 'middle' });
    expect(anchorX(10, 40, 'right')).toEqual({ x: 49.6, anchor: 'end' });
  });
  it('puts top, middle and bottom lines in order inside the box', () => {
    const top = baselineY(10, 20, 10, 1, 0, 'top');
    const mid = baselineY(10, 20, 10, 1, 0, 'middle');
    const bot = baselineY(10, 20, 10, 1, 0, 'bottom');
    expect(top).toBeLessThan(mid);
    expect(mid).toBeLessThan(bot);
    expect(bot).toBeLessThanOrEqual(30);
    expect(baselineY(10, 20, 10, 2, 1, 'top')).toBeGreaterThan(baselineY(10, 20, 10, 2, 0, 'top'));
  });
});

describe('preview QR pattern', () => {
  it('is a fixed 25 x 25 decoration with three finder squares, not a code', () => {
    const m = previewQrModules();
    expect(m).toHaveLength(QR_MODULES);
    expect(m.every((r) => r.length === QR_MODULES)).toBe(true);
    expect(m[0]![0]).toBe(true);
    expect(m[0]![QR_MODULES - 1]).toBe(true);
    expect(m[QR_MODULES - 1]![0]).toBe(true);
    expect(JSON.stringify(previewQrModules())).toBe(JSON.stringify(m));
  });
});

describe('grid density', () => {
  it('widens the spacing so lines stay readable', () => {
    expect(gridSpacing(1, 6)).toBe(1);
    expect(gridSpacing(0.5, 2.4)).toBe(2.5);
    expect(gridSpacing(0, 6)).toBe(0);
  });
});

describe('fitName (T-112)', () => {
  const names = ['Ada Lovelace', 'Abdikadir Abdi Ismail Hassan', 'Maria Fernanda de los Angeles Gonzalez', 'Christopher Alexander Montgomery Wellington-Smythe Jr'];
  for (const n of names) {
    it(`never truncates a ${n.length}-character name in the id-classic name box`, () => {
      const f = fitName(n, 33.2, 9, 11, 6.6, 3);
      expect(f.truncated).toBe(false);
      expect(f.lines.join(' ')).toBe(n);
      expect(f.size).toBeGreaterThanOrEqual(6.6);
    });
  }
  it('keeps one line at the designed size when it fits', () => {
    expect(fitName('Ada Lovelace', 33.2, 9, 11, 6.6, 3)).toMatchObject({ size: 11, lines: ['Ada Lovelace'] });
  });
  it('wraps at spaces, never mid-word', () => {
    const full = 'Abdikadir Abdi Ismail Hassan Mohamed Warsame';
    const f = fitName(full, 33.2, 9, 11, 6.6, 3);
    expect(f.lines.length).toBeGreaterThan(1);
    expect(f.lines.join(' ')).toBe(full);
  });
  it('uses an ellipsis only as a last resort for very long names', () => {
    const f = fitName(`${'X'.repeat(25)} ${'Y'.repeat(25)} ${'Z'.repeat(40)}`, 33.2, 9, 11, 6.6, 3);
    expect(f.truncated).toBe(true);
    expect(f.lines[f.lines.length - 1]!.endsWith('…')).toBe(true);
  });
});
