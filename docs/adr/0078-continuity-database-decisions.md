# ADR 0078: Continuity database decisions (T-121)

Status: accepted (recommended option taken under the owner's standing permission).

Builds ADR 0075 D8, D9, D12 in `packages/db` (migration `20261211000000_continuity_snapshots`). Decisions the ADR left open:

1. **Views are owner-privilege with an explicit tenant filter**, not `security_invoker`. ADR 0075 D9 says the job needs no
   grant on `credentials`, `credential_holders` or `institution_keys`; a `security_invoker` view would force exactly those
   grants. Each view filters on `institution_id = app_institution_id()` itself (an unset scope returns no rows; platform-admin
   scope does not widen it), uses `security_barrier`, and lists a fixed column set. Tests check the columns and the scoping.
2. **`status_since`** is the latest `credential_events.created_at` among ISSUED, SUSPENDED, REINSTATED, REVOKED, REISSUED
   (ERASED does not change status), else `issued_at`.
3. **`continuity_snapshots`** gets CHECKs: `final = (reason <> 'DRILL')`, reason in the three values, a 64-hex hash. The
   one-final rule is the partial unique index. Append-only by trigger (also against the table owner) and by grants.
   `igaro_app` can read its tenant's rows; `igaro_worker` and `igaro_continuity` can insert for the session institution only.
4. **`igaro_continuity`** is created NOLOGIN in the migration with only the D8 column grants (`institutions(id, slug, name,
   status)`, `audit_logs(seq, entry_hash, institution_id)`), the two views and `continuity_snapshots`. Giving it a login is an
   operator step. `igaro_worker` can also run the job (views and table granted) so the optional hardening is not a blocker.
5. **Key destruction** makes `institution_keys.encrypted_private_key` nullable. The key guard trigger still refuses any change to
   key material except value -> NULL while the transaction-local setting `igaro.key_destruction` is `on`, and only
   `igaro_destroy_institution_keys(institution_id)` sets it. That function refuses unless a FINAL snapshot row exists and no
   key is ACTIVE; it is executable by the database owner only (revoked from PUBLIC; not granted to any igaro_* role), has a fixed
   `search_path`, returns the kids only, and is idempotent. The `institution.keys_destroyed` audit entry is written by the API
   later (T-123 follow-up); this function does not write to the audit log.
6. **`CONTINUITY_KEY_YEARS`**: `continuityKeyYears()` in `@igaro/db`: default 10, whole number, below 5 throws.
7. **`deploy/continuity-snapshot.sh`** has `snapshot` and `destroy-keys` subcommands and `--dry-run`. `snapshot` calls
   `node apps/worker/dist/continuity-snapshot-cli.js`, which T-122 must provide (file name is part of this contract).

Changes after security review (no Critical/High; Mediums and Lows fixed or assigned):
- **M1 fixed.** The INSERT policy lets only `igaro_continuity` write a FINAL row (`current_user = 'igaro_continuity'`); the broad
  `igaro_worker` may write DRILL rows only. So the optional hardening of ADR 0075 D9 is **required** for the final snapshot:
  T-122's job must connect as `igaro_continuity` (give it a login first) for INSTITUTION_EXIT and PLATFORM_SHUTDOWN.
  A complete `.ots` proof is still an operator check (docs/continuity.md), not a database one.
- **M2 assigned.** The `institution.keys_destroyed {kids}` audit entry is added to T-123 in docs/plan.md (an API-side
  command the operator script calls, under the per-institution audit lock); until then the key-destruction record is the evidence.
- L1: the destruction UPDATE only touches non-ACTIVE keys. L2: the guard trigger also requires a final snapshot and a non-ACTIVE
  key, not just the setting (tested: `igaro_app` with the setting on is refused). L3: a trigger refuses a NEW key with a NULL
  envelope. L4/L5: bash regex slug check; `destroy-keys` fails when no institution matches.

Not done here (by design): the worker job (T-122), the audit entry for key destruction (API), `docs/dpia.md` entry (go-live gate in ADR 0075).
