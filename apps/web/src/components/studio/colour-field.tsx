'use client';

import { useEffect, useState } from 'react';
import { THEME_REFS } from '@igaro/card-design/browser';
import { normaliseHex } from '@/lib/studio';

const REF_LABEL: Record<string, string> = {
  'theme.primary': 'Theme: primary',
  'theme.secondary': 'Theme: secondary',
  'theme.accent': 'Theme: accent',
  'theme.text': 'Theme: text',
  'theme.background': 'Theme: background',
  'theme.onPrimary': 'Theme: text on primary',
  'theme.onSecondary': 'Theme: text on secondary',
  'theme.onAccent': 'Theme: text on accent',
};

const CUSTOM = 'custom';

/**
 * A colour picker with a hex box (works without the native picker, for keyboard and screen reader users).
 * With `allowRefs` the value may also be a theme reference (`theme.primary`, ...), which follows the theme.
 */
export function ColourField(props: {
  id: string;
  label: string;
  value: string;
  onChange: (v: string) => void;
  allowRefs?: boolean;
  /** Resolves a value (including theme references) to a hex for the swatch. */
  resolve?: (v: string) => string;
  hint?: string;
  problem?: { level: 'error' | 'warning'; message: string } | null;
  disabled?: boolean;
}) {
  const isRef = props.value.startsWith('theme.');
  const [draft, setDraft] = useState(isRef ? '' : props.value);
  const [bad, setBad] = useState(false);
  useEffect(() => {
    if (!props.value.startsWith('theme.')) {
      setDraft(props.value);
      setBad(false);
    }
  }, [props.value]);

  const swatch = props.resolve ? props.resolve(props.value) : props.value;
  const describedBy = [props.hint ? `${props.id}-hint` : null, props.problem ? `${props.id}-problem` : null, bad ? `${props.id}-bad` : null]
    .filter(Boolean)
    .join(' ');

  function commit(text: string) {
    setDraft(text);
    const n = normaliseHex(text);
    setBad(text.trim() !== '' && n === null);
    if (n) props.onChange(n);
  }

  return (
    <div className="mb-4">
      <label htmlFor={props.id} className="mb-1 block text-sm font-medium text-ink">
        {props.label}
      </label>
      <div className="flex flex-wrap items-center gap-2">
        {props.allowRefs && (
          <select
            aria-label={`${props.label}: colour source`}
            value={isRef ? props.value : CUSTOM}
            disabled={props.disabled}
            onChange={(e) => {
              if (e.target.value === CUSTOM) props.onChange(normaliseHex(swatch) ?? '#000000');
              else props.onChange(e.target.value);
            }}
            className="rounded-md border border-line-strong bg-panel px-2 py-2 text-sm text-ink max-sm:min-h-11"
          >
            <option value={CUSTOM}>Custom colour</option>
            {THEME_REFS.map((r) => (
              <option key={r} value={r}>
                {REF_LABEL[r] ?? r}
              </option>
            ))}
          </select>
        )}
        <input
          type="color"
          aria-label={`${props.label}: pick a colour`}
          value={normaliseHex(swatch) ?? '#000000'}
          disabled={props.disabled}
          onChange={(e) => props.onChange(e.target.value.toLowerCase())}
          className="h-10 w-12 cursor-pointer rounded-md border border-line-strong bg-panel p-1"
        />
        {!isRef && (
          <input
            id={props.id}
            type="text"
            inputMode="text"
            autoComplete="off"
            spellCheck={false}
            maxLength={7}
            value={draft}
            disabled={props.disabled}
            aria-invalid={bad || props.problem?.level === 'error' ? true : undefined}
            aria-describedby={describedBy || undefined}
            onChange={(e) => commit(e.target.value)}
            onBlur={() => {
              setDraft(props.value);
              setBad(false);
            }}
            className="w-28 rounded-md border border-line-strong bg-panel px-3 py-2 font-mono text-base text-ink"
          />
        )}
        {isRef && (
          <span id={props.id} className="font-mono text-sm text-muted">
            {swatch}
          </span>
        )}
      </div>
      {props.hint && (
        <p id={`${props.id}-hint`} className="mt-1 text-sm text-muted">
          {props.hint}
        </p>
      )}
      {bad && (
        <p id={`${props.id}-bad`} className="mt-1 text-sm font-medium text-bad">
          <span aria-hidden="true">! </span>Use a colour like #1a2b3c.
        </p>
      )}
      {props.problem && (
        <p id={`${props.id}-problem`} className={`mt-1 text-sm font-medium ${props.problem.level === 'error' ? 'text-bad' : 'text-warn'}`}>
          <span aria-hidden="true">{props.problem.level === 'error' ? '! ' : 'Note: '}</span>
          {props.problem.message}
        </p>
      )}
    </div>
  );
}
