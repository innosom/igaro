# ADR 0068: The E2E run uses its own database (T-101)

Status: accepted (recommended option taken under the owner's standing permission)

## Context
The Playwright demo script creates an "E2E University <run>" institution through the real UI. Institutions cannot be deleted (invariant 4 and the platform design: nothing is ever removed). Run against the demo database, every run leaves another institution behind in data the owner shows to people.

## Options
1. Keep using the demo database and tell people to suspend leftovers. Clutter grows forever; an E2E run can touch demo data.
2. Add institution deletion for tests. Rejected: it weakens the "never deleted" rule, would need to cascade through append-only audit logs and RLS, and exists only for tests.
3. **A separate database, `igaro_e2e`, created and migrated by a documented script, with guards so the demo database cannot be used by mistake (taken).**
4. A fresh database per run. Cleaner, but needs the API and worker restarted per run because they hold connections and a queue schema; too heavy for local use.

## Decision
- `tools/e2e/scripts/setup-db.mjs` (`pnpm --filter @igaro/e2e e2e:db`) creates the database if missing from `E2E_ADMIN_DATABASE_URL` (a superuser URL), runs `prisma migrate deploy` and the platform admin seed against it. The database name must contain `e2e` (default `igaro_e2e`). The script never drops or deletes anything and never touches a database without `e2e` in its name.
- The seed also creates the demo institution (`eau`) in `igaro_e2e`, and uses the seed's test-only default password for the platform admin if `E2E_PLATFORM_PASSWORD` is unset (allowed: throwaway database). `E2E_DB_NAME` is capped at 63 characters (the Postgres limit). The printed `E2E_DATABASE_URL` has its password masked.
- Playwright `globalSetup` (`tests/global-setup.ts`) refuses to run unless `E2E_DATABASE_URL` is set, names a database containing `e2e`, and connects to a database of that name. It then runs, before any institution is created, a read-only check of the stack: it logs in as the platform admin through `E2E_BASE_URL/api/v1/auth/login`, reads the user id from `/auth/me`, and requires that user to exist in the e2e database. This catches an API running against another database. URLs, passwords and tokens are never printed in errors.
- The demo spec's first step still checks the institution it created through the UI exists in that database, as a second line of defence. The API and worker are started by the operator with the e2e `DATABASE_URL`; the test cannot re-point a running process, so this is documented in `tools/e2e/README.md` and enforced by the checks.
- Playwright runs with `maxFailures: 1`: the specs are ordered stories and a failure should not be followed by more side effects.
- No institution deletion is added anywhere. Resetting E2E data means dropping `igaro_e2e` by hand and running the script again.

## Consequences
`E2E_DATABASE_URL` becomes mandatory for every E2E run (it used to enable only the tamper steps). The E2E stack needs a second set of API/worker processes, or a restart with different variables, when switching between demo and E2E. The new platform admin specs (`tests/platform.spec.ts`) create their own institutions and run in the same database.
