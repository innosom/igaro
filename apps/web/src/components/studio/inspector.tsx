'use client';

import { useEffect, useState } from 'react';
import { DATE_FORMATS, resolveColour, type Element, type Theme } from '@igaro/card-design/browser';
import { ALIGNS, alignBox, clampBox, round2, type Align, type Box, type Size } from '@/lib/studio-geometry';
import { FONT_OPTIONS, canHide, elementLabel, isTextEl, lockedRatio } from '@/lib/studio';
import { ColourField } from './colour-field';

const inputCls = 'block w-full rounded-md border border-line-strong bg-panel px-2 py-2 text-base text-ink max-sm:min-h-11';
const labelCls = 'mb-1 block text-sm font-medium text-ink';

function NumField(props: { id: string; label: string; value: number; min: number; max: number; step: number; onCommit: (v: number) => void }) {
  const [draft, setDraft] = useState(String(props.value));
  useEffect(() => setDraft(String(props.value)), [props.value]);
  return (
    <div>
      <label htmlFor={props.id} className={labelCls}>
        {props.label}
      </label>
      <input
        id={props.id}
        type="number"
        inputMode="decimal"
        min={props.min}
        max={props.max}
        step={props.step}
        value={draft}
        onChange={(e) => {
          setDraft(e.target.value);
          const n = Number(e.target.value);
          if (e.target.value.trim() !== '' && Number.isFinite(n)) props.onCommit(Math.min(props.max, Math.max(props.min, n)));
        }}
        onBlur={() => setDraft(String(props.value))}
        className={inputCls}
      />
    </div>
  );
}

const ALIGN_LABEL: Record<Align, string> = {
  left: 'Align left',
  center: 'Centre across',
  right: 'Align right',
  top: 'Align top',
  middle: 'Centre down',
  bottom: 'Align bottom',
};

