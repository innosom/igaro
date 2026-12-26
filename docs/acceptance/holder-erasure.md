# Holder erasure acceptance (T-104, T-106 (4), T-107..T-110; ADR 0069)

Traceability to white paper section 15: "Editing any signed field directly in the database makes verification return
VERIFICATION FAILED" (E12, E13, E14); "Changing a revoked credential's status directly in the database is refused, and
verification still shows REVOKED" (E15-E18); "Editing or deleting an audit-log entry is detected ..." (E9); "The open-source
verifier checks a downloaded credential's signature without calling iGARO" (E20, E21); "Institution A cannot read or
change Institution B's data" (E24); "No private key, salt or token appears in any log" (E25). Section 5 "Deleting the salt
later makes the hash permanently unlinkable to the person, which supports data-deletion requests" (E3-E7).

## Request and safeguards (T-108)
- E1. Given an institution admin and a holder with one ACTIVE and one REVOKED credential, when they call
  `POST /holders/:id/erase` with the right `password`, `confirmName` equal to the holder's name (any case, extra spaces)
  and `reasonCode: HOLDER_REQUEST`, then 200 `{id, erasedAt, credentials:{revoked:1, erased:2}, storageCleanupQueued:true}`.
- E2. Given a wrong password, a `confirmName` that does not match, a missing or unknown `reasonCode`, or an extra body
  property, then 403 `PASSWORD_INVALID` / 400 `CONFIRMATION_MISMATCH` / 400 `INVALID_REASON_CODE` / 400 `UNKNOWN_PROPERTY`
  and nothing in the database or storage changed.
- E2b. Given a holder with a SUSPENDED credential, when erased, then 409 `HOLDER_HAS_SUSPENDED_CREDENTIALS` with
  `error.credentialNumbers`, and nothing changed; after the admin reinstates it, erasure succeeds and revokes it.
- E2c. Given 10 erasures by one admin within an hour, the 11th is 429 with `Retry-After`; with the counters unreachable,
  503 `RATE_LIMIT_UNAVAILABLE` and nothing changed.
- E2d. Given an erased holder, when erased again, then 409 `HOLDER_ERASED`. Given a Platform Admin, then 403.

## Data removed (T-104, T-108, T-109)
- E3. Given an erased holder, then its row has NULL `full_name`, `external_id`, `email`, `photo_key`, `photo_sha256`,
  `group_id`, a set `archived_at` and `erased_at`.
- E4. Given each credential of that holder, then `payload` is exactly `buildCredentialTombstone(...)` of its former payload,
  contains no `holder`, `attributes` or `salt`, and `data_hash`, `signature`, `issuer_kid`, `credential_number`,
  `verification_token`, `issued_at`, `expires_at` and every `credential_events` row are unchanged, plus one `ERASED` event.
- E5. Given the holder's name, email, external id, salt and attribute values used as search strings, when the whole
  database of that institution is dumped (all tables, including `import_rows` and `audit_logs`), then none of them occurs
  (sentinel values per the T-096 rule; earlier free-text reasons are seeded without personal data).
- E6. Given the holder had a photo and rendered cards, then after the cleanup job no object exists under
  `institutions/<inst>/holders/<holderId>/` or `institutions/<inst>/credentials/<credId>/`; if the job is lost, the daily
  sweep removes them.
- E7. Given `POST /holders/export` with `archived=all` and `problems.csv` for a batch that imported the holder, then the
  holder and its rows do not appear.
- E8. Given a card render or holder email job queued before the erasure, when it runs after, then nothing is uploaded or
  sent (or the upload is deleted) and the job completes.

## Audit (T-108)
- E9. Given an erasure, then the chain holds `credential.revoked` for each revoked credential (reason
  `Holder data erased (HOLDER_REQUEST)`), `credential.erased` per credential with `{credentialNumber, dataHash,
  tombstoneSha256, reasonCode}` and one `holder.erased` with `{reasonCode, credentialCount, revokedCount}`; no name, email,
  external id, confirmName or password; `GET /audit-logs/verify-chain` stays `valid`.
- E10. Given an erased credential, then `tombstoneSha256` in its audit entry equals SHA-256 of the JCS of its stored
  tombstone; an edited tombstone (superuser, triggers disabled) no longer matches.

## Verification (T-107, T-108, T-106)
- E11. Given an erased REVOKED credential, when `GET /verify/:token`, then `result: REVOKED`, `holder: null`, `erasedAt`
  set, `proof.payloadErased: true`, signed type code and dates shown; the page shows the REVOKED badge, "Holder data erased
  at the institution's request." and the proof explanation; no name or photo; the log row says REVOKED.
- E11b. Given an erased SUPERSEDED credential, then `result: SUPERSEDED` with `supersededBy`, which itself verifies as
  an erased REVOKED credential.
- E12. Given an erased credential whose tombstone `dataHash`, `credentialId`, `issuerKeyId` or `schemaVersion` is changed
  (superuser), then VERIFICATION_FAILED and an ops alert.
- E13. Given a tombstone on a row with `erased_at` NULL, or a v1 payload on a row with `erased_at` set, or a tombstone on
  an ACTIVE row (superuser), then VERIFICATION_FAILED and an ops alert; never VERIFIED.
