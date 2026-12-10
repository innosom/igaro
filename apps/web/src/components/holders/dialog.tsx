'use client';

import { useEffect, useId, useRef, type ReactNode } from 'react';

/**
 * Modal dialog. Focus moves into it on open, Tab stays inside, Escape closes, and focus returns to the opener.
 * It scrolls inside on a 375 px phone.
 */
export function Dialog(props: { title: string; onClose: () => void; children: ReactNode; wide?: boolean }) {
  const id = useId();
  const box = useRef<HTMLDivElement | null>(null);
  const opener = useRef<Element | null>(null);

  useEffect(() => {
    opener.current = document.activeElement;
    const first = box.current?.querySelector<HTMLElement>('input, select, textarea, button');
    (first ?? box.current)?.focus();
    return () => {
      (opener.current as HTMLElement | null)?.focus?.();
    };
  }, []);

  function onKey(e: React.KeyboardEvent) {
    if (e.key === 'Escape') {
      e.stopPropagation();
      props.onClose();
      return;
    }
    if (e.key !== 'Tab' || !box.current) return;
    const f = [
      ...box.current.querySelectorAll<HTMLElement>('button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea'),
    ];
    if (f.length === 0) return;
    const first = f[0]!;
    const last = f[f.length - 1]!;
    if (e.shiftKey && document.activeElement === first) {
      e.preventDefault();
      last.focus();
    } else if (!e.shiftKey && document.activeElement === last) {
      e.preventDefault();
      first.focus();
    }
  }

  return (
    <div className="fixed inset-0 z-50 flex items-end justify-center bg-black/60 p-0 sm:items-center sm:p-4" onKeyDown={onKey}>
      <div
        ref={box}
        role="dialog"
        aria-modal="true"
        aria-labelledby={`${id}-t`}
        tabIndex={-1}
        className={`max-h-[92vh] w-full overflow-y-auto rounded-t-lg border border-line-strong bg-panel p-4 shadow-xl sm:rounded-lg sm:p-5 ${
          props.wide ? 'max-w-2xl' : 'max-w-md'
        }`}
      >
        <div className="mb-3 flex items-start justify-between gap-3">
          <h2 id={`${id}-t`} className="text-lg font-bold text-ink">
            {props.title}
          </h2>
          <button
            type="button"
            onClick={props.onClose}
            className="rounded-md border border-line-strong px-2 py-1 text-sm font-medium text-ink hover:bg-subtle max-sm:min-h-11 max-sm:min-w-11"
          >
            Close
          </button>
        </div>
        {props.children}
      </div>
    </div>
  );
}
