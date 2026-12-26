# ADR 0089: Holder erasure after an institution has left (T-140)

Status: accepted (recommended option taken under the owner's standing permission; the owner can overrule any item).

Builds on ADR 0069 (holder erasure, tombstones, verify-cli `ERASED`), ADR 0075 (continuity, final status list), ADR 0080 D5/D6
and its T-136 amendment (exit freeze, erasure on the allow-list) and ADR 0088 (exit lock). Amends the rationale of ADR 0080 D6
(behaviour unchanged) and closes the open item in ADR 0088 "Holder erasure after exit". Supersedes nothing. Follow-up code:
T-141 in `docs/plan.md`.

## Context
After an institution's FINAL status list exists, every institution-admin write answers 409 `INSTITUTION_LEFT`, except a short
allow-list that includes `POST /holders/:id/erase` (ADR 0080 amendment). Erasure revokes the holder's ACTIVE credentials and
replaces every credential payload with an unsigned `igaro.credential.erased.v1` tombstone (ADR 0069 D1). The FINAL list is
frozen forever (one per institution, signed and timestamped). So after an erasure that happens after exit:

| Where | What it says about a credential that was ACTIVE at exit and is erased after it |
|---|---|
| FINAL list entry | `status: "ACTIVE"`, `erased: false` (true as of `asOf`; never updated) |
| Live `GET /verify/:token` (while iGARO hosts) | `result: REVOKED`, `holder: null`, `erasedAt` set, `proof.payloadErased: true`, `institutionLeft` set |
| Holder's own saved original `credential.json` + FINAL list + `--expect-sha256` | exit 0 VALID "as of `asOf`" |
| Tombstone `credential.json` (downloaded after the erasure, or a line of an export made after it) + FINAL list | exit 1 `TOMBSTONE_INCONSISTENT` (an erased file whose list entry is ACTIVE; ADR 0075 D10 step 8, ADR 0077 item 2) |
| Tombstone without a list | exit 5 `ERASED` (unchanged, ADR 0069 D4) |

The race tests (`apps/api/src/final-list-race.test.ts`, `erasedAfterExit`) show the first two rows. Two texts are also wrong
today: the web notice for a left institution says the status shown "was frozen on <date> and cannot change", which is false
once an erasure revoked it, and ADR 0080 D6 justifies the exception only with "it can only make a status worse", without saying
that the frozen list then disagrees with the live answer.

Options considered:
1. **Keep erasure after exit as it is; document the residual; make the live answer and the record say plainly what happened.**
2. Restrict erasure after exit to holders without ACTIVE credentials (409 otherwise). Rejected: it blocks the holder's right to
   erasure (GDPR Art. 17) exactly when the institution, as controller, may most need it (end of the relationship, retention
   ended, DPA deletion at exit, contract clause Y.3/Y.5 in `docs/continuity.md`), and iGARO as processor must follow the
   controller's instruction. It buys no security: the only thing it protects is an offline VALID answer that is true as of the
   list date.
3. Erase after exit without revoking (tombstone on an ACTIVE credential). Rejected: breaks ADR 0069 D3 (tombstones only on
   REVOKED or SUPERSEDED, trigger-enforced) and would let live `/verify` show VERIFIED with no details, which is weaker.
4. Issue a second or amended final list. Rejected: one FINAL list per institution, ever (ADR 0075 D8, unique index); a second
   "final" list is exactly the abuse threat-model row 28 guards against.

## Decision (option 1)

### D1. Erasure stays allowed after exit, unchanged in behaviour
`POST /holders/:id/erase` keeps working after exit with the same rules, safeguards and responses (ADR 0069). No restriction on
holders with ACTIVE credentials. Rationale (replaces the one-line reason in ADR 0080 D6): the holder's right to erasure survives
the exit; erasure can only make the **live** answer more restrictive (ACTIVE to REVOKED, never the reverse) and never touches
signed data, keys or the list; the cost is that the frozen list and the live answer can disagree, which D2 accepts and D3 to D5
make visible.

### D2. Accepted residual, stated plainly
For a credential ACTIVE at exit and erased afterwards, the FINAL list keeps saying ACTIVE (`erased: false`) for good. An
offline check of the holder's original `credential.json` against that list gives exit 0 VALID "as of `asOf`". This is not a
forgery path: only the holder (or someone the holder gave the file to) has the original file, the signature is genuine and the
credential really was ACTIVE on `asOf`. It is the same limit every status list has (it says nothing after its date) and the same
limit ADR 0024 already accepts for a revoked credential checked offline without a list. Severity: **Low**. It is not used as a
way to revoke for cause after exit: such revokes are refused (409 `INSTITUTION_LEFT`); erasure needs password re-entry, the
typed holder name and a fixed privacy reason code, is rate-limited and fully audited. No personal data is added anywhere: the
list entry has no holder data and, with the salt gone, its `dataHash` cannot be tied to the person without the holder's file.

### D3. Live `/verify` shows the live status and says the list is older
- `result` stays the live one: REVOKED (or SUPERSEDED with `supersededBy` if it was already replaced before exit). Never the
  list's status. Verification order (invariant 7) unchanged.
- The API says authoritatively whether the erasure came after the list (T-141): `institutionLeft` gains
  `erasedAfterFreeze: boolean`. True only when the credential is erased and its `credential.erased` audit entry carries
  `afterExit: true` (D4). False for every non-erased credential and for an erasure before the list. (No institution has left
  yet, so every erasure after exit will carry the flag; an erased credential of a left institution whose entry lacks the flag
  falls back to `erasedAt` truncated to whole seconds `>= statusFrozenAt`, which can over-warn but never under-warn for
  entries written before T-141.) A time comparison alone is not used as the rule: `erased_at` is the transaction start, which
  can precede `asOf` while the erasure still commits after the FINAL insert (it waits on a row lock before taking the exit lock).
- Web wording, exact strings (T-141, igaro-web):
  - Generic left notice (replaces "The status shown was frozen on <date> and cannot change."):
    `This institution no longer uses iGARO. Its final status list was made on <asOf date>; since then the institution cannot suspend, revoke or reissue credentials.`
  - When `erasedAfterFreeze` is true, this notice replaces the generic one (the REVOKED/SUPERSEDED banner and the existing line
    "Holder data erased at the institution's request." stay):
    `This institution no longer uses iGARO. Its final status list was made on <asOf date>. The holder's data was erased later, on <erasedAt date>, at the institution's request, which revoked this credential. That list was not changed: it does not show the erasure and may still show this credential as active. The status on this page is the current one.`
  - Dates use the page's existing date format. The proof panel is unchanged.
- After iGARO shuts down there is no live answer; only D2 applies.

### D4. The record says which erasures came after the list
In the erasure transaction, after `lockExitShared` is held, the API reads whether the institution's FINAL row exists (a new
statement in the READ COMMITTED transaction, so it sees a FINAL insert that committed before the lock was granted; a FINAL insert
that has not committed must wait for this transaction and its fingerprint re-check then starts a new round that includes the
erasure, ADR 0088 decision 3). That boolean is added as `afterExit` to the metadata of the `holder.erased` and of each
`credential.erased` audit entry. It is therefore true exactly when the credential's list entry does not show the erasure. The
institution's export (`auditLog` section) then lists those credentials, so the institution can answer verifiers who ask.
Existing audit entries are not changed (append-only); new entries simply carry the extra member.

