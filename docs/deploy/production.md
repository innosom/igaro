# Production deployment on one server (T-063)

A single Linux server running Docker Compose: Postgres, the S3 gateway (or your own S3), api, worker, web and Caddy for
automatic HTTPS on one domain. Everything is in `deploy/`. Backups and restore are below (T-064); alert emails are T-065.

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
| `CONTINUITY_DB_PASSWORD` | Login of `igaro_continuity` (worker only): the only login that may write a FINAL status list, so it is what lets an institution leave (ADR 0075, 0078, 0079). Different from the two above, same alphabet and length. Required: `deploy/update.sh` and `first-start.sh` stop without it. |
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

## Backups and restore (T-064)

What is backed up: the PostgreSQL database (every institution, key, credential, event, audit entry, the queue schema) and the
object store (photos, logos, cards). What is **not**: `deploy/.env.production` and every secret in it (`MASTER_KEY`,
`AUDIT_HEAD_*`, `DELIVERY_PAYLOAD_KEY`, passwords). The database dump holds the institutions' private signing keys only in
their encrypted form, so a stolen backup is useless without `MASTER_KEY`, which lives elsewhere (next section).

```
bash deploy/backup.sh              # take a backup, then prune
bash deploy/backup.sh --dry-run    # show what would happen, change nothing
bash deploy/backup.sh --prune-only [--dry-run]
```

Each run writes `BACKUP_DIR/igaro-YYYYmmddTHHMMSSZ/` (`BACKUP_DIR` from the environment or the env file, default
`/var/backups/igaro`; directories mode 700, files 600):

| File | Content |
|---|---|
| `db.dump` | `pg_dump --format=custom`, run inside the postgres container as the owner over its local socket: no password anywhere, nothing secret on a command line |
| `objects.tar` | the bundled S3 volume (`COMPOSE_PROFILES=bundled-s3`); or `objects/`, a sync of the external bucket |
| `MANIFEST.sha256` | SHA-256 of every file above |

**Retention.** The newest backup of each of the last **14 days** plus the newest of each of the last **8 Sundays** (UTC) are kept;
the rest are deleted after a successful backup. Change with `BACKUP_KEEP_DAILY` / `BACKUP_KEEP_WEEKLY` in the environment of the
job. Only folders named `igaro-<timestamp>` are ever deleted. Prune never runs after a failed backup.

**External S3.** Install the `aws` CLI on the host; `backup.sh` runs `aws s3 sync --endpoint-url "$S3_ENDPOINT" s3://BUCKET
BACKUP_DIR/NAME/objects` with the keys from the env file passed in that one process's environment. The bucket's own versioning
or replication is a good second layer; the sync gives you a copy that is under the same retention and checksums.

**Copy backups off the server.** A backup on the same disk does not survive losing the server. Copy `BACKUP_DIR` to another
machine or bucket after each run (`rsync`, `rclone`, `aws s3 sync`). The backups are safe to store there (see above), but still
keep that location private.

### Run it daily

systemd (preferred; `Persistent=true` catches up after downtime). `/etc/systemd/system/igaro-backup.service`:

```
[Unit]
Description=iGARO backup
[Service]
Type=oneshot
WorkingDirectory=/opt/igaro
ExecStart=/bin/bash /opt/igaro/deploy/backup.sh
```

`/etc/systemd/system/igaro-backup.timer`, then `systemctl enable --now igaro-backup.timer`:

```
[Unit]
Description=Daily iGARO backup
[Timer]
OnCalendar=*-*-* 02:30:00
Persistent=true
RandomizedDelaySec=10min
[Install]
WantedBy=timers.target
```

Or cron (`/etc/cron.d/igaro-backup`; the user must be able to run `docker` and read `deploy/.env.production`):

```
30 2 * * * root /bin/bash /opt/igaro/deploy/backup.sh >> /var/log/igaro-backup.log 2>&1
```

