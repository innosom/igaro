// T-136 (ADR 0080 D6): institution-admin routes that may still write (or are POST reads) after an institution has left.
// Every other non-GET institution-admin route answers 409 INSTITUTION_LEFT with nothing written (checked centrally in
// requireRole). left-guard-routes.test.ts (T-138) collects every registered non-GET route from the running app and fails unless it is
// proven frozen, is listed here, or is on that test's short exemption list (public, sign-in/account, Platform Admin, internal read).
// The internal import and bulk routes (worker-only, token-authenticated, not covered by requireRole) are checked there separately.
export const ALLOWED_AFTER_EXIT: ReadonlyArray<{ method: string; url: string; reason: string }> = [
  { method: 'POST', url: '/holders/:id/erase', reason: 'Holder right to erasure survives exit (ADR 0069, ADR 0080 D6); it only makes statuses more restrictive' },
  { method: 'POST', url: '/holders/export', reason: 'Holders CSV export is a read that is a POST for CSRF (ADR 0059); data portability after exit' },
  { method: 'POST', url: '/credentials/import/:id/problems.csv', reason: 'Download of an existing problems report; a read' },
  { method: 'POST', url: '/auth/sessions/revoke-all', reason: "The user's own session action (sign out everywhere)" },
];

export function mutatingRouteAllowedAfterExit(method: string, url: string): boolean {
  const u = url.replace(/^\/api\/v1/, '');
  return ALLOWED_AFTER_EXIT.some((r) => r.method === method && r.url === u);
}
