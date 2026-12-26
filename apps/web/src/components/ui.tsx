import type { ReactNode } from 'react';
import { LegalLinks } from './legal-links';
import { ThemeSwitch } from './theme';

/**
 * iGARO logo files (brand kit v1.0), copied into public/brand/logo and served from the app itself: no external URLs.
 * `size` is the intrinsic width and height of the artwork, so the browser reserves the right box; scale by height.
 */
export const LOGO_FILES = {
  'on-amber': { src: '/brand/logo/igaro-horizontal-on-amber.svg', width: 424, height: 100 },
  'full-colour': { src: '/brand/logo/igaro-horizontal-full-colour.svg', width: 424, height: 100 },
  reversed: { src: '/brand/logo/igaro-horizontal-reversed.svg', width: 424, height: 100 },
  'symbol-on-amber': { src: '/brand/logo/igaro-symbol-on-amber.svg', width: 100, height: 100 },
  symbol: { src: '/brand/logo/igaro-symbol-full-colour.svg', width: 100, height: 100 },
  'symbol-small': { src: '/brand/logo/igaro-symbol-small-size.svg', width: 100, height: 100 },
  'wordmark-full-colour': { src: '/brand/logo/igaro-wordmark-full-colour.svg', width: 297, height: 100 },
  'wordmark-reversed': { src: '/brand/logo/igaro-wordmark-reversed.svg', width: 297, height: 100 },
  'stacked-full-colour': { src: '/brand/logo/igaro-stacked-full-colour.svg', width: 297, height: 294 },
  'stacked-reversed': { src: '/brand/logo/igaro-stacked-reversed.svg', width: 297, height: 294 },
} as const;

export type LogoVariant = keyof typeof LOGO_FILES | 'auto' | 'stacked';

/**
 * The iGARO logo. Variants: `on-amber` (top bar), `full-colour` (light surfaces), `reversed` (dark surfaces), `auto`
 * (full-colour on light and reversed on dark, following .dark / .theme-system), and the symbol for small spaces
 * (`symbol-small` under 32px). Always alt "iGARO"; scale it by height (className h-*, w-auto).
 */
export function BrandLogo({ className = 'h-8 w-auto', variant = 'auto' }: { className?: string; variant?: LogoVariant }) {
  const img = (v: keyof typeof LOGO_FILES, extra = '') => (
    <img
      src={LOGO_FILES[v].src}
      alt="iGARO"
      width={LOGO_FILES[v].width}
      height={LOGO_FILES[v].height}
      className={`object-contain ${className} ${extra}`.trim()}
    />
  );
  if (variant === 'stacked') {
    return (
      <>
        {img('stacked-full-colour', 'logo-on-light')}
        {img('stacked-reversed', 'logo-on-dark')}
      </>
    );
  }
  if (variant !== 'auto') return img(variant);
  return (
    <>
      {img('full-colour', 'logo-on-light')}
      {img('reversed', 'logo-on-dark')}
    </>
  );
}

/** Small "Verification service by iGARO" mark (neutral wording: shown on every outcome, so it must never say "Verified") for the public verification and holder footers (iGARO brand, not the institution's). Always light: Ink text on Paper/White. */
export function VerifiedByIgaro() {
  return (
    <footer className="mt-8 border-t border-line pt-4 text-small text-igaro-ink">
      <div className="flex items-center gap-2">
        <img {...LOGO_FILES.symbol} alt="" className="h-6 w-6" />
        <span>Verification service by</span>
        <img {...LOGO_FILES['wordmark-full-colour']} alt="iGARO" className="h-5 w-auto" />
      </div>
      <LegalLinks withDevelopers />
    </footer>
  );
}

/**
 * A quiet strip of the kit's seamless pattern (04-patterns-graphics) at low contrast. It sits beside content, never
 * behind body text, and is decorative (aria-hidden). Use it on login pages and empty states, never on /v or /h.
 */
export function PatternBand({ className = 'h-16' }: { className?: string }) {
  return <div aria-hidden="true" data-brand-pattern="" className={`brand-pattern w-full rounded-lg ${className}`} />;
}

export function AuthShell({ title, children }: { title: string; children: ReactNode }) {
  return (
    <main className="mx-auto flex min-h-screen w-full max-w-md flex-col justify-center px-4 py-8">
      <div className="mb-6 flex items-center justify-between">
        {/* Full-colour lockup on Paper; the reversed one when the theme is dark (brand kit v1.0). */}
        <BrandLogo variant="auto" className="h-10 w-auto" />
        <ThemeSwitch className="text-ink" />
      </div>
      <h1 className="mb-6 text-ink">{title}</h1>
      <div className="rounded-lg border border-line bg-panel p-5 shadow-sm">{children}</div>
      <PatternBand className="mt-6 h-20" />
      <LegalLinks withDevelopers className="mt-4 text-sm text-ink" />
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
        className={`block w-full rounded-md border bg-panel px-3 py-2 text-base text-ink max-sm:min-h-11 ${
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
  kind: 'error' | 'success' | 'info' | 'warn';
  children: ReactNode;
}) {
  const styles = {
    warn: 'border-warn-line bg-warn-soft text-warn',
    error: 'border-bad-line bg-bad-soft text-bad',
    success: 'border-ok-line bg-ok-soft text-ok',
    info: 'border-line-strong bg-subtle text-ink',
  }[kind];
  const prefix = { error: 'Error: ', success: 'Done: ', info: '', warn: '' }[kind];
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
  'inline-flex items-center justify-center rounded-md border px-3 py-2 text-sm font-semibold max-sm:min-h-11 disabled:opacity-60';
export const btnKind = {
  primary: 'border-btn-primary bg-btn-primary text-btn-primary-fg hover:bg-btn-primary-hover hover:text-btn-primary-fg-hover',
  secondary: 'border-btn-secondary-line bg-btn-secondary text-btn-secondary-fg hover:bg-btn-secondary-hover',
  danger: 'border-btn-danger bg-btn-danger text-btn-danger-fg hover:bg-btn-danger-hover',
} as const;
export type BtnKind = keyof typeof btnKind;
