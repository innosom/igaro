# ADR 0079: Continuity snapshot job decisions (T-122)

Status: accepted (recommended option taken under the owner's standing permission; the owner can overrule any item).

Builds ADR 0075 D7 and D8 in `apps/worker`: job `continuity.snapshot`, the ops command, and OpenTimestamps proof upgrade in the
daily head run. Uses the core builder of ADR 0077 and the database objects of ADR 0078. Decisions the earlier ADRs left open:

1. **Which login writes what.** The job takes its own pool. `CONTINUITY_DATABASE_URL` (the `igaro_continuity` login) is used
   when set, otherwise the worker login. A FINAL snapshot is refused by the job (`NOT_FINAL_ROLE`) unless `current_user` is
   `igaro_continuity`, before anything is read or written; the database policy (ADR 0078 M1) is the second guard. Without the
   continuity login the job still makes DRILL snapshots. The config refuses a continuity URL equal to the worker URL or the owner
   URL, and refuses one without `AUDIT_HEAD_SIGNING_KEY`.
2. **Registration.** The job is registered only when the platform head key and `S3_*` are configured (it signs with the head key
   and stores files privately). The queue `continuity.snapshot` is added to `PGBOSS_QUEUES` so `pnpm db:pgboss` creates it in
   `external` mode. The ops command's pg-boss producer is `supervise: false, schedule: false`.
3. **A FINAL needs a proof.** With timestamping disabled (no calendars) a FINAL snapshot is refused (`TIMESTAMPING_DISABLED`),
   because ADR 0075 D7 publishes a final list only after its proof is complete. A DRILL is allowed without `.ots`.
4. **Refusals do not retry.** `ContinuitySnapshotRefusedError` (second final, wrong login, timestamping off, unknown institution)
   drops the job, logs the code only, and raises the ops alert at once. Other errors retry with backoff (5 times) and alert on the
   last attempt. The ops command also refuses to enqueue a non-DRILL job for an institution that already has its final row, and
   `--all` skips such institutions (ADR 0075 D8: no second final after an exit).
5. **Order and idempotence.** pre-check, read, build, sign, submit digest, write the three files, insert the register row LAST
   (the row commits that the files are complete). The `snapshotId` is fixed by the producer, so a retry after the row exists returns
   `already`. If the insert is refused (one-final index) the files just written are deleted. Singleton key: one FINAL job per
   institution at a time (`continuity.snapshot:<institutionId>:final`); every DRILL is keyed by its own id.
6. **Reads.** One `REPEATABLE READ, READ ONLY` transaction with `app.institution_id` set; `asOf = date_trunc('second', now())`
   of that transaction. Named columns only from `institutions`, `continuity_public_keys`, `continuity_credential_rows`, and
   `seq, entry_hash` of the highest `audit_logs` row. A test proves the `igaro_continuity` login is refused on `audit_logs.metadata`,
   holders, credentials and key envelopes.
7. **Proof upgrade.** The register is append-only, so the proof lives only in the `.json.ots` object. The daily head run (per
   institution chain, only when a timestamper and storage are configured) lists the institution's snapshot rows, replaces a pending
   `.json.ots` with the complete proof, and refuses an upgraded proof whose digest is not the row's `snapshot_sha256`. The snapshot
   and signature objects are never rewritten. `AuditHeadSummary` gains `snapshotProofsUpgraded` and `snapshotProofsPending`.
8. **Ops command.** `pnpm --filter @igaro/worker continuity-snapshot --institution <slug> | --all --reason <R>` builds and runs
   `dist/continuity-snapshot-cli.js` (the file `deploy/continuity-snapshot.sh` calls). Argument rules equal the shell script's.
   It prints slug, outcome, snapshot id and job id only. The worker's own login is used (`WORKER_DATABASE_URL`).
9. **Test dependency.** `@igaro/verify-cli` is a worker devDependency so the test checks the produced files with the real CLI
   (exit 0, 6, 7) as well as with the core verifier.

Changes after security review (T-122 blocked on H1; now fixed):
- **H1 fixed: the API role could enqueue a FINAL job.** `igaro_app` has INSERT on `pgboss.job` for every queue (ADR 0038), and the
  job data is only ids, so an API compromise could have queued `continuity.snapshot`. `setupPgbossSchema` (`pnpm db:pgboss`, run
  by the owner after the grants) now installs a `BEFORE INSERT ... FOR EACH ROW` trigger `igaro_guard_continuity_enqueue_trg` on
  `<schema>.job` (cloned to every present and future partition) that raises `insufficient_privilege` for `name =
  'continuity.snapshot'` unless the connected role is a member of `igaro_worker`, a superuser, or the table owner. The API role
  owns nothing, so it cannot drop or disable the trigger (tested), and a direct insert into a partition is refused too (tested,
  with the guard's message so a missing grant cannot pass for it). In `external` mode (production) the worker also refuses to
  register the job unless the trigger exists (`assertContinuityEnqueueGuard`). In `auto` mode (development, tests) there is no
  owner-side setup, so no guard is installed. This is a migration-free change on purpose: the job table does not exist when the
  `packages/db` migrations run, pg-boss creates it later.
- **M1 fixed: files and row could disagree.** The storage prefix is now `continuity/<institutionId>/<snapshotId>/<snapshotSha256>/`,
  so attempts that built different bytes can never overwrite each other. A losing attempt deletes only its own keys and, in the
  same-id race, returns the ROW's SHA-256 and count. The proof upgrade picks the object by the name the row implies
  (`igaro-status-<slug>-<as_of>.json.ots` under the row's prefix; the slug is not compared because an institution can be renamed),
  requires exactly one match, and checks that the stored proof commits to the row's `snapshot_sha256` before and after upgrading.
- **L1:** the upgrade lists only FINAL rows (`WHERE final`); DRILL proofs are not upgraded because DRILL lists are never published.
- **L2:** the snapshot proof upgrade has its own try block per chain, after the head signing and head timestamping, so a failed head
  does not skip a final snapshot's proof.
- **L4:** `apps/worker/package.json` spacing fixed.

Changes after the second security review (blocked again; now fixed):
- **H-1 fixed: dead-letter route.** `igaro_app` could insert an already-expiring job in an allowed queue with
  `dead_letter = 'continuity.snapshot'` and its own data; pg-boss's supervisor then writes the dead-letter copy as `igaro_worker`,
  which passed the guard. The trigger now also refuses, for any caller that is not worker-role, owner or superuser: a row with
  `dead_letter = 'continuity.snapshot'` and any row with `source_name IS NOT NULL` (only the supervisor and redrive write those).
  For EVERY caller, including the worker, it refuses a `name = 'continuity.snapshot'` row with `source_name IS NOT NULL`, so no
  dead-letter copy of any kind can become a snapshot job. Tested with the exact attack, with the worker-login copy, and with the
  legitimate cases unchanged (a plain send, a supervisor copy for another queue). Not done: narrowing `igaro_app`'s INSERT to the
  columns `send()` writes. It would break the existing producers' optional columns (retention, singleton, priority) and the
  trigger already closes the two columns that matter; it stays an option for a later hardening pass.
- **H-2 fixed: startup crash in external mode.** The guard check ran on the `igaro_continuity` pool, which has no USAGE on the
  `pgboss` schema, so resolving `"pgboss".job` failed. The check now reads only catalogs (`pg_trigger`, `pg_class`, `pg_namespace`,
  `pg_proc` by name, no schema lookup), so it works on the continuity pool (kept there on purpose: it proves that login can start).
  It requires an enabled trigger whose function is the current version (it names `dead_letter`), so a guard installed by an older
  `db:pgboss` is refused until the owner re-runs it. It now runs before pg-boss starts, so a refusal leaves nothing running. An
  integration test starts an external-mode worker with a real `igaro_continuity` login (and shows that login is refused on the
  schema), then covers a disabled trigger and an old function body.
- **M-1 fixed.** The guard is required in `external` mode and, in any mode, whenever `CONTINUITY_DATABASE_URL` is set (that login
  can write a FINAL snapshot). Only a worker without the continuity login (DRILL only, development) merely logs a missing guard.
- **L-a fixed.** On a same-id race the files are kept when the winning row's SHA-256 equals ours (same prefix = the winner's files).
- **L-b fixed.** The ops command requires `WORKER_DATABASE_URL`; there is no fallback to `APP_DATABASE_URL`, because the API login is
  refused by the guard.

Known limits (Low, for follow-up):
- The row-insert refusal path under a true race (two different final snapshot ids) is covered by the database index and a direct
  insert test, not by a concurrent job test.
- The real pg-boss queue path (CLI to worker) was not exercised in CI here; it follows the erasure.cleanup pattern.