### D5. The admin is told before erasing after exit
The erase dialog of a left institution (`me.institution.left`) shows, above the confirmation, exactly:
`Your institution has left iGARO. Erasing still revokes this holder's active credentials on the live check, but your final status list (made on <asOf date>) cannot change: offline checks with that list can still show them as active.`
The dialog still allows the erasure. The date comes from a new additive member of `GET /auth/me`: `institution.statusFrozenAt`
(the FINAL list's `asOf`, whole-second UTC ISO, `null` while `left` is false). The runbook asks the institution, before the exit date, for any pending erasure requests and
runs them before the FINAL list (`docs/deploy/incident-response.md` section 5), so the list itself shows `erased: true` and
REVOKED for them and the residual only covers requests that arrive later.

### D6. Offline verifier: no change in behaviour, clearer docs
`tools/verify-cli` keeps its exit codes and reasons. An erased file whose list entry is ACTIVE stays exit 1
`TOMBSTONE_INCONSISTENT` (fail safe: do not accept). No hint based on the tombstone's `erasedAt` is added, because that field is
unsigned and must not change the reading of a result. `docs/continuity.md` section 4 says what an offline check can and cannot
say about erasure (D2 and the table above).

## Consequences
- Privacy: erasure remains possible at every point while iGARO hosts the data. Security: nothing gets weaker (the live answer is
  never better than the list; no route is reopened; no signed data or list changes).
- `docs/api.md` gains `institutionLeft.erasedAfterFreeze`, the `afterExit` audit member and `institution.statusFrozenAt` in
  `/auth/me` (built in T-141).
- Threat-model row 28 records the residual. Canonical bytes, golden tests, the list format and the one-final rule are unchanged.
- Fixed in T-141 (see the note below; was not a defect found by a test): the erasure transaction takes `lockExitShared` after the credential and
  holder row locks and after scrubbing import rows, not first as ADR 0088 decision 2 states. No deadlock follows (the FINAL insert
  only needs the institution row), but T-141 moves it to the start of the transaction so the documented order holds.

## T-141 implementation note (API)
`lockExitShared` is now the first statement of the erasure transaction (before the import-row scrub and the credential and holder
row locks); the `afterExit` read follows it as a new statement. The tests in `apps/api/src/final-list-race.test.ts` (describe
"T-141") fail if the read comes before the lock. `afterExit` is written into `holder.erased` and every `credential.erased` entry.
`/verify` reads the credential's latest `credential.erased` entry only for an erased credential of a left institution; a missing
or non-boolean member falls back to `erasedAt` truncated to whole seconds `>= statusFrozenAt` (over-warns inside the same second
as `asOf`, never under-warns for old entries). `GET /auth/me` returns `institution.statusFrozenAt`. Erasure rules and responses
are unchanged, including 409 `HOLDER_HAS_SUSPENDED_CREDENTIALS` (the decision under "Known limit" is still open).

## Known limit: SUSPENDED credentials (security review M1; recommended option taken under the owner's standing permission)
Erasure is refused with 409 `HOLDER_HAS_SUSPENDED_CREDENTIALS` while a credential of the holder is SUSPENDED, and after exit
reinstating is refused with 409 `INSTITUTION_LEFT`. So a holder with a SUSPENDED credential at exit cannot be erased afterwards:
"erasure stays allowed" in D1 means for holders without SUSPENDED credentials. Recommended option: before the FINAL list the
institution reinstates or revokes SUSPENDED credentials of holders with pending erasure requests (runbook step). T-141 decides
whether erasure after exit may revoke SUSPENDED credentials itself (it only makes status more restrictive). The
`erasedAt >= statusFrozenAt` fallback can under-warn in the narrow case in D4, so T-141 must ship before the first real exit
(review L1). The continuity.md section 4 "with the list" rows need `--expect-sha256` (review L3).

## Open question for the owner
- Who erases holder data when the DPA retention period after exit ends and no institution admin remains (contract clause Y.5)?
  Platform Admins cannot erase (ADR 0069 D5). Today it needs the institution's admin or an operator procedure that does not exist.
  **Answered by owner decision 7 (2026-12-26): the Platform Admin deletes it on a date set in the contract. Design: ADR 0090
  (proposed; not built before the owner's lawyer has confirmed the date and wording).** That deletion keeps every credential's
  status (no revoke, so the final list and the live answer stay equal) and answers `DETAILS_DELETED` in place of VERIFIED. The
  institution-admin erasure after exit described in this ADR is unchanged.
