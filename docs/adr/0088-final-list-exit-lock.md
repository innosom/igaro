# ADR 0088: A change committed while a FINAL list is being made cannot be lost (exit lock)

Status: accepted (recommended option taken under the owner's standing permission). Extends ADR 0075 D8 and ADR 0080 (amendment T-136). Task T-137.

Problem: `runContinuitySnapshot` read the sources, then signed, timestamped and uploaded, and only then inserted the FINAL row (which freezes the
institution). A revoke, suspend, reissue, issue or key change committed in between showed on `/v/:token` but not in the list, and there is one FINAL
list per institution, ever: a revoked credential could check as VALID offline for good. The ADR 0080 amendment rated this Low; **that rating is
wrong: it is High** (it breaks the promise that the final list matches the live status).

Decisions:

1. **One per-institution advisory exit lock**, key `hashtextextended('igaro.exit:' || institution_id, 0)`. No new grants (advisory locks need none).
2. **Writers take it SHARED** inside their own write transaction and hold it to commit: `assertInstitutionNotLeft` (issuance, lifecycle, key
   changes, and the central route check), `applyStatusChange` (also reached by holder erasure) and the erasure tombstone step. Lock order: after
   the credential-number advisory lock and row locks, so there is no cycle (the worker holds only this lock).
3. **The FINAL insert takes it EXCLUSIVE**, re-reads exactly what the list was built from (institution, keys, credentials view, audit head) and
   inserts only when a fingerprint of that data equals the fingerprint of the read the list was built from. Nothing slow runs while it is held:
   signing, calendar calls and uploads happen before.
4. **If the data changed**, the round's own files are dropped and a new round starts from a new read, up to 4 rounds, then the job is refused with
   the fixed code `FINAL_CHANGED` (reported by `--wait` with a non-zero exit). A failed attempt writes no row, so the institution stays unfrozen.
5. DRILL snapshots take no lock. List format, canonical bytes, golden tests, one-FINAL rule and erasure-after-exit are unchanged.

Residual (Low): Platform Admin changes to the institution status and the holder-bulk/import internal writers that do not pass through
`assertInstitutionNotLeft` do not take the shared lock; a change by them that commits before the exclusive re-read is still caught by the
fingerprint, only one still in flight at that instant is not. Follow-up: route them through the same helper.

Tests: `continuity-snapshot.integration.test.ts` (data changing during every round gives `FINAL_CHANGED`, no row, no stray files). Written but
not run in the run that made this change (dependencies could not be installed unattended); CI must confirm.
