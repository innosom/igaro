# ADR 0090: Platform Admin deletes the remaining holder data of an institution that has left (T-142)

Status: **proposed** (design only; recommended option taken under the owner's standing permission; the owner can overrule any
item). **Every build part below is "not before the owner's lawyer has confirmed the date and wording"** (owner decision 7,
`docs/continuity.md` clause Y.5 and its lawyer questions). Until then nothing is deleted automatically and no Platform Admin
deletion is built. Item D3 also adds one verification result value at the position of VERIFIED in CLAUDE.md invariant 7; that
needs the owner's explicit approval before the build starts (CLAUDE.md is not changed by this ADR).

Builds on ADR 0069 (holder erasure, tombstones), ADR 0075 (continuity, final list), ADR 0080 D5/D6 and its T-136 amendment
(Q1 live answer after exit, exit freeze), ADR 0088 (exit lock and lock order), ADR 0089 (erasure after exit, which left this
question open), ADR 0046 (backups), ADR 0067 (Platform Admin reads), ADR 0082 (export is Platform Admin only). Supersedes nothing.
ADR 0089's institution-admin erasure after exit is unchanged.

## Context
Owner decision 7 (2026-12-26): when an institution has left and has no admin left, iGARO's Platform Admin deletes the remaining
holder data on a date set in the contract. Today a Platform Admin cannot erase (ADR 0069 D5) and no operator procedure exists.

**The conflict to solve first.** Erasure as built (ADR 0069 D1) revokes every ACTIVE credential, because a tombstone is only
allowed on REVOKED or SUPERSEDED rows (ADR 0069 D3 trigger) and a tombstone must never answer VERIFIED. Running that erasure for
every holder of a left institution would turn every ACTIVE credential into REVOKED on `/v/:token`, although:
- owner decision 6 (Q1) promises that `/v/:token` keeps answering with the frozen final status;
- the FINAL list keeps saying ACTIVE for good (ADR 0089 D2), so live and offline answers would disagree for every holder;
- "REVOKED" reads as "withdrawn for cause" to any verifier, which would harm every holder whose credential was in good standing;
- a holder with a SUSPENDED credential cannot be erased at all after exit (ADR 0069 D6; reinstating is refused after exit), so a
  bulk run would leave their data behind.

What checking needs, today: live `/v/:token` shows the holder's name, external id, attributes and photo (per `publicFields`)
and recomputes the hash from the stored signed payload, which holds name, external id, photo hash, attributes and salt. Offline
checking needs nothing from iGARO's database: the holder's own `credential.json`, the final list (no personal data) and the
public keys are enough (`docs/continuity.md` section 4). So only the **live** answer depends on keeping personal data.

## Options compared

| | A. Date at or after the end of the checkable period | B. Neutral public answer "details deleted" (recommended) | C. Delete only what checking does not need |
|---|---|---|---|
| What happens on the date | Nothing until the live answer for that institution ends (no end is set today; the keys promise is N = 10 years). Then the normal ADR 0069 erasure, or the live answer is switched off | Every holder is erased by tombstone **without any status change**; `/v/:token` answers the frozen status, and in place of VERIFIED a new neutral result `DETAILS_DELETED` | Emails, groups, holder links, card files, import rows and sources go; signed payloads, names and photos stay as long as the live answer runs |
| Q1 (frozen status answered) | Kept for the period; the conflict comes back on the date unless the answer is then neutral (B) or switched off | Kept in substance: no status ever changes after exit and the page states the final-list status; a credential that was ACTIVE can no longer be called "verified" because the page cannot show whose it is | Kept fully |
| Personal data kept | Everything, for up to the whole live period (10 years if tied to N): weak against storage limitation and the DPA's return-or-delete duty | Nothing personal after the run (backups until they age out, ADR 0046) | Most of it (name, external id, photo, attributes, salt) for the whole live period: does not meet decision 7 ("deletes the remaining holder data") |
| Status vs final list | Diverge on the date if ADR 0069 erasure is used | Never diverge (statuses stay as frozen) | Never diverge |
| SUSPENDED holders | Cannot be erased (ADR 0069 D6) | Erased; status stays SUSPENDED | Not erased |
| Invariants | No change | One added result value at the VERIFIED position of invariant 7 (owner approval); ADR 0069 D3 trigger gains a narrow branch | No change |
| What holders lose | Nothing while hosted; their data is held longest; on the date the same loss as B or worse (REVOKED) | The live page no longer shows their details, so a verifier cannot rely on `/v/:token` alone; holder page and card downloads end (uniform 404); they keep the offline check with their own `credential.json` and the final list (exit 0 "as of" the list date). A holder who lost their file can only show that a credential with that number existed and its final status | Holder page, card downloads and re-sent emails; live check keeps working with name and photo |