export function Inspector(props: {
  element: Element;
  canvas: Size;
  theme: Theme;
  readOnly?: boolean;
  onPatch: (patch: Record<string, unknown>) => void;
  onBox: (box: Box) => void;
}) {
  const e = props.element;
  const ro = props.readOnly ?? false;
  const box: Box = { x: e.x, y: e.y, width: e.width, height: e.height };
  const ratio = lockedRatio(e);
  const key = e.id;
  const resolve = (c: string) => {
    try {
      return resolveColour(c, props.theme);
    } catch {
      return '#000000';
    }
  };
  const setBox = (b: Partial<Box>) => {
    let n = { ...box, ...b };
    if (ratio !== null) {
      if (b.width !== undefined) n = { ...n, height: round2(n.width * ratio) };
      else if (b.height !== undefined) n = { ...n, width: round2(n.height / ratio) };
    }
    props.onBox(clampBox(n, props.canvas));
  };

  return (
    <section aria-label={`Settings for ${elementLabel(e)}`} className="rounded-lg border border-line bg-panel p-4">
      <h3 className="mb-3 text-base font-semibold text-ink">{elementLabel(e)}</h3>

      {canHide(e) ? (
        <label className="mb-3 flex items-center gap-2 text-sm text-ink max-sm:min-h-11">
          <input type="checkbox" checked={!e.hidden} disabled={ro} onChange={(ev) => props.onPatch({ hidden: !ev.target.checked })} />
          Show on the {props.canvas.width > 100 ? 'certificate' : 'card'}
        </label>
      ) : (
        <p className="mb-3 text-sm text-muted">
          {e.type === 'qr' ? 'The QR code is required and cannot be hidden.' : 'This line is required and cannot be hidden.'}
        </p>
      )}
      {(e.type === 'holderName' || e.type === 'credentialNumber' || e.type === 'photo') && e.hidden && (
        <p className="mb-3 text-sm font-medium text-warn">
          <span aria-hidden="true">Note: </span>This element is required. The design cannot be published while it is hidden.
        </p>
      )}

      <fieldset className="mb-4" disabled={ro}>
        <legend className="mb-2 text-sm font-semibold text-ink">Position and size (mm)</legend>
        <div className="grid grid-cols-2 gap-3">
          <NumField key={key + 'x'} id="el-x" label="Left (X)" value={e.x} min={0} max={props.canvas.width} step={0.1} onCommit={(v) => setBox({ x: v })} />
          <NumField key={key + 'y'} id="el-y" label="Top (Y)" value={e.y} min={0} max={props.canvas.height} step={0.1} onCommit={(v) => setBox({ y: v })} />
          <NumField key={key + 'w'} id="el-w" label="Width" value={e.width} min={1} max={props.canvas.width} step={0.1} onCommit={(v) => setBox({ width: v })} />
          <NumField key={key + 'h'} id="el-h" label="Height" value={e.height} min={e.type === 'line' ? 0.1 : 1} max={props.canvas.height} step={0.1} onCommit={(v) => setBox({ height: v })} />
        </div>
        {ratio !== null && <p className="mt-1 text-sm text-muted">{e.type === 'qr' ? 'The QR code stays square.' : 'The photo keeps its 4:5 shape.'}</p>}
      </fieldset>

      <fieldset className="mb-4" disabled={ro}>
        <legend className="mb-2 text-sm font-semibold text-ink">Align on the card</legend>
        <div className="flex flex-wrap gap-2">
          {ALIGNS.map((a) => (
            <button
              key={a}
              type="button"
              onClick={() => props.onBox(alignBox(box, a, props.canvas))}
              className="rounded-md border border-line-strong bg-panel px-3 py-2 text-sm font-medium text-ink hover:bg-subtle"
            >
              {ALIGN_LABEL[a]}
            </button>
          ))}
        </div>
        <p className="mt-1 text-sm text-muted">Left, right, top and bottom use the safe area (3 mm in).</p>
      </fieldset>

      <fieldset disabled={ro}>
        {isTextEl(e) && <TextSettings e={e} resolve={resolve} onPatch={props.onPatch} />}
        {(e.type === 'idNumber' || e.type === 'credentialNumber' || e.type === 'issuedAt' || e.type === 'expiresAt') && (
          <div className="mb-3">
            <label htmlFor="el-label" className={labelCls}>
              Label in front of the value
            </label>
            <input
              key={key + 'l'}
              id="el-label"
              maxLength={60}
              defaultValue={e.label ?? ''}
              onChange={(ev) => props.onPatch({ label: ev.target.value.trim() === '' ? null : ev.target.value })}
              className={inputCls}
            />
          </div>
        )}
        {(e.type === 'issuedAt' || e.type === 'expiresAt') && (
          <div className="mb-3">
            <label htmlFor="el-datefmt" className={labelCls}>
              Date format
            </label>
            <select id="el-datefmt" value={e.dateFormat} onChange={(ev) => props.onPatch({ dateFormat: ev.target.value })} className={inputCls}>
              {DATE_FORMATS.map((f) => (
                <option key={f} value={f}>
                  {f}
                </option>
              ))}
            </select>
          </div>
        )}
        {e.type === 'text' && (
          <div className="mb-3">
            <label htmlFor="el-content" className={labelCls}>
              Text
            </label>
            <textarea
              key={key + 'c'}
              id="el-content"
              rows={3}
              maxLength={300}
              defaultValue={e.content}
              onChange={(ev) => ev.target.value.trim() !== '' && props.onPatch({ content: ev.target.value })}
              className={inputCls}
            />
            <p className="mt-1 text-sm text-muted">Web addresses are not allowed in fixed text.</p>
          </div>
        )}
        {e.type === 'attribute' && (
          <label className="mb-3 flex items-center gap-2 text-sm text-ink max-sm:min-h-11">
            <input type="checkbox" checked={e.showLabel} onChange={(ev) => props.onPatch({ showLabel: ev.target.checked })} />
            Show the field name before the value
          </label>
        )}
        {e.type === 'logo' && (
          <div className="mb-3">
            <label htmlFor="el-variant" className={labelCls}>
              Logo version
            </label>
            <select id="el-variant" value={e.variant} onChange={(ev) => props.onPatch({ variant: ev.target.value })} className={inputCls}>
              <option value="default">Normal logo</option>
              <option value="dark">Logo for dark backgrounds</option>
            </select>
          </div>
        )}
        {e.type === 'photo' && (
          <>
            <div className="mb-3">
              <label htmlFor="el-frame" className={labelCls}>
                Photo frame
              </label>
              <select id="el-frame" value={e.frame} onChange={(ev) => props.onPatch({ frame: ev.target.value })} className={inputCls}>
                <option value="rect">Rectangle</option>
                <option value="rounded">Rounded corners</option>
                <option value="circle">Oval</option>
              </select>
            </div>
            <OptionalColour id="el-border" label="Frame line" value={e.borderColor} fallback="theme.primary" resolve={resolve} onChange={(v) => props.onPatch({ borderColor: v })} />
          </>
        )}
        {e.type === 'qr' && (
          <ColourField
            id="el-qr"
            label="QR code colour"
            value={e.color}
            allowRefs
            resolve={resolve}
            hint="It must stay dark: at least 4.5:1 against its white tile."
            onChange={(v) => props.onPatch({ color: v })}
          />
        )}
        {e.type === 'rect' && (
          <>
            <OptionalColour id="el-fill" label="Fill" value={e.fill} fallback="theme.primary" resolve={resolve} onChange={(v) => props.onPatch({ fill: v })} />
            <OptionalColour id="el-stroke" label="Outline" value={e.stroke} fallback="theme.accent" resolve={resolve} onChange={(v) => props.onPatch({ stroke: v })} />
            <div className="grid grid-cols-2 gap-3">
              <NumField key={key + 'sw'} id="el-sw" label="Outline width (mm)" value={e.strokeWidth} min={0.1} max={5} step={0.1} onCommit={(v) => props.onPatch({ strokeWidth: round2(v) })} />
              <NumField key={key + 'r'} id="el-radius" label="Corner radius (mm)" value={e.radius} min={0} max={20} step={0.5} onCommit={(v) => props.onPatch({ radius: round2(v) })} />
            </div>
          </>
        )}
        {e.type === 'line' && (
          <ColourField id="el-line" label="Line colour" value={e.color} allowRefs resolve={resolve} onChange={(v) => props.onPatch({ color: v })} />
        )}
      </fieldset>
    </section>
  );
}

