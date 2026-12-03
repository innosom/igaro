# ADR 0059: holders security follow-ups (T-085)

Status: accepted. Recommended options taken under the owner's standing permission where T-085 offered a choice.
Source: the security review of PRs #87-#89 (1 Medium, 4 Low). No change to the signed payload, schema versions,
tokens-at-rest rules (ADR 0002) or any invariant. Migration: `20261203000000_holders_security_followups`.

## Decisions

### D1. Bulk idempotency and duplicate-job refusal (M1)
T-085 said "using the same store as single issue". There is no such store: `docs/api.md` claimed `Idempotency-Key` on
issue, but `POST /credentials` does not read the header. So the bulk jobs get their own, on the job row itself:
`bulk_jobs.idempotency_key_hash` (SHA-256 of `institutionId:key`; the key is never stored) with a partial unique index per
institution, and `bulk_jobs.request_hash` (SHA-256 of the RFC 8785 form of `{kind, params, sorted holder ids}`).
- Same key and same request: the same 202 and the same job, not queued a second time. Same key, different request: 422
  `IDEMPOTENCY_KEY_REUSED`. Header is optional (8-128 visible ASCII, else 400).
- Independent of any key: a request whose `request_hash` matches a PENDING or RUNNING job of the same institution is 409
  `DUPLICATE_BULK_JOB` with `jobId` and `statusUrl`. A finished job (COMPLETED/FAILED) never blocks a new one.
- Check and insert run under a per-institution advisory transaction lock, so concurrent identical requests produce one job
  (tested with four parallel requests).
- A group-selected issue hashes the resolved holder set, so the same group on the same day is the same work.
- The web sends a fresh key per confirmed action and, on `DUPLICATE_BULK_JOB`, shows the existing job instead of an error.
- Not done, flagged: single `POST /credentials` still has no idempotency store. Adding one is a separate task; the doc line
  that claimed it was corrected.

### D2. Export is a POST (L1)
`POST /holders/export` takes the filters as a JSON body and needs the CSRF header like every mutating route. The old
`GET /holders/export.csv` stays only to answer 405 (`Allow: POST`, `error.use`), with no audit entry and no quota use. The
web downloads with `fetch` (new `api.postForFile`, which sends the CSRF header) and a blob URL. Response format, limits and
audit entry are unchanged.

### D3. `delivery_pending` flag instead of a table of outbox rows (L2)
The queues are pg-boss on a separate connection and the email job carries a one-time token that is only ever held as a
hash, so a real outbox row would have to store the token. The flag option avoids that.
- `bulk_job_items.delivery_pending` is set in the same statement that stores the item result whenever a card render or a
  holder email is owed. After commit the API queues them and clears the flag. If a queue refuses or the process dies, the
  call is 503 `QUEUE_UNAVAILABLE`; the item stays DONE with the flag set.
- `start` lists `deliveryPending`; the worker calls such items again. The API then rebuilds the outbox: the card render for
  an ISSUE item, and the email with a fresh token (rotated the same way as "Send a new link", audited) because the earlier
  email never left. The credential is never signed twice.
- `finish` counts flagged items as pending, so a job cannot COMPLETE while an email or render is still owed.
- Consequences: after a crash between "queued" and "flag cleared" the holder may get two emails, only the later link
  works. Accepted: duplicate mail is better than lost mail. The previous behaviour that rewrote the item to FAILED
  `QUEUE_UNAVAILABLE` after the new link was already stored is gone.

### D4. A 4xx item is FAILED, not PENDING (L3)
New internal route `POST /internal/holders/bulk/jobs/:id/items/:holderId/fail`. The worker calls it for a 4xx it cannot
retry (not 409, not 429); the API records FAILED with the fixed code `ITEM_REJECTED` (it never overwrites a processed item).
If the call itself fails the run is retried like any transient failure. In the API, a NEW_LINKS item whose holder is gone is
recorded FAILED `HOLDER_NOT_FOUND` instead of throwing. The job now completes with the other holders processed.

### D5. History and holder deletion (L4)
- `DELETE /holder-groups/:id` writes one `holder.group_changed` entry per affected holder (archived too, `via:
  group_deleted`) through the same function as a normal group change, before the delete, in the same transaction. The
  profile history therefore shows it. Large groups write many entries under the per-institution audit lock; groups are
  capped by what an institution has, and the delete is rare.
- `bulk_job_items_holder_fkey` is now `ON DELETE RESTRICT`. Holders are never deleted by the application; this makes the
  database refuse it for any holder with bulk records, so the records cannot be erased by a cascade.

### D6. CSRF coverage
One test now calls every mutating holders route (holders, photo, archive, unarchive, export, bulk issue/move/new-links,
holder-link, every holder-groups route) with a session cookie and no CSRF header, expects 403 for each and checks that
nothing changed (no job, no export audit entry, no email queued).

## Rejected
- Storing the raw Idempotency-Key: hash only, like every other secret-ish value.
- A separate `outbox` table carrying sealed tokens: more moving parts and a second place tokens would live.
- Dropping the browser `busy` flag: kept; the server guard is the real one, the flag still avoids needless requests.