Rejected as the main option: **A** keeps the most data for the longest time and only postpones the conflict; any contract date
remains possible under B, so A is not needed as a rule. **C** does not delete the remaining holder data, which is what the owner
decided; it is recorded as a variant the lawyer may ask for during the period before the date (see open questions), not built.
Also rejected: the plain ADR 0069 erasure for everyone (mass REVOKED, see Context), and a second final list (one FINAL per
institution, ever; threat-model row 28).

## Decision (option B)

### D1. Platform deletion never changes a status
A credential's stored status stays exactly what it was at exit (which is what the FINAL list says). The run inserts the existing
`ERASED` credential event, replaces the payload with the existing `igaro.credential.erased.v1` tombstone (format, golden tests and
`tombstoneSha256` unchanged) and sets `erased_at`, then clears the holder as ADR 0069 D1 step 4 and scrubs import rows (D1 step 5,
D7). No `REVOKED` event, no reason text, no reinstatement. Credentials and holder rows are never deleted, only tombstoned and
cleared (invariant 4). `data_hash`, `signature`, `issuer_kid`, `credential_number`, `verification_token`, `expires_at`,
`superseded_by`, `anchor_status` and every event and audit entry stay. Phase 1 anchoring is unaffected (same `dataHash`).

- DRAFT credentials of the holder are tombstoned the same way and stay DRAFT (still NOT FOUND publicly).
- A row whose stored payload fails SHA-256(JCS) against its `data_hash` is never tombstoned (ADR 0069 T-107 amendment 1: the
  evidence is kept); that holder is skipped with code `CREDENTIAL_NOT_ERASABLE`, listed by credential number in the record, and
  an ops alert is raised (ids only).
- An already erased holder or credential is skipped (repeat-safe).

### D2. Database rule (narrow, trigger-enforced)
The ADR 0069 D3 erasure branch keeps every existing condition and gains one alternative for condition 1: `OLD.status IN
('ACTIVE','SUSPENDED','DRAFT')` is allowed **only** when all hold: the institution has its FINAL row in `continuity_snapshots`;
the transaction-local setting `igaro.platform_deletion_run` names a run row of that institution in state `RUNNING` (or a single
request row in state `RUNNING`, D9); and the payload write comes through a new `SECURITY DEFINER` function
`igaro_platform_erase_credential_payload(run_or_request_id uuid, credential_id uuid, tombstone jsonb)`, executable only by
`igaro_app`, tenant from `app.institution_id`, which sets only `payload` and `erased_at = now()`. **The function itself is the
barrier, not the setting** (`igaro_app` can set any transaction-local setting, so the setting only says which row to use). Before
writing, the function checks in the database: the named run or request row exists for the same institution as the credential,
is in state `RUNNING`, was scheduled by a Platform Admin user (`scheduled_by` references a user with the Platform Admin role and
its `holder_deletion.started` or `single_deletion.started` audit entry exists); the institution has its FINAL row; no
institution admin is left (D5.5a); and no legal hold covers the institution or any credential of the holder. Any failure raises
and writes nothing. The trigger re-checks the same conditions for the row it guards. The deferred
`ERASED` event check accepts the same three statuses under the same condition. Every other rule of ADR 0069 D3 is unchanged:
exact tombstone, `NEW.status = OLD.status`, erased rows frozen, holder erased in the same transaction, once per credential.
Nothing can set a status from this path.

