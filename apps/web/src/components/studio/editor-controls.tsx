'use client';

// Toolbar, right-click menu, shortcuts panel and scrolling viewport for the design editor (T-079, ADR 0054).
// Every control here calls an action of `useDesignEditor`; nothing in this file edits the template itself.
import { useEffect, useId, useRef, type ReactNode } from 'react';
import {
  AlignCenterHorizontal,
  AlignCenterVertical,
  AlignEndHorizontal,
  AlignEndVertical,
  AlignHorizontalSpaceBetween,
  AlignStartHorizontal,
  AlignStartVertical,
  AlignVerticalSpaceBetween,
  ArrowDown,
  ArrowUp,
  BringToFront,
  ClipboardPaste,
  Copy,
  CopyPlus,
  Frame,
  Grid3x3,
  Keyboard,
  Lock,
  LockOpen,
  Magnet,
  Maximize,
  Redo2,
  Scan,
  Scissors,
  SendToBack,
  SquareDashed,
  Trash,
  Undo2,
  ZoomIn,
  ZoomOut,
  type LucideIcon,
} from 'lucide-react';
import type { Align } from '@/lib/studio-geometry';
import { shortcutRows, tooltip, type Action } from '@/lib/studio-shortcuts';
import { wheelDir, zoomLabel, type Zoom } from '@/lib/studio-view';
import type { DesignEditor } from './use-design-editor';

const toolCls =
  'inline-flex h-10 min-w-10 items-center justify-center gap-1 rounded-md border border-line-strong bg-panel px-2 text-sm font-medium text-ink hover:bg-subtle disabled:cursor-not-allowed disabled:opacity-50 aria-pressed:border-ink aria-pressed:bg-ink aria-pressed:text-panel';

interface ToolProps {
  icon: LucideIcon;
  label: string;
  action?: Action;
  mac: boolean;
  onClick: () => void;
  disabled?: boolean;
  pressed?: boolean;
  text?: string;
}

function Tool({ icon: Icon, label, action, mac, onClick, disabled, pressed, text }: ToolProps) {
  const tip = action ? tooltip(label, action, mac) : label;
  return (
    <span className="group relative inline-flex">
      <button type="button" data-tool="" aria-label={label} aria-pressed={pressed} disabled={disabled} onClick={onClick} className={toolCls}>
        <Icon aria-hidden="true" className="h-5 w-5" />
        {text && <span>{text}</span>}
      </button>
      <span
        role="tooltip"
        className="pointer-events-none absolute left-1/2 top-full z-30 mt-1 hidden -translate-x-1/2 whitespace-nowrap rounded bg-ink px-2 py-1 text-xs text-panel group-focus-within:block group-hover:block"
      >
        {tip}
      </span>
    </span>
  );
}

const sep = <span aria-hidden="true" className="mx-1 hidden h-6 w-px bg-line-strong sm:inline-block" />;

export const ALIGN_ITEMS: { a: Align; label: string; icon: LucideIcon }[] = [
  { a: 'left', label: 'Align left', icon: AlignStartVertical },
  { a: 'center', label: 'Align centre', icon: AlignCenterVertical },
  { a: 'right', label: 'Align right', icon: AlignEndVertical },
  { a: 'top', label: 'Align top', icon: AlignStartHorizontal },
  { a: 'middle', label: 'Align middle', icon: AlignCenterHorizontal },
  { a: 'bottom', label: 'Align bottom', icon: AlignEndHorizontal },
];

export interface ViewToggles {
  showGrid: boolean;
  snap: boolean;
  safe: boolean;
  bleed: boolean;
  hasBleed: boolean;
  onGrid: () => void;
  onSnap: () => void;
  onSafe: () => void;
  onBleed: () => void;
}

