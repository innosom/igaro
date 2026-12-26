# ADR 0069: Holder erasure ("right to erasure") with credential tombstones

Status: Accepted (recommended option taken under the owner's standing permission). Task T-103.
Amends: ADR 0002 (adds the `ERASED` credential event type), ADR 0021 (tombstone branch of the verification algorithm),
ADR 0022/0023 (additive public response fields; holder view 404), ADR 0024 (new offline result `ERASED`), ADR 0010
(holder columns may become empty). It does not change `igaro.credential.v1`, its golden tests or the signing rule.

## Context
The owner's draft Privacy Policy and DPA promise that an institution can erase a holder's personal data. Today that is
impossible: `DELETE /holders/:id` refuses a holder with credentials (credentials are never deleted), and each credential
stores its signed `igaro.credential.v1` payload, which holds `holder.fullName`, `holder.externalId`, `holder.photoSha256`,
`attributes` and the `salt`. Signed data is never edited (invariants 1 and 4), REVOKED is final (invariant 4) and integrity
is checked before status (invariant 7). The white paper (section 5) anticipates the answer: "Deleting the salt later makes
the hash permanently unlinkable to the person, which supports data-deletion requests."

## Decision

### D1. What erasure does (one API call, one transaction)
`POST /holders/:id/erase` (IA, own institution, contract in docs/api.md) does, in this order, in one transaction holding
the holder row `FOR UPDATE`:
1. Refuses (409, nothing changes) if any credential of the holder is SUSPENDED (D6) or DRAFT.
2. Revokes every ACTIVE credential of the holder through the normal lifecycle: `REVOKED` event, then status update, then the
   `credential.revoked` audit entry. The reason is generated from the chosen reason code (D5), never free text.
3. For every credential of the holder (now all REVOKED or SUPERSEDED): inserts an `ERASED` credential event, then replaces
   the stored payload with the tombstone (D2) and sets `erased_at`; writes a `credential.erased` audit entry.
4. Clears the holder row: `full_name`, `external_id`, `email`, `photo_key`, `photo_sha256`, `group_id` become NULL;
   `archived_at` is set if empty; `erased_at = now()`. Writes one `holder.erased` audit entry.
5. Scrubs import rows that carry the holder's data (D7).
After commit it queues `erasure.cleanup` (D8) to delete the photo and card objects.

Kept unchanged: credential `id`, `credential_number`, `verification_token`, `data_hash`, `signature`, `issuer_kid`,
`type_id`, `issued_at`, `expires_at`, `superseded_by`, `anchor_status`, every `credential_events` row (the full status
history), every audit entry and verification log row. Nothing personal remains in the database rows of the institution.

Erasure needs no signing key (nothing is signed), so it works with `KEY_CUSTODY_UNAVAILABLE` and with a COMPROMISED key.
It is irreversible: no API, role or migration restores the data; the only copies left are backups (D9).

### D2. The tombstone: a new, unsigned document type; no new credential `schemaVersion`
The `igaro.credential.v1` canonical form, golden tests and signing message do not change, because nothing is re-signed:
the signed preimage is discarded and its `dataHash` and `signature` stay. The tombstone is a different, unsigned document
with its own discriminator `igaro.credential.erased.v1`, so no verifier can mistake it for a signed payload.

Byte-exact definition (`packages/core`, frozen by new golden tests; any change needs `igaro.credential.erased.v2`):
a JSON object with exactly these 11 members, all always present, no others:

| Member | Type and format |
|---|---|
| `schemaVersion` | the string `igaro.credential.erased.v1` |
| `originalSchemaVersion` | the erased payload's `schemaVersion`, i.e. `igaro.credential.v1` |
| `credentialId` | lowercase UUID, = payload `credentialId` = row `id` |
| `credentialNumber` | non-empty string, = payload `credentialNumber` = row `credential_number` |
| `institutionId` | lowercase UUID, = payload `institutionId` = row `institution_id` |
| `issuerKeyId` | non-empty string, = payload `issuerKeyId` = row `issuer_kid` |
| `credentialType` | non-empty string, = payload `credentialType` (the signed type code) |
| `issuedAt` | `YYYY-MM-DDTHH:MM:SSZ`, = payload `issuedAt` |
| `expiresAt` | `YYYY-MM-DDTHH:MM:SSZ` or `null`, = payload `expiresAt` |
| `dataHash` | 64 lowercase hex, = row `data_hash` (the SHA-256 of the erased JCS payload) |
| `erasedAt` | `YYYY-MM-DDTHH:MM:SSZ`, the row's `erased_at` truncated to whole seconds, UTC |

Removed: `holder` (name, external id, photo hash), `attributes` and `salt`. With the salt gone the stored hash and
signature can no longer be linked to the person (threat-model row 10). Same string rules as ADR 0013 (no lone surrogates,
round-tripping timestamps, lowercase UUIDs). `tombstoneSha256` = lowercase hex SHA-256 of the UTF-8 RFC 8785 (JCS) bytes
of the tombstone. JCS member order is therefore: `credentialId, credentialNumber, credentialType, dataHash, erasedAt,
expiresAt, institutionId, issuedAt, issuerKeyId, originalSchemaVersion, schemaVersion`.

Core API (igaro-crypto-core): `CREDENTIAL_TOMBSTONE_VERSION`, `buildCredentialTombstone(payloadV1, dataHash, erasedAt)`,
`assertCredentialTombstone(x)`, `isCredentialTombstone(x)` (discriminates on `schemaVersion` only),
`canonicalTombstone(t)`, `tombstoneSha256(t)`.

### D3. Database rules (igaro-platform, new migration; earlier migrations untouched)
- `credentials.erased_at timestamptz NULL`; `credential_holders.erased_at timestamptz NULL`; `credential_event_type` gains
  `ERASED`. Column-level UPDATE grants for `igaro_app`: `credentials (payload, erased_at)` (payload may already be granted
  for DRAFT), `credential_holders (erased_at)` plus the cleared columns, `import_rows (data, original, error)`.
- `credential_holders.full_name` becomes nullable with `CHECK (erased_at IS NOT NULL OR full_name IS NOT NULL)` and
  `CHECK (erased_at IS NULL OR (num_nonnulls(full_name, external_id, email, photo_key, photo_sha256, group_id) = 0 AND archived_at IS NOT NULL))`.
- **Credential update guard** (`igaro_guard_credential_update`) gains one narrow erasure branch, checked before the existing
  REVOKED-final rule. An UPDATE with `OLD.erased_at IS NULL AND NEW.erased_at IS NOT NULL` is allowed only if all hold:
  1. `OLD.status IN ('REVOKED','SUPERSEDED')` and `NEW.status = OLD.status`;
  2. no other column changes: `to_jsonb(NEW) - 'payload' - 'erased_at' = to_jsonb(OLD) - 'payload' - 'erased_at'`
     (so `updated_at`, `holder_token_hash`, `anchor_status`, `superseded_by` stay as they are);
  3. `NEW.erased_at = now()` (transaction time);
  4. `NEW.payload` is the exact tombstone of `OLD`: an object whose key set is exactly the 11 members of D2, every member
     equal to the source named in D2 (`credentialType`, `issuedAt`, `expiresAt`, `originalSchemaVersion` compared as jsonb
     with `OLD.payload`; `erasedAt` = `to_char(date_trunc('second', NEW.erased_at) AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"')`);
  5. an `ERASED` `credential_events` row for this credential with `txid = txid_current()` already exists.
  Any other UPDATE of a row with `OLD.erased_at IS NOT NULL` is refused (23514), whatever the status: an erased credential
  is frozen, can never be un-erased, and its tombstone can never be edited. Rows that are not being erased follow the
  existing rules unchanged (REVOKED still refuses everything, signed columns still immutable after DRAFT).
- **Insert guard:** a credential may not be inserted with `erased_at` set, nor for a holder with `erased_at` set (the
  trigger reads the holder `FOR SHARE`, which waits for an erasure holding it `FOR UPDATE`).
- **Event rules:** `UNIQUE (credential_id, txid)` is replaced by two partial unique indexes: `(credential_id, txid) WHERE
  type <> 'ERASED'` (still one status change per credential per transaction) and `(credential_id) WHERE type = 'ERASED'`
  (erasure happens at most once). So a credential can be revoked and erased in the same transaction. The deferred
  event-status check gains: `ERASED` requires, at commit, the credential in REVOKED or SUPERSEDED with `erased_at = now()`,
  a payload whose `schemaVersion` is `igaro.credential.erased.v1`, and its holder with `erased_at = now()` (erasure only
  as part of a holder erasure). `ERASED` event payload: `{"dataHash": <hex>, "tombstoneSha256": <hex>}`, nothing else.
- **Holder guard:** once `erased_at` is set, any UPDATE of the holder row is refused. A deferred constraint trigger
  refuses a commit in which a holder is erased while one of its credentials still has `erased_at IS NULL`.
- Credentials remain undeletable; `credential_events` and `audit_logs` remain append-only.

### D4. Verification and the CLI (igaro-crypto-core, used by igaro-api)
`verifyCredential` input gains `record.erasedAt`. Order stays invariant 7; a tombstone can never yield VERIFIED, EXPIRED
or VALID_WITH_WARNING:
1. NOT FOUND (unchanged; DRAFT stays NOT FOUND).
2. Integrity. If the payload is a tombstone: `assertCredentialTombstone`; `record.erasedAt` must be set (and must be null
   for a v1 payload); binding `credentialId = record.id`, `institutionId = record.institutionId`, key `kid` and
   `institutionId` equal the tombstone's; `tombstone.dataHash = record.dataHash`; the Ed25519 signature over
   `"igaro.credential.sig.v1:" + dataHash` verifies with the key; `record.status` is REVOKED or SUPERSEDED. Any failure:
   VERIFICATION_FAILED with an ops alert. This proves the institution signed that hash; it cannot prove what was signed,
   which is exactly what erasure removes.
3. Key COMPROMISED: VERIFICATION_FAILED, as today.
4. Status: REVOKED or SUPERSEDED (with `supersededBy` as today), with `erased: true` in the outcome.
The verification log stores the shown result (REVOKED or SUPERSEDED); no new `VerificationResult` value.

Public `GET /verify/:token` for an erased credential: `holder: null`, institution and signed type code as usual,
`erasedAt`, and `proof.payloadErased: true`. The web shows the REVOKED (or SUPERSEDED) banner, the line "Holder data
erased at the institution's request." and no name or photo; the proof panel row reads: "Signed details: erased. The
institution's signature is genuine, but the signed details were erased at the institution's request, so they can no longer
be re-checked." `credential.json` returned the tombstone as `payload` plus `erased: true` (amended by ADR 0091: the file is served only through the
holder token and an erased credential answers the uniform 404 there; the export still carries the tombstone).
The holder page and holder card downloads answer the uniform 404 for an erased credential.

