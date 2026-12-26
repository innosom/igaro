# iGARO end-to-end demo script (Playwright)

Drives the white paper v1.0 section 15 demo through the real UI against a running stack. It is deliberately **not** part
of `pnpm test` (the package has no `test` script): it needs the whole stack, a browser and a few minutes.

Covered (one ordered story, `tests/demo.spec.ts`):

1. platform admin creates an institution and invites its admin
2. admin accepts the invite from the Mailpit email (link works once), logs in
3. branding (logo, card title, colours)
4. credential type, holder, photo
5. issue; the QR URL (`/v/:token`) shows VERIFIED, signed by the institution, with the institution branding; the page has no download of the signed file, says the holder has it, and the old public `credential.json` address is 404 (ADR 0091)
6. holder email in Mailpit with a private `/h/:token` link; holder page; card PNG download; the holder page offers `credential.json` through `/h/:token/credential.json` and the file verifies with `igaro-verify` (exit 0, when the verifier is built); a guessed link reveals nothing
7. suspend (reason mandatory) -> SUSPENDED; reinstate -> VERIFIED
8. revoke (final, confirmation mandatory) -> REVOKED; no reinstate button; a forged API reinstate is refused
9. reissue -> old credential SUPERSEDED with a link to the new VERIFIED one
10. CSV + photo ZIP import (preview, run, one email per holder; `E2E_IMPORT_ROWS`, default 25, up to 500)
11. audit chain verifies in the dashboard
12. (needs `E2E_DATABASE_URL`) editing a signed field in the database -> VERIFICATION FAILED, restored -> VERIFIED
13. (needs `E2E_DATABASE_URL`) `UPDATE credentials SET status='ACTIVE'` on a revoked row is refused; `/v` still REVOKED

Not here (covered by vitest suites): cross-tenant (404 + RLS), audit tamper with recomputed hashes, CLI verify with the
network off, p95 latency, log hygiene (`apps/api/src/no-secrets-in-logs.test.ts`), the 500-holder import
(`apps/api/src/import-internal.test.ts`).

Platform admin screens (`tests/platform.spec.ts`, T-101; own institutions, independent of the demo story):

1. stats tiles visible (four tiles, alerts strip)
2. search by name and by slug (case-insensitive), empty state, detail page opens (Admins, Signing key, History)
3. the platform list and detail pages at 375 px (no sideways scroll, 2x2 tiles, cards instead of a table, tap targets of 44 px, suspend dialog fits)
4. resend invite: a new Mailpit email arrives, the old link fails, the new link works
5. suspend: the confirm button stays disabled without a reason, without the slug, and with a mismatching slug; then `/v/:token` of that institution shows "VALID, WITH WARNING" and its admin cannot sign in
6. reactivate: `/v/:token` shows VERIFIED again

Holder erasure (`tests/erasure.spec.ts`, T-110, ADR 0069; own institution, independent of the demo story):

1. set up: institution, admin, type, holder with photo, one issued credential
2. `/v/:token` VERIFIED with name and photo
3. erase dialog at 375 px: no sideways scroll, 44 px targets, confirm disabled until reason, password and name are right
4. wrong password refused, then erase through the UI (reason, password, typed name)
5. `/v/:token` REVOKED with "Holder data erased at the institution's request.", no name, no photo
6. holder link `/h/:token` is the uniform 404
7. after the erasure the old public `credential.json` address and the holder address both answer 404 (ADR 0091). `igaro-verify` on the
   holder's copy taken through `/h/:token/credential.json` before the erasure: `VALID`, exit 0; a flipped `dataHash` character exits 1.
   The `ERASED` tombstone (exit 5) is not served over HTTP any more; it comes from the institution export and is covered in `pnpm --filter @igaro/api test`.
   Needs the built verifier: `pnpm --filter @igaro/verify-cli build` (the step skips with a message if `tools/verify-cli/dist/bin.js` is missing)
8. erasing again is 409 `HOLDER_ERASED`; credential page shows "Erased holder"

The spec skips itself when `E2E_PLATFORM_EMAIL` / `E2E_PLATFORM_PASSWORD` are unset; the shared `globalSetup` (ADR 0068) still
refuses to start without `E2E_DATABASE_URL`. The DB-level erasure checks (tamper E12/E13/E14, CLI E20, logs E25) run in
`pnpm --filter @igaro/api test` (`src/erasure-qa.test.ts`) and need no stack.

## Own database (never the demo database)

The E2E run creates institutions, and institutions cannot be deleted (no deletion is added anywhere, by design). Running
against the demo database would leave `E2E University ...` rows behind forever, so E2E has **its own database**, `igaro_e2e`
(ADR 0068).

