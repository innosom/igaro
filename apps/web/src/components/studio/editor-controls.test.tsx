import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { cloneTemplate, getBuiltIn, type CardTheme } from '@igaro/card-design/browser';
import { sampleCardData } from '@/lib/studio';
import { DesignCanvas } from './design-canvas';
import { ContextMenu, EditorToolbar, ShortcutsPanel, type ViewToggles } from './editor-controls';
import type { DesignEditor } from './use-design-editor';

const theme: CardTheme = {
  primaryColor: '#1e3a8a',
  secondaryColor: '#475569',
  accentColor: '#b45309',
  textColor: '#111111',
  backgroundColor: '#ffffff',
  headingFont: 'noto-sans',
  bodyFont: 'noto-sans',
};
const data = sampleCardData({ institutionName: 'Example University', cardTitle: 'Student ID', typeName: 'Student ID', defs: [], hasLogo: false, hasLogoDark: false, verifyHost: 'verify.example' });
const view: ViewToggles = { showGrid: true, snap: true, safe: false, bleed: true, hasBleed: true, onGrid: () => undefined, onSnap: () => undefined, onSafe: () => undefined, onBleed: () => undefined };
const fakeEd = (over: Partial<DesignEditor['can']> = {}, mac = false): DesignEditor =>
  ({
    mac,
    zoom: 1,
    can: { selection: false, paste: false, align: false, distribute: false, allLocked: false, ...over },
    run: () => undefined,
    align: () => undefined,
    distribute: () => undefined,
    setZoom: () => undefined,
  }) as unknown as DesignEditor;

describe('EditorToolbar', () => {
  it('labels every tool, shows the shortcut in the tooltip and disables Undo and Redo when there is no history', () => {
    const html = renderToStaticMarkup(<EditorToolbar ed={fakeEd()} canUndo={false} canRedo={false} view={view} />);
    expect(html).toContain('role="toolbar"');
    expect(html).toMatch(/<button[^>]*aria-label="Undo"[^>]*disabled=""/);
    expect(html).toMatch(/<button[^>]*aria-label="Redo"[^>]*disabled=""/);
    expect(html).toContain('Undo (Ctrl+Z)');
    expect(html).toContain('Bring to front (Ctrl+Shift+])');
    expect(html).toContain('Keyboard shortcuts (?)');
    for (const l of ['Copy', 'Cut', 'Paste', 'Duplicate', 'Delete', 'Lock', 'Align left', 'Space evenly across', 'Zoom in', 'Actual size (100%)']) expect(html).toContain(`aria-label="${l}"`);
    expect(html).not.toMatch(/ style="/);
  });
  it('enables Undo and Redo with history, and shows Cmd shortcuts on a Mac', () => {
    const html = renderToStaticMarkup(<EditorToolbar ed={fakeEd({ selection: true }, true)} canUndo canRedo view={view} />);
    expect(html).not.toMatch(/<button[^>]*aria-label="Undo"[^>]*disabled=""/);
    expect(html).not.toMatch(/<button[^>]*aria-label="Redo"[^>]*disabled=""/);
    expect(html).toContain('Undo (⌘Z)');
    expect(html).not.toMatch(/<button[^>]*aria-label="Copy"[^>]*disabled=""/);
  });
  it('reports toggle state to assistive technology and hides Bleed on certificates', () => {
    const html = renderToStaticMarkup(<EditorToolbar ed={fakeEd()} canUndo={false} canRedo={false} view={{ ...view, hasBleed: false }} />);
    expect(html).toMatch(/aria-label="Grid" aria-pressed="true"/);
    expect(html).toMatch(/aria-label="Safe area" aria-pressed="false"/);
    expect(html).not.toContain('aria-label="Bleed"');
  });
});

describe('ShortcutsPanel and ContextMenu', () => {
  it('opens as a labelled dialog listing the groups', () => {
    const html = renderToStaticMarkup(<ShortcutsPanel open mac={false} onClose={() => undefined} />);
    expect(html).toContain('role="dialog"');
    expect(html).toContain('aria-modal="true"');
    for (const g of ['History', 'Clipboard', 'Selection', 'Move and size', 'Arrange', 'View']) expect(html).toContain(g);
    expect(html).toContain('Ctrl+Y or Ctrl+Shift+Z');
    expect(renderToStaticMarkup(<ShortcutsPanel open={false} mac={false} onClose={() => undefined} />)).toBe('');
  });
  it('is a menu of menu items with shortcuts and disabled state', () => {
    const html = renderToStaticMarkup(
      <ContextMenu
        at={{ x: 1, y: 1 }}
        onClose={() => undefined}
        items={[
          { label: 'Copy', keys: 'Ctrl+C', onSelect: () => undefined },
          { label: 'Paste', disabled: true, separatorBefore: true, onSelect: () => undefined },
        ]}
      />,
    );
    expect(html).toContain('role="menu"');
    expect(html.match(/role="menuitem"/g)).toHaveLength(2);
    expect(html).toContain('Ctrl+C');
    expect(html).toMatch(/role="menuitem"[^>]*disabled=""/);
    expect(html).not.toMatch(/ style="/);
  });
});

describe('DesignCanvas with several selected and locked elements', () => {
  const t = cloneTemplate(getBuiltIn('id-classic')!.template);
  const props = (over = {}) => ({
    template: t,
    side: 'front' as const,
    theme,
    data,
    selectedId: null,
    onSelect: () => undefined,
    onBox: () => undefined,
    grid: 1,
    snapGuides: true,
    showGrid: false,
    showSafe: false,
    showBleed: false,
    flaggedIds: new Set<string>(),
    backgroundUrl: null,
    logoUrl: null,
    logoDarkUrl: null,
    ...over,
  });
  it('outlines each selected element, shows no resize handles for a group, and marks a locked element in words and a padlock', () => {
    const [a, b] = t.front.elements;
    const html = renderToStaticMarkup(<DesignCanvas {...props({ selectedIds: [a!.id, b!.id], lockedIds: new Set([b!.id]) })} />);
    expect((html.match(/aria-pressed="true"/g) ?? []).length).toBe(2);
    expect(html).not.toContain('cursor-nwse-resize');
    expect(html).toContain('(locked)');
    expect(html).toContain('cursor-not-allowed');
    expect(html).not.toMatch(/ style="/);
  });
  it('shows the resize handles for one unlocked element only', () => {
    const a = t.front.elements[0]!;
    expect(renderToStaticMarkup(<DesignCanvas {...props({ selectedIds: [a.id] })} />)).toContain('cursor-nwse-resize');
    expect(renderToStaticMarkup(<DesignCanvas {...props({ selectedIds: [a.id], lockedIds: new Set([a.id]) })} />)).not.toContain('cursor-nwse-resize');
  });
  it('keeps Tab order equal to the stacking order', () => {
    const html = renderToStaticMarkup(<DesignCanvas {...props({ selectedIds: [t.front.elements[0]!.id] })} />);
    const ids = [...html.matchAll(/data-el-id="([^"]+)"/g)].map((m) => m[1]);
    expect(ids).toEqual(t.front.elements.map((e) => e.id));
  });
});