verify-cli: a tombstone payload gives the new offline result `ERASED` (exit code 5): the signature over `dataHash` is
checked against the published key (COMPROMISED still fails, exit 1) and the output says the details were erased and
cannot be checked. A holder's own saved copy of the original credential.json still checks as VALID offline, exactly as a
revoked credential does (offline status is never checked, ADR 0024).

### D5. Safeguards
- Password re-entry (`password`, as for key rotation), typed holder name (`confirmName`, compared after trim, inner
  whitespace collapsed, NFC and lower-casing; never logged or audited) and a reason code from a fixed list:
  `HOLDER_REQUEST`, `RETENTION_PERIOD_ENDED`, `OTHER_LEGAL_GROUND`. A fixed code keeps personal data out of the
  append-only audit log; the generated revoke reason is `Holder data erased (<code>)`.
- Rate limits: 10 erasures per acting admin per hour and 50 per institution per 24 h, Postgres counters (ADR 0040), fail
  closed (503 `RATE_LIMIT_UNAVAILABLE`). Password failures count toward the per-user re-entry limit.
- Audit entries (no personal data): `holder.erased` (target holder; `{reasonCode, credentialCount, revokedCount}`),
  `credential.revoked` (existing shape, generated reason), `credential.erased` (target credential;
  `{credentialNumber, dataHash, tombstoneSha256, reasonCode}`). The tombstone hash in the chain means a later edit of a
  tombstone is detectable against the signed, timestamped daily head.