```
E2E_ADMIN_DATABASE_URL='postgresql://<superuser>:<password>@127.0.0.1:5432/postgres' \
E2E_PLATFORM_PASSWORD='<password for the seeded platform admin>' \
pnpm --filter @igaro/e2e e2e:db
```

`scripts/setup-db.mjs` creates the database if it is missing (`E2E_DB_NAME`, default `igaro_e2e`, must contain `e2e`), runs
`prisma migrate deploy` against it and seeds it (`pnpm db:seed` logic): the platform admin (`E2E_PLATFORM_EMAIL` and
`E2E_PLATFORM_PASSWORD` are passed as the seed admin email and password; if `E2E_PLATFORM_PASSWORD` is unset the seed's
test-only default password is used) and also the demo institution (`eau`) in `igaro_e2e`. `E2E_DB_NAME` is at most 63
characters. It is safe to repeat. It prints the `E2E_DATABASE_URL` to use, with the password masked. It never touches another database and never drops anything. Postgres roles (`igaro_app`,
`igaro_worker`) are cluster-wide and already exist if the compose stack was initialised.

**Start the API and the worker with the e2e database.** The test cannot change the database of a running process; you point
them at it:

```
DATABASE_URL=postgresql://<owner>:<pw>@127.0.0.1:5432/igaro_e2e
APP_DATABASE_URL=postgresql://igaro_app:<pw>@127.0.0.1:5432/igaro_e2e
WORKER_DATABASE_URL=...      # if you use it, also igaro_e2e
```

(the web app only proxies to the API and needs no database setting). Guards, so a mistake fails loudly instead of polluting the demo data:

- `tests/global-setup.ts` (Playwright `globalSetup`) refuses to run unless `E2E_DATABASE_URL` is set, names a database containing
  `e2e`, and actually connects to it. Before any institution is created it also logs in as the platform admin through
  `E2E_BASE_URL` (`/api/v1/auth/login`, then `/auth/me`) and requires that user id to exist in the e2e database, which proves
  the running API uses it. It is read-only and prints no URLs or tokens.
- `demo.spec.ts` step 1 also checks that the institution it just created through the UI exists in that database. If the API is
  running against another database the run stops there.

## Prerequisites

The stack must already be running and reachable, with a platform admin seeded **in the e2e database** (see above):

- Postgres, MinIO, **Mailpit** (`docker compose up -d`); the e2e database migrated and seeded with `e2e:db`
- API (`apps/api`) with `MASTER_KEY`, `INTERNAL_API_TOKEN`, `ACCOUNT_MAIL_QUEUE=pgboss`, `DELIVERY_PAYLOAD_KEY`, S3 settings, and the e2e `DATABASE_URL` / `APP_DATABASE_URL`
- **Worker** (`apps/worker`) with the same queue, SMTP to Mailpit, `INTERNAL_API_URL`, `INTERNAL_API_TOKEN`, `DELIVERY_PAYLOAD_KEY`, S3 settings
  and the same e2e database, plus `CHROME_PATH` (absolute path to Chrome/Chromium; without it cards and logo uploads do not work) (emails, card rendering and the import all depend on it)
- Web (`apps/web`) built and started, proxying `/api/v1` to the API; `WEB_BASE_URL` for mail links should be the same origin
- `.env.example` documents each variable. Use test-only values; never point this at production.

## Run

```
pnpm install
pnpm --filter @igaro/e2e e2e:install        # downloads Chromium once (add `--with-deps` on a bare Linux host)

E2E_DATABASE_URL='postgresql://<superuser>:<pw>@127.0.0.1:5432/igaro_e2e' \
E2E_PLATFORM_EMAIL=platform-admin@igaro.test \
E2E_PLATFORM_PASSWORD='<the seeded platform admin password>' \
pnpm e2e
```

| Variable | Default | Purpose |
|---|---|---|
| `E2E_PLATFORM_EMAIL` / `E2E_PLATFORM_PASSWORD` | required | seeded platform admin |
| `E2E_BASE_URL` | `http://127.0.0.1:3000` | web origin |
| `E2E_MAILPIT_URL` | `http://127.0.0.1:8025` | Mailpit REST API |
| `E2E_DATABASE_URL` | required | **superuser** connection to the e2e database (name must contain `e2e`); used by the guard, the database check and steps 12 and 13. Local throwaway compose database only, never staging. Traces may contain typed passwords; do not upload test-results/. |
| `E2E_ADMIN_DATABASE_URL` | required for `e2e:db` only | superuser URL used to create the e2e database |
| `E2E_DB_NAME` | `igaro_e2e` | `e2e:db` only; must contain `e2e` |
| `E2E_IMPORT_ROWS` | `25` | holders in the import step (500 for the full criterion) |

