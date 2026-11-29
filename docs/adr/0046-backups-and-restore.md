# ADR 0046: Backups and restore

Status: accepted (T-064). Recommended option taken under the owner's standing permission; the owner may overrule.

## Context
The single-server kit (ADR 0045) keeps all state in two Docker volumes (Postgres, bundled S3). Losing the server must not lose
the credential register or the audit chain, and the backups must not become a way to steal signing keys. The only restore that
counts is one that has been exercised.

## Decisions
1. **Dump inside the postgres container as the owner, custom format.** `docker compose exec -T postgres pg_dump --format=custom`
   over the container's local socket: no password on a command line or in an environment, and client and server versions always
   match. The dump is checked with `pg_restore --list` before it is accepted.
2. **Object store copied separately.** Bundled S3: a tar of the volume through a one-shot container (`s3-init`, read side only).
   External S3: `aws s3 sync` with the keys passed in that process's environment. The two are consistent only to within a backup
   run (no global snapshot): the dump is taken first, then the objects, so every object the dump refers to exists in the copy
   (objects are only added; a card or photo is regenerated or re-uploaded by hash-named key, not edited).
3. **Secrets are never in a backup.** `deploy/.env.production` and `MASTER_KEY` are not copied. The dump contains the private
   signing keys only AES-256-GCM-encrypted under `MASTER_KEY` (invariant 8). The operator stores the keys off the server, in a
   different place from the backups; the documentation lists what each key loss costs (`MASTER_KEY`: no new signing, existing
   credentials still verify; `AUDIT_HEAD_*`: new heads need a new key; `DELIVERY_PAYLOAD_KEY`: queued mails lost).
4. **Files and layout.** `BACKUP_DIR` (default `/var/backups/igaro`, mode 700, files 600 via `umask 077`), one folder
   `igaro-YYYYmmddTHHMMSSZ` per run, written under a temporary name and renamed when complete, with `MANIFEST.sha256`
   (relative paths). The env file is read as text with `get_var`, never sourced.
5. **Retention.** Keep the newest backup of each of the last 14 UTC days and of the last 8 Sundays; the rest is deleted after a
   successful run, and only names matching `igaro-<timestamp>` are ever deleted. Counts are overridable by environment
   variables. The logic is a pure function (`retention_prune_list`) with a `--dry-run`, so it is tested without Docker.
6. **Restore is scratch-first.** The default is a new database `igaro_restore_<time>` (and the object copy extracted to a
   folder); an existing database is never overwritten, and the live database only with the exact flag
   `--i-know-this-overwrites-live`, which also stops web, api and worker, restores in one transaction (`--clean --if-exists
   --single-transaction`, so a failure leaves the live data intact) and leaves the services stopped for the operator to start.
   The manifest is verified before anything else; a mismatch (changed, missing or extra file) refuses the restore.
7. **The drill is a test.** `apps/api/src/backup-restore.test.ts` creates a signed credential and chained audit entries through
   the real code paths, dumps, restores into a scratch database, re-verifies with `@igaro/core` (`verifyCredentialIntegrity`,
   `verifyChain`, same head as before), checks the restored database still enforces its triggers and forced RLS, and that
   tampering with the restored copy is detected. It runs the real `pg_dump`/`pg_restore`; when the runner's client is newer
   than the server it restores through a SQL script without the one `SET transaction_timeout` line a newer client adds.
8. **No encryption of backups by the scripts, no off-site copy.** The contents are already protected as described (keys
   encrypted, no env file), but holder names and photos are personal data: the documentation tells the operator to copy the
   folder off the server and keep it private. Encrypting with `age` or `gpg` is a possible follow-up.

## Consequences
- Not exercised against a live Docker daemon in CI (as ADR 0045): the container commands (`exec`, `run ... s3-init`) are
  reviewed, and the first run on a real server is their first test. The database half and the restore verification are tested.
- A restore returns data to the time of the backup; the documentation says what that means for credentials issued since.
- Point-in-time recovery (WAL archiving) is not provided; daily granularity is the stated need.