The script prints names only, so the log holds no secret. Check it: the newest folder in `BACKUP_DIR` should be less than a day old.

### Restore

Always **drill into a scratch database first**; nothing live is touched:

```
bash deploy/restore.sh latest                 # or a name such as igaro-20261129T023000Z
```

It verifies `MANIFEST.sha256` first (a backup that does not verify is refused), creates `igaro_restore_<time>`, restores the
dump into it and extracts the object copy to `BACKUP_DIR/restored-objects-NAME`. Inspect the scratch database with `psql`, then
drop it (the command is printed). The automated version of this drill is `apps/api/src/backup-restore.test.ts`: it restores a
dump and re-verifies a signed credential with `@igaro/core` and the audit chain with `verifyChain`, and shows that tampering with
the restored copy is detected. Run the manual drill after setting backups up and after major upgrades.

Replacing the live data (disaster recovery, a new server):

1. On a new server: follow "First start" with your saved env file (this creates the roles and the empty schema), then continue.
2. `bash deploy/restore.sh NAME --i-know-this-overwrites-live`. Without that exact flag the script refuses to touch the live
   database. It stops web, api and worker, restores in one transaction (a failure leaves the live database as it was), puts the
   object copy back into the s3 volume (or syncs it to the external bucket) and leaves the services stopped.
3. `docker compose -f deploy/compose.prod.yml --env-file deploy/.env.production up -d --wait`, then open
   `https://DOMAIN/api/v1/health`, sign in and verify a credential. The audit chain can be re-checked from the dashboard.

A restore returns the data to the moment of the backup: anything issued, revoked or suspended since then is gone and must be
redone; credentials issued after the backup but already handed out will report "not found" until reissued.

#### Holder erasures and restores (ADR 0069 D9)

A backup still contains personal data that an institution erased after the backup was taken, and a restore would bring it back.
Erasure is irreversible in the live system, so a restore must never silently undo one:

1. **Before overwriting live** (step 2 above; skip only if live is lost), record every erasure in the live database. Run as the
   owner (`tools` service), it lists holder ids and times only, no personal data:
   ```
   SELECT institution_id, target_id AS holder_id, created_at
     FROM audit_logs WHERE action = 'holder.erased' ORDER BY created_at;
   ```
   Save the output next to the backup name (for example `erasures-BEFORE-RESTORE-<time>.txt`). Only entries newer than the
   backup's creation time matter, but keep the whole list.
2. **After the restore, before the services start**, re-apply every erasure newer than the backup: for each saved holder id run
   the ops erasure script, which calls the same erasure code as `POST /holders/:id/erase` with reason code `HOLDER_REQUEST` or
   the recorded one (the script is part of the API task T-108; until it exists, do not reopen the system to institutions that
   erased holders since the backup, and use the API as an institution admin for each holder instead). Holders that were already
   erased at the time of the backup are skipped (`HOLDER_ERASED`). Credentials that were ACTIVE are revoked by the script as
   they were originally.
3. **If live is lost** (no step 1 possible), the sources are the institutions' own erasure records and any copy of the audit
   log or daily head hashes you hold; ask each institution admin for the list of holders erased since the backup date and
   re-apply them the same way.
4. Check: `SELECT count(*) FROM credential_holders WHERE erased_at IS NOT NULL` equals the number of `holder.erased` audit
   entries in the restored database plus the re-applied ones, and no restored holder from the saved list still has a name.

The privacy text must state that erased data can remain in backups for up to the retention period (about 8 weeks, ADR 0046).
The database refuses to un-erase a row (triggers from T-104), so the restore script must re-erase rather than edit.

### Back up the master key (outside the database and outside these backups)