### D3. Public answer after a platform deletion
Order of invariant 7 unchanged: NOT FOUND, integrity (tombstone binding, `dataHash`, signature; failure is VERIFICATION FAILED
plus ops alert), key COMPROMISED, then REVOKED / SUSPENDED / SUPERSEDED as stored. A tombstoned row never continues to EXPIRED,
VALID WITH WARNING or VERIFIED (ADR 0069 D4 already says a tombstone never yields them); a tombstone on a stored-ACTIVE row of a
**left** institution answers the new result **`DETAILS_DELETED`** at that point. A tombstone on an ACTIVE, SUSPENDED or DRAFT
row of an institution **without** a FINAL row is VERIFICATION FAILED with an ops alert (fail closed).

- `packages/core` `verifyCredential` gains input `record.institutionLeft: boolean` (missing = false) and the outcome
  `DETAILS_DELETED`; `verification_result` gains `DETAILS_DELETED` (the log stores it). Credential golden tests and tombstone
  golden tests stay byte-identical.
- `GET /verify/:token` (additive): for `DETAILS_DELETED`, `holder: null`, `erasedAt`, `proof.payloadErased: true`, institution,
  type, dates and `expiresAt` as usual; `institutionLeft` gains `deletedUnderExitContract: boolean`, true when the credential's
  latest `credential.erased` audit entry has `reasonCode: "EXIT_CONTRACT_DELETION"` (read only when `institutionLeft` is set and
  the credential is erased, as `erasedAfterFreeze` is). API clients must treat `DETAILS_DELETED` as "do not accept on this page".
- The holder page, the holder `credential.json` and card downloads answer the uniform 404 (ADR 0091 amends the earlier
  "`credential.json` returns the tombstone": the tombstone is in the export only).
- Web (exact strings, neutral Stone/Ink styling: not a status colour, never white on amber):
  - Banner heading for `DETAILS_DELETED`: `Details deleted`
  - Text: `This institution left iGARO on <asOf date>. Its final status list showed this credential as active on that date. The holder's details were deleted on <erasedAt date> under the institution's exit agreement, so this page cannot show whose credential it is. This is not a revocation. To rely on this credential, ask the holder for their credential file and check it offline with the institution's final status list.` followed by the link `How to check offline` to `/continuity`.
  - When `expiresAt` is in the past at read time, the sentence `It expired on <expiresAt date>, so it is no longer valid.` is
    inserted right after `Its final status list showed this credential as active on that date.` (the result stays
    `DETAILS_DELETED`, since a tombstone never answers EXPIRED; `expiresAt` is in the response).
  - For a REVOKED, SUSPENDED or SUPERSEDED credential with `deletedUnderExitContract: true`: the status banner stays; the line
    "Holder data erased at the institution's request." is replaced by `Holder details deleted under the institution's exit agreement.`
    and the generic ADR 0089 D3 left notice is shown (the list and the page agree, so the erased-after notice is not used).
- Verify CLI: unchanged. The holder's original file with the list gives exit 0 "as of" the list date; a tombstone with the list
  gives exit 1 `TOMBSTONE_INCONSISTENT` for an entry the list shows as ACTIVE (fail safe, same as ADR 0089); a tombstone without
  a list gives exit 5. `docs/continuity.md` section 4 says so in the build task.

### D4. The contract date: where it lives, who sets it, none set means nothing
- Stored in a new append-only table `institution_deletion_dates` (no UPDATE/DELETE grants): `id`, `institution_id`,
  `deletion_date` (calendar date, UTC, or NULL meaning "cleared"), `contract_ref` (`^[A-Za-z0-9._ /-]{1,64}$`, e.g. the agreement
  and clause; no personal data), `set_by` (Platform Admin user id), `created_at`. The latest row per institution is the current
  value. The contract is the source of truth; this row is the copy the system enforces.
- Only a Platform Admin sets, changes or clears it (password re-entry, contract ref required). Institution admins cannot (and
  after exit cannot write at all); they see it read-only on their dashboard (`/auth/me` `institution.holderDataDeletionDate`).
- Setting a date, or moving it earlier, is refused unless the new date is at least 30 days after today (UTC):
  `DELETION_DATE_TOO_SOON`. Moving it later or clearing it is always allowed and pauses a scheduled or running run (D6).
- **No row, or a cleared latest row: nothing is ever deleted.** No job starts a run by itself, ever: a run only starts from a
  Platform Admin's schedule action (D5) after the date. The date may be entered before the exit, but nothing runs before the
  FINAL row exists.
