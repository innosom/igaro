'use client';

// Editor controller for the ID card and Certificate designers (T-079, ADR 0054). Holds selection, locks, the in-editor
// clipboard, zoom and the screen-reader message, and runs every action through the pure modules in `@/lib/studio-*`.
// Every structural change is checked with the template validator first, so nothing invalid or unpublishable can be created.
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { Element, Kind, Template } from '@igaro/card-design/browser';
import { elementLabel, getSide, lockedRatio, canvasSize, type SideName } from '@/lib/studio';
import { nudgeSize, type Align } from '@/lib/studio-geometry';
import {
  alignMany,
  applyBoxes,
  distribute,
  movable,
  pruneSelection,
  reorder,
  selectAll,
  toggleLock,
  translateGroup,
  type Axis,
  type Placed,
  type Stack,
} from '@/lib/studio-arrange';
import {
  REQUIRED_MESSAGE,
  SINGLE_MESSAGE,
  canCopy,
  canDelete,
  copyElements,
  cutElements,
  deleteElements,
  duplicateElements,
  pasteElements,
  type Clip,
} from '@/lib/studio-clipboard';
import { isIgnoredTarget, isMacPlatform, matchShortcut, type Action, type TargetLike } from '@/lib/studio-shortcuts';
import { announceRedo, announceUndo, stepZoom, type Zoom } from '@/lib/studio-view';

export interface EditorDeps {
  template: Template;
  kind: Kind;
  side: SideName;
  grid: number;
  /** Keyboard shortcuts are live (a draft is open and no dialog is covering the page). */
  enabled: boolean;
  /** Apply a new template as one history step. Returns false when it was refused. */
  edit: (next: Template, label: string, key?: string) => boolean;
  undo: () => string | null;
  redo: () => string | null;
  save: () => void;
  /** Why saving is not possible right now, or null when it is. */
  saveBlocked: string | null;
  toggleGrid: () => void;
}

const MOVE_VECTOR = { left: [-1, 0], right: [1, 0], up: [0, -1], down: [0, 1] } as const;

