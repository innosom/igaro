# ADR 0088: A change committed while a FINAL list is being made cannot be lost (exit lock)

Status: accepted (recommended option taken under the owner's standing permission). Extends ADR 0075 D8 and ADR 0080 (amendment T-136). Task T-137.

Problem: `runContinuitySnapshot` read the sources, then signed, timestamped and uploaded, and only then inserted the FINAL row (which freezes the
institution). A revoke, suspend, reissue, issue or key change committed in between showed on `/v/:token` but not in the list, and there is one FINAL
list per institution, ever: a revoked credential could check as VALID offline for good. The ADR 0080 amendment rated this Low; **that rating is
wrong: it is High** (it breaks the promise that the final list matches the live status).

Decisions:

1. **One per-institution advisory exit lock**, key `hashtextextended('igaro.exit:' || institution_id, 0)`. No new grants (advisory locks need none).
2. **Writers take it SHARED** inside their own write transaction and hold it to commit: `assertInstitutionNotLeft` (issuance, lifecycle, key
   changes, and the central route check), `applyStatusChange` (also reached by holder erasure) and the erasure tombstone step. **Lock order
   (corrected in T-140): the exit lock is taken FIRST in the transaction, then the row locks (`institutions ... FOR UPDATE`), the
   credential-number lock and the audit-chain lock.** The first wording ("after the row locks, so there is no cycle") was wrong. The FINAL
   insert holds the exit lock EXCLUSIVE and its foreign-key check (`continuity_snapshots` -> `institutions`) then needs `FOR KEY SHARE` on the
   institution row, which conflicts with `FOR UPDATE`. A writer that held `FOR UPDATE` and then asked for the exit lock waited for the insert,
   while the insert waited for the row: a deadlock (40P01). Fixed in `setStatus`, `rename` (Platform Admin) and key rotate / mark compromised
   (`SigningKeyService.lockInstitution` now takes the exit lock before the row lock); `institution-profile` and the branding theme already
   did so (`assertInstitutionActive` first). Test: `final-list-race-platform.test.ts` (fails with the old order).
3. **The FINAL insert takes it EXCLUSIVE**, re-reads exactly what the list was built from (institution, keys, credentials view, audit head) and
   inserts only when a fingerprint of that data equals the fingerprint of the read the list was built from. Nothing slow runs while it is held:
   signing, calendar calls and uploads happen before.
4. **If the data changed**, the round's own files are dropped and a new round starts from a new read, up to 4 rounds, then the job is refused with
   the fixed code `FINAL_CHANGED` (reported by `--wait` with a non-zero exit). A failed attempt writes no row, so the institution stays unfrozen.
5. DRILL snapshots take no lock. List format, canonical bytes, golden tests, one-FINAL rule and erasure-after-exit are unchanged.

Platform Admin and bulk/import: these now take the shared lock too (`setStatus` and `rename` for the institution being changed, the holder-bulk
paths through `lockExitShared`), in the order above. No residual remains for them in the lock itself.

Platform Admin changes after exit are accepted by design (Low): `setStatus` and `rename` are not refused for an institution that has left
(behaviour unchanged). The FINAL list holds the institution status and name as of its time, so after exit the live status or name can differ
from the list. Credential statuses and keys cannot drift (those writes are refused).

## Holder erasure after exit

Erasure stays allowed after exit (ADR 0080 D6). It revokes the holder's ACTIVE credentials and writes the erasure tombstone, so the frozen list
can then say ACTIVE where live `/verify` says REVOKED and erased (the list's `erased` flag was taken before). The race tests show this
(`erasedAfterExit`). **Decided in ADR 0089 (T-140): accepted residual, Low.** Erasure stays allowed after exit with no restriction on
holders with ACTIVE credentials (the right to erasure survives exit). Live `/verify` shows the live REVOKED (or SUPERSEDED) result and,
through `institutionLeft.erasedAfterFreeze`, says that the final list is older and may still show the credential as active; the
`holder.erased` and `credential.erased` audit entries record `afterExit`, read under the shared exit lock; the erase dialog warns the
admin; the verify CLI is unchanged (original file + list: exit 0 "as of"; tombstone + list: exit 1 `TOMBSTONE_INCONSISTENT`). Code in
T-141, which also moves the erasure's `lockExitShared` to the start of its transaction (decision 2 order; today it comes after the
credential and holder row locks, which does not deadlock but differs from the documented order).

Tests: `continuity-snapshot.integration.test.ts` (data changing during every round gives `FINAL_CHANGED`, no row, no stray files). Written but
not run in the run that made this change (dependencies could not be installed unattended); CI must confirm.
