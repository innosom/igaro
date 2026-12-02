import { describe, expect, it } from 'vitest';
import { BUILT_INS, cloneTemplate, getBuiltIn, type Template } from '@igaro/card-design/browser';
import {
  ALL_TYPES,
  PUBLISH_CONFIRM_TEXT,
  canHide,
  checkUploadFile,
  editorFindings,
  fontStack,
  hasBlockingThemeProblem,
  isQrIssue,
  issueElementIds,
  issueText,
  layoutsFor,
  lockedRatio,
  mergeIssues,
  normaliseHex,
  patchElement,
  publishGate,
  rejectionText,
  sampleCardData,
  setElementBox,
  setHidden,
  setSideBackground,
  suggestColours,
  themeProblems,
  type AssetView,
} from './studio';

const theme = {
  primaryColor: '#1e3a8a',
  secondaryColor: '#475569',
  accentColor: '#b45309',
  textColor: '#111111',
  backgroundColor: '#ffffff',
};

describe('theme contrast', () => {
  it('accepts the default-like theme', () => {
    expect(themeProblems(theme)).toEqual([]);
    expect(hasBlockingThemeProblem(theme)).toBe(false);
  });
  it('blocks text that is too close to the background (4.5:1)', () => {
    const p = themeProblems({ ...theme, textColor: '#aaaaaa' });
    expect(p).toHaveLength(1);
    expect(p[0]).toMatchObject({ field: 'textColor', level: 'error' });
    expect(p[0]!.ratio).toBeLessThan(4.5);
    expect(hasBlockingThemeProblem({ ...theme, textColor: '#aaaaaa' })).toBe(true);
  });
  it('warns, without blocking, when a brand colour is under 3:1 on the background', () => {
    const p = themeProblems({ ...theme, accentColor: '#f6f3ec' });
    expect(p.map((x) => [x.field, x.level])).toEqual([['accentColor', 'warning']]);
    expect(hasBlockingThemeProblem({ ...theme, accentColor: '#f6f3ec' })).toBe(false);
  });
  it('does not throw on a half-typed colour', () => {
    expect(() => themeProblems({ ...theme, textColor: '#12' })).not.toThrow();
  });
});

describe('colours and fonts', () => {
  it('normalises hex input', () => {
    expect(normaliseHex('#ABCDEF')).toBe('#abcdef');
    expect(normaliseHex('abc')).toBe('#aabbcc');
    expect(normaliseHex(' #1A2B3C ')).toBe('#1a2b3c');
    for (const bad of ['', '#12', '#12345', '#gggggg', 'red', '#1234567', 'url(x)']) expect(normaliseHex(bad)).toBeNull();
  });
  it('builds a font stack that falls back to Noto Sans and Amiri', () => {
    expect(fontStack('merriweather')).toBe("'Merriweather', 'Noto Sans', 'Amiri', ui-sans-serif, system-ui, sans-serif");
    expect(fontStack('noto-sans')).toBe("'Noto Sans', 'Amiri', ui-sans-serif, system-ui, sans-serif");
    expect(fontStack('not-a-font')).toBe(fontStack('noto-sans'));
  });
});

function pixels(list: [number, number, number, number][]): number[] {
  return list.flat();
}

describe('logo colour suggestions', () => {
  it('returns the most common colours, ignoring transparent, white and black', () => {
    const px: [number, number, number, number][] = [];
    for (let i = 0; i < 50; i++) px.push([30, 58, 138, 255]); // blue
    for (let i = 0; i < 20; i++) px.push([200, 40, 40, 255]); // red
    for (let i = 0; i < 100; i++) px.push([255, 255, 255, 255]); // white background
    for (let i = 0; i < 100; i++) px.push([10, 10, 10, 255]); // black text
    for (let i = 0; i < 100; i++) px.push([0, 200, 0, 0]); // transparent
    const out = suggestColours(pixels(px));
    expect(out).toEqual(['#1e3a8a', '#c82828']);
  });
  it('merges near-identical shades and respects the limit', () => {
    const px: [number, number, number, number][] = [];
    for (let i = 0; i < 30; i++) px.push([30, 58, 138, 255], [34, 60, 142, 255]);
    expect(suggestColours(pixels(px))).toHaveLength(1);
    const many: [number, number, number, number][] = [];
    for (let c = 0; c < 8; c++) many.push([c * 30, 255 - c * 30, (c * 70) % 255, 255]);
    expect(suggestColours(pixels(many), 3).length).toBeLessThanOrEqual(3);
  });
  it('returns nothing for an empty or all-white image', () => {
    expect(suggestColours([])).toEqual([]);
    expect(suggestColours([255, 255, 255, 255])).toEqual([]);
  });
});

