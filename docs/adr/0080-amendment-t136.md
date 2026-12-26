# ADR 0080 amendment (T-136): every institution-admin write is frozen after exit

Recommended option taken under the owner's standing permission. Amends ADR 0080 decision 6.

Decision 6 said every institution-admin write answers 409 `INSTITUTION_LEFT`, but holders, credential types and the profile still accepted writes (found in the exit rehearsal).

Option taken: one central check in `requireRole('INSTITUTION_ADMIN')` (`apps/api/src/auth-routes.ts`). Any non-GET/HEAD/OPTIONS request from an institution admin runs `assertInstitutionNotLeft` in a tenant transaction before the handler, unless the route is on the short allow-list in `apps/api/src/left-guard.ts`, each entry with a reason:

- holder erasure (ADR 0069; it can only make a status more restrictive),
- holders CSV export (a POST read, ADR 0059),
- the import problems.csv download (a read),
- "sign out everywhere" (the user's own session).

A new route cannot forget the check; allowing one after exit needs a reviewed line in the allow-list. Platform Admin routes and SUSPENDED behaviour are unchanged. Sign-in/out, password and accept-terms use other guards and still work.

`/auth/me` institution gains `left: boolean`; the dashboard shows "Your institution has left iGARO. Your data is read-only."

Residual (corrected by ADR 0088: High, fixed in T-137): the check runs in its own short transaction before the handler, and the final snapshot takes no institution row lock, so a write already past the check can commit while the final list is being read. A lock shared with the snapshot is a follow-up, as is a test that enumerates every registered route.
