# ADR 0067: Platform admin reads across tenants (T-099)

Status: accepted (recommended option taken under the owner's standing permission)

## Context
The platform dashboard needs figures and lists that span every institution: institutions by status, credentials by status, scan counts, failed verifications, a filtered institution list with credential counts and invite state. Tenant RLS (invariant 5) is forced on every table. The existing platform RLS policies (`app_is_platform_admin()`) already let a platform session SELECT any row, so a handler could technically run `SELECT * FROM verification_logs` and leak IP hashes, user agents or tokens by mistake.

## Options
1. Let the endpoints query the tables directly under the platform policies. Smallest change, but every cross-tenant query is free-form SQL in application code, and one careless column leaks an IP hash.
2. **Narrow SECURITY INVOKER functions that return counts or a fixed short column list (taken).**
3. Materialised views. Stale data, refresh jobs, and views do not take the caller's scope.

## Decision
Migration `20261206000000_platform_admin_reads` adds:
- `platform_stats()` returns one JSON object of counts: institutions by status; credentials by status (EXPIRED computed as ACTIVE with `expires_at <= now()`); scans in the last 7 and 30 days; failed verifications (VERIFICATION_FAILED and KEY_COMPROMISED) in the last 30 days.
- `platform_alerts(limit)` returns time, institution name and slug, credential number (if known) and result for failed verifications, newest first, limit clamped to 1-100. It never selects `ip_hash`, `user_agent`, token or holder columns.
- `platform_institutions(q, status, cursor, id, limit)` returns the list rows with filters, credential count (not DRAFT), first-admin invite state and last suspension reason. `q` is matched case-insensitively against name and slug with `%`, `_` and `\` escaped, so it is a literal substring.
- `platform_institution_admins(institution)` returns the admins of one institution with invite state. It is the single definition of ACCEPTED / PENDING / EXPIRED (below), used by list, detail and resend.
- `platform_guard()` raises `42501` unless `app_is_platform_admin()` is true. Every function calls it first, so a tenant session, a lookup-only session or an unscoped one is refused inside the database, not only in the API.

Hardening: `SECURITY INVOKER` with `search_path = pg_catalog, <schema>, pg_temp` (same pattern as the trigger functions), `REVOKE ALL ... FROM PUBLIC`, `GRANT EXECUTE` to `igaro_app` only. No table grants or policies change; tenant RLS stays forced. Tests (`packages/db/src/platform-functions.test.ts`) prove the guard, the grants and the absence of IP, token, hash or key columns in the signatures.

`GET /institutions/:id` (one institution, by id from the path) reads that institution's rows directly under the existing platform read policies with explicit column lists: kid, status and created_at of keys (never key material), audit history for suspension dates and reason, counts. A single-tenant lookup by id does not need an aggregate gate.

An added index `verification_logs(created_at)` keeps the cross-tenant 7/30 day counts and the alert list cheap.

## Invite state
An admin is identified by email within the institution. `ACCEPTED` when a user with that email exists in the institution (or the newest invite is marked used); otherwise `PENDING` when the newest invite is unused and unexpired; otherwise `EXPIRED`. The "first admin" is the one with the earliest invite (or user). The admin `id` is the user id once accepted, else the id of the newest invite, because a user row does not exist until acceptance. The id of a pending admin therefore changes with each resend; the response returns the new id.

## Resend invite
`POST /institutions/:id/admins/:userId/resend-invite` (Platform Admin, CSRF). One transaction locks the institution row, re-reads the admin, answers 404 (unknown id, or an admin of another institution) or 409 `INVITE_ALREADY_ACCEPTED`, then expires every still-valid invite for that address (`expires_at = now()`; rows are never deleted or reused), inserts a new invite with a fresh 256-bit token stored only as SHA-256 (ADR 0002/0005) and appends `institution.admin_invite_resent` to the institution's audit chain (target = new invite id, metadata `{previousState}`; no email, no token). The mail is queued after commit through the same `AccountService.sendInvite` as the first invite; a queue failure is reported as `inviteQueued: false` and logged without address or token. Rate limits (shared Postgres limiter, fail closed): 5 per admin address per hour (keyed on hash of institution + address, not on the changing id) and 30 per acting platform admin per hour.

## Privacy rules for platform responses and logs
Responses carry no IP (raw or hashed), user agent, token or token hash, holder data or key material. The detail response does list admin emails (the task requires it); list, stats and alerts contain none. Log lines for these routes carry ids only.

## Not done
Counting `EXPIRED` for SUSPENDED credentials: the computed EXPIRED applies to ACTIVE ones only, matching `EFFECTIVE_STATUS` in the credential queries.