- Platform admins cannot erase (they never handle holder data). One holder per request; no bulk erasure in the MVP.

### D6. SUSPENDED credentials block erasure (for now)
Invariant 4 allows only ACTIVE -> REVOKED. A SUSPENDED credential cannot be revoked without first reinstating it, and a
credential changes status at most once per transaction. Erasure therefore answers 409 `HOLDER_HAS_SUSPENDED_CREDENTIALS`
with the credential numbers; the admin reinstates and then erases (the erase revokes it in the same action). This leaves a
short VERIFIED window. Adding SUSPENDED -> REVOKED would change invariant 4 and is an open question for the owner.

### D7. Other copies inside iGARO
- `import_rows` whose `credential_id` belongs to the holder, or (when the holder had an external id) whose `data` carries
  that external id in the same institution: `data = '{"erased":true}'`, `original = NULL`, `error = 'Holder data erased'`.
  These rows are left out of `problems.csv`.
- Lists and exports: erased holders are never in `POST /holders/export`; `GET /holders` shows them only with
  `archived=true|all`, as `fullName: null, erasedAt`; credential lists show `holder.fullName: null, holder.erased: true`;
  the web labels them "Erased holder". Bulk job items and overview "recent" lines use the same label.
- Every write path refuses an erased holder with 409 `HOLDER_ERASED` (PATCH, photo, archive/unarchive, delete, issue,
  reissue, bulk, import, new link), backed by the triggers in D3.