- Each change writes `institution.deletion_date_set` to the institution's audit chain (D7) and sends the ops alert email.

### D5. Safeguards for the bulk run (all enforced by the API, re-checked by the worker for every holder)
1. **Left institution only:** the FINAL row exists (`INSTITUTION_NOT_LEFT`), reason `INSTITUTION_EXIT` (at a platform shutdown
   the whole database is destroyed by the shutdown procedure instead; this run is not used).
2. **Export delivered:** an `institution.export_downloaded` audit entry exists after the FINAL `asOf` (`EXPORT_NOT_DELIVERED`), so
   the institution received its full copy before anything is deleted.
3. **Never before the date:** today (UTC) `>=` the current deletion date at preview, at schedule and before every holder
   (`DELETION_DATE_NOT_REACHED`; `NO_DELETION_DATE` when none).
4. **Notice recorded:** a `REMINDER_30_DAYS` notice (D8) with `sent_on` at least 30 days before today and not older than the
   latest date change (`NOTICE_MISSING`).
5. **No legal hold** covering the institution (`LEGAL_HOLD_ACTIVE`); holders under a credential-number hold are skipped (D10).
5a. **No institution admin left** (owner decision 7): refused with 409 `INSTITUTION_ADMIN_EXISTS` while the institution has any
   user with the Institution Admin role whose account can still sign in, or an unused, unexpired admin invite. While an admin
   exists, the institution erases holders itself (ADR 0069 / ADR 0089). Closing the remaining admin accounts at exit, on the named
   contact's written confirmation, is part of build task 3 if no account control for it exists yet. Re-checked before each holder:
   an admin found mid-run pauses the run with this code.
6. **Password re-entry** of the acting Platform Admin (`PASSWORD_REQUIRED`, `PASSWORD_INVALID`, per-user re-entry limit).
7. **Typed institution name**, compared as ADR 0069 `confirmName` (trim, collapse inner whitespace, NFC, lower-case)
   (`CONFIRMATION_MISMATCH`); never logged.
8. **Dry run with counts first:** `POST /institutions/:id/holder-deletion/preview` returns counts only (D11) and a `previewId`
   with a fingerprint of the counts, valid 24 h. Schedule must quote it; a changed fingerprint is `PREVIEW_STALE`.
9. **Cancellable waiting period:** scheduling creates the run in state `SCHEDULED` with `not_before = now() + 7 days`. Any
   Platform Admin may cancel it until it starts (no password needed: the safe direction; audited and alerted). One active run per
   institution (`RUN_ALREADY_ACTIVE`, partial unique index).
10. **Resumable batches:** worker job `institution.holder_deletion` (ids only) takes 25 holders per batch, **one holder per
    transaction**, in holder-id order, and queues the next batch; a crash or retry resumes from what is not yet erased. Before each
    holder it re-checks 1, 3 and 5 and the run state; a hold, a later date or a cleared date sets the run `PAUSED` (resume: Platform
    Admin, password re-entry, all checks again). Run states: `SCHEDULED -> RUNNING -> COMPLETED`, `SCHEDULED -> CANCELLED`,
    `RUNNING <-> PAUSED`, `RUNNING -> FAILED` (fixed code; resumable). A later new run is allowed (e.g. for holders skipped under a
    lifted hold). Transaction lock order as ADR 0088 decision 2: `lockExitShared`, then credential row locks, then the holder
    row, then the audit-chain lock. An institution-admin erasure of the same holder at the same time (ADR 0089) is serialised on
    the holder row; the second one finds the holder erased and skips (or answers `HOLDER_ERASED`).
11. **Audit under the platform actor** (D7), hash-chained in the institution's own chain under its audit lock.
12. **Written record** for the institution after completion (D12).
13. **Ops alert email** (existing `OPS_ALERT_EMAIL`) on every date change, notice record, schedule, cancel, pause, resume, hold
    lift, completion and failure (ids and codes only), so a second person sees every step even with only one role.
