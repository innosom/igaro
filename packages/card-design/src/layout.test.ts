// Layout engine tests (T-077, ADR 0052 (b)): pure data in, positioned boxes out.
import { describe, expect, it } from 'vitest';
import { BUILT_INS, cloneTemplate, formatDate, layoutTemplate, minFitSize, type CardData, type CardTheme, type Template } from './index.js';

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
  attributes: { program: 'BSc Mathematics', faculty: 'Science' },
  attributeLabels: { program: 'Programme' },
  verifyHost: 'verify.igaro.app',
  has: { logo: true, logoDark: false, photo: true },
};
const builtIn = (id: string): Template => cloneTemplate(BUILT_INS.find((b) => b.id === id)!.template);

describe('layout engine', () => {
  for (const b of BUILT_INS) {
    it(`snapshot of the default theme layout: ${b.id}`, () => {
      expect(layoutTemplate(b.template, theme, data)).toMatchSnapshot();
    });
  }

  it('is deterministic and does not touch the template', () => {
    const t = builtIn('cert-classic');
    const before = JSON.stringify(t);
    expect(JSON.stringify(layoutTemplate(t, theme, data))).toBe(JSON.stringify(layoutTemplate(t, theme, data)));
    expect(JSON.stringify(t)).toBe(before);
  });

  it('resolves theme references and fonts: heading and body come from the theme', () => {
    const l = layoutTemplate(builtIn('id-classic'), theme, data);
    const name = l.front.find((p) => p.kind === 'text' && p.id === 'holder-name');
    expect(name).toMatchObject({ font: 'montserrat', color: '#111111', weight: 700, size: 11, minSize: 6.6 });
    const inst = l.front.find((p) => p.kind === 'text' && p.id === 'institution-name');
    expect(inst).toMatchObject({ color: '#ffffff' }); // on-colour of #1d4ed8
    expect(l.front.find((p) => p.kind === 'rect' && p.id === 'header')).toMatchObject({ fill: '#1d4ed8' });
    const body = l.front.find((p) => p.kind === 'text' && p.id === 'type-name');
    expect(body).toMatchObject({ font: 'noto-sans', fontChain: ['noto-sans', 'amiri'] });
  });

  it('the QR is always last on the front, never on the back, and a hidden flag does not remove it', () => {
    const t = builtIn('id-classic');
    t.front.elements = [t.front.elements.find((e) => e.type === 'qr')!, ...t.front.elements.filter((e) => e.type !== 'qr')];
    t.front.elements[0]!.hidden = true;
    const l = layoutTemplate(t, theme, data);
    expect(l.front[l.front.length - 1]).toMatchObject({ kind: 'qr', width: 20, height: 20 });
    expect(l.front.filter((p) => p.kind === 'qr')).toHaveLength(1);
    // a QR placed on the back (the validator refuses it) is not drawn
    t.back = { backgroundColor: 'theme.background', backgroundAssetId: null, elements: [{ ...t.front.elements[0]!, id: 'qr2', hidden: false }] };
    expect(layoutTemplate(t, theme, data).back).toEqual([]);
  });

  it('skips hidden elements and elements without data', () => {
    const t = builtIn('id-classic');
    for (const e of t.front.elements) if (e.id === 'type-name') e.hidden = true;
    const ids = (d: CardData) => layoutTemplate(t, theme, d).front.map((p) => p.id);
    expect(ids(data)).not.toContain('type-name');
    expect(ids({ ...data, idNumber: null, expiresAt: null })).not.toContain('id-number');
    expect(ids({ ...data, idNumber: null, expiresAt: null })).not.toContain('expires-at');
    expect(ids({ ...data, has: { logo: false, logoDark: false, photo: false } })).not.toContain('logo');
    expect(layoutTemplate(t, theme, { ...data, has: { ...data.has, photo: false } }).front.find((p) => p.kind === 'photo')).toMatchObject({ present: false });
  });

  it('formats dates, rejects impossible ones', () => {
    expect(formatDate('2026-11-26T10:00:00Z', 'YYYY-MM-DD')).toBe('2026-11-26');
    expect(formatDate('2026-11-26', 'DD/MM/YYYY')).toBe('26/11/2026');
    expect(formatDate('2026-03-05', 'D MMMM YYYY')).toBe('5 March 2026');
    for (const bad of [null, '', 'tomorrow', '2026-13-01', '2026-02-30', '26-01-01']) expect(formatDate(bad, 'YYYY-MM-DD'), String(bad)).toBeNull();
  });

  it('attribute list: labels, excludes, max and maxLines; attribute element: label on request', () => {
    const t = builtIn('cert-classic');
    const list = (d: CardData) => layoutTemplate(t, theme, d).front.find((p) => p.kind === 'text' && p.id === 'attributes');
    expect(list(data)).toMatchObject({ list: true, lines: ['Programme: BSc Mathematics', 'faculty: Science'] });
    expect(list({ ...data, attributes: {} })).toBeUndefined();
    const many: CardData = { ...data, attributes: Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`k${i}`, `v${i}`])) };
    expect((list(many) as { lines: string[] }).lines).toHaveLength(5); // maxLines of the built-in list
    t.front.elements.push({ id: 'prog', type: 'attribute', key: 'program', showLabel: false, x: 1, y: 1, width: 50, height: 5, hidden: false, font: 'body', size: 10, weight: 400, color: 'theme.text', align: 'left', verticalAlign: 'middle', uppercase: false, fill: null, maxLines: 1 });
    expect(layoutTemplate(t, theme, data).front.find((p) => p.id === 'prog')).toMatchObject({ lines: ['BSc Mathematics'] });
  });

  it('shrink floor is the larger of 5 pt and 60 % of the size', () => {
    expect(minFitSize(11)).toBe(6.6);
    expect(minFitSize(36)).toBe(21.6);
    expect(minFitSize(6)).toBe(5);
    expect(minFitSize(5)).toBe(5);
  });

  it('holder name boxes may always wrap (T-112)', () => {
    const names = ['Ada Lovelace', 'Abdikadir Abdi Ismail Hassan', 'Maria Fernanda de los Angeles Gonzalez', 'Christopher Alexander Montgomery Wellington-Smythe Jr'];
    for (const b of BUILT_INS) {
      for (const holderName of names) {
        const name = layoutTemplate(b.template, theme, { ...data, holderName }).front.find((p) => p.kind === 'text' && p.id === 'holder-name');
        expect(name, b.id).toMatchObject({ wrapName: true, lines: [holderName] });
        expect((name as { maxLines: number }).maxLines).toBeGreaterThanOrEqual(2);
      }
    }
    for (const id of ['id-classic', 'id-band']) {
      const t = builtIn(id);
      const n = t.front.elements.find((e) => e.id === 'holder-name')!;
      const next = t.front.elements.find((e) => e.id === 'type-name')!;
      expect(n.y + n.height).toBeLessThanOrEqual(next.y);
    }
    const l = layoutTemplate(builtIn('id-classic'), theme, data);
    expect(l.front.find((p) => p.kind === 'text' && p.id === 'type-name')).toMatchObject({ wrapName: false, maxLines: 1 });
  });

  it('chooses the dark logo on a dark fill when one exists and keeps the default on a light fill', () => {
    const d: CardData = { ...data, has: { logo: true, logoDark: true, photo: true } };
    const t = builtIn('id-classic'); // the logo sits on the theme.primary header
    const on = (primary: string) => layoutTemplate(t, { ...theme, primaryColor: primary }, d).front.find((p) => p.kind === 'logo');
    expect(on('#101820')).toMatchObject({ variant: 'dark' });
    expect(on('#fde68a')).toMatchObject({ variant: 'default' });
    expect(layoutTemplate(t, theme, { ...d, has: { logo: true, logoDark: false, photo: true } }).front.find((p) => p.kind === 'logo')).toMatchObject({ variant: 'default' });
    // only the dark logo exists: it is used rather than nothing
    expect(layoutTemplate(t, theme, { ...d, has: { logo: false, logoDark: true, photo: true } }).front.find((p) => p.kind === 'logo')).toMatchObject({ variant: 'dark' });
  });
});