export function EditorToolbar(props: {
  ed: DesignEditor;
  canUndo: boolean;
  canRedo: boolean;
  view: ViewToggles;
}) {
  const { ed, view } = props;
  const ref = useRef<HTMLDivElement | null>(null);
  const mac = ed.mac;
  const sel = ed.can.selection;
  const run = (a: Action) => () => ed.run(a);

  // Roving tab stop: one button is in the Tab order; Left/Right/Home/End move between the buttons.
  useEffect(() => {
    const root = ref.current;
    if (!root) return;
    const tools = [...root.querySelectorAll<HTMLButtonElement>('button[data-tool]')];
    const current = tools.find((b) => b.tabIndex === 0 && !b.disabled);
    for (const b of tools) if (b !== current) b.tabIndex = -1;
    if (!current) tools.find((b) => !b.disabled)?.setAttribute('tabindex', '0');
  });

  function onKeyDown(e: React.KeyboardEvent<HTMLDivElement>) {
    const root = ref.current;
    if (!root || !['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(e.key)) return;
    const tools = [...root.querySelectorAll<HTMLButtonElement>('button[data-tool]:not(:disabled)')];
    const i = tools.indexOf(document.activeElement as HTMLButtonElement);
    if (i < 0) return;
    const n = e.key === 'Home' ? 0 : e.key === 'End' ? tools.length - 1 : (i + (e.key === 'ArrowRight' ? 1 : -1) + tools.length) % tools.length;
    e.preventDefault(); // the canvas shortcut handler must not also move the selected element
    for (const b of root.querySelectorAll<HTMLButtonElement>('button[data-tool]')) b.tabIndex = -1;
    tools[n]!.tabIndex = 0;
    tools[n]!.focus();
  }

  return (
    <div ref={ref} role="toolbar" aria-label="Design editor tools" aria-orientation="horizontal" onKeyDown={onKeyDown} className="flex flex-wrap items-center gap-1">
      <Tool icon={Undo2} label="Undo" action={{ cmd: 'undo' }} mac={mac} disabled={!props.canUndo} onClick={run({ cmd: 'undo' })} text="Undo" />
      <Tool icon={Redo2} label="Redo" action={{ cmd: 'redo' }} mac={mac} disabled={!props.canRedo} onClick={run({ cmd: 'redo' })} text="Redo" />
      {sep}
      <Tool icon={Copy} label="Copy" action={{ cmd: 'copy' }} mac={mac} disabled={!sel} onClick={run({ cmd: 'copy' })} />
      <Tool icon={Scissors} label="Cut" action={{ cmd: 'cut' }} mac={mac} disabled={!sel} onClick={run({ cmd: 'cut' })} />
      <Tool icon={ClipboardPaste} label="Paste" action={{ cmd: 'paste' }} mac={mac} disabled={!ed.can.paste} onClick={run({ cmd: 'paste' })} />
      <Tool icon={CopyPlus} label="Duplicate" action={{ cmd: 'duplicate' }} mac={mac} disabled={!sel} onClick={run({ cmd: 'duplicate' })} />
      <Tool icon={Trash} label="Delete" action={{ cmd: 'delete' }} mac={mac} disabled={!sel} onClick={run({ cmd: 'delete' })} />
      {sep}
      <Tool icon={ArrowUp} label="Bring forward" action={{ cmd: 'stack', how: 'forward' }} mac={mac} disabled={!sel} onClick={run({ cmd: 'stack', how: 'forward' })} />
      <Tool icon={ArrowDown} label="Send backward" action={{ cmd: 'stack', how: 'backward' }} mac={mac} disabled={!sel} onClick={run({ cmd: 'stack', how: 'backward' })} />
      <Tool icon={BringToFront} label="Bring to front" action={{ cmd: 'stack', how: 'front' }} mac={mac} disabled={!sel} onClick={run({ cmd: 'stack', how: 'front' })} />
      <Tool icon={SendToBack} label="Send to back" action={{ cmd: 'stack', how: 'back' }} mac={mac} disabled={!sel} onClick={run({ cmd: 'stack', how: 'back' })} />
      <Tool icon={ed.can.allLocked ? LockOpen : Lock} label={ed.can.allLocked ? 'Unlock' : 'Lock'} action={{ cmd: 'lock' }} mac={mac} disabled={!sel} onClick={run({ cmd: 'lock' })} />
      {sep}
      {ALIGN_ITEMS.map((x) => (
        <Tool key={x.a} icon={x.icon} label={x.label} mac={mac} disabled={!ed.can.align} onClick={() => ed.align(x.a)} />
      ))}
      <Tool icon={AlignHorizontalSpaceBetween} label="Space evenly across" mac={mac} disabled={!ed.can.distribute} onClick={() => ed.distribute('horizontal')} />
      <Tool icon={AlignVerticalSpaceBetween} label="Space evenly down" mac={mac} disabled={!ed.can.distribute} onClick={() => ed.distribute('vertical')} />
      {sep}
      <Tool icon={ZoomOut} label="Zoom out" action={{ cmd: 'zoom', to: 'out' }} mac={mac} onClick={run({ cmd: 'zoom', to: 'out' })} />
      <Tool icon={Maximize} label="Fit to the window" action={{ cmd: 'zoom', to: 'fit' }} mac={mac} onClick={run({ cmd: 'zoom', to: 'fit' })} text={zoomLabel(ed.zoom)} />
      <Tool icon={ZoomIn} label="Zoom in" action={{ cmd: 'zoom', to: 'in' }} mac={mac} onClick={run({ cmd: 'zoom', to: 'in' })} />
      <Tool icon={Scan} label="Actual size (100%)" mac={mac} pressed={ed.zoom === 'actual'} onClick={() => ed.setZoom('actual')} />
      {sep}
      <Tool icon={Grid3x3} label="Grid" action={{ cmd: 'grid' }} mac={mac} pressed={view.showGrid} onClick={view.onGrid} />
      <Tool icon={Magnet} label="Snap to edges and centres" mac={mac} pressed={view.snap} onClick={view.onSnap} />
      <Tool icon={SquareDashed} label="Safe area" mac={mac} pressed={view.safe} onClick={view.onSafe} />
      {view.hasBleed && <Tool icon={Frame} label="Bleed" mac={mac} pressed={view.bleed} onClick={view.onBleed} />}
      {sep}
      <Tool icon={Keyboard} label="Keyboard shortcuts" action={{ cmd: 'help' }} mac={mac} onClick={run({ cmd: 'help' })} />
    </div>
  );
}

// ---- Right-click menu ----

export interface MenuItem {
  label: string;
  keys?: string;
  disabled?: boolean;
  separatorBefore?: boolean;
  onSelect: () => void;
}

export function ContextMenu(props: { at: { x: number; y: number }; items: MenuItem[]; onClose: () => void }) {
  const ref = useRef<HTMLDivElement | null>(null);
  const opener = useRef<Element | null>(null);

  useEffect(() => {
    opener.current = document.activeElement;
    const el = ref.current;
    if (el) {
      // Position through the DOM (allowed by the CSP) and keep the menu on screen.
      const r = el.getBoundingClientRect();
      el.style.left = `${Math.max(4, Math.min(props.at.x, window.innerWidth - r.width - 4))}px`;
      el.style.top = `${Math.max(4, Math.min(props.at.y, window.innerHeight - r.height - 4))}px`;
      el.querySelector<HTMLButtonElement>('button:not(:disabled)')?.focus();
    }
    const away = (e: PointerEvent): void => {
      if (ref.current && !ref.current.contains(e.target as Node)) props.onClose();
    };
    document.addEventListener('pointerdown', away, true);
    return () => {
      document.removeEventListener('pointerdown', away, true);
      (opener.current as HTMLElement | null)?.focus?.();
    };
    // the menu opens once per mount
  }, []);

  function onKeyDown(e: React.KeyboardEvent) {
    const items = [...(ref.current?.querySelectorAll<HTMLButtonElement>('button:not(:disabled)') ?? [])];
    const i = items.indexOf(document.activeElement as HTMLButtonElement);
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      props.onClose();
    } else if (e.key === 'ArrowDown' || e.key === 'ArrowUp' || e.key === 'Home' || e.key === 'End') {
      e.preventDefault();
      const n = e.key === 'Home' ? 0 : e.key === 'End' ? items.length - 1 : (i + (e.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length;
      items[n]?.focus();
    } else if (e.key === 'Tab') {
      e.preventDefault();
      props.onClose();
    }
  }

  return (
    <div
      ref={ref}
      role="menu"
      aria-label="Element actions"
      onKeyDown={onKeyDown}
      onContextMenu={(e) => e.preventDefault()}
      className="fixed left-0 top-0 z-50 max-h-[80vh] min-w-56 overflow-auto rounded-md border border-line-strong bg-panel py-1 shadow-xl"
    >
      {props.items.map((it) => (
        <div key={it.label}>
          {it.separatorBefore && <hr className="my-1 border-line" />}
          <button
            type="button"
            role="menuitem"
            tabIndex={-1}
            disabled={it.disabled}
            onClick={() => {
              props.onClose();
              it.onSelect();
            }}
            className="flex w-full items-center justify-between gap-6 px-3 py-2 text-left text-sm text-ink hover:bg-subtle focus:bg-subtle disabled:cursor-not-allowed disabled:opacity-50"
          >
            <span>{it.label}</span>
            {it.keys && <span className="text-xs text-muted">{it.keys}</span>}
          </button>
        </div>
      ))}
    </div>
  );
}

// ---- Shortcuts panel ----

export function ShortcutsPanel(props: { open: boolean; mac: boolean; onClose: () => void }) {
  const id = useId();
  const box = useRef<HTMLDivElement | null>(null);
  const opener = useRef<Element | null>(null);

  useEffect(() => {
    if (!props.open) return;
    opener.current = document.activeElement;
    box.current?.querySelector<HTMLButtonElement>('button')?.focus();
    return () => {
      (opener.current as HTMLElement | null)?.focus?.();
    };
  }, [props.open]);

  if (!props.open) return null;

  function onKeyDown(e: React.KeyboardEvent) {
    if (e.key === 'Escape') {
      e.stopPropagation();
      props.onClose();
    } else if (e.key === 'Tab') {
      e.preventDefault(); // the only control is Close: keep focus on it
      box.current?.querySelector<HTMLButtonElement>('button')?.focus();
    }
  }

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4" onKeyDown={onKeyDown}>
      <div ref={box} role="dialog" aria-modal="true" aria-labelledby={`${id}-t`} className="flex max-h-[90vh] w-full max-w-2xl flex-col rounded-lg border border-line-strong bg-panel p-5 shadow-xl">
        <div className="mb-3 flex items-center justify-between gap-4">
          <h2 id={`${id}-t`} className="text-lg font-bold text-ink">
            Keyboard shortcuts
          </h2>
          <button type="button" onClick={props.onClose} className="rounded-md border border-line-strong bg-panel px-4 py-2 text-base font-medium text-ink hover:bg-subtle">
            Close
          </button>
        </div>
        <p className="mb-3 text-sm text-muted">
          Shortcuts work when you are not typing in a field. {props.mac ? 'Cmd' : 'Ctrl'} is the command key on this computer.
        </p>
        <div className="overflow-auto">
          {shortcutRows(props.mac).map((g) => (
            <section key={g.group} className="mb-4" aria-labelledby={`${id}-${g.group}`}>
              <h3 id={`${id}-${g.group}`} className="mb-1 text-sm font-semibold text-ink">
                {g.group}
              </h3>
              <dl className="divide-y divide-line text-sm">
                {g.rows.map((r) => (
                  <div key={r.label} className="flex justify-between gap-4 py-1">
                    <dt className="text-ink">{r.label}</dt>
                    <dd className="font-mono text-ink">{r.keys}</dd>
                  </div>
                ))}
              </dl>
            </section>
          ))}
          <p className="text-sm text-muted">Also: Shift+click adds to the selection, drag on empty space to select several, hold Space and drag to pan, Ctrl+scroll to zoom, right-click an element for its menu.</p>
        </div>
      </div>
    </div>
  );
}

// ---- Viewport (zoom, pan) ----

export function Viewport(props: { panning: boolean; onZoom: (dir: 1 | -1) => void; zoom: Zoom; children: ReactNode }) {
  const ref = useRef<HTMLDivElement | null>(null);
  const pan = useRef<{ x: number; y: number; left: number; top: number } | null>(null);
  const { onZoom } = props;

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const wheel = (e: WheelEvent): void => {
      if (!e.ctrlKey && !e.metaKey) return; // plain scrolling stays normal scrolling
      e.preventDefault();
      onZoom(wheelDir(e.deltaY));
    };
    el.addEventListener('wheel', wheel, { passive: false });
    return () => el.removeEventListener('wheel', wheel);
  }, [onZoom]);

  return (
    <div
      ref={ref}
      tabIndex={-1}
      role="region"
      aria-label={`Design preview at ${zoomLabel(props.zoom)}. Use the scroll bars to move around when zoomed in.`}
      className={`max-h-[75vh] overflow-auto rounded-md outline-none ${props.panning ? 'cursor-grab' : ''}`}
      onPointerDownCapture={(e) => {
        if (!props.panning) return;
        e.preventDefault();
        e.stopPropagation(); // the canvas must not start a drag or a marquee
        pan.current = { x: e.clientX, y: e.clientY, left: e.currentTarget.scrollLeft, top: e.currentTarget.scrollTop };
        e.currentTarget.setPointerCapture(e.pointerId);
      }}
      onPointerMove={(e) => {
        const p = pan.current;
        if (!p) return;
        e.currentTarget.scrollLeft = p.left - (e.clientX - p.x);
        e.currentTarget.scrollTop = p.top - (e.clientY - p.y);
      }}
      onPointerUp={() => {
        pan.current = null;
      }}
      onPointerCancel={() => {
        pan.current = null;
      }}
    >
      {props.children}
    </div>
  );
}
