// Keyboard shortcuts for the design editor (T-079, ADR 0054). One table drives matching, the toolbar tooltips and the
// "Keyboard shortcuts" panel, so they cannot disagree. Pure: no DOM access beyond reading the event's target.
// "mod" is Cmd on macOS and Ctrl everywhere else.

export type Dir = 'left' | 'right' | 'up' | 'down';

export type Action =
  | { cmd: 'undo' }
  | { cmd: 'redo' }
  | { cmd: 'copy' }
  | { cmd: 'cut' }
  | { cmd: 'paste' }
  | { cmd: 'duplicate' }
  | { cmd: 'delete' }
  | { cmd: 'selectAll' }
  | { cmd: 'clear' }
  | { cmd: 'cycle'; dir: 1 | -1 }
  | { cmd: 'move'; dir: Dir; steps: 1 | 10 }
  | { cmd: 'resize'; dir: Dir; steps: 1 | 10 }
  | { cmd: 'stack'; how: 'forward' | 'backward' | 'front' | 'back' }
  | { cmd: 'lock' }
  | { cmd: 'zoom'; to: 'in' | 'out' | 'fit' }
  | { cmd: 'grid' }
  | { cmd: 'save' }
  | { cmd: 'help' };

export type Group = 'History' | 'Clipboard' | 'Selection' | 'Move and size' | 'Arrange' | 'View' | 'File' | 'Help';

export interface ShortcutDef {
  action: Action;
  label: string;
  group: Group;
  /** Matched against `event.key` (lower-cased) ... */
  keys?: string[];
  /** ... or `event.code` (for brackets, which move with the keyboard layout). */
  codes?: string[];
  /** What to show for the key, e.g. "Z", "]", "Delete". */
  show: string;
  mod?: boolean;
  /** true: Shift required; false: Shift must be off; undefined: ignore Shift (symbols like "?" and "+"). */
  shift?: boolean;
  alt?: boolean;
  /** Only meaningful with something selected (so Delete and the arrows keep their normal job otherwise). */
  needsSelection?: boolean;
}

const arrows: { dir: Dir; key: string; show: string }[] = [
  { dir: 'left', key: 'arrowleft', show: 'Left' },
  { dir: 'right', key: 'arrowright', show: 'Right' },
  { dir: 'up', key: 'arrowup', show: 'Up' },
  { dir: 'down', key: 'arrowdown', show: 'Down' },
];