- E14. Given an erased credential signed by a key later marked COMPROMISED, then VERIFICATION_FAILED.
- E14b. Given `GET /holder/:holderToken` or its card downloads for an erased credential, then the uniform 404.

## Database rules (T-104)
- E15. Given an erased credential, any UPDATE as the app role (status, payload, `erased_at` to NULL, `holder_token_hash`,
  `anchor_status`, `updated_at`) is refused with 23514.
- E16. Given a REVOKED credential not erased, an UPDATE that sets a correct tombstone without an `ERASED` event in the same
  transaction, a tombstone with one wrong or extra member, an `erased_at` other than `now()`, or any other column changed
  alongside, is refused; an ACTIVE or SUSPENDED credential cannot be erased at all.
- E17. Given a REVOKED credential, any other change is still refused, and status changes out of REVOKED are refused
  (existing tests unchanged and passing).
- E18. Given an `ERASED` event inserted for a credential whose holder is not erased in the same transaction, a second
  `ERASED` event, or an erased holder whose credential still has `erased_at` NULL at commit, then the commit is refused.
- E19. Given an erased holder, any UPDATE of its row is refused, and inserting a credential for it is refused.

## CLI and core (T-107)
- E20. Given the `credential.json` of an erased credential and the institution's keys, when `igaro-verify` runs offline,
  then result `ERASED`, exit 5, the signature over `dataHash` checked; with the key COMPROMISED, exit 1. Since ADR 0091 no
  HTTP address serves the tombstone (the holder address and the old public address both answer 404 after the erasure): the
  tombstone comes from the institution export (`credentialJson` with `erased: true`), and the holder's own copy taken
  before the erasure still verifies offline (exit 0). The E2E step takes the file through the holder link before erasing
  and checks both addresses answer 404 afterwards.
- E21. Given the existing `igaro.credential.v1` golden fixtures, then their canonical bytes, hashes, signatures and CLI
  outputs are byte-identical; new tombstone golden bytes are frozen in the same way.

## Web (T-106 (4))
- E22. Given the holder profile, then "Erase holder" is a danger action at the bottom; the dialog says it cannot be
  undone and that active credentials are revoked, offers the three reasons, needs the password and the typed name, and
  the confirm button stays disabled for a mismatched name. Works at 375 px with no sideways scroll, 44 px targets.
- E23. Given an erased holder, then the profile shows "Erased" with no personal data and no edit actions, and lists,
  bulk job pages and the overview show "Erased holder".

## Tenancy and secrets (T-108, T-110)
- E24. Given an admin of institution B, when erasing a holder of institution A (or an unknown or malformed id), then the
  same 404 `NOT_FOUND` and nothing changed in A.
- E25. Given the logs of an E2E erasure run, then no password, confirmName, holder name, email, salt or token occurs.

## Erasure after the institution has left (T-141, ADR 0089)
Traces to white paper section 15 (revocation shown correctly, tenant isolation, verification integrity) and the continuity
promise (ADR 0075).
API tests: `apps/api/src/final-list-race.test.ts`, describe "T-141" (E26 to E28, E31, plus lock order, no deadlock, cross-tenant
404, audit chain and log scan) and `erasedAfterExit` in `expectListMatchesLive`. E29 and E30 are web tests.
- E26. Given an institution with its FINAL list and a holder with an ACTIVE credential, when the admin erases the holder,
  then 200, the credential is REVOKED and erased, the FINAL row, list files and SHA-256 are unchanged, and the
  `holder.erased` and `credential.erased` audit entries carry `afterExit: true`. Given the same erasure before the FINAL
  list, then `afterExit: false` and the list (taken afterwards) shows `erased: true` and REVOKED.
- E27. Given an erasure whose transaction is held (row lock or paused) while a FINAL insert runs, then either the erasure
  is in the list (`erased: true`) with `afterExit: false`, or it commits after the FINAL row with `afterExit: true`;
  never `afterExit: false` with the list showing `erased: false`. The test fails if the FINAL check runs before
  `lockExitShared`.
- E28. Given E26, when `GET /verify/:token`, then `result: REVOKED`, `holder: null`, `erasedAt` set and
  `institutionLeft.erasedAfterFreeze: true`; for a credential erased before the list and for a non-erased credential of
  the left institution it is `false`; for an institution that has not left, `institutionLeft` stays `null`.
- E29. Given E28, then the page shows the REVOKED banner, "Holder data erased at the institution's request." and the
  ADR 0089 D3 erased-after notice (exact text), not the generic left notice; a left institution's other credentials show
  the new generic notice, and the words "cannot change" no longer appear. At 375 px no sideways scroll.
- E30. Given a left institution, when the admin opens the erase dialog, then it shows the ADR 0089 D5 warning (exact
  text) with the list date and still allows the erasure; a normal institution's dialog does not show it. At 375 px.
- E31. Given E26, when the holder's original credential.json is checked with the FINAL list and `--expect-sha256`, then
  exit 0 "as of" the list date; the tombstone credential.json with the list gives exit 1 `TOMBSTONE_INCONSISTENT`; the
  tombstone without a list gives exit 5 (documented residual, no CLI change).
