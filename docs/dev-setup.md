# Dev setup

Requires Node 20+, pnpm 9, Docker with Compose v2.

```
cp .env.example .env        # test-only values; set your own MASTER_KEY
openssl rand -base64 32     # paste into MASTER_KEY in .env
docker compose up -d        # Postgres 16, Mailpit, S3 gateway (+ bucket bootstrap)
docker compose ps           # wait until services are healthy
pnpm install
```

Services (all bound to 127.0.0.1):

| Service  | Address                                |
| -------- | -------------------------------------- |
| Postgres | 127.0.0.1:5432                         |
| Mailpit  | SMTP 1025, UI http://127.0.0.1:8025    |
| S3       | http://127.0.0.1:9000 (path-style)     |

Storage is the Versity S3 Gateway (`versity/versitygw`, pinned tag, POSIX backend) because the
MinIO images are no longer pullable. The `s3-init` one-shot container creates the private bucket
`S3_BUCKET` as a directory on the shared volume (no `mc` needed).
Data persists in the named volumes `pgdata` and `s3data`. To reset, stop the
stack and remove its volumes with `docker compose down -v`.

All credentials in `docker-compose.yml` and `.env.example` are test-only.
Seed: `pnpm db:seed` (owner `DATABASE_URL`; idempotent; SEED_* in `.env.example`; see
`packages/db/src/seed.ts`). It creates the platform admin, the `eau` institution and its admin,
the STUDENT_ID and CERTIFICATE types and three demo holders, but no signing keys. With
`NODE_ENV=production` only the platform admin is created (add `SEED_DEMO=1` for the demo data), and
the test-only default password is refused everywhere except `NODE_ENV=development|test` or
`SEED_ALLOW_TEST_PASSWORD=1`. The seed sets both the platform and the tenant scope, since the
platform scope can only read credential types and holders. Tests run it as a NOSUPERUSER
NOBYPASSRLS table-owner role.

## Database roles and RLS

The init migration (`packages/db/prisma/migrations/*_init`) creates the role `igaro_app`
(NOLOGIN, no superuser, no BYPASSRLS, no password in the repo). Run migrations as the owner role
(the compose `POSTGRES_USER`). To let the API/worker connect as the restricted role, set a password
once per environment, outside version control:

```
ALTER ROLE igaro_app WITH LOGIN PASSWORD '<from your secret store>';
```

and use an `igaro_app` connection string for the API/worker. Until you run that `ALTER ROLE` step
(also in local dev) the role cannot log in. RLS is ENABLE + FORCE on every table, so even a
non-superuser owner sees nothing unless the transaction sets a scope with `SET LOCAL` /
`set_config(name, value, true)`: `app.institution_id` (tenant), `app.is_platform_admin = 'true'`
(platform), or one narrow lookup setting for unauthenticated paths (`app.institution_slug`,
`app.verification_token`, `app.holder_token_hash`, `app.login_email`, `app.session_token_hash`,
`app.invite_token_hash`, `app.reset_token_hash`). Seeds must set a scope too. Superusers and
BYPASSRLS roles skip RLS entirely, so the app must never connect as one (the compose `igaro`
user is typically a superuser, so use `igaro_app` to exercise RLS). Anyone who can run arbitrary SQL as
`igaro_app` can set the scope settings (threat model row 9, M2).
UPDATE is granted per column; key and institution status changes are platform scope only.
`packages/db/src/migration.test.ts` runs when `DATABASE_URL` is set (scratch schema).

## Job queue schema (pg-boss), enqueue-only API role (ADR 0038)

pg-boss keeps jobs in its own schema (`pgboss`, or `PGBOSS_SCHEMA`), outside RLS. In production the schema is created by
the owner and the runtime roles get least privilege: `igaro_worker` full rights in that schema; `igaro_app` (the API) may
only enqueue (INSERT on `job`, SELECT of the `id` and `start_after` columns, SELECT on `queue` and `version`, EXECUTE on
`job_now()`), so it cannot read the content of any pending job.

```
pnpm db:migrate     # owner: creates the schema skeleton and default privileges (migration 20261128000000)
pnpm db:pgboss      # owner (DATABASE_URL): installs pg-boss, creates the queues, applies the grants. Idempotent.
```

Re-run `pnpm db:pgboss` after every pg-boss upgrade (the owner applies pg-boss's own migrations). The API and worker run
with `PGBOSS_SCHEMA_MODE=external` (the production default): they create and migrate nothing and fail at start if the schema
is missing. Outside production the default is `auto` (pg-boss installs itself), so local dev needs no extra step. Invite,
reset and holder-delivery jobs are sealed with `DELIVERY_PAYLOAD_KEY`; set it on both the API and the worker.

## Local run order (full stack)

`pnpm db:migrate` runs `prisma migrate deploy` with `DATABASE_URL` (the owner role). Export the variables from `.env`
first (for example `set -a; . ./.env; set +a`).

1. `cp .env.example .env`; set `MASTER_KEY` (`openssl rand -base64 32`) and `DELIVERY_PAYLOAD_KEY`.
2. `docker compose up -d`; wait until `docker compose ps` shows healthy; `pnpm install`.
3. `pnpm db:migrate` (owner).
4. Give the runtime roles a login (once per environment; test passwords only locally), matching `APP_DATABASE_URL` and
   `WORKER_DATABASE_URL`:
   `ALTER ROLE igaro_app WITH LOGIN PASSWORD '...'; ALTER ROLE igaro_worker WITH LOGIN PASSWORD '...';`
5. `pnpm db:seed` (owner; creates no signing keys).
6. `pnpm db:pgboss` (owner; installs the queue schema and grants).
7. Set `PGBOSS_SCHEMA_MODE=external` for the API and worker so they do not try to create the schema.
8. `pnpm build` (the web build script forces `NODE_ENV=production`; `next build` otherwise fails when the shell has
   `NODE_ENV=development`).
8a. Set `CHROME_PATH` (absolute path to Chrome or Chromium; `.env.example` has Windows, macOS and Linux examples). Without
    it the worker registers neither card rendering nor logo processing, logs one warning, and a logo upload shows
    "Uploading..." until the existing 90 s limit.
9. Start `node apps/api/dist/server.js`, `node apps/worker/dist/main.js` and the web app (`pnpm --filter @igaro/web start`).
10. In the dashboard, open Keys and use "Rotate key" to create the institution's first signing key. Nothing can be
    issued before that.
11. Every holder needs a photo before a credential can be issued to them (upload it on the holder page, or supply the
    photo ZIP in a CSV import).

## Card fonts (T-146, ADR 0052)
The 44 font files of the 10 Branding studio families are committed in `packages/card-design/fonts/` (OFL-1.1, a licence per
family, sources and SHA-256 in its README) and read from disk by the worker; nothing is fetched at run time. The production
image copies the whole repository, so the default directory resolves there too; `CARD_FONT_DIR` (absolute path) overrides it.
If the worker logs "bundled font file missing, host fonts used", the files are not where the worker looks.

Cards rendered before the bundle existed are **not** re-rendered automatically. To re-render them, save the theme or publish
the card design for the type again: this queues `card.rerender_scope`, which enqueues one `card.render` per ACTIVE credential.