Store these, from `deploy/.env.production`, in a password manager or an offline vault, and nowhere on this server's backup
location: `MASTER_KEY`, `AUDIT_HEAD_SIGNING_KEY`, `AUDIT_HEAD_WRAP_KEY`, `AUDIT_HEAD_KEY_ID`, `AUDIT_HEAD_PUBLIC_KEYS`,
`DELIVERY_PAYLOAD_KEY` (and `IP_HASH_KEY`, `INTERNAL_API_TOKEN`, the passwords for convenience). Keep them in two places, test that
you can read them, and update the copy whenever you rotate one. Never put them in the same place as `db.dump`.

What is lost without each (the database restore itself still works):

- **`MASTER_KEY`**: the private signing keys in `institution_keys` cannot be decrypted, so nothing can be **signed** under an
  existing key: no issuing, no reissuing (a correction is a reissue). The api will not start in production without a
  `MASTER_KEY`, so you must set a new one to run at all; with it every institution creates a fresh signing key (Keys, "Rotate key")
  and issues again under that key. **Existing credentials still verify publicly**: verification uses only the public keys
  (`/i/:slug/keys.json`) and the stored signatures, and the old keys stay listed. Treat the old keys as retired. Suspend and
  revoke are recorded as events and do not sign anything, but plan as if the whole signing side is unavailable until the new
  keys exist.
- **`AUDIT_HEAD_*`**: the daily audit head can no longer be signed with the old key. Generate a new pair and add its public key
  to `AUDIT_HEAD_PUBLIC_KEYS` next to the old one so old heads still verify. History is unaffected.
- **`DELIVERY_PAYLOAD_KEY`**: queued (not yet sent) mail jobs cannot be opened; a few emails are lost. Nothing else.

### Adding CONTINUITY_DB_PASSWORD to a running server (T-135)

A server set up before T-135 has no `CONTINUITY_DB_PASSWORD`, so every INSTITUTION_EXIT or PLATFORM_SHUTDOWN list is refused
(`NOT_FINAL_ROLE`). `deploy/update.sh` stops with a message naming the variable before it builds or changes anything. To add it:

Until the variable is added, `backup.sh` and `restore.sh` also stop at the same check (they share it): add it **before** the next scheduled backup.

1. Make a password: `openssl rand -hex 24` (24+ characters of `A-Za-z0-9_-`, different from `APP_DB_PASSWORD` and `WORKER_DB_PASSWORD`).
2. Add the line `CONTINUITY_DB_PASSWORD=<that value>` to `deploy/.env.production` (mode 600) and keep a copy where the other secrets are kept.
3. Run `deploy/update.sh`. It sets the `igaro_continuity` login (the password goes in on stdin, never on a command line) and recreates only the worker, which is the only service that receives `CONTINUITY_DATABASE_URL`.
4. Check: `deploy/continuity-snapshot.sh snapshot --institution <slug> --reason DRILL` prints `created sha256=...`.

`deploy/continuity-snapshot.sh snapshot` refuses at once (exit 1, nothing queued) for a FINAL reason when the login is not
configured or timestamping is disabled. By default it then waits (300 s; `--wait-seconds N`, or `--no-wait` to only queue) and prints
one line per institution: `created sha256=...`, `refused <CODE>`, `failed`, or `still running`. The exit code is 0 only when every
list was created or correctly skipped.

## Security properties of this setup

- **Third login, worker only.** The worker also holds `CONTINUITY_DATABASE_URL` (`igaro_continuity`, read-only views plus the append-only
  snapshot register). No other service receives it, and it must differ from the worker login (config refuses equal URLs).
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

- Health: `https://DOMAIN/api/v1/health` is liveness (the API process is up). `https://DOMAIN/api/v1/ready` is readiness: 200 only
  when the database and the job queue both answer, otherwise 503; the body is fixed words with no secrets. Point an external
  uptime monitor at `/ready` (alert on anything but 200). The worker has no endpoint: if it is down, jobs wait in the queue
  and `docker compose ... ps` shows it.
