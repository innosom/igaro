// Built-in layouts without a logo (T-147, ADR 0052): the header texts close the empty logo space.
import { describe, expect, it } from 'vitest';
import { BUILT_INS, cloneTemplate, matchBuiltIn, layoutTemplate, type CardData, type CardTheme, type Template } from './index.js';

const theme: CardTheme = {
  primaryColor: '#1d4ed8',
  secondaryColor: '#0f172a',
  accentColor: '#b45309',
  textColor: '#111111',
  backgroundColor: '#ffffff',
  headingFont: 'montserrat',
  bodyFont: 'noto-sans',
};
const data: CardData = {
  institutionName: 'Example University',
  cardTitle: 'Student ID',
  typeName: 'Student ID',
  holderName: 'Ada Lovelace',
  idNumber: 'S-1001',
  credentialNumber: 'IG-2026-000001',
  issuedAt: '2026-11-26T10:00:00.000Z',
  expiresAt: '2027-11-26T10:00:00.000Z',
  attributes: { program: 'BSc Mathematics' },
  attributeLabels: {},
  verifyHost: 'verify.igaro.app',
  has: { logo: true, logoDark: false, photo: true },
};
const builtIn = (id: string): Template => cloneTemplate(BUILT_INS.find((b) => b.id === id)!.template);
const has = (logo: boolean, logoDark: boolean): CardData => ({ ...data, has: { logo, logoDark, photo: true } });
const find = (d: CardData, id: string, el: string, builtInId: string | null) =>
  layoutTemplate(builtIn(id), theme, d, { builtInId }).front.find((p) => p.id === el)!;

describe('built-in layouts without a logo (T-147)', () => {
  for (const b of BUILT_INS) {
    it(`${b.id}: with a logo or only a dark logo nothing moves`, () => {
      for (const d of [has(true, false), has(false, true), has(true, true)]) {
        expect(layoutTemplate(b.template, theme, d, { builtInId: b.id })).toEqual(layoutTemplate(b.template, theme, d));
      }
    });
  }
  const shifted: [string, number, number][] = [
    ['id-classic', 3, 79],
    ['id-portrait', 3, 49],
    ['cert-portrait', 10, 190],
    ['cert-classic', 20, 257],
  ];
  for (const [id, x, width] of shifted) {
    it(`${id}: without a logo name and title use the freed space`, () => {
      for (const el of ['institution-name', 'card-title']) {
        const p = find(has(false, false), id, el, id);
        expect(p.x).toBe(x);
        expect(p.width).toBe(width);
      }
    });
  }
  for (const id of ['id-band', 'cert-modern']) {
    it(`${id}: unchanged without a logo`, () => {
      const d = has(false, false);
      expect(layoutTemplate(builtIn(id), theme, d, { builtInId: id })).toEqual(layoutTemplate(builtIn(id), theme, d));
    });
  }
  it('an unchanged copy of each built-in equals the built-in drawing without a logo (T-148 B)', () => {
    const d = has(false, false);
    for (const b of BUILT_INS) {
      const copy = JSON.parse(JSON.stringify(b.template)) as Template;
      expect(matchBuiltIn(copy)).toBe(b.id);
      expect(layoutTemplate(copy, theme, d)).toEqual(layoutTemplate(b.template, theme, d, { builtInId: b.id }));
    }
  });
  it('a copy with one changed value is drawn exactly as saved', () => {
    const t = builtIn('cert-classic');
    t.front.elements[0] = { ...t.front.elements[0]!, y: t.front.elements[0]!.y + 1 };
    expect(matchBuiltIn(t)).toBeNull();
    expect(layoutTemplate(t, theme, has(false, false)).front.find((p) => p.id === 'institution-name')!.x).toBe(55);
  });
  it('with a logo of either kind a copy does not move', () => {
    for (const b of BUILT_INS) {
      const copy = JSON.parse(JSON.stringify(b.template)) as Template;
      expect(layoutTemplate(copy, theme, has(true, false))).toEqual(layoutTemplate(b.template, theme, has(true, false)));
    }
  });
  it('a long institution name still fits in the wider box', () => {
    const d = { ...has(false, false), institutionName: 'The Very Long Named International University of Applied Sciences and Arts' };
    const p = find(d, 'id-classic', 'institution-name', 'id-classic');
    expect(p.x + p.width).toBeLessThanOrEqual(85.6);
  });
});