ADR 0069's per-admin and per-institution erasure rate limits do not apply to the run; these safeguards replace them. The run
executes through service-authenticated internal API routes (`/internal/holder-deletion/batch`, ADR 0080 D2 pattern: the worker gets
no table grants on holders or credentials); the route takes only a run id, reads the institution from the run row and answers 404
for a run that is not `RUNNING` or has no `holder_deletion.started` audit entry.

### D6. Run storage
New table `holder_deletion_runs`: `id`, `institution_id`, `state`, `deletion_date` (copy at schedule), `contract_ref`,
`preview_fingerprint`, `scheduled_by`, `scheduled_at`, `not_before`, `started_at`, `finished_at`, `fail_code`, counters
(`holders_erased`, `holders_skipped`, `credentials_tombstoned`), RLS like every tenant table plus the ADR 0067 platform policy;
state changes only by the API role; rows never deleted. The run row is operational state; the audit chain is the record.

### D7. Audit entries (enter the hash chain; member names and types are fixed)
Actor: the Platform Admin who performed the action; entries written by the run carry the scheduling Platform Admin as actor and
`via: "HOLDER_DELETION_RUN"` (or `"SINGLE_REQUEST"`, D9). No personal data, no free text other than `contractRef` /
`instructionRef` (restricted alphabet). Dates `YYYY-MM-DD`, times `YYYY-MM-DDTHH:MM:SSZ`, ids lowercase UUID.
- `institution.deletion_date_set` `{deletionDate: string|null, previousDate: string|null, contractRef: string}`
- `institution.deletion_notice_recorded` `{kind, sentOn, ref}`
- `institution.legal_hold_placed` / `institution.legal_hold_lifted` `{holdId, scope: "INSTITUTION"|"CREDENTIALS", credentialNumbers: string[], ref}`
- `holder_deletion.scheduled` `{runId, deletionDate, contractRef, notBefore, counts}` (`counts` as D11)
- `holder_deletion.cancelled`, `.started`, `.paused` `{runId, code}`, `.resumed`, `.failed` `{runId, code}`, `.completed` `{runId, counts}`
- `single_deletion.scheduled` `{requestId, credentialNumber, instructionRef, notBefore}`, `.cancelled`, `.started`, `.failed`
  `{requestId, code}`, `.completed` `{requestId}` (D9)
- per holder: `holder.erased` `{reasonCode: "EXIT_CONTRACT_DELETION", credentialCount, revokedCount: 0, afterExit: true, runId, via}`
- per credential: `credential.erased` `{credentialNumber, dataHash, tombstoneSha256, reasonCode: "EXIT_CONTRACT_DELETION", afterExit: true, statusKept, runId, via}` (`statusKept` = the unchanged stored status)
`EXIT_CONTRACT_DELETION` is a platform-only reason code: `POST /holders/:id/erase` refuses it (400 `INVALID_REASON_CODE`).

### D8. Notice to the institution's named contact
The named contact stays in the exit record outside the database (as today; no new personal data stored). The Platform Admin
sends the notices by email using templates in the runbook, and records each one (`institution_deletion_notices`, append-only:
`kind`, `sent_on`, `ref`, `recorded_by`): `EXIT_LETTER` (at exit: the date, what will be deleted, what stays, how to ask for a
hold or a later date), `REMINDER_30_DAYS` (at least 30 days before the run: last chance for another export, a hold or a new
date; required by D5.4), `RUN_SCHEDULED` (when scheduled: start time, how to stop it), `COMPLETION_RECORD` (the D12 record).
A missing reply does not stop the run (lawyer question 5).