export const SHORTCUTS: readonly ShortcutDef[] = [
  { action: { cmd: 'undo' }, label: 'Undo', group: 'History', keys: ['z'], show: 'Z', mod: true, shift: false },
  { action: { cmd: 'redo' }, label: 'Redo', group: 'History', keys: ['y'], show: 'Y', mod: true, shift: false },
  { action: { cmd: 'redo' }, label: 'Redo', group: 'History', keys: ['z'], show: 'Z', mod: true, shift: true },
  { action: { cmd: 'copy' }, label: 'Copy', group: 'Clipboard', keys: ['c'], show: 'C', mod: true, shift: false, needsSelection: true },
  { action: { cmd: 'cut' }, label: 'Cut', group: 'Clipboard', keys: ['x'], show: 'X', mod: true, shift: false, needsSelection: true },
  { action: { cmd: 'paste' }, label: 'Paste', group: 'Clipboard', keys: ['v'], show: 'V', mod: true, shift: false },
  { action: { cmd: 'duplicate' }, label: 'Duplicate', group: 'Clipboard', keys: ['d'], show: 'D', mod: true, shift: false, needsSelection: true },
  { action: { cmd: 'delete' }, label: 'Delete', group: 'Clipboard', keys: ['delete', 'backspace'], show: 'Delete', shift: false, needsSelection: true },
  { action: { cmd: 'selectAll' }, label: 'Select all on this side', group: 'Selection', keys: ['a'], show: 'A', mod: true, shift: false },
  { action: { cmd: 'clear' }, label: 'Clear the selection', group: 'Selection', keys: ['escape'], show: 'Esc', needsSelection: true },
  { action: { cmd: 'cycle', dir: 1 }, label: 'Next element', group: 'Selection', keys: ['tab'], show: 'Tab', shift: false },
  { action: { cmd: 'cycle', dir: -1 }, label: 'Previous element', group: 'Selection', keys: ['tab'], show: 'Tab', shift: true },
  ...arrows.flatMap((a): ShortcutDef[] => [
    { action: { cmd: 'move', dir: a.dir, steps: 1 }, label: `Move ${a.dir} one grid step`, group: 'Move and size', keys: [a.key], show: a.show, shift: false, alt: false, needsSelection: true },
    { action: { cmd: 'move', dir: a.dir, steps: 10 }, label: `Move ${a.dir} ten grid steps`, group: 'Move and size', keys: [a.key], show: a.show, shift: true, alt: false, needsSelection: true },
    { action: { cmd: 'resize', dir: a.dir, steps: 1 }, label: `Resize ${a.dir} one grid step`, group: 'Move and size', keys: [a.key], show: a.show, shift: false, alt: true, needsSelection: true },
    { action: { cmd: 'resize', dir: a.dir, steps: 10 }, label: `Resize ${a.dir} ten grid steps`, group: 'Move and size', keys: [a.key], show: a.show, shift: true, alt: true, needsSelection: true },
  ]),
  { action: { cmd: 'stack', how: 'forward' }, label: 'Bring forward', group: 'Arrange', codes: ['BracketRight'], show: ']', mod: true, shift: false, needsSelection: true },
  { action: { cmd: 'stack', how: 'backward' }, label: 'Send backward', group: 'Arrange', codes: ['BracketLeft'], show: '[', mod: true, shift: false, needsSelection: true },
  { action: { cmd: 'stack', how: 'front' }, label: 'Bring to front', group: 'Arrange', codes: ['BracketRight'], show: ']', mod: true, shift: true, needsSelection: true },
  { action: { cmd: 'stack', how: 'back' }, label: 'Send to back', group: 'Arrange', codes: ['BracketLeft'], show: '[', mod: true, shift: true, needsSelection: true },
  { action: { cmd: 'lock' }, label: 'Lock or unlock', group: 'Arrange', keys: ['l'], show: 'L', mod: true, shift: false, needsSelection: true },
  { action: { cmd: 'zoom', to: 'in' }, label: 'Zoom in', group: 'View', keys: ['=', '+'], show: '=', mod: true },
  { action: { cmd: 'zoom', to: 'out' }, label: 'Zoom out', group: 'View', keys: ['-', '_'], show: '-', mod: true },
  { action: { cmd: 'zoom', to: 'fit' }, label: 'Fit to the window', group: 'View', keys: ['0'], show: '0', mod: true },
  { action: { cmd: 'grid' }, label: 'Show or hide the grid', group: 'View', keys: ["'"], show: "'", mod: true },
  { action: { cmd: 'save' }, label: 'Save draft', group: 'File', keys: ['s'], show: 'S', mod: true, shift: false },
  { action: { cmd: 'help' }, label: 'Keyboard shortcuts', group: 'Help', keys: ['?'], show: '?' },
];

/** The slice of a keyboard event the matcher needs, so tests do not need a DOM. */
export interface KeyLike {
  key: string;
  code?: string;
  ctrlKey: boolean;
  metaKey: boolean;
  shiftKey: boolean;
  altKey: boolean;
  target?: TargetLike | null;
}
export interface TargetLike {
  tagName?: string;
  type?: string;
  isContentEditable?: boolean;
  getAttribute?: (name: string) => string | null;
  closest?: (selector: string) => unknown;
}

export const isMacPlatform = (platform: string): boolean => /mac|iphone|ipad|ipod/i.test(platform);

const TEXT_INPUT_TYPES_EXCLUDED = new Set(['checkbox', 'button', 'submit', 'reset', 'image', 'file']);
const IGNORED_ROLES = new Set(['textbox', 'combobox', 'searchbox', 'spinbutton', 'slider', 'tab', 'menu', 'menuitem', 'listbox', 'option']);

/** True when keys belong to the control being used: text fields, colour field, selects, tabs, menus, open dialogs. */
export function isIgnoredTarget(t: TargetLike | null | undefined): boolean {
  if (!t) return false;
  const tag = (t.tagName ?? '').toUpperCase();
  if (tag === 'TEXTAREA' || tag === 'SELECT') return true;
  if (tag === 'INPUT' && !TEXT_INPUT_TYPES_EXCLUDED.has((t.type ?? 'text').toLowerCase())) return true;
  if (t.isContentEditable) return true;
  const role = t.getAttribute?.('role');
  if (role && IGNORED_ROLES.has(role)) return true;
  if (t.closest?.('[role="dialog"],[role="alertdialog"],[role="menu"]')) return true;
  return false;
}

function modifiersMatch(d: ShortcutDef, e: KeyLike, mac: boolean): boolean {
  const mod = mac ? e.metaKey : e.ctrlKey;
  const other = mac ? e.ctrlKey : e.metaKey;
  if (other) return false;
  if (Boolean(d.mod) !== mod) return false;
  if (d.shift !== undefined && d.shift !== e.shiftKey) return false;
  // Alt changes the typed character on a Mac, so symbols are matched by code; "?" and "+" ignore Alt.
  if (d.alt !== undefined && d.alt !== e.altKey) return false;
  if (d.alt === undefined && e.altKey && !d.keys?.includes('?')) return false;
  return true;
}