### D8. Storage and jobs after commit (igaro-api queues, igaro-worker executes)
- `erasure.cleanup` job, ids only: `{institutionId, holderId, credentialIds}`, singleton per holder. The worker deletes
  every object under `institutions/<inst>/holders/<holderId>/` and `institutions/<inst>/credentials/<credId>/`, with
  retries; last failure raises the ops alert (ids only). A daily sweep re-runs the cleanup for holders erased in the last
  30 days, which covers a lost enqueue or a crash between commit and enqueue.
- Card render: the worker renders only ACTIVE, non-erased credentials and re-checks after upload; if the credential was
  erased meanwhile it deletes what it wrote. Holder email: the worker skips (completes) a delivery whose credential or
  holder is erased. Neither ever logs the reason with personal data.

### D9. Backups and restore
Backups keep erased data until retention drops them (ADR 0046: about 8 weeks). The restore runbook (igaro-platform)
gains a step: before overwriting live, list the `holder.erased` audit entries of the live database (holder ids, times);
after restore, re-apply every erasure newer than the backup through an ops script that calls the same erasure code. If
live is lost, the institutions' own erasure records are the source. The privacy text must state the backup window.

## Consequences
- Signed data is still never edited: the stored preimage is discarded and replaced by an unsigned, clearly typed record;
  the signature and hash stay byte-identical. This is the single, trigger-enforced exception to "signed columns immutable
  after issuance", and it can only make a credential look worse (REVOKED/SUPERSEDED with no details), never better.
- Golden tests for `igaro.credential.v1` stay byte-identical; tombstone golden tests are added and also frozen.
- Phase 1 anchoring: `dataHash` is unchanged, so an anchored hash still matches; the `ERASED` event in the outbox lets
  Phase 1 anchor `tombstoneSha256` without personal data. Phase 1 must treat erased rows as frozen (no `anchor_status`
  update) or add an explicit rule then.
- Residual personal data: backups (D9), emails already sent, files the holder or third parties saved, free-text reasons
  admins typed earlier into lifecycle actions (append-only), and `photoSha256` values in earlier `holder.photo_updated`
  audit entries (a hash only). Recorded in docs/threat-model.md.

## Build split
| Part | Agent | Task |
|---|---|---|
| Migration, triggers, grants, CHECKs, partial unique indexes, restore runbook step | igaro-platform | T-104 |
| Tombstone type + golden tests, `verifyCredential` tombstone branch, CLI `ERASED` (exit 5) | igaro-crypto-core | T-107 |
| `POST /holders/:id/erase`, verify/credential.json/holder view changes, list/export/import scrubbing, `HOLDER_ERASED` on every write path, `erasure.cleanup` enqueue, rate limits, audit | igaro-api | T-108 |
| `erasure.cleanup` + daily sweep, render and email guards | igaro-worker | T-109 |
| Erase dialog, "Erased holder" labels, verify-page line and proof row | igaro-web | T-106 (4) |
| E2E erasure flow, tamper and trigger tests, log scan | igaro-qa | T-110 |
| Review of each PR against this ADR and the invariants | igaro-security-reviewer | every task |

## Amendment (T-104, recommended option taken under the owner's standing permission)
`igaro_app` has no `UPDATE (payload)` grant on `credentials` (existing tests require the signed columns to stay unwritable). The payload write for erasure goes through the `SECURITY DEFINER` function `igaro_erase_credential_payload(credential_id, tombstone)`, executable only by `igaro_app`, tenant taken from `app.institution_id`, setting only `payload` and `erased_at = now()`. The D3 trigger still validates the exact tombstone. T-108 must call this function, map `P0002` to 404, and compute `tombstoneSha256` with `packages/core`. Follow-ups: function owner should be a NOSUPERUSER NOBYPASSRLS role; a BEFORE DELETE guard for erased holders.

