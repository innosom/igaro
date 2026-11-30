import type { ReactNode } from 'react';
import { ThemeSwitch } from './theme';

/** The iGARO logo, served from the app itself (/igaro-logo.png, 2000x520). Min 24px tall (docs/brand). */
export function BrandLogo({ className = 'h-8 w-auto' }: { className?: string }) {
  return <img src="/igaro-logo.png" alt="iGARO" width={2000} height={520} className={`object-contain ${className}`} />;
}

/** Small "Verification service by iGARO" mark (neutral wording: shown on every outcome, so it must never say "Verified") for the public verification and holder footers (iGARO brand, not the institution's). */
export function VerifiedByIgaro() {
  return (
    <footer className="mt-8 flex items-center gap-2 border-t border-line pt-4 text-sm text-muted">
      <span>Verification service by</span>
      <BrandLogo className="h-6 w-auto" />
    </footer>
  );
}

export function AuthShell({ title, children }: { title: string; children: ReactNode }) {
  return (
    <main className="mx-auto flex min-h-screen w-full max-w-md flex-col justify-center px-4 py-8">
      <div className="mb-6 flex items-center justify-between">
        {/* The logo sits on a white tile so the grey wordmark stays readable in the dark theme (docs/brand). */}
        <span className="rounded-md bg-white px-2 py-1">
          <BrandLogo className="h-10 w-auto" />
        </span>
        <ThemeSwitch className="text-ink" />
      </div>
      <h1 className="mb-6 text-2xl font-bold text-ink">{title}</h1>
      <div className="rounded-lg border border-line bg-panel p-5 shadow-sm">{children}</div>
    </main>
  );
}

export function Field(props: {
  id: string;
  label: string;
  type?: string;
  value: string;
  onChange: (v: string) => void;
  error?: string;
  hint?: string;
  autoComplete?: string;
  disabled?: boolean;
}) {
  const { id, label, error, hint } = props;
  const describedBy = [error ? `${id}-error` : null, hint ? `${id}-hint` : null]
    .filter(Boolean)
    .join(' ');
  return (
    <div className="mb-4">
      <label htmlFor={id} className="mb-1 block text-sm font-medium text-ink">
        {label}
      </label>
      <input
        id={id}
        name={id}
        type={props.type ?? 'text'}
        value={props.value}
        onChange={(e) => props.onChange(e.target.value)}
        autoComplete={props.autoComplete}
        disabled={props.disabled}
        aria-invalid={error ? true : undefined}
        aria-describedby={describedBy || undefined}
        className={`block w-full rounded-md border bg-panel px-3 py-2 text-base text-ink ${
          error ? 'border-bad-line' : 'border-line-strong'
        }`}
      />
      {hint && (
        <p id={`${id}-hint`} className="mt-1 text-sm text-muted">
          {hint}
        </p>
      )}
      {error && (
        <p id={`${id}-error`} className="mt-1 text-sm font-medium text-bad">
          <span aria-hidden="true">! </span>
          {error}
        </p>
      )}
    </div>
  );
}

export function SubmitButton({ busy, children }: { busy: boolean; children: ReactNode }) {
  return (
    <button
      type="submit"
      disabled={busy}
      aria-disabled={busy}
      className={`w-full rounded-md border px-4 py-3 text-base font-semibold disabled:opacity-60 ${btnKind.primary}`}
    >
      {busy ? 'Please wait...' : children}
    </button>
  );
}

export function Alert({
  kind,
  children,
}: {
  kind: 'error' | 'success' | 'info';
  children: ReactNode;
}) {
  const styles = {
    error: 'border-bad-line bg-bad-soft text-bad',
    success: 'border-ok-line bg-ok-soft text-ok',
    info: 'border-line-strong bg-subtle text-ink',
  }[kind];
  const prefix = { error: 'Error: ', success: 'Done: ', info: '' }[kind];
  return (
    <div role={kind === 'error' ? 'alert' : 'status'} className={`mb-4 rounded-md border-l-4 p-3 text-sm ${styles}`}>
      {prefix && <strong>{prefix}</strong>}
      {children}
    </div>
  );
}

/** Links are grey (ink) and underlined, never coloured: orange is unreadable as text on white. */
export const linkClass = 'font-medium text-ink underline underline-offset-2 hover:decoration-2';

/**
 * The one button system (docs/brand/README.md), all from theme tokens in globals.css.
 * primary = orange with grey text; secondary = panel with a grey border; danger = red, for destructive actions only.
 */
export const btnBase =
  'inline-flex items-center justify-center rounded-md border px-3 py-2 text-sm font-semibold disabled:opacity-60';
export const btnKind = {
  primary: 'border-btn-primary bg-btn-primary text-btn-primary-fg hover:bg-btn-primary-hover hover:text-btn-primary-fg-hover',
  secondary: 'border-btn-secondary-line bg-btn-secondary text-btn-secondary-fg hover:bg-btn-secondary-hover',
  danger: 'border-btn-danger bg-btn-danger text-btn-danger-fg hover:bg-btn-danger-hover',
} as const;
export type BtnKind = keyof typeof btnKind;