### D9. A single holder's own request when no institution admin is left
iGARO is the processor: the request is passed to the institution's named contact (runbook: within 5 working days; iGARO does not
decide alone, lawyer question 6). On the institution's written instruction, a Platform Admin runs a single deletion for the
holder of one credential number: `POST /institutions/:id/holder-deletions/single/preview {credentialNumber}` returns only the
credential number, type name, stored status and the number of credentials of that holder (no name or holder id); then
`POST /institutions/:id/holder-deletions/single {credentialNumber, confirmCredentialNumber, instructionRef, password}` schedules a
single request (append-only row, state `SCHEDULED`, `not_before = now() + 48 hours`). Any Platform Admin may cancel it until it
starts (no password; audited). After the wait the worker runs it through the same internal route and erases that holder as D1 to
D3 (no status change, `via: "SINGLE_REQUEST"`, `instructionRef` in the audit; entries `single_deletion.scheduled`, `.cancelled`,
`.started`, `.completed`). The 48-hour wait is short because a holder's request has a legal deadline, but it gives the alert
recipient time to stop a mistaken or abusive request. Refused unless: the FINAL row exists (`INSTITUTION_NOT_LEFT`); the export was
delivered after `asOf` (`EXPORT_NOT_DELIVERED`); no institution admin is left (`INSTITUTION_ADMIN_EXISTS`: the institution uses
its own erasure, ADR 0069 / ADR 0089, which revokes); no legal hold covers the institution or the holder (`LEGAL_HOLD_ACTIVE`);
password and confirmation match. All re-checked when it starts. It does not need the contract date. Ops alert email on schedule,
cancel and completion of every request (ids and codes only). 10 per Platform Admin per hour, fail closed.

### D10. Legal hold
A Platform Admin can place a hold at any time without a password (the safe direction): scope `INSTITUTION`, or `CREDENTIALS` with
a list of credential numbers (the holder of each listed credential is skipped). `ref` names the order or request (restricted
alphabet, no personal data). Stored in append-only `institution_legal_holds`. Placing a hold pauses a running run at the next
holder. Lifting needs password re-entry and the typed institution name. Who may ask for a hold and in what form is lawyer
question 7.

### D11. What the Platform Admin can and cannot see
Can see (new): the deletion date and contract ref; notice records; legal holds (refs and credential numbers); the dry-run counts
(holders to erase, already erased, skipped by code; credentials to tombstone by stored status; DRAFTs; photo and card objects;
import batches with source files); run state and counters; skipped holders as credential numbers with a fixed code; the D12
record; for a single request, the D9 preview fields. All read through narrow functions returning counts or fixed columns
(ADR 0067 pattern, `platform_guard()` first).
Cannot see: holder names, external ids, emails, photos, attributes, salts, signed payloads, holder ids, holder lists or profiles,
tokens, card files, IP hashes. No new endpoint returns holder data. Existing power, limited in time: until a run starts, the
Platform Admin can still download the institution export to pass it to the named contact (ADR 0082); that file holds personal
data and is the only route by which a Platform Admin handles it. When a run starts, the worker deletes every object under
`exports/<institution>/` (build task 4). An export requested after the run contains no holder details (holders emptied,
credentials as tombstones), so from then on the Platform Admin cannot obtain this institution's holder data in any way.

### D12. Written record for the institution
A new template `docs/templates/holder-deletion-record.md` filled from `GET /institutions/:id/holder-deletion/runs/:runId/record`
(JSON, no personal data): institution name and slug, FINAL `asOf` and SHA-256, contract ref and date, run id, scheduled by
(name of the Platform Admin), scheduled/started/completed UTC, counts, skipped credential numbers with codes, legal holds in force,
first and last audit `seq` of the run with the chain head hash after completion, and the date the last backup holding the data
expires (D13). Sent to the named contact and recorded as the `COMPLETION_RECORD` notice.

