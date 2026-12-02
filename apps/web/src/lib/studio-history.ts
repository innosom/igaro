// Undo/redo for the design editor (T-079, ADR 0054). A pure reducer over any immutable value (the template), so it is
// unit-tested without React. History lives in memory only: it is dropped when the page is left and never sent to the server.

export const HISTORY_LIMIT = 100;

export interface Entry<T> {
  /** The value to go back (or forward) to. */
  value: T;
  /** Short description of the change, e.g. "move Holder name". Used for the screen-reader announcement. */
  label: string;
}

export interface HistoryState<T> {
  past: Entry<T>[];
  present: T;
  future: Entry<T>[];
  /** The value last saved to the server (compared by reference, so undoing back to it clears "unsaved"). */
  saved: T;
  /** Set while a drag is in progress: every edit until `end` is one step. */
  gesture: { base: T; label: string } | null;
  /** Edits with the same key in a row (typing in a field) are merged into one step. */
  lastKey: string | null;
}

export type HistoryAction<T> =
  | { type: 'reset'; value: T }
  | { type: 'edit'; value: T; label: string; key?: string }
  | { type: 'begin'; label: string }
  | { type: 'end' }
  | { type: 'undo' }
  | { type: 'redo' }
  | { type: 'saved'; value: T };

export function initHistory<T>(value: T): HistoryState<T> {
  return { past: [], present: value, future: [], saved: value, gesture: null, lastKey: null };
}

function commit<T>(s: HistoryState<T>, base: T, label: string): HistoryState<T> {
  const past = [...s.past, { value: base, label }];
  return { ...s, past: past.length > HISTORY_LIMIT ? past.slice(past.length - HISTORY_LIMIT) : past, future: [] };
}

/** Finish a drag: one step if anything changed. */
function endGesture<T>(s: HistoryState<T>): HistoryState<T> {
  if (!s.gesture) return s;
  const g = s.gesture;
  const next = { ...s, gesture: null, lastKey: null };
  return Object.is(g.base, s.present) ? next : commit(next, g.base, g.label);
}

export function historyReducer<T>(s: HistoryState<T>, a: HistoryAction<T>): HistoryState<T> {
  switch (a.type) {
    case 'reset':
      return initHistory(a.value);
    case 'saved':
      return { ...s, saved: a.value };
    case 'begin':
      return s.gesture ? s : { ...s, gesture: { base: s.present, label: a.label }, lastKey: null };
    case 'end':
      return endGesture(s);
    case 'edit': {
      if (Object.is(a.value, s.present)) return s;
      if (s.gesture) return { ...s, present: a.value };
      if (a.key !== undefined && a.key === s.lastKey && s.past.length > 0) return { ...s, present: a.value, future: [] };
      return { ...commit(s, s.present, a.label), present: a.value, lastKey: a.key ?? null };
    }
    case 'undo': {
      const t = endGesture(s);
      const e = t.past[t.past.length - 1];
      if (!e) return t;
      return {
        ...t,
        past: t.past.slice(0, -1),
        present: e.value,
        future: [...t.future, { value: t.present, label: e.label }],
        lastKey: null,
      };
    }
    case 'redo': {
      const t = endGesture(s);
      const e = t.future[t.future.length - 1];
      if (!e) return t;
      return {
        ...t,
        future: t.future.slice(0, -1),
        present: e.value,
        past: [...t.past, { value: t.present, label: e.label }],
        lastKey: null,
      };
    }
  }
}

export const canUndo = <T>(s: HistoryState<T>): boolean => s.past.length > 0 || (s.gesture !== null && !Object.is(s.gesture.base, s.present));
export const canRedo = <T>(s: HistoryState<T>): boolean => s.future.length > 0;
export const isDirty = <T>(s: HistoryState<T>): boolean => !Object.is(s.present, s.saved);
export const undoLabel = <T>(s: HistoryState<T>): string | null => s.gesture?.label ?? s.past[s.past.length - 1]?.label ?? null;
export const redoLabel = <T>(s: HistoryState<T>): string | null => s.future[s.future.length - 1]?.label ?? null;
