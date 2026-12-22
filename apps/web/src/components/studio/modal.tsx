'use client';

import { useEffect, useId, useRef, type ReactNode } from 'react';
import { Btn } from '@/components/dash';

/**
 * Confirmation dialog. Opens with focus on the safe button, keeps Tab inside, closes on Escape and returns focus to the
 * control that opened it.
 */
export function ConfirmDialog(props: {
  open: boolean;
  title: string;
  children: ReactNode;
  confirmLabel: string;
  cancelLabel?: string;
  danger?: boolean;
  busy?: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  const id = useId();
  const box = useRef<HTMLDivElement | null>(null);
  const cancelRef = useRef<HTMLButtonElement | null>(null);
  const opener = useRef<Element | null>(null);

  useEffect(() => {
    if (!props.open) return;
    opener.current = document.activeElement;
    cancelRef.current?.focus();
    return () => {
      (opener.current as HTMLElement | null)?.focus?.();
    };
  }, [props.open]);

  if (!props.open) return null;

  function onKey(e: React.KeyboardEvent) {
    if (e.key === 'Escape') {
      e.stopPropagation();
      props.onCancel();
      return;
    }
    if (e.key !== 'Tab' || !box.current) return;
    const f = [...box.current.querySelectorAll<HTMLElement>('button:not([disabled]), [href], input, select, textarea')];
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
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4" onKeyDown={onKey}>
      <div
        ref={box}
        role="alertdialog"
        aria-modal="true"
        aria-labelledby={`${id}-t`}
        aria-describedby={`${id}-d`}
        className="max-h-[calc(100dvh-2rem)] w-full max-w-md overflow-y-auto rounded-lg border border-line-strong bg-panel p-5 shadow-xl"
      >
        <h2 id={`${id}-t`} className="mb-2 text-lg font-bold text-ink">
          {props.title}
        </h2>
        <div id={`${id}-d`} className="mb-4 text-base text-ink">
          {props.children}
        </div>
        <div className="flex flex-wrap justify-end gap-2 [&>button]:min-h-11">
          <button
            ref={cancelRef}
            type="button"
            onClick={props.onCancel}
            className="rounded-md border border-line-strong bg-panel px-4 py-2 text-base font-medium text-ink hover:bg-subtle"
          >
            {props.cancelLabel ?? 'Cancel'}
          </button>
          <Btn kind={props.danger ? 'danger' : 'primary'} onClick={props.onConfirm} disabled={props.busy}>
            {props.confirmLabel}
          </Btn>
        </div>
      </div>
    </div>
  );
}
