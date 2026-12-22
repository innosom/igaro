# ADR 0081: Continuity hardening decisions (T-126)

Status: accepted (recommended option taken under the owner's standing permission; the owner can overrule any item).

Fixes the two Mediums and the cheap Lows the security reviewer left open on T-123 (ADR 0075, 0078, 0080). No migration.

## M1: no new ACTIVE key after exit; a supported way to retire the last one

1. **`markCompromised` is refused after exit.** Under the same institution row lock that `rotate` uses, it answers 409
   `INSTITUTION_LEFT` when the institution has its FINAL continuity snapshot, or when any of its keys has a destroyed (NULL)
   private-key envelope. Nothing changes: no status flip, no replacement key, no audit entry. The refusal covers the idempotent
   repeat too: a left institution is frozen (ADR 0080 D6). Before exit, behaviour is unchanged.
   Alternative considered: allow flipping an already RETIRED key to COMPROMISED after exit (no replacement). Not taken: it is a
   status change on a frozen institution, and a leaked key after exit is a platform-operator incident (incident-response.md), not
   an institution-admin action, since there is no one left to authorise it.
2. **Retiring the last ACTIVE key is an operator command, like `keys_destroyed`.** `retireKeysAtExit` (in `keys-destroyed.ts`),
   run as `keys-destroyed-cli.js --institution <slug> --retire-active` as the API's own login. It refuses unless the FINAL snapshot
   exists (so a live institution can never lose its signing key this way), sets every ACTIVE key to RETIRED with `retired_at`, and
   writes ONE entry `institution.keys_retired_at_exit {kids}` (actor null) in the same transaction under the per-institution audit
   lock. A repeat with no ACTIVE key writes nothing; concurrent calls write one entry. It does not touch key material. Not an HTTP
   route (no web session can reach it), and not `markCompromised`, which would create a replacement.
3. **`destroy-keys` now ends with zero ACTIVE keys.** `deploy/continuity-snapshot.sh destroy-keys` runs the retire step first and
   stops (nothing destroyed) if it fails; the database destruction function still independently refuses while any key is ACTIVE.
   Order: retire (audited), destroy envelopes, record `institution.keys_destroyed`. Each step is safe to repeat.

## M2: the dashboard honours platform head-key status

4. `CredentialQueryService.verifyChain` takes the same `AUDIT_HEAD_KEYS_META` statuses as the public keys document. A daily head
   signed under a key listed COMPROMISED makes the result `valid: false` and `headsRecorded: false`, even though the signature
   itself is mathematically good (the key is no longer trusted); the days are returned in
   `signedHeads.compromisedKeyDays` and do not count in `signaturesVerified`. RETIRED and ACTIVE keys verify as before; a key
   with no entry is ACTIVE. This matches the verify CLI, which already fails a snapshot signed by a COMPROMISED platform key. This
   is the only head-signature check in the API (the worker signs heads and does not verify them for display).

## Lows

5. **Case-insensitive ids.** `isUuid` accepts any case but ids are stored and keyed lower case (audit target ids, storage keys).
   Every export route (Platform Admin and internal) lower-cases `institutionId` and `exportId` before use, so an upper-case id
   resolves to the same export instead of a false 404 (or a different storage key).
6. **Time limit on the internal export routes.** Each read sets a transaction-local `statement_timeout` of 20 s, and the route
   gives up after 30 s with 503 `EXPORT_TIMEOUT` (the worker job retries). Constants `INTERNAL_EXPORT_STATEMENT_MS` and
   `INTERNAL_EXPORT_ROUTE_MS`.
7. **Export memory cap.** The worker holds rows and files in memory. The cap is now 256 MiB (was 1 GiB) and is a budget
   charged for every page of rows read and every file added, so the job refuses with `EXPORT_TOO_LARGE` while reading, not after
   everything is already in memory. Snapshot files are read with the remaining budget as their limit, and an over-limit file is the
   same permanent refusal (not a retried storage error). The 60 000 entry limit stays. A streaming writer remains the follow-up.
8. **No audit write on a plain GET.** The download is now `POST .../download` (CSRF protected like other mutating routes) and
   still writes `institution.export_downloaded`; a GET on that path is 404 and writes nothing, so a prefetch, crawler or link
   cannot create audit entries or mint signed URLs. This is a breaking change for any script that used the GET; the only caller
   today is the operator procedure in docs/continuity.md, updated here.
9. **Bucket lifecycle rule** (delete `exports/` after 8 days) is recorded as a go-live gate in docs/deploy/production.md. It is an
   operator step on the bucket; the code cannot enforce it.
10. **Not done (free-text reasons in export).** Revoke and suspend reasons stay in audit metadata and so in the export's
    `audit-log.jsonl`. Dropping them would break the chain recomputation the file exists for, and the export goes only to the
    institution's named contact. Revisit with the DPIA entry (go-live gate in ADR 0075).

Tests: `apps/api/src/continuity-api.test.ts` (compromise after exit refused, exit leaves zero ACTIVE keys and is audited once,
concurrent retire, COMPROMISED head key fails verifyChain while ACTIVE and RETIRED pass, GET download writes nothing, upper-case
ids, route timeout) and `apps/worker/src/institution-export.test.ts` (memory cap). The CLI side of M2 is the existing
`tools/verify-cli/src/snapshot.test.ts` (COMPROMISED signer is exit 1), unchanged and green.