## Amendment (T-107, recommended option taken under the owner's standing permission)
1. `buildCredentialTombstone` throws if `dataHash` is not the hash of the payload (a tampered row must not be erased, the evidence would be lost).
2. `erasedAt` is truncated to whole seconds (as the D3 trigger does) via `erasedAtToTombstoneForm`; invalid dates and years outside 0000-9999 are refused.
3. `verifyCredential` also requires the tombstone `erasedAt` to equal `record.erasedAt` (after truncation); otherwise `ERASURE_MISMATCH` with ops alert.
4. `record.erasedAt` is optional; missing means "not erased", so a tombstone without it fails closed. T-108 must pass `erased_at` from the row in `apps/api/src/verify.ts`.
5. `erased: true` is set by core only on REVOKED/SUPERSEDED results. The CLI reports `ERASED` (exit 5) and notes that unsigned fields are not covered by the signature.

## Amendment (T-108, recommended option taken under the owner's standing permission)
Where this ADR and docs/api.md were silent, the API part took the safest option:
1. **Rate-limit counting.** The per-admin counter (10/h, key = user id) is consumed on every erase attempt that passed body validation, before the password check, so wrong passwords count toward it (D5). The per-institution counter (50/24 h) is consumed only after the password was accepted, so a wrong-password flood cannot lock the whole institution out. Both fail closed (503 `RATE_LIMIT_UNAVAILABLE`) and run before the transaction.
2. **Order of checks inside the transaction:** 404 (holder not ours) -> `HOLDER_ERASED` -> `CONFIRMATION_MISMATCH` -> `HOLDER_HAS_SUSPENDED_CREDENTIALS` -> `CREDENTIAL_NOT_ERASABLE` (a DRAFT, or a stored payload that fails SHA-256(JCS) against its `data_hash`: the evidence is never destroyed). Credential rows are locked before the holder row (the same order as reissue, so the two cannot deadlock), then re-read under the holder lock so a concurrent issuance is included.
3. **Suspended institution.** Erasure is allowed (like suspend/revoke it signs nothing, and it is a legal duty); a platform admin cannot erase.
4. **Pending import rows** of the holder become `ERROR` (error `Holder data erased`, data `{"erased":true}`) so they can never be issued from scrubbed data; finished rows keep their status. Rows are matched by `credential_id` or by `data->>'externalId'` (read before the holder's external id is cleared). `problems.csv` skips rows whose data is exactly `{"erased":true}`.
5. **Bulk job items** of an erased holder are SKIPPED `HOLDER_ERASED` at processing time (a job may be created with an id that is erased later); the job status view shows `fullName: null, erased: true`.
6. **Uniform 404 for the holder view and both card downloads** (holder-token and admin routes) is returned before the integrity check, so a tombstone row never raises a false `CARD_INTEGRITY_FAILURE` alert.
7. **`erasure.cleanup` producer.** `ErasureCleanupQueue` is defined in `apps/api/src/notifications.ts` (job `{institutionId, holderId, credentialIds}`; the producer must set a singleton key per holder). The pg-boss producer and consumer belong to T-109; until `server.ts` is given that producer no job is queued and the API answers `storageCleanupQueued: false` (the daily sweep covers it).
8. **Residual, not covered by D8:** import source files (`import_batches.source_key`, the uploaded CSV/ZIP) can still contain the holder's data, because D8 deletes only the holder and credential prefixes. Open question for the owner and T-109/T-110.
8a. **Resolved by T-111 (recommended option taken under the owner's standing permission).** Import sources are deleted (a) by the batch job when it finishes or fails (already the case), (b) by a daily sweep inside the existing `erasure.sweep` job (00:40 UTC) for every COMPLETED/FAILED batch that still has a `source_key` and for any batch older than 7 days (`IMPORT_SOURCE_MAX_AGE_DAYS`), and (c) by `erasure.cleanup` for every batch whose `import_rows.credential_id` belongs to the erased holder (found in the database, never from the job). Each deletion removes the whole `institutions/<inst>/imports/<batch>/` prefix, re-lists, fails the job if anything remains, then sets `source_key = NULL`. Rights: migration `20261210000000` gives `igaro_worker` column-level SELECT on `import_batches` (id, institution_id, source_key, status, created_at) and `import_rows` (institution_id, batch_id, credential_id) and UPDATE on `import_batches.source_key` only; RLS still applies. Row-level `import_rows.data` of erased holders is already scrubbed (item 4). Residual: a source file of a batch whose rows for this holder all failed (no credential) is removed by the 7-day sweep, not on erasure. Erasing a holder while one of their batches is still running removes the source files under it, so that batch fails after its retries and the other holders' unprocessed rows must be re-uploaded: privacy wins over completing the batch.
9. Verify, `credential.json`, `GET /credentials` and `GET /credentials/:id` follow docs/api.md; the credential list and detail `holder` object always carries `erased` (false for live holders), and the bulk job item gains `erased` the same way (additive).
