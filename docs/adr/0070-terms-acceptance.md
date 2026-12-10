# ADR 0070: Terms acceptance

Status: accepted (T-105). Recommended option taken under the owner's standing permission.

1. **Storage.** `terms_acceptances` (institution, user, version, accepted_at), unique per (user, version). Append-only: the app role has SELECT and INSERT only, and a trigger refuses UPDATE, DELETE and TRUNCATE. RLS by institution; platform admins read only.
2. **Version.** From config `TERMS_VERSION` (default `2026-12-draft`, 1-64 characters of letters, digits, `.`, `-`, `_`). The server decides the version; the client cannot name one. A new value makes every admin accept again; old rows stay.
3. **Gate.** Institution admins with the current version not accepted get 403 `TERMS_NOT_ACCEPTED` on every authenticated route except `GET /auth/me`, `POST /auth/terms/accept` and `POST /auth/logout`. Public pages and platform admins are unaffected. `/auth/me` and login return `terms: { version, accepted }` (institution admins only).
4. **Accept.** `POST /auth/terms/accept` needs session and CSRF, is idempotent, and writes a `terms.accepted` audit entry (version only) the first time.
5. **Why configurable.** The owner can publish final text and bump the version without a code change.
