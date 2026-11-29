# Production deployment on one server (T-063)

A single Linux server running Docker Compose: Postgres, the S3 gateway (or your own S3), api, worker, web and Caddy for
automatic HTTPS on one domain. Everything is in `deploy/`. Backups and restore are T-064; alert emails are T-065.

```
internet --80/443--> caddy --> web (Next.js) --/api/v1, /i/:slug/keys.json--> api --> postgres
                                                                              ^         ^
                                                  worker (own egress) --------+---------+--> s3 (bundled or external)
```

Only Caddy publishes ports (80, 443, and 443/udp for HTTP/3). Postgres, S3, api, worker and web have no `ports:`. They sit on
an internal Docker network (`backend`) with no route to the internet. The worker has its own outgoing network for the SMTP
relay and OpenTimestamps calendars; the api has one for an external S3.

## What you need

- A server with Docker Engine and Compose v2, about 2 vCPU / 4 GB RAM (Chromium renders the cards), and the ports 80 and
  443 open to the internet. Nothing else listens, so nothing else needs opening.
- A domain whose A/AAAA record points at the server **before** the first start (Caddy asks Let's Encrypt for the certificate).
- An SMTP relay with a verified sender domain (Amazon SES, Resend, Postmark, ...). Mailpit is development only.
- Optional: an external S3 bucket. Otherwise the bundled gateway stores objects in a Docker volume on this server.

## First start

```
git clone <repo> igaro && cd igaro
cp deploy/.env.production.example deploy/.env.production
chmod 600 deploy/.env.production
$EDITOR deploy/.env.production          # replace every CHANGE_ME (see "Secrets" below)
bash deploy/first-start.sh
```

`first-start.sh` refuses to run if any value is still `CHANGE_ME`, a password is weak or the file is readable by others. Then it
builds the images, starts Postgres, applies the migrations as the owner, sets the logins of the restricted roles from your
secrets, provisions the pg-boss queue schema and its grants, creates the first platform administrator, starts everything
and waits for `https://DOMAIN/api/v1/health`. It never prints a secret.

Afterwards: sign in at `https://DOMAIN/login` with `SEED_ADMIN_EMAIL`, change the password, and blank `SEED_ADMIN_PASSWORD`
in the env file. Create the first institution and invite its admin from the dashboard; the institution's admin creates its
signing key under Keys ("Rotate key") before anything can be issued.

## Updating

```
git pull          # or check out the release you want
bash deploy/update.sh
```

It rebuilds, applies new migrations (as the owner, in a one-shot container), re-applies the role logins and the queue
grants (needed after a pg-boss upgrade), and recreates only changed services. Migrations only move forward: take a backup
first (T-064). To roll back the code, check out the previous release and run `update.sh` again; a migration that already ran
is not undone, so only roll back across releases that did not add one.

Set `IGARO_VERSION` in the env file to a release or commit id to keep old images around for a quick roll-back.

## Secrets

Generate every one yourself. `openssl rand -base64 32` for 32-byte keys, `openssl rand -hex 24` for passwords.

| Variable | What it is |
|---|---|
| `POSTGRES_PASSWORD` | Owner login. Only the one-shot `tools` container (migrations, queue setup, seed) gets it. |
| `APP_DB_PASSWORD`, `WORKER_DB_PASSWORD` | Logins of `igaro_app` (api) and `igaro_worker` (worker). Different from each other. 24+ chars of `A-Za-z0-9_-`. |
| `MASTER_KEY` | Encrypts every institution's private signing key (AES-256-GCM). Api only. |
| `DELIVERY_PAYLOAD_KEY` | Seals tokens inside queued mail jobs. Api and worker. Not `MASTER_KEY`. |
| `INTERNAL_API_TOKEN` | Worker to API secret for the import endpoints. 32-512 chars. |
| `IP_HASH_KEY` | Keys the hashed-IP logs and rate limits. |
| `AUDIT_HEAD_*` | The daily signed audit head key. Generate with the command below. |
| `S3_ACCESS_KEY`, `S3_SECRET_KEY` | Bundled gateway: choose them. External S3: the provider's keys (use a key limited to the one bucket). |
| `SMTP_*` | Your relay. Leave `SMTP_USER`/`SMTP_PASS` empty only if the relay needs none. |

The audit head key pair is produced by a helper that prints the four lines to paste (the private key appears only in
wrapped form):

```
docker compose -f deploy/compose.prod.yml --env-file deploy/.env.production build api
docker compose -f deploy/compose.prod.yml --env-file deploy/.env.production run --rm --no-deps tools node deploy/gen-audit-head-key.mjs
```

(`--no-deps` matters: it keeps Postgres from starting, so a database is never initialised with a half-filled env file.
Compose only needs every variable to be present, so leave the other placeholders in while you generate this.)

### Keys: what to keep, and what is lost without it

Keep a copy of `deploy/.env.production` (at least `MASTER_KEY`, `AUDIT_HEAD_*`, `IP_HASH_KEY`, `DELIVERY_PAYLOAD_KEY`) **outside the
server, outside the database and outside the database backups**, for example in a password manager. The backups (T-064)
deliberately do not contain them: an attacker who steals a backup must not also get the keys that decrypt it.

- Lose `MASTER_KEY`: no institution can sign again (issue, reissue, rotate). Credentials already issued keep verifying, because
  verification uses only the public keys. Recovery means new keys for every institution and reissuing.
- Lose `AUDIT_HEAD_*`: new daily heads cannot be signed with the old key; generate a new one and add its public key to
  `AUDIT_HEAD_PUBLIC_KEYS` next to the old (keep old entries so old heads still verify).
- Lose `DELIVERY_PAYLOAD_KEY`: queued mail jobs cannot be opened (a few emails are lost); nothing else.
- `IP_HASH_KEY` rotates freely; it only resets the rate-limit counters and decouples old hashed IPs.

## Security properties of this setup

- **Restricted database roles.** api runs as `igaro_app`, worker as `igaro_worker`; neither is a superuser, owner or
  `BYPASSRLS`, and both processes check this at start (ADR 0037). The owner URL exists only in the `tools` service.
- **Fixed worker address.** The internal import endpoints answer only the worker's fixed address on the internal network
  (`INTERNAL_ALLOWED_CIDRS=172.29.57.20/32`), only with the bearer token, never through the web proxy (ADR 0035).
- **Proxy chain.** Caddy -> web -> api is two trusted hops: `TRUST_PROXY=2` on the api, `WEB_TRUST_PROXY_HOPS=1` on web (ADR 0003,
  0026). Caddy overwrites `X-Forwarded-For` with the real client address.
- **No access logs of paths.** Caddy writes no access log (no `log` directive): request paths carry verification and holder
  tokens, and tokens are never logged. Do not add one. Application logs are limited to 5 x 10 MB per container.
- **Hardened containers.** `no-new-privileges`, all capabilities dropped, read-only root filesystem, non-root user (Caddy
  keeps only `NET_BIND_SERVICE`).
- **Chromium sandbox stays on** (`CHROME_NO_SANDBOX` is refused in production). Docker's default seccomp profile blocks the
  user-namespace calls Chromium's sandbox needs, so the **worker container only** runs with `seccomp=unconfined`, still with no
  capabilities, a read-only root and no published port. If you can supply a seccomp profile that allows `clone`/`unshare`/`setns`
  for user namespaces, use it instead (`security_opt` in `compose.prod.yml`). If card rendering fails with a sandbox error on a
  hardened host (for example Ubuntu with `kernel.apparmor_restrict_unprivileged_userns=1`), allow unprivileged user namespaces
  for Docker rather than turning the sandbox off.
- **Secrets in the container environment.** Compose passes secrets as environment variables, so anyone in the host's `docker`
  group can read them with `docker inspect`. Treat that group as root. `deploy/.env.production` must stay mode 600.

## Configuration refuses placeholders

With `NODE_ENV=production` the api and the worker stop at start, naming the variable, if **any** environment variable still
holds a `CHANGE_ME` / `REPLACE_ME` marker (`assertNoPlaceholders` in each `config.ts`). They also refuse a missing `MASTER_KEY`,
`IP_HASH_KEY`, `TRUST_PROXY`, `AUDIT_HEAD_*`, a superuser or owner database login, a cookie that is not `Secure`, and `http`
endpoints, with one exception below. The scripts run the same check on the env file before touching Docker. Tested in
`apps/api/src/deploy-prod.test.ts`.

**Plain http inside the Docker network.** Production normally demands https for `S3_ENDPOINT` and `INTERNAL_API_URL`. On one server
the api, worker and bundled S3 talk over an internal-only network, so the compose file sets `PRIVATE_NETWORK_HTTP=true`. With that
opt-in, and only then, `http://` is accepted for a loopback address or a single-label service name such as `s3` or `api`; a
dotted or public host still needs https. For an external S3 use its `https://` endpoint (and drop the `bundled-s3` profile).

## Operations

```
docker compose -f deploy/compose.prod.yml --env-file deploy/.env.production ps
docker compose -f deploy/compose.prod.yml --env-file deploy/.env.production logs -f api worker
```

(Alias it: `alias igaro='docker compose -f deploy/compose.prod.yml --env-file deploy/.env.production'`.)

- Health: `https://DOMAIN/api/v1/health` (liveness). Point an external uptime monitor at it. A readiness endpoint arrives with T-065.
- Certificates renew automatically; keep ports 80 and 443 open. State is in the `caddy_data` volume.
- Data lives in the volumes `pgdata` and `s3data` (and `caddy_data`). `docker compose down` keeps them; `down -v` **deletes them**.
- Add a second institution admin or reset the platform admin password through the dashboard, not the seed (the seed never
  changes an existing user).
- Disk: Postgres and the bundled S3 grow with holders and cards. Alert on free space of the Docker data directory.

## Not covered here

Backups and the restore drill (T-064); alert emails and `/api/v1/ready` (T-065); several servers, a managed database or a CDN. The
file keeps to what one server needs.

## Checking the files without a server

`pnpm --filter @igaro/api test` runs `apps/api/src/deploy-prod.test.ts`: structure of the compose file (only Caddy publishes
ports, restricted roles, owner URL only in `tools`), the values it passes are accepted by the production configs, every
placeholder is refused, the env example holds placeholders only, and the scripts' preflight rejects an unfilled file. With Docker
installed it also runs `docker compose config`. The images themselves are not built by the tests.
