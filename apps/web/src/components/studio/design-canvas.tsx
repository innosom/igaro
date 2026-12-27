'use client';

import { useEffect, useRef, useState, type KeyboardEvent, type MouseEvent as ReactMouseEvent, type PointerEvent as ReactPointerEvent } from 'react';
import {
  CANVAS_SIZES_MM,
  layoutTemplate,
  type CardData,
  type CardTheme,
  type Element,
  type Placed,
  type PlacedText,
  type Template,
} from '@igaro/card-design/browser';
import {
  BLEED_MM,
  SAFE_MARGIN_MM,
  pxToMm,
  resizeBox,
  snapBox,
  type Box,
  type Handle,
  type SnapResult,
} from '@/lib/studio-geometry';
import { boxOf, cycleId, marqueeSelect, rectFromPoints, toggleId, translateGroup, unionBox, type Placed as PlacedBox } from '@/lib/studio-arrange';
import { PT_TO_MM, QR_MODULES, anchorX, baselineY, fitName, fitText, gridSpacing, previewQrModules } from '@/lib/studio-render';
import { elementLabel, fontStack, ghostFontSize, lockedRatio, type SideName } from '@/lib/studio';

export interface CanvasProps {
  template: Template;
  side: SideName;
  theme: CardTheme;
  data: CardData;
  selectedId: string | null;
  onSelect: (id: string | null) => void;
  /** Called while dragging, resizing or nudging, with the new box in mm. */
  onBox: (id: string, box: Box) => void;
  grid: number;
  snapGuides: boolean;
  showGrid: boolean;
  showSafe: boolean;
  showBleed: boolean;
  flaggedIds: ReadonlySet<string>;
  backgroundUrl: string | null;
  logoUrl: string | null;
  logoDarkUrl: string | null;
  readOnly?: boolean;
  /** Several selected ids (T-079). When given it replaces `selectedId`, and `onSelectIds` replaces `onSelect`. */
  selectedIds?: readonly string[];
  onSelectIds?: (ids: string[]) => void;
  /** Locked elements cannot be dragged or resized. */
  lockedIds?: ReadonlySet<string>;
  /** Group move: the new boxes of every moved element in one call. */
  onBoxes?: (items: PlacedBox[]) => void;
  /** A drag starts or ends: the editor makes the whole drag one undo step. */
  onGesture?: (phase: 'start' | 'end', label?: string) => void;
  onContextMenu?: (id: string, at: { x: number; y: number }) => void;
  /** CSS width of the drawing (zoom). Set through the DOM, not an inline style attribute, so the strict CSP holds. */
  zoomWidth?: string;
  /** Space is held: dragging pans the view instead of touching elements. */
  panning?: boolean;
  /** Pixels per mm the SVG is expected to be drawn at (for the grid density only). */
  pxPerMm?: number;
  /** Set only for a built-in layout drawn as shipped (picker thumbnails): closes the empty logo space without a logo. */
  builtInId?: string | null;
}

