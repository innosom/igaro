'use client';

import { useState, type FormEvent } from 'react';
import { api, describeError } from '@/lib/api';
import { TERMS_CHECK_ERROR, TERMS_CHECK_LABEL, TERMS_INTRO } from '@/lib/terms';
import { Alert, BrandLogo, btnBase, btnKind, linkClass } from './ui';
import { ThemeSwitch } from './theme';

/**
 * Shown instead of the dashboard after sign-in when /auth/me says the current Terms are not accepted (ADR 0070).
 * Sign out is always available. 44 px targets and one column, so it works at 375 px.
 */
export function AcceptTerms(props: { version: string; onAccepted: () => void; onSignOut: () => void }) {
  const [checked, setChecked] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (!checked) {
      setError(TERMS_CHECK_ERROR);
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await api.acceptTerms();
      props.onAccepted();
    } catch (err) {
      setError(describeError(err));
      setBusy(false);
    }
  }

  return (
    <main className="mx-auto flex min-h-dvh w-full max-w-md flex-col justify-center bg-page px-4 py-8 text-ink">
      <div className="mb-6 flex items-center justify-between">
        <BrandLogo variant="auto" className="h-10 w-auto" />
        <ThemeSwitch className="min-h-11 min-w-11 justify-center text-ink" />
      </div>
      <h1 className="mb-4 text-ink">Accept the Terms of Service</h1>
      <form onSubmit={submit} noValidate className="rounded-lg border border-line bg-panel p-5 shadow-sm">
        {error && <Alert kind="error">{error}</Alert>}
        <p className="mb-3 text-base">{TERMS_INTRO}</p>
        <p className="mb-4 text-base">
          <a href="/terms" target="_blank" rel="noopener noreferrer" className={`${linkClass} inline-flex min-h-11 items-center`}>
            Read the Terms of Service
            <span className="sr-only"> (opens in a new tab)</span>
          </a>
          <span className="block text-sm text-muted">Version {props.version}</span>
        </p>
        <label className="mb-4 flex min-h-11 cursor-pointer items-start gap-3 text-base">
          <input
            type="checkbox"
            checked={checked}
            onChange={(e) => {
              setChecked(e.target.checked);
              setError(null);
            }}
            disabled={busy}
            className="mt-1 h-5 w-5 shrink-0"
          />
          <span>{TERMS_CHECK_LABEL}</span>
        </label>
        <button
          type="submit"
          disabled={busy || !checked}
          className={`w-full ${btnBase} ${btnKind.primary} min-h-11 text-base`}
        >
          {busy ? 'Please wait...' : 'Accept and continue'}
        </button>
        <button
          type="button"
          onClick={props.onSignOut}
          disabled={busy}
          className={`mt-3 w-full ${btnBase} ${btnKind.secondary} min-h-11 text-base`}
        >
          Sign out
        </button>
      </form>
    </main>
  );
}
