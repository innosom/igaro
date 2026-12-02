import { describe, expect, it } from 'vitest';
import { cloneTemplate, getBuiltIn } from '@igaro/card-design/browser';
import { introducesIssues, patchElement, setElementBox } from './studio';

describe('introducesIssues (T-079 guard)', () => {
  const t = cloneTemplate(getBuiltIn('id-classic')!.template);
  const first = t.front.elements[0]!;

  it('accepts a harmless change and rejects a second QR, a duplicate id or a box outside the card', () => {
    expect(introducesIssues(t, patchElement(t, 'front', first.id, { hidden: false }), 'ID_CARD', [], null)).toBe(false);
    const qr = t.front.elements.find((e) => e.type === 'qr')!;
    const twoQr = { ...t, front: { ...t.front, elements: [...t.front.elements, { ...qr, id: 'qr-2' }] } };
    expect(introducesIssues(t, twoQr, 'ID_CARD', [], null)).toBe(true);
    const dup = { ...t, front: { ...t.front, elements: [...t.front.elements, { ...first }] } };
    expect(introducesIssues(t, dup, 'ID_CARD', [], null)).toBe(true);
    const out = setElementBox(t, 'front', first.id, { x: 200, y: 0, width: 10, height: 10 });
    expect(introducesIssues(t, out, 'ID_CARD', [], null)).toBe(true);
  });

  it('ignores problems the template already had', () => {
    const broken = setElementBox(t, 'front', first.id, { x: 200, y: 0, width: 10, height: 10 });
    const other = broken.front.elements[1]!;
    expect(introducesIssues(broken, patchElement(broken, 'front', other.id, { hidden: true }), 'ID_CARD', [], null)).toBe(false);
  });
});
