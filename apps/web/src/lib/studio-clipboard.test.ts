import { describe, expect, it } from 'vitest';
import { cloneTemplate, getBuiltIn, validateTemplate, type Element, type Template } from '@igaro/card-design/browser';
import {
  MAX_ELEMENTS_PER_SIDE,
  PASTE_OFFSET_MM,
  canCopy,
  canCut,
  canDelete,
  copyElements,
  cutElements,
  deleteElements,
  duplicateElements,
  isRequired,
  newElementId,
  pasteElements,
} from './studio-clipboard';

const card = (): Template => cloneTemplate(getBuiltIn('id-classic')!.template);
const cert = (): Template => cloneTemplate(getBuiltIn('cert-classic')!.template);
const idCtx = { kind: 'ID_CARD', side: 'front' } as const;
const byType = (t: Template, type: string): Element => t.front.elements.find((e) => e.type === type)!;
const issueCodes = (t: Template, kind: 'ID_CARD' | 'CERTIFICATE') => validateTemplate(t, { kind, assets: new Map(), attributeKeys: null }).issues.map((i) => i.code);

describe('required elements', () => {
  it('holder name, credential number, the QR and (on the ID front) the photo cannot be deleted or cut', () => {
    for (const type of ['holderName', 'credentialNumber', 'qr', 'photo']) {
      const e = byType(card(), type);
      expect(isRequired(e, idCtx), type).toBe(true);
      expect(canDelete(e, idCtx), type).toBe(false);
      expect(canCut(e, idCtx), type).toBe(false);
    }
  });
  it('the photo is only required on the front of an ID card', () => {
    const photo = byType(card(), 'photo');
    expect(isRequired(photo, { kind: 'ID_CARD', side: 'back' })).toBe(false);
    expect(isRequired(photo, { kind: 'CERTIFICATE', side: 'front' })).toBe(false);
  });
  it('the QR and the verify line cannot be copied (exactly one of each)', () => {
    expect(canCopy(byType(card(), 'qr'))).toBe(false);
    expect(canCopy(byType(card(), 'verifyNotice'))).toBe(false);
    expect(canCopy(byType(card(), 'holderName'))).toBe(true);
  });
  it('delete keeps the required ones and reports them', () => {
    const t = card();
    const ids = t.front.elements.map((e) => e.id);
    const r = deleteElements(t, 'front', ids, idCtx);
    const left = r.template.front.elements.map((e) => e.type);
    for (const type of ['holderName', 'credentialNumber', 'qr', 'photo']) expect(left).toContain(type);
    expect(r.blocked.length).toBeGreaterThan(0);
    expect(issueCodes(r.template, 'ID_CARD')).not.toContain('REQUIRED_ELEMENT_MISSING');
    expect(issueCodes(r.template, 'ID_CARD')).not.toContain('QR_COUNT');
  });
  it('deleting only required elements changes nothing (same template object)', () => {
    const t = card();
    const r = deleteElements(t, 'front', [byType(t, 'qr').id], idCtx);
    expect(r.template).toBe(t);
    expect(r.blocked).toHaveLength(1);
  });
  it('delete removes an ordinary element', () => {
    const t = card();
    const logo = t.front.elements.find((e) => e.type === 'institutionName')!;
    const r = deleteElements(t, 'front', [logo.id], idCtx);
    expect(r.template.front.elements.some((e) => e.id === logo.id)).toBe(false);
    expect(r.deleted).toHaveLength(1);
  });
});

