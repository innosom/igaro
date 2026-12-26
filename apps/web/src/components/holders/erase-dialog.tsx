'use client';

import Link from 'next/link';
import { useState, type FormEvent } from 'react';
import { api } from '@/lib/api';
import { formatDate } from '@/lib/dashboard';
import { eraseAfterExitWarning } from '@/lib/left';
import { useFrozenAt } from '@/components/institution-left';
import { tapButtonFull } from '@/lib/phone';
import {
  ERASE_REASONS,
  canConfirmErase,
  eraseErrorText,
  nameMatches,
  suspendedNumbers,
  type EraseResult,
} from '@/lib/erasure';
import { Alert, Field, btnBase, btnKind, linkClass } from '@/components/ui';
import { Dialog } from './dialog';

export interface EraseTarget {
  id: string;
  fullName: string;
  /** Credentials of the holder, to link the suspended ones the API names. */
  credentials: { id: string; credentialNumber: string; storedStatus: string }[];
}

/** What an erased holder's profile shows instead of personal data (acceptance E23). */
export function ErasedNotice({ erasedAt }: { erasedAt?: string | null }) {
  return (
    <section className="mb-6 rounded-lg border border-line bg-panel p-4 shadow-sm">
      <p className="mb-2">
        <span
          data-testid="erased-badge"
          className="inline-flex items-center rounded border border-line-strong bg-subtle px-2 py-0.5 text-sm font-bold text-ink"
        >
          Erased
        </span>
      </p>
      <p className="break-words text-sm text-ink">
        This holder&apos;s personal data was erased{erasedAt ? ` on ${formatDate(erasedAt)}` : ''}. It cannot be restored. Their
        credentials stay in the registry as revoked, with no personal data.
      </p>
    </section>
  );
}

/** The danger action at the bottom of a live holder's profile. Full width and 44 px tall on phones. */
export function EraseDangerZone({ onErase }: { onErase: () => void }) {
  return (
    <section aria-labelledby="danger-h" className="mb-6 rounded-lg border-2 border-bad-line bg-panel p-4">
      <h2 id="danger-h" className="mb-2 text-lg font-semibold text-ink">
        Danger zone
      </h2>
      <p className="mb-3 text-sm text-ink">
        Erasing removes this holder&apos;s personal data for good and revokes their active credentials. It cannot be undone.
      </p>
      <button type="button" onClick={onErase} className={`${btnBase} ${btnKind.danger} ${tapButtonFull}`}>
        Erase holder
      </button>
    </section>
  );
}

/**
 * Erase holder (ADR 0069, acceptance E22). It says that this cannot be undone and that active credentials are revoked,
 * asks for one of three fixed reasons (no free text), the admin's password and the holder's name typed out. The confirm
 * button stays disabled until all three are right. The password and the typed name are never stored or logged.
 */
export function EraseHolderDialog(props: { holder: EraseTarget; onClose: () => void; onErased: (r: EraseResult) => void }) {
  const { holder } = props;
  const frozenAt = useFrozenAt();
  const [reasonCode, setReasonCode] = useState<string | null>(null);
  const [password, setPassword] = useState('');
  const [typedName, setTypedName] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [suspended, setSuspended] = useState<string[] | null>(null);

  const activeCount = holder.credentials.filter((c) => c.storedStatus === 'ACTIVE').length;
  const ok = canConfirmErase({ typedName, fullName: holder.fullName, password, reasonCode, busy });
  const nameWrong = typedName.trim().length > 0 && !nameMatches(typedName, holder.fullName);

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (!ok || !reasonCode) return;
    setBusy(true);
    setError(null);
    setSuspended(null);
    try {
      const res = await api.post<EraseResult>(`/holders/${encodeURIComponent(holder.id)}/erase`, {
        password,
        confirmName: typedName,
        reasonCode,
      });
      setPassword('');
      setTypedName('');
      props.onErased(res);
    } catch (err) {
      setPassword('');
      setSuspended(suspendedNumbers(err));
      setError(eraseErrorText(err));
      setBusy(false);
    }
  }

  const byNumber = new Map(holder.credentials.map((c) => [c.credentialNumber, c.id]));

  return (
    <Dialog title="Erase this holder?" onClose={props.onClose}>
      <form onSubmit={submit} noValidate>
        <Alert kind="error">
          This cannot be undone. The holder&apos;s name, ID, email, photo and group, and the signed details of every one of their
          credentials, are permanently removed.
        </Alert>
        {frozenAt && (
          <p role="note" data-erase-after-exit className="mb-4 break-words rounded-md border-2 border-line-strong bg-subtle p-3 text-sm text-ink">
            {eraseAfterExitWarning(formatDate(frozenAt))}
          </p>
        )}
        <ul className="mb-4 list-disc space-y-1 pl-5 text-sm text-ink">
          <li>
            {activeCount > 0
              ? `${activeCount} active ${activeCount === 1 ? 'credential is' : 'credentials are'} revoked, and revoking is final.`
              : 'Any active credential is revoked, and revoking is final.'}
          </li>
          <li>Their credentials stay in the registry as revoked, with no personal data. Anyone who scans them sees that the data was erased.</li>
          <li>Backups are cleared on the normal schedule.</li>
        </ul>

        {error && <Alert kind="error">{error}</Alert>}
        {suspended && suspended.length > 0 && (
          <div className="mb-4 rounded-md border border-line-strong bg-subtle p-3 text-sm text-ink" data-suspended-list>
            <p className="mb-1 font-semibold">Reinstate these credentials first:</p>
            <ul className="space-y-1">
              {suspended.map((n) => {
                const id = byNumber.get(n);
                return (
                  <li key={n} className="break-all">
                    {id ? (
                      <Link href={`/dashboard/credentials/${encodeURIComponent(id)}`} className={`${linkClass} inline-flex min-h-11 items-center`}>
                        {n}
                      </Link>
                    ) : (
                      n
                    )}
                  </li>
                );
              })}
            </ul>
          </div>
        )}

        <fieldset className="mb-4" disabled={busy}>
          <legend className="mb-1 text-sm font-medium text-ink">Why is this holder being erased?</legend>
          {ERASE_REASONS.map((r) => (
            <label key={r.code} className="flex min-h-11 cursor-pointer items-center gap-3 text-base text-ink">
              <input
                type="radio"
                name="erase-reason"
                value={r.code}
                checked={reasonCode === r.code}
                onChange={() => setReasonCode(r.code)}
                className="h-5 w-5 shrink-0"
              />
              <span>{r.label}</span>
            </label>
          ))}
        </fieldset>

        <Field
          id="erase-password"
          label="Your password"
          type="password"
          autoComplete="current-password"
          value={password}
          onChange={setPassword}
          disabled={busy}
        />
        <Field
          id="erase-name"
          label={`Type the holder's full name to confirm: ${holder.fullName}`}
          value={typedName}
          onChange={setTypedName}
          error={nameWrong ? 'This does not match the holder’s name yet.' : undefined}
          autoComplete="off"
          disabled={busy}
        />

        <div className="flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
          <button
            type="button"
            onClick={props.onClose}
            disabled={busy}
            className={`${btnBase} ${btnKind.secondary} max-sm:min-h-11 max-sm:w-full`}
          >
            Cancel
          </button>
          <button
            type="submit"
            disabled={!ok}
            aria-disabled={!ok}
            className={`${btnBase} ${btnKind.danger} max-sm:min-h-11 max-sm:w-full`}
          >
            {busy ? 'Please wait...' : 'Erase holder permanently'}
          </button>
        </div>
      </form>
    </Dialog>
  );
}
