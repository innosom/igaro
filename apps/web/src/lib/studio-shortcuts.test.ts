import { describe, expect, it, vi } from 'vitest';
import {
  SHORTCUTS,
  formatShortcut,
  handleShortcut,
  isIgnoredTarget,
  isMacPlatform,
  matchShortcut,
  shortcutRows,
  tooltip,
  type KeyLike,
  type TargetLike,
} from './studio-shortcuts';

const ev = (key: string, o: Partial<KeyLike> = {}): KeyLike => ({ key, ctrlKey: false, metaKey: false, shiftKey: false, altKey: false, ...o });
const win = { mac: false, hasSelection: true };
const mac = { mac: true, hasSelection: true };
const field = (tagName: string, extra: Partial<TargetLike> = {}): TargetLike => ({ tagName, ...extra });

describe('matching', () => {
  it('undo and redo use Ctrl, and Cmd on a Mac', () => {
    expect(matchShortcut(ev('z', { ctrlKey: true }), win)).toEqual({ cmd: 'undo' });
    expect(matchShortcut(ev('z', { metaKey: true }), mac)).toEqual({ cmd: 'undo' });
    expect(matchShortcut(ev('z', { ctrlKey: true }), mac)).toBeNull(); // Ctrl is not the mod key on a Mac
    expect(matchShortcut(ev('z', { metaKey: true }), win)).toBeNull();
    expect(matchShortcut(ev('y', { ctrlKey: true }), win)).toEqual({ cmd: 'redo' });
    expect(matchShortcut(ev('Z', { ctrlKey: true, shiftKey: true }), win)).toEqual({ cmd: 'redo' });
    expect(matchShortcut(ev('z', { metaKey: true, shiftKey: true }), mac)).toEqual({ cmd: 'redo' });
  });
  it('clipboard, select all, delete', () => {
    const c = (k: string) => matchShortcut(ev(k, { ctrlKey: true }), win);
    expect(c('c')).toEqual({ cmd: 'copy' });
    expect(c('x')).toEqual({ cmd: 'cut' });
    expect(c('v')).toEqual({ cmd: 'paste' });
    expect(c('d')).toEqual({ cmd: 'duplicate' });
    expect(c('a')).toEqual({ cmd: 'selectAll' });
    expect(matchShortcut(ev('Delete'), win)).toEqual({ cmd: 'delete' });
    expect(matchShortcut(ev('Backspace'), win)).toEqual({ cmd: 'delete' });
    expect(matchShortcut(ev('Escape'), win)).toEqual({ cmd: 'clear' });
  });
  it('arrows move 1 or 10 steps, with Alt they resize', () => {
    expect(matchShortcut(ev('ArrowLeft'), win)).toEqual({ cmd: 'move', dir: 'left', steps: 1 });
    expect(matchShortcut(ev('ArrowDown', { shiftKey: true }), win)).toEqual({ cmd: 'move', dir: 'down', steps: 10 });
    expect(matchShortcut(ev('ArrowRight', { altKey: true }), win)).toEqual({ cmd: 'resize', dir: 'right', steps: 1 });
    expect(matchShortcut(ev('ArrowUp', { altKey: true, shiftKey: true }), win)).toEqual({ cmd: 'resize', dir: 'up', steps: 10 });
  });
  it('arrange shortcuts match by key position, so shifted brackets work', () => {
    const b = (code: string, shiftKey = false) => matchShortcut(ev(shiftKey ? (code === 'BracketRight' ? '}' : '{') : code === 'BracketRight' ? ']' : '[', { ctrlKey: true, shiftKey, code }), win);
    expect(b('BracketRight')).toEqual({ cmd: 'stack', how: 'forward' });
    expect(b('BracketLeft')).toEqual({ cmd: 'stack', how: 'backward' });
    expect(b('BracketRight', true)).toEqual({ cmd: 'stack', how: 'front' });
    expect(b('BracketLeft', true)).toEqual({ cmd: 'stack', how: 'back' });
    expect(matchShortcut(ev('l', { ctrlKey: true }), win)).toEqual({ cmd: 'lock' });
  });
  it('view, save and help', () => {
    expect(matchShortcut(ev('=', { ctrlKey: true }), win)).toEqual({ cmd: 'zoom', to: 'in' });
    expect(matchShortcut(ev('+', { ctrlKey: true, shiftKey: true }), win)).toEqual({ cmd: 'zoom', to: 'in' });
    expect(matchShortcut(ev('-', { ctrlKey: true }), win)).toEqual({ cmd: 'zoom', to: 'out' });
    expect(matchShortcut(ev('0', { ctrlKey: true }), win)).toEqual({ cmd: 'zoom', to: 'fit' });
    expect(matchShortcut(ev("'", { ctrlKey: true }), win)).toEqual({ cmd: 'grid' });
    expect(matchShortcut(ev('s', { ctrlKey: true }), win)).toEqual({ cmd: 'save' });
    expect(matchShortcut(ev('?', { shiftKey: true }), win)).toEqual({ cmd: 'help' });
  });
  it('selection-only keys do nothing without a selection, so the page keeps scrolling and Backspace stays quiet', () => {
    const none = { mac: false, hasSelection: false };
    expect(matchShortcut(ev('ArrowDown'), none)).toBeNull();
    expect(matchShortcut(ev('Delete'), none)).toBeNull();
    expect(matchShortcut(ev('c', { ctrlKey: true }), none)).toBeNull();
    expect(matchShortcut(ev('v', { ctrlKey: true }), none)).toEqual({ cmd: 'paste' });
    expect(matchShortcut(ev('z', { ctrlKey: true }), none)).toEqual({ cmd: 'undo' });
  });
  it('ignores unrelated and extra-modifier presses', () => {
    expect(matchShortcut(ev('q'), win)).toBeNull();
    expect(matchShortcut(ev('z', { ctrlKey: true, altKey: true }), win)).toBeNull();
    expect(matchShortcut(ev('c'), win)).toBeNull();
  });
});