export interface MatchOptions {
  mac: boolean;
  hasSelection: boolean;
}

/** The action for a key press, or null when it is not ours. Never looks at the page: the caller applies it. */
export function matchShortcut(e: KeyLike, o: MatchOptions): Action | null {
  const ignored = isIgnoredTarget(e.target);
  const key = e.key.toLowerCase();
  for (const d of SHORTCUTS) {
    const hit = (d.keys?.includes(key) ?? false) || (d.codes?.includes(e.code ?? '') ?? false);
    if (!hit || !modifiersMatch(d, e, o.mac)) continue;
    // Typing in a field: only Save still works (it also stops the browser's save dialog). The field keeps every other key.
    if (ignored && d.action.cmd !== 'save') return null;
    if (d.needsSelection && !o.hasSelection) return null;
    return d.action;
  }
  return null;
}

/**
 * Match and run. Calls `preventDefault` when the key is ours, so the browser does not also act (save dialog, scrolling,
 * back navigation on Backspace, ...). Returns the action that ran.
 */
export function handleShortcut(e: KeyLike & { preventDefault: () => void }, o: MatchOptions, run: (a: Action) => void): Action | null {
  const a = matchShortcut(e, o);
  if (!a) return null;
  e.preventDefault();
  run(a);
  return a;
}

const GLYPH = { mod: '⌘', shift: '⇧', alt: '⌥' } as const;

/** "Ctrl+Shift+]" or, on a Mac, the symbols. */
export function formatShortcut(d: ShortcutDef, mac: boolean): string {
  const parts: string[] = [];
  if (mac) {
    if (d.alt) parts.push(GLYPH.alt);
    if (d.shift) parts.push(GLYPH.shift);
    if (d.mod) parts.push(GLYPH.mod);
    return parts.join('') + d.show;
  }
  if (d.mod) parts.push('Ctrl');
  if (d.alt) parts.push('Alt');
  if (d.shift) parts.push('Shift');
  parts.push(d.show);
  return parts.join('+');
}

const same = (a: Action, b: Action): boolean => JSON.stringify(a) === JSON.stringify(b);

/** All shortcuts for an action, e.g. Redo has two. */
export function shortcutsFor(a: Action): ShortcutDef[] {
  return SHORTCUTS.filter((d) => same(d.action, a));
}

/** The first shortcut for an action as text ("Ctrl+Z"), or undefined when it has none. */
export function shortcutText(a: Action, mac: boolean): string | undefined {
  const d = shortcutsFor(a)[0];
  return d ? formatShortcut(d, mac) : undefined;
}

/** Tooltip text: "Undo (Ctrl+Z)". */
export function tooltip(label: string, a: Action, mac: boolean): string {
  const d = shortcutsFor(a)[0];
  return d ? `${label} (${formatShortcut(d, mac)})` : label;
}

/** The panel's rows: one per group, redo's two keys joined, the four arrows collapsed. */
export function shortcutRows(mac: boolean): { group: Group; rows: { label: string; keys: string }[] }[] {
  const groups = new Map<Group, { label: string; keys: string[] }[]>();
  const add = (g: Group, label: string, keys: string): void => {
    const list = groups.get(g) ?? [];
    const row = list.find((r) => r.label === label);
    if (row) row.keys.push(keys);
    else list.push({ label, keys: [keys] });
    groups.set(g, list);
  };
  for (const d of SHORTCUTS) {
    if (d.action.cmd === 'move' || d.action.cmd === 'resize') continue;
    add(d.group, d.label, formatShortcut(d, mac));
  }
  const arrowKeys = (d: Partial<ShortcutDef>): string => formatShortcut({ show: 'Arrow keys', label: '', group: 'Move and size', action: { cmd: 'undo' }, ...d }, mac);
  add('Move and size', 'Move one grid step', arrowKeys({}));
  add('Move and size', 'Move ten grid steps', arrowKeys({ shift: true }));
  add('Move and size', 'Resize one grid step', arrowKeys({ alt: true }));
  add('Move and size', 'Resize ten grid steps', arrowKeys({ alt: true, shift: true }));
  const order: Group[] = ['History', 'Clipboard', 'Selection', 'Move and size', 'Arrange', 'View', 'File', 'Help'];
  return order
    .filter((g) => groups.has(g))
    .map((g) => ({ group: g, rows: groups.get(g)!.map((r) => ({ label: r.label, keys: r.keys.join(' or ') })) }));
}