Every run creates a fresh institution (`e2e-<random>`) and unique emails, so it can be repeated. It leaves that
institution behind (in the e2e database, which nobody else uses; institutions cannot be deleted). Steps 12 and 13 modify and
then restore a row of that institution only. To start from nothing, drop the e2e database yourself
(`DROP DATABASE igaro_e2e`) and run `e2e:db` again; the scripts never do that for you.

## Security notes

- `trace: retain-on-failure` and failure screenshots can contain one-time tokens in URLs. They stay in `test-results/`
  (git-ignored). Do not upload them as CI artefacts from a shared runner.
- The script never prints message bodies or tokens.
- The admin password is random per run and only held in memory.

## Status

Type-checks and lists (`pnpm --filter @igaro/e2e typecheck`, `pnpm exec playwright test --list`). See the T-048 report for whether it
has been executed against a live stack; the selectors were written from the web source and may need small adjustments
on the first live run.

### T-144 (2026-12-26)

**The updated specs were not executed against a live stack in this build run.** The runner had only Postgres: no Mailpit,
no S3/MinIO, and the API, worker and web were not started (the apps were also being changed in parallel). Checked only with
`pnpm --filter @igaro/e2e typecheck`, `lint` and `pnpm exec playwright test --list` (28 tests listed). Selectors were taken
from the current `apps/web` source and may need small adjustments on the first live run. Reference: a corrected throwaway
copy passed demo 13/13, platform 7/7 and erasure 8/8 by hand before this change.

What changed in the specs: after an admin's first sign-in the Terms are accepted (`tests/ui.ts`, `acceptTermsIfShown`);
demo step 1 picks the status message by its text; branding uses the "Upload logo" drop zone, "Save theme" and "Save"
(`brand()`); holder photos go through the holder profile, "Edit", `#photo` (`addHolderPhoto()`, used by demo, erasure and
platform); import uses `#import-type`, `#import-sheet`, "Check files", "Import N ready rows" and "Import finished", and asserts
N issued and 0 not imported; erasure makes the photo public before asking for `/v/:token/photo`, uses an external ID that is
not part of the slug, and picks the reason by its label inside the dialog.

Playwright now has a 15 s action timeout (30 s for navigation). To use an installed browser instead of the downloaded one,
set `CHROME=/path/to/chrome` (or chromium); no local config file is needed, for example
`CHROME=/usr/bin/google-chrome pnpm e2e`.

### T-101 (2026-12-09)

**The new specs were not executed against a live stack.** `tests/platform.spec.ts`, the e2e database guard
(`tests/global-setup.ts`), `scripts/setup-db.mjs` and the database check added to demo step 1 were only checked with
`pnpm --filter @igaro/e2e typecheck`, `lint` and `pnpm exec playwright test --list` (20 tests listed). Selectors and labels were taken from
`apps/web/src/app/dashboard/platform/*` and may need small adjustments on the first live run. `E2E_DATABASE_URL` is now
mandatory for every run (it was optional before), so older local commands need it added.

### T-062 (2026-11-28)

The build job could not start the live stack: Docker was present, but `docker compose up` for Mailpit and the S3 gateway
was not permitted, so the specs were **not executed**. They were audited statically against the UI after T-060/T-061
and one step was corrected (branding enables "Credential attributes" so the public page shows them). Run the
Prerequisites and Run sections locally to get pass/fail per step.

### Live run (2026-11-29, local Windows 11 + Docker Desktop)

**13 of 13 passed (1.1 min)** against a live stack at commit e238a2e: Postgres 16, the T-056 S3 gateway and Mailpit
from `docker compose`, API and worker started with plain `node apps/*/dist/...` (T-057), web with `next start`, worker
`CHROME_PATH` set to a Windows path (T-059), `E2E_DATABASE_URL` set so steps 12 and 13 ran too. Chrome was the installed
Google Chrome (`use.channel: 'chrome'` in a local config) instead of a downloaded Playwright browser. No selector changes
were needed. The run's institution was suspended afterwards and its traces deleted.

### Live run (2026-12-26, at d8af85f)

Run against a separate `igaro_e2e` database: platform 7/7 passed unchanged; demo and erasure passed after the T-145
selector corrections (success messages are `role=status` starting "Done: "; theme colours use `#theme-primaryColor` and
`#theme-secondaryColor`; erasure reason labels use `dialog.locator('label').filter({ has: page.getByRole('radio') })`).
The edits were applied in a build job with no live stack, so only typecheck and lint were run there.