describe('upload pre-check', () => {
  it('accepts the listed types and PDF only for backgrounds', () => {
    for (const n of ['a.png', 'a.JPG', 'a.jpeg', 'a.webp', 'a.svg']) expect(checkUploadFile({ name: n, size: 10 }, 'LOGO')).toBeNull();
    expect(checkUploadFile({ name: 'a.pdf', size: 10 }, 'BACKGROUND')).toBeNull();
    expect(checkUploadFile({ name: 'a.pdf', size: 10 }, 'LOGO')).toMatch(/not supported/);
  });
  it('tells the user to export as PDF or PNG for AI, PSD, CDR, DOCX', () => {
    for (const n of ['a.ai', 'a.psd', 'a.cdr', 'a.docx', 'noext', 'a.png.exe']) {
      expect(checkUploadFile({ name: n, size: 10 }, 'BACKGROUND')).toMatch(/Export your design as PDF or PNG/);
    }
  });
  it('refuses empty and over-10-MB files', () => {
    expect(checkUploadFile({ name: 'a.png', size: 0 }, 'LOGO')).toMatch(/empty/);
    expect(checkUploadFile({ name: 'a.png', size: 10 * 1024 * 1024 + 1 }, 'LOGO')).toMatch(/10 MB/);
  });
  it('words every worker rejection code and has a safe default', () => {
    for (const c of ['IMAGE_INVALID', 'IMAGE_TOO_LARGE', 'SVG_INVALID', 'SVG_UNSAFE', 'PDF_INVALID', 'PDF_ENCRYPTED', 'PDF_TOO_COMPLEX', 'ASSET_CONTAINS_QR']) {
      expect(rejectionText(c)).not.toBe(rejectionText(null));
    }
    expect(rejectionText('SOMETHING_NEW')).toMatch(/PDF or PNG/);
  });
});

const asset = (o: Partial<AssetView> = {}): AssetView => ({
  id: '11111111-1111-4111-8111-111111111111',
  purpose: 'BACKGROUND',
  canvas: 'CR80_LANDSCAPE',
  sourceType: 'PNG',
  status: 'READY',
  rejectionCode: null,
  originalFilename: 'bg.png',
  widthPx: 1082,
  heightPx: 709,
  createdAt: '2026-12-01T00:00:00Z',
  processedAt: null,
  ...o,
});

describe('built-in layouts in the editor', () => {
  it('offers three layouts per kind', () => {
    expect(layoutsFor('ID_CARD').map((l) => l.id)).toEqual(['id-classic', 'id-band', 'id-portrait']);
    expect(layoutsFor('CERTIFICATE').map((l) => l.id)).toEqual(['cert-classic', 'cert-modern', 'cert-portrait']);
  });
  it('every built-in is clean with the editor rules and the default theme', () => {
    for (const b of BUILT_INS) {
      const f = editorFindings(b.template, b.kind, theme, [], null);
      expect(f.save, b.id).toEqual([]);
      expect(f.publish, b.id).toEqual([]);
    }
  });
});

function idClassic(): Template {
  return cloneTemplate(getBuiltIn('id-classic')!.template);
}
const qrOf = (t: Template) => t.front.elements.find((e) => e.type === 'qr')!;

describe('QR warnings (shared validation)', () => {
  it('flags a QR under 20 mm', () => {
    const t = idClassic();
    const q = qrOf(t);
    const small = setElementBox(t, 'front', q.id, { x: q.x, y: q.y, width: 15, height: 15 });
    const f = editorFindings(small, 'ID_CARD', theme, [], null);
    expect(f.publish.map((i) => i.code)).toContain('QR_TOO_SMALL');
    expect(f.publish.every((i) => i.code !== 'QR_TOO_SMALL' || i.elementId === q.id)).toBe(true);
  });
  it('flags another element covering the QR', () => {
    const t = idClassic();
    const q = qrOf(t);
    const holder = t.front.elements.find((e) => e.type === 'holderName')!;
    const covered = setElementBox(t, 'front', holder.id, { x: q.x + 1, y: q.y + 1, width: 10, height: 5 });
    const f = editorFindings(covered, 'ID_CARD', theme, [], null);
    expect(f.publish.some((i) => i.code === 'QR_OVERLAP' && i.elementId === holder.id)).toBe(true);
  });
  it('flags a low-contrast QR colour and a QR too close to the edge', () => {
    const t = idClassic();
    const q = qrOf(t);
    const pale = patchElement(t, 'front', q.id, { color: '#bbbbbb' });
    expect(editorFindings(pale, 'ID_CARD', theme, [], null).publish.map((i) => i.code)).toContain('QR_LOW_CONTRAST');
    const edge = setElementBox(t, 'front', q.id, { x: 0.2, y: q.y, width: q.width, height: q.height });
    expect(editorFindings(edge, 'ID_CARD', theme, [], null).publish.map((i) => i.code)).toContain('QR_TOO_CLOSE_TO_EDGE');
  });
  it('flags a hidden required element', () => {
    const t = idClassic();
    const holder = t.front.elements.find((e) => e.type === 'holderName')!;
    const f = editorFindings(setHidden(t, 'front', holder.id, true), 'ID_CARD', theme, [], null);
    expect(f.publish.map((i) => i.code)).toContain('REQUIRED_ELEMENT_MISSING');
  });
  it('marks QR findings as QR issues and words each of them', () => {
    for (const c of ['QR_TOO_SMALL', 'QR_OVERLAP', 'QR_TOO_CLOSE_TO_EDGE', 'QR_LOW_CONTRAST']) {
      expect(isQrIssue(c)).toBe(true);
      expect(issueText(c)).not.toMatch(/problem/);
    }
    expect(isQrIssue('LOW_CONTRAST')).toBe(false);
  });
});

