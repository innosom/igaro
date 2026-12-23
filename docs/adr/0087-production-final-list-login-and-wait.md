# ADR 0087: Production final-list login, refusal before queueing, `--wait`

Status: accepted (recommended option taken under the owner's standing permission). Extends ADR 0079 and ADR 0078 M1. Task T-135.

Found in the exit rehearsal: production never gave the worker `CONTINUITY_DATABASE_URL`, nothing gave `igaro_continuity` a login, and the
snapshot command printed "enqueued" (exit 0) while the worker later refused the job (`NOT_FINAL_ROLE`) where only the worker log said so.

1. **A third restricted login, worker only.** `CONTINUITY_DB_PASSWORD` is required in `deploy/.env.production`. `preflight_env` checks the same
   alphabet and length as the other two passwords and refuses a value equal to the app or worker password. `set_role_logins` sets the
   `igaro_continuity` login with the password on stdin only. `compose.prod.yml` hands `CONTINUITY_DATABASE_URL` to the worker only.
   Safest option: least privilege (the role reads two views and writes the append-only register) rather than giving the worker login more rights.
2. **Existing servers.** The missing variable is reported by name first in `preflight_env`, which `update.sh` runs before it builds, migrates or
   changes anything. No value is ever printed.
3. **No silent refusal.** For a FINAL reason the ops command refuses before enqueueing (exit 1, plain message, nothing queued) when
   `CONTINUITY_DATABASE_URL` is missing or equals the worker login, or timestamping is disabled (the two refusals the job would make later).
4. **`--wait`** (default on in `deploy/continuity-snapshot.sh`, 300 s limit, `--no-wait`, `--wait-seconds N`, at most 3600). Per institution:
   `created sha256=...` (the register row exists), `refused <CODE>` (a fixed code from the job output), `failed`, or `still running` at the time
   limit. An institution that already has a final list is `skipped` under `--all` and `refused FINAL_EXISTS` when named; an already queued
   job this run cannot follow is reported `running`. Exit 0 only when every list was created or skipped. To make the code visible the job handler now
   returns `{ outcome, snapshotId }` or `{ refusal: <fixed code> }` as the pg-boss job output (ids and a fixed word only). Any other text in an output is
   never shown.
5. **Storage path.** Files are under `continuity/<institution id>/<snapshot id>/<sha256>/` (ADR 0079 M1); the runbook now says so.

Remaining, Low: `--wait` reads the job output with the worker login, which already owns enqueue rights; a pg-boss version that stops storing a
handler's return value would show a refusal as `failed` (still non-zero, nothing shown wrongly).