export function useDesignEditor(d: EditorDeps) {
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [locked, setLocked] = useState<ReadonlySet<string>>(new Set());
  const [zoom, setZoom] = useState<Zoom>(1);
  const [panning, setPanning] = useState(false);
  const [helpOpen, setHelpOpen] = useState(false);
  const [menu, setMenu] = useState<{ x: number; y: number } | null>(null);
  const [message, setMessage] = useState('');
  const [mac, setMac] = useState(false);
  const clip = useRef<{ clip: Clip; pastes: number } | null>(null);
  const flip = useRef(false);

  useEffect(() => {
    const nav = navigator as Navigator & { userAgentData?: { platform?: string } };
    setMac(isMacPlatform(nav.userAgentData?.platform ?? nav.platform ?? ''));
  }, []);

  const ctx = useMemo(() => ({ kind: d.kind, side: d.side }), [d.kind, d.side]);
  const elements: Element[] = getSide(d.template, d.side)?.elements ?? [];
  const size = canvasSize(d.template);
  const step = d.grid > 0 ? d.grid : 0.5;

  // Drop selected ids that no longer exist (after undo, delete, a side switch).
  useEffect(() => {
    setSelectedIds((cur) => pruneSelection(cur, d.template, d.side));
  }, [d.template, d.side]);

  const say = useCallback((text: string) => {
    flip.current = !flip.current;
    setMessage(text + (flip.current ? '' : '​')); // a changed string is re-read even when the words repeat
  }, []);

  const selected = elements.filter((e) => selectedIds.includes(e.id));
  const describe = (els: readonly Element[]): string => (els.length === 1 ? elementLabel(els[0]!) : `${els.length} elements`);
  const unlocked = (els: readonly Element[]): Element[] => els.filter((e) => !locked.has(e.id));

  const apply = (next: Template, label: string, key?: string): boolean => {
    if (next === d.template) return false;
    const ok = d.edit(next, label, key);
    if (!ok) say('That change would make the design invalid, so it was not made.');
    return ok;
  };

  const requiredText = (els: readonly Element[]): string => `${[...new Set(els.map(elementLabel))].join(', ')} ${els.length > 1 ? 'are' : 'is'} ${REQUIRED_MESSAGE}`;

  function doCopy(): void {
    const { clip: c, skipped } = copyElements(d.template, d.side, selectedIds);
    if (!c) {
      say(SINGLE_MESSAGE);
      return;
    }
    clip.current = { clip: c, pastes: 0 };
    say(`Copied ${describe(c.elements)}.${skipped ? ' The QR code and the verify line stay where they are.' : ''}`);
  }

  function doCut(): void {
    const free = unlocked(selected);
    const r = cutElements(d.template, d.side, free.map((e) => e.id), ctx);
    if (!r.clip) {
      say(r.blocked.length ? `${requiredText(r.blocked)}.` : `${describe(selected)} locked: unlock to cut.`);
      return;
    }
    if (apply(r.template, `cut ${describe(r.clip.elements)}`)) {
      clip.current = { clip: r.clip, pastes: 0 };
      setSelectedIds([]);
      say(`Cut ${describe(r.clip.elements)}.${r.blocked.length ? ` ${requiredText(r.blocked)}.` : ''}`);
    }
  }

  function doPaste(): void {
    const c = clip.current;
    if (!c) {
      say('Nothing to paste. Copy an element first.');
      return;
    }
    c.pastes += 1;
    const r = pasteElements(d.template, d.side, c.clip, c.pastes);
    if (!r.ids.length) {
      say('Nothing was pasted: this side is full.');
      return;
    }
    if (apply(r.template, `paste ${describe(c.clip.elements)}`)) {
      setSelectedIds(r.ids);
      say(`Pasted ${describe(c.clip.elements)}.`);
    }
  }

  function doDuplicate(): void {
    const r = duplicateElements(d.template, d.side, selectedIds);
    if (!r.ids.length) {
      say(SINGLE_MESSAGE);
      return;
    }
    if (apply(r.template, `duplicate ${describe(selected.filter(canCopy))}`)) {
      setSelectedIds(r.ids);
      say(`Duplicated ${describe(selected.filter(canCopy))}.`);
    }
  }

  function doDelete(): void {
    const free = unlocked(selected);
    const r = deleteElements(d.template, d.side, free.map((e) => e.id), ctx);
    const lockedOnes = selected.filter((e) => locked.has(e.id) && canDelete(e, ctx));
    if (!r.deleted.length) {
      say(r.blocked.length ? `${requiredText(r.blocked)}.` : lockedOnes.length ? `${describe(lockedOnes)} locked: unlock to delete.` : 'Nothing to delete.');
      return;
    }
    if (apply(r.template, `delete ${describe(r.deleted)}`)) {
      setSelectedIds(selectedIds.filter((id) => !r.deleted.some((e) => e.id === id)));
      say(`Deleted ${describe(r.deleted)}.${r.blocked.length ? ` ${requiredText(r.blocked)}.` : ''}`);
    }
  }

  function applyPlaced(items: readonly Placed[], label: string, key?: string): void {
    const next = applyBoxes(d.template, d.side, items);
    if (next !== d.template) apply(next, label, key);
  }

  function doMove(dir: keyof typeof MOVE_VECTOR, steps: number, repeat: boolean): void {
    const items = movable(d.template, d.side, selectedIds, locked);
    if (!items.length) {
      say('Locked: unlock to move.');
      return;
    }
    const [vx, vy] = MOVE_VECTOR[dir];
    const moved = translateGroup(items, vx * step * steps, vy * step * steps, size);
    applyPlaced(moved, `move ${describe(selected)}`, repeat ? `nudge:${selectedIds.join(',')}` : undefined);
  }

  function doResize(dir: keyof typeof MOVE_VECTOR, steps: number, repeat: boolean): void {
    const free = unlocked(selected);
    if (!free.length) {
      say('Locked: unlock to resize.');
      return;
    }
    const [vx, vy] = MOVE_VECTOR[dir];
    const items = free.map((e) => ({ id: e.id, box: nudgeSize({ x: e.x, y: e.y, width: e.width, height: e.height }, vx * step * steps, vy * step * steps, size, lockedRatio(e)) }));
    applyPlaced(items, `resize ${describe(selected)}`, repeat ? `resize:${selectedIds.join(',')}` : undefined);
  }

  function doStack(how: Stack): void {
    const next = reorder(d.template, d.side, selectedIds, how);
    const words = { forward: 'Brought forward', backward: 'Sent backward', front: 'Brought to front', back: 'Sent to back' }[how];
    if (next === d.template) {
      say(`${describe(selected)} is already there.`);
      return;
    }
    if (apply(next, `${words.toLowerCase()} ${describe(selected)}`)) {
      say(`${words}: ${describe(selected)}.${selected.some((e) => e.type === 'qr') ? ' The QR code is always drawn on top.' : ''}`);
    }
  }

  function doLock(): void {
    const next = toggleLock(locked, selectedIds);
    setLocked(next);
    const nowLocked = selectedIds.every((id) => next.has(id));
    say(`${nowLocked ? 'Locked' : 'Unlocked'}: ${describe(selected)}.`);
  }

  function doAlign(a: Align): void {
    const items = movable(d.template, d.side, selectedIds, locked);
    if (!items.length) {
      say('Select an element that is not locked first.');
      return;
    }
    const target = items.length === 1 ? 'the card' : 'each other';
    applyPlaced(alignMany(items, a, size), `align ${a === 'center' || a === 'middle' ? 'centre' : a} ${describe(selected)}`);
    say(`Aligned ${a === 'center' ? 'to the centre' : a === 'middle' ? 'to the middle' : a} to ${target}.`);
  }

  function doDistribute(axis: Axis): void {
    const items = movable(d.template, d.side, selectedIds, locked);
    if (items.length < 3) {
      say('Select three or more elements to space them evenly.');
      return;
    }
    applyPlaced(distribute(items, axis, size), `space ${describe(selected)} evenly ${axis === 'horizontal' ? 'across' : 'down'}`);
    say(`Spaced ${items.length} elements evenly ${axis === 'horizontal' ? 'across' : 'down'}.`);
  }

  function run(a: Action, o: { repeat?: boolean } = {}): void {
    switch (a.cmd) {
      case 'undo': {
        const l = d.undo();
        say(announceUndo(l));
        return;
      }
      case 'redo': {
        const l = d.redo();
        say(announceRedo(l));
        return;
      }
      case 'copy':
        return doCopy();
      case 'cut':
        return doCut();
      case 'paste':
        return doPaste();
      case 'duplicate':
        return doDuplicate();
      case 'delete':
        return doDelete();
      case 'selectAll':
        setSelectedIds(selectAll(d.template, d.side));
        say(`Selected all ${elements.length} elements on the ${d.side}.`);
        return;
      case 'clear':
        setSelectedIds([]);
        return;
      case 'cycle':
        return;
      case 'move':
        return doMove(a.dir, a.steps, o.repeat ?? false);
      case 'resize':
        return doResize(a.dir, a.steps, o.repeat ?? false);
      case 'stack':
        return doStack(a.how);
      case 'lock':
        return doLock();
      case 'zoom':
        setZoom((z) => (a.to === 'fit' ? 1 : stepZoom(z, a.to === 'in' ? 1 : -1)));
        return;
      case 'grid':
        return d.toggleGrid();
      case 'save':
        if (d.saveBlocked) say(d.saveBlocked);
        else d.save();
        return;
      case 'help':
        setHelpOpen(true);
        return;
    }
  }

  // The shortcut listener lives on the window but always calls the latest `run`.
  const runRef = useRef(run);
  runRef.current = run;
  const hasSelection = selectedIds.length > 0;
  useEffect(() => {
    if (!d.enabled) return;
    const down = (e: KeyboardEvent): void => {
      if (e.defaultPrevented) return;
      const target = e.target as unknown as TargetLike | null;
      if (e.key === ' ' && !e.ctrlKey && !e.metaKey && !e.altKey) {
        const tag = (target?.tagName ?? '').toUpperCase();
        const native = tag === 'BUTTON' || tag === 'A' || tag === 'SUMMARY' || Boolean(target?.closest?.('[role="menuitem"]'));
        if (!isIgnoredTarget(target) && !native) {
          e.preventDefault(); // no page scroll while panning
          setPanning(true);
        }
        return;
      }
      const a = matchShortcut({ key: e.key, code: e.code, ctrlKey: e.ctrlKey, metaKey: e.metaKey, shiftKey: e.shiftKey, altKey: e.altKey, target }, { mac, hasSelection });
      if (!a || a.cmd === 'cycle') return;
      e.preventDefault();
      runRef.current(a, { repeat: e.repeat });
    };
    const up = (e: KeyboardEvent): void => {
      if (e.key === ' ') setPanning(false);
    };
    const blur = (): void => setPanning(false);
    window.addEventListener('keydown', down);
    window.addEventListener('keyup', up);
    window.addEventListener('blur', blur);
    return () => {
      window.removeEventListener('keydown', down);
      window.removeEventListener('keyup', up);
      window.removeEventListener('blur', blur);
      setPanning(false);
    };
  }, [d.enabled, mac, hasSelection]);

  const free = unlocked(selected);
  return {
    selectedIds,
    setSelectedIds,
    selected,
    locked,
    setLocked,
    zoom,
    setZoom,
    panning,
    helpOpen,
    setHelpOpen,
    menu,
    setMenu,
    message,
    say,
    mac,
    run,
    align: doAlign,
    distribute: doDistribute,
    /** What the toolbar and the context menu can offer right now. */
    can: {
      selection: selected.length > 0,
      paste: clip.current !== null,
      align: free.length >= 1,
      distribute: free.length >= 3,
      allLocked: selected.length > 0 && selected.every((e) => locked.has(e.id)),
    },
  };
}

export type DesignEditor = ReturnType<typeof useDesignEditor>;