function OptionalColour(props: {
  id: string;
  label: string;
  value: string | null;
  fallback: string;
  resolve: (c: string) => string;
  onChange: (v: string | null) => void;
}) {
  return (
    <div className="mb-3">
      <label className="mb-2 flex items-center gap-2 text-sm font-medium text-ink max-sm:min-h-11">
        <input type="checkbox" checked={props.value !== null} onChange={(ev) => props.onChange(ev.target.checked ? props.fallback : null)} />
        {props.label}
      </label>
      {props.value !== null && (
        <ColourField id={props.id} label={`${props.label} colour`} value={props.value} allowRefs resolve={props.resolve} onChange={(v) => props.onChange(v)} />
      )}
    </div>
  );
}

function TextSettings(props: {
  e: Extract<Element, { maxLines: number }>;
  resolve: (c: string) => string;
  onPatch: (p: Record<string, unknown>) => void;
}) {
  const { e } = props;
  return (
    <>
      <div className="mb-3 grid grid-cols-2 gap-3">
        <div>
          <label htmlFor="el-font" className={labelCls}>
            Font
          </label>
          <select id="el-font" value={e.font} onChange={(ev) => props.onPatch({ font: ev.target.value })} className={inputCls}>
            <option value="heading">Heading font (theme)</option>
            <option value="body">Body font (theme)</option>
            {FONT_OPTIONS.map((f) => (
              <option key={f.id} value={f.id}>
                {f.label}
              </option>
            ))}
          </select>
        </div>
        <NumField key={e.id + 'sz'} id="el-size" label="Size (pt)" value={e.size} min={4} max={96} step={0.5} onCommit={(v) => props.onPatch({ size: Math.round(v * 10) / 10 })} />
        <div>
          <label htmlFor="el-weight" className={labelCls}>
            Weight
          </label>
          <select id="el-weight" value={e.weight} onChange={(ev) => props.onPatch({ weight: Number(ev.target.value) })} className={inputCls}>
            <option value={400}>Regular</option>
            <option value={700}>Bold</option>
          </select>
        </div>
        <NumField key={e.id + 'ml'} id="el-lines" label="Most lines" value={e.maxLines} min={1} max={5} step={1} onCommit={(v) => props.onPatch({ maxLines: Math.round(v) })} />
      </div>
      <ColourField
        id="el-color"
        label="Text colour"
        value={e.color}
        allowRefs
        resolve={props.resolve}
        onChange={(v) => props.onPatch({ color: v })}
      />
      <div className="mb-3">
        <span id="el-align-l" className={labelCls}>
          Text alignment
        </span>
        <div role="group" aria-labelledby="el-align-l" className="flex gap-2">
          {(['left', 'center', 'right'] as const).map((a) => (
            <button
              key={a}
              type="button"
              aria-pressed={e.align === a}
              onClick={() => props.onPatch({ align: a })}
              className={`rounded-md border px-3 py-2 text-sm font-medium ${e.align === a ? 'border-ink bg-ink text-panel' : 'border-line-strong bg-panel text-ink hover:bg-subtle'}`}
            >
              {a === 'left' ? 'Left' : a === 'center' ? 'Centre' : 'Right'}
            </button>
          ))}
        </div>
      </div>
      <div className="mb-3">
        <label htmlFor="el-valign" className={labelCls}>
          Vertical position in the box
        </label>
        <select id="el-valign" value={e.verticalAlign} onChange={(ev) => props.onPatch({ verticalAlign: ev.target.value })} className={inputCls}>
          <option value="top">Top</option>
          <option value="middle">Middle</option>
          <option value="bottom">Bottom</option>
        </select>
      </div>
      <label className="mb-3 flex items-center gap-2 text-sm text-ink max-sm:min-h-11">
        <input type="checkbox" checked={e.uppercase} onChange={(ev) => props.onPatch({ uppercase: ev.target.checked })} />
        Capital letters
      </label>
      <OptionalColour id="el-boxfill" label="Box background" value={e.fill} fallback="theme.primary" resolve={props.resolve} onChange={(v) => props.onPatch({ fill: v })} />
    </>
  );
}
