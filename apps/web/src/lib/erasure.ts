// Holder erasure and "Erased holder" labels (T-106, ADR 0069, docs/acceptance/holder-erasure.md E22, E23). Pure helpers.
// Never log or store the password or the typed name.

import { ApiError, describeError } from './api';

/** The label shown wherever an erased holder would have a name (lists, jobs, overview, credential pages). */
export const ERASED_HOLDER_LABEL = 'Erased holder';

/** The name to show for a holder or a credential's holder; erased holders have none. */
export function holderLabel(h: { fullName: string | null; erased?: boolean; erasedAt?: string | null } | null | undefined): string {
  if (!h || h.erased || h.erasedAt || !h.fullName) return ERASED_HOLDER_LABEL;
  return h.fullName;
}

/** Shown under every reason field (suspend, revoke, reissue, reinstate): reasons are append-only. */
export const REASON_HINT = "Don't include personal data; reasons are kept permanently in the audit log.";

/** The three fixed reason codes (ADR 0069 D5). No free text: the audit log is append-only. */
export const ERASE_REASONS = [
  { code: 'HOLDER_REQUEST', label: 'The holder asked for it' },
  { code: 'RETENTION_PERIOD_ENDED', label: 'The retention period has ended' },
  { code: 'OTHER_LEGAL_GROUND', label: 'Another legal ground' },
] as const;
export type EraseReasonCode = (typeof ERASE_REASONS)[number]['code'];

/** Same normalisation as the API: trim, collapse inner whitespace, NFC, lower-case. */
export function normaliseName(s: string): string {
  return s.trim().replace(/\s+/g, ' ').normalize('NFC').toLowerCase();
}

export function nameMatches(typed: string, fullName: string | null | undefined): boolean {
  if (!fullName) return false;
  const t = normaliseName(typed);
  return t.length > 0 && t === normaliseName(fullName);
}

export function canConfirmErase(f: {
  typedName: string;
  fullName: string | null | undefined;
  password: string;
  reasonCode: string | null;
  busy?: boolean;
}): boolean {
  return (
    !f.busy &&
    f.password.length > 0 &&
    nameMatches(f.typedName, f.fullName) &&
    ERASE_REASONS.some((r) => r.code === f.reasonCode)
  );
}

export interface EraseResult {
  id: string;
  erasedAt: string;
  credentials: { revoked: number; erased: number };
  storageCleanupQueued: boolean;
}

export function eraseDoneText(r: EraseResult): string {
  const n = r.credentials.revoked;
  return `The holder was erased. ${n} ${n === 1 ? 'credential was' : 'credentials were'} revoked and all personal data was removed.`;
}

/** Credential numbers the admin must reinstate first (409 HOLDER_HAS_SUSPENDED_CREDENTIALS), or null for any other error. */
export function suspendedNumbers(err: unknown): string[] | null {
  if (!(err instanceof ApiError) || err.code !== 'HOLDER_HAS_SUSPENDED_CREDENTIALS') return null;
  const e = (err.body as { error?: { credentialNumbers?: unknown } } | undefined)?.error;
  const list = e?.credentialNumbers;
  if (!Array.isArray(list)) return [];
  return list.filter((x): x is string => typeof x === 'string').slice(0, 100);
}

export function eraseErrorText(err: unknown): string {
  if (err instanceof ApiError) {
    switch (err.code) {
      case 'PASSWORD_INVALID':
        return 'That password is not correct. Nothing was erased.';
      case 'PASSWORD_REQUIRED':
        return 'Enter your password to confirm.';
      case 'CONFIRMATION_MISMATCH':
        return 'The name you typed does not match this holder. Nothing was erased.';
      case 'INVALID_REASON_CODE':
        return 'Choose one of the reasons.';
      case 'HOLDER_ERASED':
        return 'This holder was already erased.';
      case 'HOLDER_HAS_SUSPENDED_CREDENTIALS':
        return 'Some credentials of this holder are suspended. Reinstate them first, then erase the holder.';
      case 'CREDENTIAL_NOT_ERASABLE':
        return 'This holder has a credential that cannot be erased yet (for example a draft). Nothing was erased.';
      case 'RATE_LIMITED':
        return 'Too many erasures just now. Wait a while and try again. Nothing was erased.';
      case 'RATE_LIMIT_UNAVAILABLE':
        return 'Erasure is temporarily unavailable. Try again in a moment. Nothing was erased.';
      case 'NOT_FOUND':
        return 'This holder could not be found.';
    }
  }
  return describeError(err);
}