const HANDLES: Handle[] = ['nw', 'ne', 'sw', 'se'];
const hex = (v: string, fallback: string): string => (/^#[0-9a-f]{6}$/i.test(v) ? v : fallback);

export function DesignCanvas(p: CanvasProps) {
  const size = CANVAS_SIZES_MM[p.template.canvas];
  const sideData = p.side === 'front' ? p.template.front : p.template.back;
  const isCard = p.template.canvas.startsWith('CR80');
  const pad = isCard ? BLEED_MM : 0;
  const view = { x: -pad, y: -pad, w: size.width + pad * 2, h: size.height + pad * 2 };
  const svgRef = useRef<SVGSVGElement | null>(null);
  const drag = useRef<{ mode: 'move' | Handle; id: string; startX: number; startY: number; box: Box; group: PlacedBox[] } | null>(null);
  const marqueeRef = useRef<{ x1: number; y1: number; x2: number; y2: number; add: boolean } | null>(null);
  const pointerSelect = useRef(false);
  const [marquee, setMarquee] = useState<Box | null>(null);
  const [snap, setSnap] = useState<SnapResult | null>(null);
  const sel: readonly string[] = p.selectedIds ?? (p.selectedId ? [p.selectedId] : []);
  const locked = p.lockedIds;
  const setSel = (ids: string[]): void => {
    if (p.onSelectIds) p.onSelectIds(ids);
    else p.onSelect(ids[0] ?? null);
  };

  useEffect(() => {
    // Zoom: the width goes on through the DOM (allowed by the CSP), never as a style attribute in the markup.
    const el = svgRef.current;
    if (el) el.style.width = p.zoomWidth && p.zoomWidth !== '100%' ? p.zoomWidth : '';
  }, [p.zoomWidth]);

  let placed: Placed[] = [];
  try {
    const l = layoutTemplate(p.template, p.theme, p.data, { builtInId: p.builtInId ?? null });
    placed = (p.side === 'front' ? l.front : l.back) ?? [];
  } catch {
    placed = []; // an unfinished colour value: draw nothing until it is valid
  }
  const placedIds = new Set(placed.map((x) => x.id));
  const elements: Element[] = sideData?.elements ?? [];
  const ghosts = elements.filter((e) => !placedIds.has(e.id));
  const selectedEls = elements.filter((e) => sel.includes(e.id));
  const selected = selectedEls.length === 1 && !locked?.has(selectedEls[0]!.id) ? selectedEls[0]! : null;
  const handleR = Math.max(view.w * 0.014, 1.3);

  const others = (id: string): Box[] =>
    elements.filter((e) => e.id !== id && !e.hidden).map((e) => ({ x: e.x, y: e.y, width: e.width, height: e.height }));
  const opts = (id: string) => ({ grid: p.grid, guides: p.snapGuides, others: others(id), canvas: size });

  const toMm = (e: { clientX: number; clientY: number }): { x: number; y: number } | null => {
    const rect = svgRef.current?.getBoundingClientRect();
    if (!rect || rect.width <= 0) return null;
    return { x: view.x + pxToMm(e.clientX - rect.left, rect.width, view.w), y: view.y + pxToMm(e.clientY - rect.top, rect.width, view.w) };
  };

  function begin(e: ReactPointerEvent, el: Element, mode: 'move' | Handle) {
    if (p.readOnly || p.panning) return;
    e.stopPropagation();
    // The browser focuses the element right after a press; that focus must not undo the selection chosen here.
    pointerSelect.current = true;
    setTimeout(() => {
      pointerSelect.current = false;
    }, 0);
    if (mode === 'move' && (e.shiftKey || e.ctrlKey || e.metaKey)) {
      setSel(toggleId(sel, el.id)); // Shift+click adds or removes; no drag
      return;
    }
    const ids = mode !== 'move' || !sel.includes(el.id) ? [el.id] : [...sel];
    if (ids.length !== sel.length || ids.some((id, i) => id !== sel[i])) setSel(ids);
    if (locked?.has(el.id)) return;
    e.currentTarget.setPointerCapture?.(e.pointerId);
    const group = elements.filter((x) => ids.includes(x.id) && !locked?.has(x.id)).map((x) => ({ id: x.id, box: boxOf(x) }));
    drag.current = { mode, id: el.id, startX: e.clientX, startY: e.clientY, box: boxOf(el), group };
    p.onGesture?.('start', mode === 'move' ? (ids.length > 1 ? 'move selection' : `move ${elementLabel(el)}`) : `resize ${elementLabel(el)}`);
  }

  function move(e: ReactPointerEvent) {
    const m = marqueeRef.current;
    if (m) {
      const at = toMm(e);
      if (at) {
        m.x2 = at.x;
        m.y2 = at.y;
        setMarquee(rectFromPoints(m.x1, m.y1, m.x2, m.y2));
      }
      return;
    }
    const d = drag.current;
    const rect = svgRef.current?.getBoundingClientRect();
    if (!d || !rect) return;
    const dx = pxToMm(e.clientX - d.startX, rect.width, view.w);
    const dy = pxToMm(e.clientY - d.startY, rect.width, view.w);
    const el = elements.find((x) => x.id === d.id);
    if (!el) return;
    if (d.mode === 'move') {
      // Snap the whole selection as one box, then move every element by the same amount.
      const u = unionBox(d.group.map((g) => g.box));
      const ids = d.group.map((g) => g.id);
      const s = snapBox(
        { ...u, x: u.x + dx, y: u.y + dy },
        { grid: p.grid, guides: p.snapGuides, canvas: size, others: elements.filter((x) => !ids.includes(x.id) && !x.hidden).map(boxOf) },
      );
      setSnap(s);
      const items = translateGroup(d.group, dx + s.dx, dy + s.dy, size);
      if (p.onBoxes) p.onBoxes(items);
      else for (const it of items) p.onBox(it.id, it.box);
    } else {
      // Shift keeps the shape of a free element; the photo and the QR always keep theirs.
      const ratio = lockedRatio(el) ?? (e.shiftKey && d.box.width > 0 ? d.box.height / d.box.width : null);
      p.onBox(d.id, resizeBox(d.box, d.mode, dx, dy, opts(d.id), ratio));
    }
  }

  function end() {
    const m = marqueeRef.current;
    if (m) {
      marqueeRef.current = null;
      setMarquee(null);
      const r = rectFromPoints(m.x1, m.y1, m.x2, m.y2);
      if (r.width > 0.5 || r.height > 0.5) setSel(marqueeSelect(elements, r, sel, m.add));
      else if (!m.add) setSel([]);
      return;
    }
    if (drag.current) p.onGesture?.('end');
    drag.current = null;
    setSnap(null);
  }

  function startMarquee(e: ReactPointerEvent) {
    if (p.readOnly || p.panning) return;
    const at = toMm(e);
    if (!at) {
      setSel([]);
      return;
    }
    e.currentTarget.setPointerCapture?.(e.pointerId);
    marqueeRef.current = { x1: at.x, y1: at.y, x2: at.x, y2: at.y, add: e.shiftKey };
  }

  function focusElement(id: string) {
    svgRef.current?.querySelector<SVGElement>(`[data-el-id="${CSS.escape(id)}"]`)?.focus();
  }

  function key(e: KeyboardEvent, el: Element, node: SVGRectElement) {
    if (p.readOnly) return;
    // Arrows, Delete, Esc and the rest are handled once, by the editor's shortcut handler.
    if (e.key === 'Tab' && !e.ctrlKey && !e.metaKey && !e.altKey) {
      const next = cycleId(
        elements.map((x) => x.id),
        el.id,
        e.shiftKey ? -1 : 1,
      );
      if (next) {
        e.preventDefault();
        setSel([next]);
        focusElement(next);
      } // past either end the browser moves focus on, so the editor is not a keyboard trap
    } else if (e.key === 'ContextMenu' || (e.key === 'F10' && e.shiftKey)) {
      e.preventDefault();
      const r = node.getBoundingClientRect();
      p.onContextMenu?.(el.id, { x: r.left + r.width / 2, y: r.top + r.height / 2 });
    }
  }

  function onContext(e: ReactMouseEvent, el: Element) {
    if (p.readOnly || !p.onContextMenu) return;
    e.preventDefault();
    p.onContextMenu(el.id, { x: e.clientX, y: e.clientY });
  }

  const spacing = gridSpacing(p.grid > 0 ? p.grid : 1, p.pxPerMm ?? (isCard ? 6 : 2.4));
  const gridLines: number[][] = [[], []];
  if (p.showGrid && spacing > 0) {
    for (let x = spacing; x < size.width; x += spacing) gridLines[0]!.push(Math.round(x * 100) / 100);
    for (let y = spacing; y < size.height; y += spacing) gridLines[1]!.push(Math.round(y * 100) / 100);
  }

  const bgColour = hex(resolveSideColour(sideData?.backgroundColor ?? '#ffffff', p.theme), '#ffffff');

  return (
    <svg
      ref={svgRef}
      viewBox={`${view.x} ${view.y} ${view.w} ${view.h}`}
      role="group"
      aria-label={`${p.side === 'front' ? 'Front' : 'Back'} of the design. Select an element, then use the arrow keys to move it and Alt with the arrow keys to resize it. Press the question mark for all keyboard shortcuts.`}
      className={`block h-auto w-full max-w-none touch-none select-none rounded-md border border-line-strong bg-subtle ${p.panning ? 'cursor-grab' : ''}`}
      onPointerMove={move}
      onPointerUp={end}
      onPointerCancel={end}
      onPointerDown={startMarquee}
    >
      {/* paper, bleed and background */}
      <rect x={view.x} y={view.y} width={view.w} height={view.h} fill={bgColour} />
      {p.backgroundUrl && (
        <image
          href={p.backgroundUrl}
          x={view.x}
          y={view.y}
          width={view.w}
          height={view.h}
          preserveAspectRatio="xMidYMid slice"
          aria-hidden="true"
        />
      )}

      {placed.map((x) => (
        <PlacedView key={x.id} item={x} logoUrl={p.logoUrl} logoDarkUrl={p.logoDarkUrl} />
      ))}

      {ghosts.map((g) => {
        // The placeholder label stays inside its own box: sized to fit the box's width and height, centred, and
        // clipped, so an empty slot (e.g. no logo uploaded) never runs over the elements next to it.
        const label = g.hidden ? `Hidden: ${elementLabel(g)}` : `${elementLabel(g)} (empty)`;
        const fontSize = ghostFontSize(label, g.width, g.height);
        const clipId = `ghost-clip-${p.side}-${g.id}`;
        return (
          <g key={g.id} aria-hidden="true">
            <clipPath id={clipId}>
              <rect x={g.x} y={g.y} width={g.width} height={g.height} />
            </clipPath>
            <rect x={g.x} y={g.y} width={g.width} height={g.height} fill="none" stroke="#6b7280" strokeWidth={0.25} strokeDasharray="1 1" />
            <text
              x={g.x + g.width / 2}
              y={g.y + g.height / 2}
              textAnchor="middle"
              dominantBaseline="central"
              fontSize={fontSize}
              fill="#374151"
              clipPath={`url(#${clipId})`}
            >
              {label}
            </text>
          </g>
        );
      })}

      {/* guides */}
      {p.showGrid && (
        <g aria-hidden="true" stroke="#0e7490" strokeOpacity={0.25} strokeWidth={0.1}>
          {gridLines[0]!.map((x) => (
            <line key={'gx' + x} x1={x} y1={0} x2={x} y2={size.height} />
          ))}
          {gridLines[1]!.map((y) => (
            <line key={'gy' + y} x1={0} y1={y} x2={size.width} y2={y} />
          ))}
        </g>
      )}
      {p.showBleed && isCard && (
        <g aria-hidden="true">
          <path
            d={`M${view.x} ${view.y}H${view.x + view.w}V${view.y + view.h}H${view.x}Z M0 0V${size.height}H${size.width}V0Z`}
            fill="#dc2626"
            fillOpacity={0.12}
            fillRule="evenodd"
          />
          <rect x={0} y={0} width={size.width} height={size.height} fill="none" stroke="#dc2626" strokeWidth={0.25} />
        </g>
      )}
      {p.showSafe && (
        <rect
          aria-hidden="true"
          x={SAFE_MARGIN_MM}
          y={SAFE_MARGIN_MM}
          width={size.width - SAFE_MARGIN_MM * 2}
          height={size.height - SAFE_MARGIN_MM * 2}
          fill="none"
          stroke="#16a34a"
          strokeWidth={0.3}
          strokeDasharray="2 1.2"
        />
      )}
      {snap && (
        <g aria-hidden="true" stroke="#c026d3" strokeWidth={0.2}>
          {snap.vLines.map((x) => (
            <line key={'sv' + x} x1={x} y1={0} x2={x} y2={size.height} />
          ))}
          {snap.hLines.map((y) => (
            <line key={'sh' + y} x1={0} y1={y} x2={size.width} y2={y} />
          ))}
        </g>
      )}

      {/* interaction layer: one focusable hit area per element, in template order (so Tab follows the stacking order) */}
      {elements.map((el) => {
        const flagged = p.flaggedIds.has(el.id);
        const isSel = sel.includes(el.id);
        const isLocked = locked?.has(el.id) ?? false;
        return (
          <g key={'hit' + el.id}>
            <rect
              data-el-id={el.id}
              x={el.x}
              y={el.y}
              width={el.width}
              height={el.height}
              fill="transparent"
              stroke={flagged ? '#dc2626' : isSel ? '#6d28d9' : 'transparent'}
              strokeWidth={flagged || isSel ? 0.45 : 0}
              strokeDasharray={flagged && !isSel ? '1.2 0.8' : isLocked && isSel ? '2 0.8' : undefined}
              tabIndex={p.readOnly ? -1 : 0}
              role="button"
              aria-pressed={isSel}
              aria-label={`${elementLabel(el)}${el.hidden ? ' (hidden)' : ''}${isLocked ? ' (locked)' : ''}${flagged ? ' (has a problem)' : ''}. X ${el.x} mm, Y ${el.y} mm, width ${el.width} mm, height ${el.height} mm.`}
              className={`${isLocked ? 'cursor-not-allowed' : p.panning ? 'cursor-grab' : 'cursor-move'} outline-none focus-visible:[stroke:#4c1d95] focus-visible:[stroke-width:0.8px]`}
              onPointerDown={(e) => begin(e, el, 'move')}
              onContextMenu={(e) => onContext(e, el)}
              onFocus={() => {
                if (!pointerSelect.current && !sel.includes(el.id)) setSel([el.id]);
              }}
              onKeyDown={(e) => key(e, el, e.currentTarget)}
            />
            {isLocked && <LockMark x={el.x + el.width} y={el.y} />}
          </g>
        );
      })}
      {marquee && (
        <rect
          aria-hidden="true"
          x={marquee.x}
          y={marquee.y}
          width={marquee.width}
          height={marquee.height}
          fill="#6d28d9"
          fillOpacity={0.12}
          stroke="#6d28d9"
          strokeWidth={0.3}
          strokeDasharray="1 0.8"
        />
      )}
      {selected && !p.readOnly && !p.panning && (
        <g>
          {HANDLES.map((h) => {
            const cx = h === 'nw' || h === 'sw' ? selected.x : selected.x + selected.width;
            const cy = h === 'nw' || h === 'ne' ? selected.y : selected.y + selected.height;
            return (
              <circle
                key={h}
                cx={cx}
                cy={cy}
                r={handleR}
                fill="#ffffff"
                stroke="#6d28d9"
                strokeWidth={0.4}
                className={h === 'nw' || h === 'se' ? 'cursor-nwse-resize' : 'cursor-nesw-resize'}
                onPointerDown={(e) => begin(e, selected, h)}
              />
            );
          })}
        </g>
      )}
    </svg>
  );
}

/** A small padlock at an element's top-right corner, so "locked" is not shown by line style alone. */
function LockMark({ x, y }: { x: number; y: number }) {
  const w = 2.4;
  return (
    <g aria-hidden="true" transform={`translate(${x - w - 0.4} ${y + 0.4})`} pointerEvents="none">
      <rect x={0} y={1} width={w} height={1.6} rx={0.2} fill="#4c1d95" />
      <path d="M0.6 1V0.7a0.6 0.6 0 0 1 1.2 0V1" fill="none" stroke="#4c1d95" strokeWidth={0.3} />
    </g>
  );
}

function resolveSideColour(c: string, theme: CardTheme): string {
  const map: Record<string, string> = {
    'theme.primary': theme.primaryColor,
    'theme.secondary': theme.secondaryColor,
    'theme.accent': theme.accentColor,
    'theme.text': theme.textColor,
    'theme.background': theme.backgroundColor,
  };
  return map[c] ?? c;
}

function PlacedView({ item, logoUrl, logoDarkUrl }: { item: Placed; logoUrl: string | null; logoDarkUrl: string | null }) {
  switch (item.kind) {
    case 'rect':
      return (
        <rect
          x={item.x}
          y={item.y}
          width={item.width}
          height={item.height}
          rx={item.radius}
          fill={item.fill ?? 'none'}
          stroke={item.stroke ?? 'none'}
          strokeWidth={item.stroke ? item.strokeWidth : 0}
          aria-hidden="true"
        />
      );
    case 'line':
      return <rect x={item.x} y={item.y} width={item.width} height={item.height} fill={item.color} aria-hidden="true" />;
    case 'photo':
      return <PhotoView item={item} />;
    case 'logo': {
      const url = item.variant === 'dark' ? (logoDarkUrl ?? logoUrl) : (logoUrl ?? logoDarkUrl);
      return url ? (
        <image href={url} x={item.x} y={item.y} width={item.width} height={item.height} preserveAspectRatio="xMidYMid meet" aria-hidden="true" />
      ) : (
        <g aria-hidden="true">
          <rect x={item.x} y={item.y} width={item.width} height={item.height} fill="#e5e7eb" stroke="#6b7280" strokeWidth={0.2} strokeDasharray="1 0.8" />
          <text x={item.x + item.width / 2} y={item.y + item.height / 2} fontSize={Math.min(3, item.height * 0.4)} textAnchor="middle" fill="#374151">
            Logo
          </text>
        </g>
      );
    }
    case 'qr':
      return <QrView item={item} />;
    case 'text':
      return <TextView item={item} />;
  }
}

function TextView({ item }: { item: PlacedText }) {
  const lines = item.uppercase ? item.lines.map((l) => l.toUpperCase()) : item.lines;
  const fit = item.wrapName
    ? fitName(lines.join(' '), item.width - 0.8, item.height, item.size, item.minSize, item.maxLines)
    : fitText(lines, item.width - 0.8, item.height, item.size, item.minSize, item.maxLines);
  const a = anchorX(item.x, item.width, item.align);
  return (
    <g aria-hidden="true">
      {item.fill && <rect x={item.x} y={item.y} width={item.width} height={item.height} fill={item.fill} />}
      <text fill={item.color} fontFamily={fontStack(item.font)} fontWeight={item.weight} fontSize={fit.size * PT_TO_MM} textAnchor={a.anchor}>
        {fit.lines.map((l, i) => (
          <tspan key={i} x={a.x} y={baselineY(item.y, item.height, fit.size, fit.lines.length, i, item.verticalAlign)}>
            {l}
          </tspan>
        ))}
      </text>
    </g>
  );
}

function PhotoView({ item }: { item: Extract<Placed, { kind: 'photo' }> }) {
  const r = item.frame === 'rounded' ? Math.min(item.width, item.height) * 0.08 : 0;
  const clipId = `clip-${item.id}`;
  return (
    <g aria-hidden="true">
      <defs>
        <clipPath id={clipId}>
          {item.frame === 'circle' ? (
            <ellipse cx={item.x + item.width / 2} cy={item.y + item.height / 2} rx={item.width / 2} ry={item.height / 2} />
          ) : (
            <rect x={item.x} y={item.y} width={item.width} height={item.height} rx={r} />
          )}
        </clipPath>
      </defs>
      <g clipPath={`url(#${clipId})`}>
        <rect x={item.x} y={item.y} width={item.width} height={item.height} fill="#cbd5e1" />
        <circle cx={item.x + item.width / 2} cy={item.y + item.height * 0.38} r={item.width * 0.2} fill="#94a3b8" />
        <ellipse cx={item.x + item.width / 2} cy={item.y + item.height * 0.95} rx={item.width * 0.38} ry={item.height * 0.3} fill="#94a3b8" />
      </g>
      {item.border && (
        <rect x={item.x} y={item.y} width={item.width} height={item.height} rx={r} fill="none" stroke={item.border} strokeWidth={0.4} />
      )}
    </g>
  );
}

const MODULES = previewQrModules();
function QrView({ item }: { item: Extract<Placed, { kind: 'qr' }> }) {
  // 4-module quiet zone inside the box, on an opaque white tile (ADR 0052).
  const m = item.width / (QR_MODULES + 8);
  const ox = item.x + 4 * m;
  const oy = item.y + 4 * m;
  return (
    <g aria-hidden="true">
      <rect x={item.x} y={item.y} width={item.width} height={item.height} fill="#ffffff" />
      {MODULES.flatMap((row, r) =>
        row.map((on, c) =>
          on ? <rect key={r * QR_MODULES + c} x={ox + c * m} y={oy + r * m} width={m + 0.01} height={m + 0.01} fill={item.color} /> : null,
        ),
      )}
    </g>
  );
}