describe('save validation in the editor', () => {
  it('reports an unknown or unready background asset', () => {
    const t = setSideBackground(idClassic(), 'front', '11111111-1111-4111-8111-111111111111');
    expect(editorFindings(t, 'ID_CARD', theme, [], null).save.map((i) => i.code)).toContain('ASSET_NOT_FOUND');
    expect(editorFindings(t, 'ID_CARD', theme, [asset()], null).save).toEqual([]);
    expect(editorFindings(t, 'ID_CARD', theme, [asset({ status: 'PROCESSING' })], null).save.map((i) => i.code)).toContain('ASSET_NOT_READY');
    expect(editorFindings(t, 'ID_CARD', theme, [asset({ canvas: 'A4_LANDSCAPE' })], null).save.map((i) => i.code)).toContain('ASSET_CANVAS_MISMATCH');
  });
  it('does not judge text contrast over an image locally (the server decides after saving)', () => {
    const t = setSideBackground(idClassic(), 'front', '11111111-1111-4111-8111-111111111111');
    expect(editorFindings(t, 'ID_CARD', theme, [asset()], null).publish).toEqual([]);
  });
});

describe('editing helpers', () => {
  it('never hides the QR or the verify line', () => {
    const t = idClassic();
    const q = qrOf(t);
    const n = t.front.elements.find((e) => e.type === 'verifyNotice')!;
    expect(canHide(q)).toBe(false);
    expect(canHide(n)).toBe(false);
    expect(setHidden(t, 'front', q.id, true)).toBe(t);
    expect(setHidden(t, 'front', n.id, true)).toBe(t);
    const holder = t.front.elements.find((e) => e.type === 'holderName')!;
    expect(setHidden(t, 'front', holder.id, true).front.elements.find((e) => e.id === holder.id)!.hidden).toBe(true);
  });
  it('patches one element without touching the others or the original', () => {
    const t = idClassic();
    const holder = t.front.elements.find((e) => e.type === 'holderName')!;
    const next = patchElement(t, 'front', holder.id, { size: 13, color: '#000000' });
    expect(next.front.elements.find((e) => e.id === holder.id)).toMatchObject({ size: 13, color: '#000000' });
    expect(t.front.elements.find((e) => e.id === holder.id)).not.toMatchObject({ size: 13 });
    expect(next.front.elements).toHaveLength(t.front.elements.length);
  });
  it('knows which shapes are locked', () => {
    expect(lockedRatio({ type: 'qr' })).toBe(1);
    expect(lockedRatio({ type: 'photo' })).toBe(1.25);
    expect(lockedRatio({ type: 'text' })).toBeNull();
  });
  it('merges findings once per path and code', () => {
    const a = [{ path: 'front.elements[1]', code: 'QR_OVERLAP', elementId: 'x' }];
    expect(mergeIssues(a, a, [{ path: 'front.elements[2]', code: 'LOW_CONTRAST', elementId: 'y' }])).toHaveLength(2);
    expect([...issueElementIds(a)]).toEqual(['x']);
  });
});

describe('publish gate', () => {
  it('allows only a saved, clean draft', () => {
    expect(publishGate({ hasDraft: true, dirty: false, issues: [], busy: false })).toEqual({ allowed: true, reasons: [] });
    expect(publishGate({ hasDraft: true, dirty: true, issues: [], busy: false }).allowed).toBe(false);
    expect(publishGate({ hasDraft: false, dirty: false, issues: [], busy: false }).allowed).toBe(false);
    expect(publishGate({ hasDraft: true, dirty: false, issues: [], busy: true }).allowed).toBe(false);
  });
  it('blocks on any finding and lists QR problems first', () => {
    const g = publishGate({
      hasDraft: true,
      dirty: false,
      busy: false,
      issues: [
        { path: 'a', code: 'LOW_CONTRAST' },
        { path: 'b', code: 'QR_TOO_SMALL' },
      ],
    });
    expect(g.allowed).toBe(false);
    expect(g.reasons[0]).toBe(issueText('QR_TOO_SMALL'));
  });
  it('uses the confirmation wording from the brief', () => {
    expect(PUBLISH_CONFIRM_TEXT.toLowerCase()).toContain('existing active cards will be re-made with this design');
  });
});

describe('sample data', () => {
  it('is fake and never real holder data', () => {
    const d = sampleCardData({
      institutionName: 'EAU',
      cardTitle: null,
      typeName: 'Student ID',
      defs: [{ key: 'programme', label: 'Programme', type: 'string' }],
      hasLogo: false,
      hasLogoDark: false,
      verifyHost: 'verify.test',
    });
    expect(d.holderName).toBe('Alex Sample');
    expect(d.credentialNumber).toBe('SAMPLE-0000');
    expect(d.attributes).toEqual({ programme: 'Sample Programme' });
    expect(d.has.photo).toBe(false);
    expect(ALL_TYPES).toBe('*');
  });
});
