# ADR 0057: holder bulk jobs in the worker and the group column in CSV import (T-083)

Status: accepted. Recommended options taken under the owner's standing permission where T-083 left detail open.
No change to the signed payload, schema versions, tokens-at-rest rules or any invariant. Groups stay the institution's
own records (ADR 0056): they are not in the payload, the card, the verification page or keys.json.

## What was built
- Worker: `holder-bulk-job.ts` (queue names, options, payload parser, singleton key), `holder-bulk-producer.ts`
  (`PgBossHolderBulkQueue`, wired into `connectProducerQueues` and `apps/api/src/server.ts`), `holder-bulk.ts` (consumer
  `runHolderBulk`, `failHolderBulk`, `HttpHolderBulkApi`), registration in `worker.ts`, queues added to `pgboss:setup`.
- API: `credential-import.ts` / `credential-import-routes.ts` (group column, `createMissingGroups`, preview counts),
  `import-internal.ts` (group applied per row), `holder-groups.ts` (`findOrCreateGroup`, shared `insertGroup`).
- The bulk internal routes and `bulk_jobs` tables from ADR 0056 are unchanged: the worker only drives them.

## Decisions
### D1. The consumer is a thin driver; the API does every write
`runHolderBulk` calls `start`, then `items/:holderId` for each PENDING item, then `finish`. Signing, key custody, the
single-issue code, "Send a new link", rate limits, audit, card render and the sealed holder email all stay in the API
(only the API signs). The worker needs no database grant and no storage: it is enabled by `INTERNAL_API_URL` and
`INTERNAL_API_TOKEN` alone (the import job additionally needs S3). Items run with bounded concurrency (default 2, max 8);
the API serialises issuance per institution anyway.
### D2. Retry and failure semantics
Same pattern as `import.batch`: queue options `retryLimit 3`, `retryDelay 60` with backoff, `expireInSeconds 3600`,
`policy short`, singleton key `holders.bulk:<jobId>`. A transient failure (network, 5xx, 429) leaves the item PENDING and
the run throws `HolderBulkIncompleteError` so pg-boss retries; after five transient failures in a row a run stops early.
A 4xx for an item other than 409 is logged and the item stays PENDING, so `finish` answers 409 `JOB_NOT_FINISHED` and the
job retries and finally fails (visible to the admin) rather than reporting success. A 409 on an item (`JOB_FINISHED`) ends
the run quietly. On the last attempt the worker calls `finish {failed:true}`; an ops alert is raised as for other jobs.
A job found on the wrong queue (kind mismatch) is not run; the worker closes it with `finish {failed:true}` so it is not
left RUNNING. A 2xx response with a body that is not JSON becomes a status-only `HolderBulkApiError` (no body echoed).
### D3. Per-holder refusals are results, not errors
Archived holder, ID_CARD holder without a photo, no ACTIVE/SUSPENDED credential, missing email and per-credential rate
limits are stored as SKIPPED with a fixed reason code by the API (ADR 0056 D6); the job still COMPLETES. Nothing is logged
by the worker beyond ids, counts and codes.

Bulk new links charge the same limiters as the single "Send a new link" route, in the same order: the per-institution
link limiter (`linkForInstitution`) for every link sent, then the per-credential one. Once the institution allowance is
exhausted, the remaining links and holders are SKIPPED with `RATE_LIMITED` (`PARTIAL_RATE_LIMITED` when a holder got some
but not all of its links), so a bulk job cannot be used to get around the per-institution limit.
### D4. The CSV `group` column
Optional core column. A credential type attribute whose key is `group` can therefore no longer be filled from a CSV column
(the column always means the holder group); this is documented in `docs/api.md`. Matching is case-insensitive on the group
name (same rule as the unique index); the group's own spelling is stored in the row. Without `createMissingGroups=true`, an
unknown name is the row error `UNKNOWN_GROUP` with the message "Unknown group: X". Names go through the same validation
as the groups API (1-60 characters, no control characters) and the spreadsheet-formula check; an invalid name is
`INVALID_GROUP_NAME` / `FORMULA_PREFIX` and is not echoed.
### D5. Echoing the group name in the error
The import design never echoed cell contents in errors. The owner asked for "Unknown group: X", so the validated name
(at most 60 characters, no control characters, no formula prefix) is echoed in the preview body returned to the
uploading admin only (`Cache-Control: no-store`). It is never written to a log. The only place the name is stored is the group itself and
its `holder_group.created` audit entry, exactly as for a group made through the groups API. Other cells are still not echoed.
### D6. `createMissingGroups` is a query parameter and applies at row time
Uploads are multipart with no text fields allowed, so the flag is `?createMissingGroups=true` (also valid with `dryRun`).
Intake only records, per row, the group name and `createGroup: true`; the group is created inside the row's transaction
by `findOrCreateGroup` (case-insensitive lookup, creation lock, audit `holder_group.created` with `via: import:<batch>`).
So a dry run writes nothing, the same new name in several rows creates one group, and a row that fails rolls back its group.
The 100-group cap is checked at intake (`TOO_MANY_GROUPS`) and again at creation. If a named group was deleted between
intake and processing and the import cannot create it, that row fails with `UNKNOWN_GROUP` and nothing of it is kept.
### D7. Which group a holder ends up in
An explicit CSV group wins and also moves an existing holder (audit `holder.group_changed`, `via: import`); this is the
institution's own explicit instruction, not identity data (the name is still never overwritten). Without a CSV group the
holder keeps its current group, and a holder with none gets the credential type's default group (ADR 0056 D4, inside the
issuing transaction). The preview resolves the same way, so its per-group counts match the outcome.
### D8. Preview shape
`groups: [{name, rows, exists}]` counts valid rows only, in order of first appearance (`exists:false` = will be created),
plus `noGroupRows`, `createMissingGroups` and a per-row `group`. Additive: existing clients are unaffected. The audit entry
`import.created` gains `createMissingGroups` and `groupsToCreate` (counts, no names).

## Left for later
- Web screens for the group column, counts and the option (T-084).
- A per-import "do not move existing holders" switch, if institutions ask for it.
