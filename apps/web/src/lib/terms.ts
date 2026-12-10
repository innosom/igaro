// Terms acceptance gate (T-106, ADR 0070). Pure helpers. The server decides the version; the client never names one.

import type { AuthMe } from './api';

/** True when an institution admin must accept the current Terms before using the dashboard. */
export function needsTerms(me: Pick<AuthMe, 'terms'> | null | undefined): boolean {
  return Boolean(me?.terms && !me.terms.accepted);
}

export const TERMS_INTRO =
  'Before you continue, please read and accept the iGARO Terms of Service. You need to do this once for each version of the terms.';
export const TERMS_CHECK_LABEL = 'I have read and accept the Terms of Service.';
export const TERMS_CHECK_ERROR = 'Tick the box to accept the Terms of Service.';
