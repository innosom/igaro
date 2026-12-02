// Clipboard and delete rules for the design editor (T-079, ADR 0054). Pure functions. The clipboard is an in-memory value
// owned by the editor: nothing is written to or read from the system clipboard, so nothing from outside can become a template.
import type { Element, Kind, Template } from '@igaro/card-design/browser';
import { clampBox } from './studio-geometry';
import { canvasSize, getSide, type SideName } from './studio';

export const PASTE_OFFSET_MM = 2;
export const MAX_ELEMENTS_PER_SIDE = 80; // mirrors the validator
export const REQUIRED_MESSAGE = 'required: hide it or move it instead';
export const SINGLE_MESSAGE = 'There is exactly one of these on a card, so it cannot be copied.';

export interface EditContext {
  kind: Kind;
  side: SideName;
}

/** Elements the design cannot do without: holder name, credential number, the photo on the front of an ID card, and the QR.
 *  The "Verify only at" line is also required (the validator wants exactly one), so it is treated the same way. */
export function isRequired(e: Pick<Element, 'type'>, ctx: EditContext): boolean {
  switch (e.type) {
    case 'holderName':
    case 'credentialNumber':
    case 'qr':
    case 'verifyNotice':
      return true;
    case 'photo':
      return ctx.kind === 'ID_CARD' && ctx.side === 'front';
    default:
      return false;
  }
}

/** The QR and the verify line exist exactly once per design. */
export const isSingleton = (e: Pick<Element, 'type'>): boolean => e.type === 'qr' || e.type === 'verifyNotice';

export const canCopy = (e: Pick<Element, 'type'>): boolean => !isSingleton(e);
export const canDelete = (e: Pick<Element, 'type'>, ctx: EditContext): boolean => !isRequired(e, ctx);
export const canCut = (e: Pick<Element, 'type'>, ctx: EditContext): boolean => canCopy(e) && canDelete(e, ctx);

function pick(t: Template, side: SideName, ids: readonly string[]): Element[] {
  const set = new Set(ids);
  return (getSide(t, side)?.elements ?? []).filter((e) => set.has(e.id));
}

export interface Clip {
  elements: Element[];
}

/** Deep copy of the copyable selected elements, in z-order; null when nothing can be copied. */
export function copyElements(t: Template, side: SideName, ids: readonly string[]): { clip: Clip | null; skipped: number } {
  const chosen = pick(t, side, ids);
  const ok = chosen.filter(canCopy);
  return { clip: ok.length ? { elements: structuredClone(ok) } : null, skipped: chosen.length - ok.length };
}

function mapSideElements(t: Template, side: SideName, f: (els: Element[]) => Element[]): Template {
  if (side === 'front') return { ...t, front: { ...t.front, elements: f(t.front.elements) } };
  return t.back ? { ...t, back: { ...t.back, elements: f(t.back.elements) } } : t;
}

/** Remove the deletable elements among `ids`. `blocked` are the required ones that stayed. */
export function deleteElements(t: Template, side: SideName, ids: readonly string[], ctx: EditContext): { template: Template; deleted: Element[]; blocked: Element[] } {
  const chosen = pick(t, side, ids);
  const deleted = chosen.filter((e) => canDelete(e, ctx));
  const blocked = chosen.filter((e) => !canDelete(e, ctx));
  if (!deleted.length) return { template: t, deleted, blocked };
  const gone = new Set(deleted.map((e) => e.id));
  return { template: mapSideElements(t, side, (els) => els.filter((e) => !gone.has(e.id))), deleted, blocked };
}

/** Unique element id: `^[a-z0-9-]{1,40}$` like the validator wants. */
export function newElementId(type: string, existing: ReadonlySet<string>): string {
  const base = type.toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 30) || 'element';
  for (let n = 2; ; n++) {
    const id = `${base}-${n}`;
    if (!existing.has(id)) return id;
  }
}

/**
 * Paste a clip onto a side, `count` times 2 mm further down and right (the first paste is 2 mm, the next 4 mm, ...), kept
 * inside the card. New ids, on top of the stack. Singletons are never pasted, and a side holds at most 80 elements.
 */
export function pasteElements(t: Template, side: SideName, clip: Clip, count = 1): { template: Template; ids: string[]; skipped: number } {
  const target = getSide(t, side);
  if (!target) return { template: t, ids: [], skipped: clip.elements.length };
  const size = canvasSize(t);
  const used = new Set<string>([...t.front.elements, ...(t.back?.elements ?? [])].map((e) => e.id));
  const room = Math.max(0, MAX_ELEMENTS_PER_SIDE - target.elements.length);
  const usable = clip.elements.filter(canCopy);
  const fresh: Element[] = [];
  for (const src of usable.slice(0, room)) {
    const id = newElementId(src.type, used);
    used.add(id);
    const box = clampBox({ x: src.x + PASTE_OFFSET_MM * count, y: src.y + PASTE_OFFSET_MM * count, width: src.width, height: src.height }, size);
    fresh.push({ ...structuredClone(src), id, ...box } as Element);
  }
  if (!fresh.length) return { template: t, ids: [], skipped: clip.elements.length };
  return {
    template: mapSideElements(t, side, (els) => [...els, ...fresh]),
    ids: fresh.map((e) => e.id),
    skipped: clip.elements.length - fresh.length,
  };
}

/** Duplicate = copy + paste once. */
export function duplicateElements(t: Template, side: SideName, ids: readonly string[]): { template: Template; ids: string[]; skipped: number } {
  const { clip, skipped } = copyElements(t, side, ids);
  if (!clip) return { template: t, ids: [], skipped };
  const r = pasteElements(t, side, clip, 1);
  return { ...r, skipped: skipped + r.skipped };
}

/** Cut = copy + delete, only for elements that can do both. */
export function cutElements(t: Template, side: SideName, ids: readonly string[], ctx: EditContext): { template: Template; clip: Clip | null; blocked: Element[] } {
  const chosen = pick(t, side, ids);
  const ok = chosen.filter((e) => canCut(e, ctx));
  const blocked = chosen.filter((e) => !canCut(e, ctx));
  if (!ok.length) return { template: t, clip: null, blocked };
  const okIds = ok.map((e) => e.id);
  return { template: deleteElements(t, side, okIds, ctx).template, clip: copyElements(t, side, okIds).clip, blocked };
}