- Ops alert emails: set `OPS_ALERT_EMAIL` in `deploy/.env.production` (one address; empty = log only) and run
  `igaro up -d api worker`. You get one email when a credential fails its integrity check on verification or when its card is
  served (this means the stored row no longer matches its signature: treat it as an incident, compare with a backup and
  look at the audit log), or when a background job (cards, mail, imports, the daily audit head) fails its last retry. The
  mail has internal ids only and at most one per credential per hour. It uses the same SMTP settings as holder mail, so a
  broken SMTP relay cannot alert you: monitor `/ready` from outside as well. The same events are always logged
  (`alert: "ops"` lines in `logs api worker`).
- The queue schema must be provisioned by the current release before the api or worker start (`pnpm db:pgboss`, which
  `update.sh` runs): the new `ops.alert` queue is created there, and `/ready` reports `queue: fail` on an unprovisioned schema.
- Continuity (T-123, ADR 0075 and 0080): the platform's public audit-head keys are served at
  `https://DOMAIN/.well-known/igaro-platform-keys.json` (route it to the API like `/i/*/keys.json`). Their status and dates come
  from the optional `AUDIT_HEAD_KEYS_META` JSON in the API environment (a key without an entry is ACTIVE); mark a key RETIRED or
  COMPROMISED there and restart the api. Institution exports are Platform Admin requests (`POST /institutions/:id/export`); the
  ZIP is stored under `exports/` in the private bucket and the API stops serving it after 7 days. The bucket lifecycle rule that
  deletes `exports/` objects after 8 days is a go-live gate (see "Go-live gates"). After an exit, `destroy-keys` first retires the
  institution's ACTIVE key (`institution.keys_retired_at_exit`, T-126) and then records `institution.keys_destroyed` in the audit log,
  both through `apps/api/dist/keys-destroyed-cli.js`.
- Certificates renew automatically; keep ports 80 and 443 open. State is in the `caddy_data` volume.
- Data lives in the volumes `pgdata` and `s3data` (and `caddy_data`). `docker compose down` keeps them; `down -v` **deletes them**.
- Add a second institution admin or reset the platform admin password through the dashboard, not the seed (the seed never
  changes an existing user).
- Disk: Postgres and the bundled S3 grow with holders and cards. Alert on free space of the Docker data directory.

## Go-live gates

Do not take real institutions until each of these is done and ticked in your own records.

- [ ] **Bucket lifecycle rule on `exports/` (T-126, ADR 0081).** In the private bucket, add a lifecycle rule that deletes objects
  under the prefix `exports/` 8 days after creation (the API stops serving an export after 7 days; this is the second guard,
  because the ZIP holds personal data). Check it with your provider's console or `aws s3api get-bucket-lifecycle-configuration`
  (use `--endpoint-url` for the bundled gateway or another S3-compatible store; if the gateway has no lifecycle support, run a
  daily job that deletes `exports/` objects older than 8 days). Do not put the rule on the whole bucket: `continuity/`,
  `institutions/` and card files must never expire.
- [ ] **Audit-head key status.** `AUDIT_HEAD_KEYS_META` is how a COMPROMISED or RETIRED platform head key is declared. Since T-126
  the dashboard "verify chain" treats a head signed by a COMPROMISED key as not valid, like the verify CLI. Test it once on staging.

## Incidents

Who does what, and how fast, for a key compromise, a personal-data breach, a forgery wave and an outage:
[incident-response.md](incident-response.md). The data protection impact assessment draft is [../dpia.md](../dpia.md).

## Not covered here

Several servers, a managed database or a CDN. The
file keeps to what one server needs.

## Checking the files without a server

`pnpm --filter @igaro/api test` runs `apps/api/src/deploy-prod.test.ts`: structure of the compose file (only Caddy publishes
ports, restricted roles, owner URL only in `tools`), the values it passes are accepted by the production configs, every
placeholder is refused, the env example holds placeholders only, and the scripts' preflight rejects an unfilled file. With Docker
installed it also runs `docker compose config`. The images themselves are not built by the tests.
