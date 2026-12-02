'use client';

import { useRef, useState, type KeyboardEvent, type PointerEvent as ReactPointerEvent } from 'react';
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
  keyDelta,
  moveBox,
  nudgeBox,
  nudgeSize,
  pxToMm,
  resizeBox,
  type Box,
  type Handle,
  type SnapResult,
} from '@/lib/studio-geometry';
import { PT_TO_MM, QR_MODULES, anchorX, baselineY, fitText, gridSpacing, previewQrModules } from '@/lib/studio-render';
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
  /** Pixels per mm the SVG is expected to be drawn at (for the grid density only). */
  pxPerMm?: number;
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
  const drag = useRef<{ mode: 'move' | Handle; id: string; startX: number; startY: number; box: Box } | null>(null);
  const [snap, setSnap] = useState<SnapResult | null>(null);

  let placed: Placed[] = [];
  try {
    const l = layoutTemplate(p.template, p.theme, p.data);
    placed = (p.side === 'front' ? l.front : l.back) ?? [];
  } catch {
    placed = []; // an unfinished colour value: draw nothing until it is valid
  }
  const placedIds = new Set(placed.map((x) => x.id));
  const elements: Element[] = sideData?.elements ?? [];
  const ghosts = elements.filter((e) => !placedIds.has(e.id));
  const selected = elements.find((e) => e.id === p.selectedId) ?? null;
  const handleR = Math.max(view.w * 0.014, 1.3);

  const others = (id: string): Box[] =>
    elements.filter((e) => e.id !== id && !e.hidden).map((e) => ({ x: e.x, y: e.y, width: e.width, height: e.height }));
  const opts = (id: string) => ({ grid: p.grid, guides: p.snapGuides, others: others(id), canvas: size });

  function begin(e: ReactPointerEvent, el: Element, mode: 'move' | Handle) {
    if (p.readOnly) return;
    e.stopPropagation();
    p.onSelect(el.id);
    e.currentTarget.setPointerCapture?.(e.pointerId);
    drag.current = { mode, id: el.id, startX: e.clientX, startY: e.clientY, box: { x: el.x, y: el.y, width: el.width, height: el.height } };
  }

  function move(e: ReactPointerEvent) {
    const d = drag.current;
    const rect = svgRef.current?.getBoundingClientRect();
    if (!d || !rect) return;
    const dx = pxToMm(e.clientX - d.startX, rect.width, view.w);
    const dy = pxToMm(e.clientY - d.startY, rect.width, view.w);
    const el = elements.find((x) => x.id === d.id);
    if (!el) return;
    if (d.mode === 'move') {
      const r = moveBox(d.box, dx, dy, opts(d.id));
      setSnap(r.snap);
      p.onBox(d.id, r.box);
    } else {
      p.onBox(d.id, resizeBox(d.box, d.mode, dx, dy, opts(d.id), lockedRatio(el)));
    }
  }

  function end() {
    drag.current = null;
    setSnap(null);
  }

  function key(e: KeyboardEvent, el: Element) {
    if (p.readOnly) return;
    if (e.key === 'Escape') {
      p.onSelect(null);
      return;
    }
    const d = keyDelta(e.key, p.grid);
    if (!d) return;
    e.preventDefault();
    const box = { x: el.x, y: el.y, width: el.width, height: el.height };
    p.onBox(el.id, e.shiftKey ? nudgeSize(box, d.dx, d.dy, size, lockedRatio(el)) : nudgeBox(box, d.dx, d.dy, size));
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
      aria-label={`${p.side === 'front' ? 'Front' : 'Back'} of the design. Select an element, then use the arrow keys to move it and Shift with the arrow keys to resize it.`}
      className="block h-auto w-full touch-none select-none rounded-md border border-line-strong bg-subtle"
      onPointerMove={move}
      onPointerUp={end}
      onPointerCancel={end}
      onPointerDown={() => p.onSelect(null)}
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

      {/* interaction layer: one focusable hit area per element (template order; the selected one on top) */}
      {[...elements.filter((e) => e.id !== p.selectedId), ...(selected ? [selected] : [])].map((el) => {
        const flagged = p.flaggedIds.has(el.id);
        const isSel = el.id === p.selectedId;
        return (
          <g key={'hit' + el.id}>
            <rect
              x={el.x}
              y={el.y}
              width={el.width}
              height={el.height}
              fill="transparent"
              stroke={flagged ? '#dc2626' : isSel ? '#6d28d9' : 'transparent'}
              strokeWidth={flagged || isSel ? 0.45 : 0}
              strokeDasharray={flagged && !isSel ? '1.2 0.8' : undefined}
              tabIndex={p.readOnly ? -1 : 0}
              role="button"
              aria-pressed={isSel}
              aria-label={`${elementLabel(el)}${el.hidden ? ' (hidden)' : ''}${flagged ? ' (has a problem)' : ''}. X ${el.x} mm, Y ${el.y} mm, width ${el.width} mm, height ${el.height} mm.`}
              className="cursor-move outline-none focus-visible:[stroke:#4c1d95] focus-visible:[stroke-width:0.8px]"
              onPointerDown={(e) => begin(e, el, 'move')}
              onFocus={() => p.onSelect(el.id)}
              onKeyDown={(e) => key(e, el)}
            />
          </g>
        );
      })}
      {selected && !p.readOnly && (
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
  const fit = fitText(lines, item.width - 0.8, item.height, item.size, item.minSize, item.maxLines);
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