describe('typing in a control', () => {
  const targets: [string, TargetLike][] = [
    ['text input', field('INPUT', { type: 'text' })],
    ['colour field', field('INPUT')],
    ['number input', field('INPUT', { type: 'number' })],
    ['textarea', field('TEXTAREA')],
    ['select', field('SELECT')],
    ['contenteditable', field('DIV', { isContentEditable: true })],
    ['tab', field('BUTTON', { getAttribute: (n) => (n === 'role' ? 'tab' : null) })],
    ['inside a dialog', field('BUTTON', { closest: (s) => (s.includes('dialog') ? {} : null) })],
  ];
  for (const [name, target] of targets) {
    it(`does not fire from a ${name}`, () => {
      for (const e of [ev('z', { ctrlKey: true, target }), ev('Delete', { target }), ev('ArrowLeft', { target }), ev('c', { ctrlKey: true, target }), ev('?', { shiftKey: true, target })]) {
        const run = vi.fn();
        const prevent = vi.fn();
        expect(handleShortcut({ ...e, preventDefault: prevent }, win, run)).toBeNull();
        expect(run).not.toHaveBeenCalled();
        expect(prevent).not.toHaveBeenCalled(); // the field keeps its own undo, delete and cursor keys
      }
    });
  }
  it('still fires from a checkbox or a button', () => {
    expect(isIgnoredTarget(field('INPUT', { type: 'checkbox' }))).toBe(false);
    expect(isIgnoredTarget(field('BUTTON'))).toBe(false);
    expect(isIgnoredTarget(null)).toBe(false);
    expect(matchShortcut(ev('z', { ctrlKey: true, target: field('INPUT', { type: 'checkbox' }) }), win)).toEqual({ cmd: 'undo' });
  });
});

describe('Ctrl+S', () => {
  it('calls save and stops the browser save dialog', () => {
    const save = vi.fn();
    const prevent = vi.fn();
    const a = handleShortcut({ ...ev('s', { ctrlKey: true }), preventDefault: prevent }, win, (x) => x.cmd === 'save' && save());
    expect(a).toEqual({ cmd: 'save' });
    expect(save).toHaveBeenCalledOnce();
    expect(prevent).toHaveBeenCalledOnce();
  });
  it('uses Cmd+S on a Mac and works from inside a text field too', () => {
    const run = vi.fn();
    handleShortcut({ ...ev('s', { metaKey: true, target: field('INPUT', { type: 'text' }) }), preventDefault: () => undefined }, mac, run);
    expect(run).toHaveBeenCalledWith({ cmd: 'save' });
  });
  it('Ctrl+Shift+S is not ours', () => {
    expect(matchShortcut(ev('s', { ctrlKey: true, shiftKey: true }), win)).toBeNull();
  });
});

describe('labels', () => {
  it('formats for each platform', () => {
    const d = SHORTCUTS.find((s) => s.action.cmd === 'stack' && s.action.how === 'front')!;
    expect(formatShortcut(d, false)).toBe('Ctrl+Shift+]');
    expect(formatShortcut(d, true)).toBe('⇧⌘]');
    expect(tooltip('Undo', { cmd: 'undo' }, false)).toBe('Undo (Ctrl+Z)');
    expect(tooltip('Undo', { cmd: 'undo' }, true)).toBe('Undo (⌘Z)');
    expect(tooltip('Group', { cmd: 'help' }, false)).toBe('Group (?)');
  });
  it('detects a Mac', () => {
    expect(isMacPlatform('MacIntel')).toBe(true);
    expect(isMacPlatform('Linux x86_64')).toBe(false);
    expect(isMacPlatform('Win32')).toBe(false);
  });
  it('the shortcuts panel lists every group once with the redo keys joined', () => {
    const rows = shortcutRows(false);
    expect(rows.map((r) => r.group)).toEqual(['History', 'Clipboard', 'Selection', 'Move and size', 'Arrange', 'View', 'File', 'Help']);
    const redo = rows[0]!.rows.find((r) => r.label === 'Redo')!;
    expect(redo.keys).toBe('Ctrl+Y or Ctrl+Shift+Z');
    expect(rows.find((r) => r.group === 'Move and size')!.rows.map((r) => r.keys)).toContain('Alt+Shift+Arrow keys');
  });
});
