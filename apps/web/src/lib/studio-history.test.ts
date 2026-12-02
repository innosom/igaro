import { describe, expect, it } from 'vitest';
import {
  HISTORY_LIMIT,
  canRedo,
  canUndo,
  historyReducer,
  initHistory,
  isDirty,
  redoLabel,
  undoLabel,
  type HistoryAction,
  type HistoryState,
} from './studio-history';

type S = HistoryState<{ n: number }>;
const run = (s: S, ...acts: HistoryAction<{ n: number }>[]): S => acts.reduce(historyReducer, s);
const v = (n: number) => ({ n });

describe('history reducer', () => {
  it('undoes and redoes step by step and reports the labels', () => {
    const a = v(0);
    const b = v(1);
    const c = v(2);
    let s = run(initHistory(a), { type: 'edit', value: b, label: 'move A' }, { type: 'edit', value: c, label: 'delete B' });
    expect(s.present).toBe(c);
    expect(undoLabel(s)).toBe('delete B');
    s = run(s, { type: 'undo' });
    expect(s.present).toBe(b);
    expect(redoLabel(s)).toBe('delete B');
    s = run(s, { type: 'undo' });
    expect(s.present).toBe(a);
    expect(canUndo(s)).toBe(false);
    s = run(s, { type: 'undo' });
    expect(s.present).toBe(a);
    s = run(s, { type: 'redo' }, { type: 'redo' });
    expect(s.present).toBe(c);
    expect(canRedo(s)).toBe(false);
    expect(run(s, { type: 'redo' }).present).toBe(c);
  });

  it('branches: a new edit after an undo drops the redo steps', () => {
    let s = run(initHistory(v(0)), { type: 'edit', value: v(1), label: 'one' }, { type: 'edit', value: v(2), label: 'two' }, { type: 'undo' });
    expect(canRedo(s)).toBe(true);
    s = run(s, { type: 'edit', value: v(9), label: 'other' });
    expect(canRedo(s)).toBe(false);
    expect(s.past.map((e) => e.label)).toEqual(['one', 'other']);
  });

  it('counts a whole drag as one step', () => {
    const start = v(0);
    let s = run(initHistory(start), { type: 'begin', label: 'move Logo' });
    for (let i = 1; i <= 40; i++) s = run(s, { type: 'edit', value: v(i), label: 'ignored' });
    s = run(s, { type: 'end' });
    expect(s.past).toHaveLength(1);
    expect(s.present.n).toBe(40);
    s = run(s, { type: 'undo' });
    expect(s.present).toBe(start);
    expect(redoLabel(s)).toBe('move Logo');
  });

  it('adds nothing for a drag that changed nothing, or an edit with the same value', () => {
    const start = v(0);
    let s = run(initHistory(start), { type: 'begin', label: 'move' }, { type: 'end' });
    expect(s.past).toHaveLength(0);
    s = run(s, { type: 'edit', value: start, label: 'noop' });
    expect(s.past).toHaveLength(0);
    expect(isDirty(s)).toBe(false);
  });

  it('undo in the middle of a drag finishes it first', () => {
    const start = v(0);
    const s = run(initHistory(start), { type: 'begin', label: 'move' }, { type: 'edit', value: v(5), label: 'x' }, { type: 'undo' });
    expect(s.present).toBe(start);
    expect(s.gesture).toBeNull();
    expect(canRedo(s)).toBe(true);
  });

  it('keeps at most 100 steps, dropping the oldest', () => {
    let s = initHistory(v(0));
    for (let i = 1; i <= HISTORY_LIMIT + 25; i++) s = run(s, { type: 'edit', value: v(i), label: `s${i}` });
    expect(s.past).toHaveLength(HISTORY_LIMIT);
    for (let i = 0; i < HISTORY_LIMIT + 10; i++) s = run(s, { type: 'undo' });
    expect(s.present.n).toBe(25); // 125 edits, only the last 100 can be undone
    expect(canUndo(s)).toBe(false);
  });

  it('merges edits with the same key (typing) into one step, but not across other edits', () => {
    let s = run(initHistory(v(0)), { type: 'edit', value: v(1), label: 'text', key: 'k' }, { type: 'edit', value: v(2), label: 'text', key: 'k' });
    expect(s.past).toHaveLength(1);
    s = run(s, { type: 'edit', value: v(3), label: 'other' }, { type: 'edit', value: v(4), label: 'text', key: 'k' });
    expect(s.past).toHaveLength(3);
  });

  it('tracks unsaved changes by reference, so undoing back to the saved value is clean', () => {
    const a = v(0);
    let s = run(initHistory(a), { type: 'edit', value: v(1), label: 'e' });
    expect(isDirty(s)).toBe(true);
    s = run(s, { type: 'undo' });
    expect(isDirty(s)).toBe(false);
    s = run(s, { type: 'redo' });
    s = run(s, { type: 'saved', value: s.present });
    expect(isDirty(s)).toBe(false);
    s = run(s, { type: 'undo' });
    expect(isDirty(s)).toBe(true);
    expect(canRedo(s)).toBe(true);
  });

  it('reset clears everything', () => {
    const s = run(initHistory(v(0)), { type: 'edit', value: v(1), label: 'e' }, { type: 'reset', value: v(7) });
    expect(s.past).toHaveLength(0);
    expect(s.present.n).toBe(7);
    expect(isDirty(s)).toBe(false);
  });
});
