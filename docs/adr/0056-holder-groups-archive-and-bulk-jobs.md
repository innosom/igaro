# ADR 0056: holder groups, archive, "Send a new link" and bulk jobs (T-082)

Status: accepted. Recommended options taken under the owner's standing permission where T-082 left detail open.
No change to the signed payload, schema versions, tokens-at-rest rules or any invariant. Groups and the archive flag are the
institution's own records: nothing in signing, verification, cards or public pages reads them (invariant 1).

## What was built
- Migration `20261202000000_holder_groups`: `holder_groups`, `credential_holders.group_id` and `archived_at`,
  `credential_types.default_group_id`, `bulk_jobs`, `bulk_job_items`. RLS (tenant full access, platform read) and column-level
  grants for `igaro_app` only, same shape as the branding tables. No grant to `igaro_worker`.
- API: `holder-groups.ts`, `holders.ts` (filters, sort, counts, profile, archive, export), `holder-link.ts`, `holder-bulk.ts`
  (public bulk routes and internal worker routes), `holder-limits.ts`. Contract in `docs/api.md`.

## Decisions
### D1. Composite foreign keys with `ON DELETE SET NULL (column)`
`(institution_id, group_id)` references `holder_groups (institution_id, id)`, so a holder or type cannot point at another
tenant's group even if application code were wrong. `SET NULL (group_id)` (PostgreSQL 15+, the project runs 16) nulls only the
group column, because `institution_id` is NOT NULL. This is the first `SET NULL` foreign key, so the migration test that forbade
`SET NULL` now allows exactly these two constraints. Prisma cannot express a partial `SET NULL`, so `schema.prisma` has the scalar
columns without a relation; the SQL migration is the source of truth.
### D2. Fixed colour tokens, caller-chosen suggested groups
Eight tokens (`slate, blue, teal, green, amber, orange, red, violet`) are stored, not hex values: the web app maps them to brand
colours. `POST /holder-groups/suggested` takes the names from the caller (validated like any group name, at most 20) instead of
hard-coding presets, so the starter sets (Students/Staff/Alumni, Staff/Doctors/Nurses/Interns) live in the UI and can change
without an API release. Limits: 100 groups per institution, names 1-60 characters, unique case-insensitively.
### D3. Archive blocks every new credential, reissue included
`issueInTransaction` refuses an archived holder with 409 `HOLDER_ARCHIVED`. Reissue and the import and bulk paths use that same
function, so they are blocked too. Safer than leaving a back door; the admin can unarchive first. Existing credentials are
untouched and keep verifying (verification never reads the flag). "Send a new link" is also refused for an archived holder
(409 `HOLDER_ARCHIVED`): it would send mail to someone the institution has put away.
### D4. Default group is applied inside the issuing transaction
The group is set (with a `holder.group_changed` audit entry, `via: default_group`) just before the credential insert, so it
commits or rolls back with the credential. A holder that already has a group keeps it. `POST /holders` takes an optional
`credentialTypeCode` only to look up that default; it is not stored. An explicit `groupId` always wins.
### D5. "Send a new link" refuses before it changes anything
Order: institution active, credential ACTIVE/SUSPENDED, holder not archived, holder has a usable email, delivery queue present,
then the rate limits, then the token is replaced. A refused request never kills the old link and never spends allowance.
Limits (Postgres fixed windows, fail closed, hashed keys): 3 per credential per hour and 60 per institution per hour. The email
is queued after commit through the existing sealed `email.deliver` job. If the queue refuses after commit the old link is already
dead, so the API answers 503 `QUEUE_UNAVAILABLE` ("send again") rather than pretending. The token is returned nowhere, logged
nowhere and not in the audit entry.
### D6. Bulk jobs: the worker drives them through internal API calls
The worker cannot sign (invariant: the API is the only component that unwraps keys). So the job rows live in `bulk_jobs` and
`bulk_job_items` (written only by the API, no worker grant) and the worker calls three internal, service-authenticated routes
(`start`, `items/:holderId`, `finish`) with the same private-listener and shared-secret rules as the import routes. An item runs
in one transaction through `issueInTransaction` (ISSUE) or the "Send a new link" core (NEW_LINKS), then queues card render and
the sealed holder email after commit. Items are idempotent per (job, holder): a processed item answers with its stored result.
A 5xx inside an item (signing, key custody, delivery or limiter unavailable) is rethrown, leaving the item PENDING for a retry;
a 4xx is recorded as SKIPPED (archived, no photo) or FAILED with its fixed code. Job data holds ids, fixed codes and the shared
issue parameters; the queue payload is `{institutionId, jobId}` only. Queue names and the loop are in `docs/api.md`.
### D7. Bulk limits
At most 1000 holders per request (duplicates collapse). The job is validated before it is created (type, attributes against the
type schema, every holder and the group are the caller's, institution active). 20 bulk jobs per institution per hour. Bulk
new-links spends the per-credential allowance only, not the per-institution link allowance, otherwise a 1000-holder job could
never run. Bulk move is synchronous in one transaction: one foreign id is a 404 and nothing moves. The first status of a job whose
queue is not configured stays PENDING (as imports do); a queue that refuses marks the job FAILED and answers 503.
### D8. Export
`GET /holders/export.csv` reuses the list filters, caps at 20 000 rows (400 rather than a silent truncation), is limited to 20 per
institution per hour and audit-logged. Cells starting with `= + - @ TAB CR` get a leading apostrophe against spreadsheet formula
injection. The file starts with a UTF-8 BOM so spreadsheets read accented names. Columns: name, external ID, email, group,
has photo, credential count, archived. No tokens, hashes or keys.
### D9. List semantics
`archived=true` shows only archived holders, `all` both (default `false`). `groupCounts` ignores the group filter but obeys every
other, so each tab shows what clicking it would list. Sort keys are a whitelist mapped to fixed SQL; request text never reaches
`ORDER BY`. The profile history shows only a whitelist of audit metadata keys.
### D10. Test harness
`bulk_job_items` has its own `id` (primary key) with a unique `(job_id, holder_id)`, so the shared cross-tenant harness
(`packages/db/src/testing/harness.ts`) covers all three new tables like every other tenant table.

## Left for later
- The pg-boss producer for `holders.bulk_issue` / `holders.bulk_new_links` and the worker consumer (T-083). Until then
  `buildApp({holderBulk})` is unset and bulk jobs stay PENDING.
- The holder group column in CSV import (T-083) and the web screens (T-084).