### D13. Backups (ADR 0046)
Backups are not edited. They keep the deleted data until retention drops them (newest of 14 daily and 8 weekly: about 8 weeks);
the record states that date (completion date plus 57 days). The restore runbook gains a step next to ADR 0069 D9: after any
restore, re-run every `holder_deletion` run and single request whose `holder.erased` entries in the live chain (or, if live is lost,
in the institution's records) are newer than the backup, before the services start; the run is repeat-safe. Whether 8 weeks is
acceptable is lawyer question 8.

### D14. What stays after deletion (by design)
Credential rows with tombstones, numbers, hashes, signatures, events and statuses; holder rows emptied; the audit chain (which may
contain free-text revoke and suspend reasons typed before exit, threat-model row 26); verification logs (hashed IPs of verifiers,
no holder data); the public final list and keys; the institution's own staff accounts (not holder data; lawyer question 10).

## Consequences
- Holders' personal data can be deleted on the contract date without making any credential look revoked; the FINAL list and the
  live statuses never diverge because of this run.
- A credential that was ACTIVE can no longer be confirmed on the live page; its holder relies on the offline check with their own
  file. This is the price of deleting the data and is said on the page, in the notices and in the contract wording.
- New Platform Admin power over tenant holder data: threat-model row 29. Tenancy rules unchanged: institution ids come from the
  path for Platform Admin routes and from the run row for internal routes; another institution's run, a foreign credential number
  or an unknown id answer 404.
- Canonical bytes, credential and tombstone golden tests, the list format, the one-final rule, the verify CLI and ADR 0089
  behaviour are unchanged.

## Acceptance criteria (for the build tasks below; not before the lawyer has confirmed)
- PD1. Given a left institution with no deletion date, when a Platform Admin previews or schedules, then 409 `NO_DELETION_DATE`
  and nothing changes; and no job ever starts a run without a schedule action.
- PD2. Given an institution without a FINAL row, when a Platform Admin previews, schedules or runs a single request, then 409
  `INSTITUTION_NOT_LEFT` and nothing changes.
- PD3. Given a date set today for 29 days ahead, then 409 `DELETION_DATE_TOO_SOON`; 30 days ahead succeeds, writes
  `institution.deletion_date_set` and an ops alert; moving it later or clearing it always succeeds and pauses a run.
- PD4. Given every condition met except one of: export not delivered after `asOf`, date not reached, 30-day notice missing or
  older than the latest date change, active institution hold, wrong password, wrong typed name, stale preview, then the matching
  fixed code and nothing scheduled.
- PD5. Given a valid schedule, then the run is `SCHEDULED` with `not_before` 7 days later and nothing is erased before it; a
  cancel before it starts sets `CANCELLED` and nothing is erased.
- PD6. Given a completed run, then every holder is erased (row cleared, `erased_at` set), every credential has its exact tombstone
  and `erased_at`, **every stored status equals the status before the run and the FINAL list entry**, no `REVOKED` event was
  written, credential and holder row counts are unchanged, and photo, card and import-source objects are gone.
- PD7. Given a stored-ACTIVE credential erased by the run, when `GET /verify/:token`, then `result: DETAILS_DELETED`,
  `holder: null`, `proof.payloadErased: true`, `institutionLeft.deletedUnderExitContract: true`, and the log row stores
  `DETAILS_DELETED`; a REVOKED, SUSPENDED or SUPERSEDED one keeps its result with `holder: null`; DRAFT stays NOT_FOUND.
- PD8. Given a tombstone on an ACTIVE or SUSPENDED row of an institution without a FINAL row (written by SQL as a superuser),
  then `VERIFICATION_FAILED` with an ops alert; and the trigger refuses such a write by `igaro_app` outside a `RUNNING` run.
- PD9. Given the page for PD7, then the neutral `Details deleted` banner and the exact D3 text are shown, no status colour is used,
  and at 375 px there is no sideways scroll and the link is at least 44 px tall, light and dark.
- PD10. Given the run is killed mid-batch, when the job retries, then it finishes with each holder erased once, one
  `holder.erased` per holder, and the audit chain verifies.
- PD11. Given a hold placed (institution or credential numbers) during a run, then the run pauses at the next holder (institution)
  or skips the listed holders (credentials) with code `LEGAL_HOLD`; lifting needs password and typed name.
- PD12. Given a holder whose credential's payload fails its hash, then that holder is skipped with `CREDENTIAL_NOT_ERASABLE`, an
  ops alert is raised and the row is untouched.
- PD13. Given an institution-admin erasure and the run on the same holder at the same moment, then exactly one erasure happens,
  no deadlock, and the chain verifies.
- PD14. Given a single request with a credential number of another institution, then 404; with matching confirmation, password and
  instruction ref, then that holder only is erased with no status change and `via: "SINGLE_REQUEST"`.
- PD15. Every Platform Admin response and log line in this feature contains no holder name, external id, email, photo, holder id,
  token or reason text (response schema test and log scan); an institution admin calling any of these routes gets 403.
- PD16. Given the holder's original `credential.json` after the run, then the verify CLI with the FINAL list and `--expect-sha256`
  gives exit 0 "as of" `asOf`; the tombstone with the list gives exit 1 `TOMBSTONE_INCONSISTENT` for an ACTIVE entry; without a
  list exit 5. Golden tests unchanged.
- PD17. Given a completed run, then the record endpoint returns the D12 fields with no personal data, and a restore drill from a
  backup taken before the run followed by the restore step re-erases the same holders.
- PD18. Given a left institution with a user holding the Institution Admin role who can still sign in (or an unused, unexpired
  admin invite), when a Platform Admin schedules a bulk run or a single request, then 409 `INSTITUTION_ADMIN_EXISTS` and nothing
  changes; an admin appearing during a run pauses it with that code; and `igaro_platform_erase_credential_payload` called
  directly with a valid setting but a run that is not `RUNNING`, a FINAL row missing, an admin present or a hold in force raises
  and writes nothing.
- PD19. Given a single request without a delivered export, then 409 `EXPORT_NOT_DELIVERED`; given a valid one, then nothing is
  erased for 48 hours, a cancel in that time erases nothing, and an ops alert is sent at schedule and at completion.
- PD20. Given a run has started, then no object remains under `exports/<institution>/`, and an export made afterwards contains no
  holder name, email, external id, photo or attribute.
- PD21. Given a deleted stored-ACTIVE credential whose `expiresAt` is past, then the page shows the exact D3 expiry sentence and
  the result is still `DETAILS_DELETED`.

## Follow-up build tasks (inside this ADR only; **not before the owner's lawyer has confirmed the date and wording**, and not before the owner approves the `DETAILS_DELETED` result in invariant 7)
1. **igaro-platform:** migration for `institution_deletion_dates`, `institution_deletion_notices`, `institution_legal_holds`
   (append-only grants), `holder_deletion_runs` (RLS, partial unique index on active states), `verification_result`
   `DETAILS_DELETED`, the D2 trigger branch and deferred-check change, `igaro_platform_erase_credential_payload`, ADR 0067-style
   count functions; restore runbook step (D13). Tests: PD8 (trigger part), PD18 (function part), grants, RLS cross-tenant.
2. **igaro-crypto-core:** `verifyCredential` `record.institutionLeft` and `DETAILS_DELETED` (D3); golden tests byte-identical;
   CLI unchanged. Tests: PD8 (core part), PD16.
3. **igaro-api:** Platform Admin routes (date, notices, holds, preview, schedule, cancel, resume, status, record, single request),
   internal batch route, `/verify` and `/auth/me` additions, `EXIT_CONTRACT_DELETION` refused on the institution route, ops
   alerts, `docs/api.md`. Tests: PD1 to PD8, PD10 to PD15, PD17 to PD19.
4. **igaro-worker:** `institution.holder_deletion` job (start at `not_before`, batches, resume, pause), `erasure.cleanup` per
   holder, purge of `exports/<institution>/` when a run starts, single requests after their 48-hour wait. Tests: PD5, PD6
   (objects), PD10, PD11, PD19, PD20.
5. **igaro-web:** "Holder data deletion" card on `/dashboard/platform/institutions/:id` (date, notices, holds, dry-run counts,
   schedule with password and typed name, cancel, progress, record download), the institution dashboard read-only date line, the
   D3 verify-page texts. Brand v1.0, light and dark, 375 px. Tests: PD9, PD21 and render tests per state.
6. **igaro-qa:** end-to-end exit-then-deletion on real Postgres, race with institution-admin erasure, log and response scan,
   restore drill. Tests: PD6, PD10, PD13, PD15, PD17.
7. **igaro-architect:** record template (D12), notice templates and runbook steps in `docs/deploy/incident-response.md` section 5,
   `docs/continuity.md` sections 4 and 5 (final lawyer wording), `docs/dpia.md` entry, threat-model row 29 status.
8. **igaro-security-reviewer:** reviews each task against this ADR and the invariants before it is called done.

## Open questions for the owner
- Approve adding `DETAILS_DELETED` at the VERIFIED position of invariant 7 (order unchanged; a tombstone never answers VERIFIED).
- Confirm the reading of Q1: after deletion the page states the frozen status but cannot say "verified" for a credential whose
  details are gone.
- Variant C (delete emails, groups, holder links, card files and import data already at exit, before the date) only if the lawyer
  requires minimisation during the period before the date.
- The lawyer questions in `docs/continuity.md` clause Y.5.