describe('copy, paste, duplicate, cut', () => {
  it('paste adds a copy 2 mm down and right with a new valid id, on top', () => {
    const t = card();
    const src = byType(t, 'institutionName');
    const { clip } = copyElements(t, 'front', [src.id]);
    const r = pasteElements(t, 'front', clip!, 1);
    const copy = r.template.front.elements.at(-1)!;
    expect(copy.id).not.toBe(src.id);
    expect(copy.id).toMatch(/^[a-z0-9-]{1,40}$/);
    expect(copy.x).toBeCloseTo(src.x + PASTE_OFFSET_MM, 2);
    expect(copy.y).toBeCloseTo(src.y + PASTE_OFFSET_MM, 2);
    expect(copy.type).toBe('institutionName');
    expect(r.ids).toEqual([copy.id]);
    expect(issueCodes(r.template, 'ID_CARD')).toEqual(issueCodes(t, 'ID_CARD'));
  });
  it('pasting again moves further each time and ids stay unique', () => {
    const t = card();
    const src = t.front.elements.find((e) => canCopy(e) && e.x + e.width < 70)!;
    const { clip } = copyElements(t, 'front', [src.id]);
    const a = pasteElements(t, 'front', clip!, 1);
    const b = pasteElements(a.template, 'front', clip!, 2);
    expect(b.template.front.elements.at(-1)!.x).toBeCloseTo(src.x + 4, 2);
    const ids = b.template.front.elements.map((e) => e.id);
    expect(new Set(ids).size).toBe(ids.length);
  });
  it('the copy is deep: editing the clip or the original does not touch the other', () => {
    const t = card();
    const src = byType(t, 'holderName');
    const { clip } = copyElements(t, 'front', [src.id]);
    (clip!.elements[0] as { size: number }).size = 99;
    expect((src as { size: number }).size).not.toBe(99);
  });
  it('the QR is never copied, pasted or duplicated', () => {
    const t = card();
    const qr = byType(t, 'qr');
    const c = copyElements(t, 'front', [qr.id]);
    expect(c.clip).toBeNull();
    expect(c.skipped).toBe(1);
    const d = duplicateElements(t, 'front', [qr.id]);
    expect(d.template).toBe(t);
    // even a hand-made clip cannot paste a QR
    const p = pasteElements(t, 'front', { elements: [qr] }, 1);
    expect(p.template).toBe(t);
    expect(p.template.front.elements.filter((e) => e.type === 'qr')).toHaveLength(1);
  });
  it('a mixed selection copies everything except the QR', () => {
    const t = card();
    const ids = [byType(t, 'qr').id, byType(t, 'institutionName').id];
    const c = copyElements(t, 'front', ids);
    expect(c.clip!.elements.map((e) => e.type)).toEqual(['institutionName']);
    expect(c.skipped).toBe(1);
  });
  it('duplicate = copy and paste once', () => {
    const t = card();
    const src = byType(t, 'institutionName');
    const r = duplicateElements(t, 'front', [src.id]);
    expect(r.template.front.elements).toHaveLength(t.front.elements.length + 1);
  });
  it('a pasted photo keeps its 4:5 shape and a paste near the edge stays inside the card', () => {
    const t = card();
    const photo = byType(t, 'photo');
    const r = pasteElements(t, 'front', copyElements(t, 'front', [photo.id]).clip!, 40);
    const p = r.template.front.elements.at(-1)!;
    expect(p.height / p.width).toBeCloseTo(photo.height / photo.width, 5);
    expect(p.x + p.width).toBeLessThanOrEqual(85.6 + 1e-9);
    expect(p.y + p.height).toBeLessThanOrEqual(54 + 1e-9);
    expect(issueCodes(r.template, 'ID_CARD')).not.toContain('OUT_OF_BOUNDS');
    expect(issueCodes(r.template, 'ID_CARD')).not.toContain('PHOTO_RATIO');
  });
  it('stops at 80 elements a side', () => {
    let t = card();
    const src = byType(t, 'institutionName');
    const { clip } = copyElements(t, 'front', [src.id]);
    for (let i = 0; i < 100; i++) t = pasteElements(t, 'front', clip!, 1).template;
    expect(t.front.elements).toHaveLength(MAX_ELEMENTS_PER_SIDE);
    expect(pasteElements(t, 'front', clip!, 1).template).toBe(t);
  });
  it('cut removes and keeps a clip, but never touches a required element', () => {
    const t = card();
    const logo = byType(t, 'institutionName');
    const r = cutElements(t, 'front', [logo.id, byType(t, 'holderName').id], idCtx);
    expect(r.template.front.elements.some((e) => e.id === logo.id)).toBe(false);
    expect(r.template.front.elements.some((e) => e.type === 'holderName')).toBe(true);
    expect(r.clip!.elements.map((e) => e.id)).toEqual([logo.id]);
    expect(r.blocked.map((e) => e.type)).toEqual(['holderName']);
    const only = cutElements(t, 'front', [byType(t, 'qr').id], idCtx);
    expect(only.template).toBe(t);
    expect(only.clip).toBeNull();
  });
  it('works on a certificate and generates ids from the type', () => {
    const t = cert();
    const el = t.front.elements.find((e) => e.type === 'holderName')!;
    expect(copyElements(t, 'front', [el.id]).clip).not.toBeNull();
    expect(newElementId('holderName', new Set(['holdername-2']))).toBe('holdername-3');
  });
});
