# ADR 0060: import templates, .xlsx input, partial import and problems file (T-086)

Status: accepted. Recommended options taken under the owner's standing permission where T-086 offered a choice.
No change to the signed payload, schema versions, tokens-at-rest rules (ADR 0002), the single-issue code path or any
invariant. The import still only validates and records; the worker still issues one row at a time through the API
(ADR 0033, 0034). Migration: `20261204000000_import_templates_and_partial`.

## Decisions

### D1. .xlsx: a minimal in-repo sheet reader, no library
T-086 allowed "a maintained library pinned in the lockfile, or the worker's existing ZIP handling plus a minimal sheet
reader". Taken: the existing defensive ZIP reader (`import-zip.ts`, now with a `nested` option for `dir/file` names) plus
`import-xlsx.ts`. Reasons: the attack surface of a general spreadsheet library (formula engines, XML entity handling,
macro and external-link parsing, many transitive dependencies) is exactly what we do not want next to a signing service;
what we need is only "the text of the cells of the first sheet", about 300 lines; and the ZIP reader already caps
entry count, declared sizes and inflation. The reader never evaluates anything: `<f>` marks a cell as a formula and its
cached `<v>` is discarded.

Hardening, all covered by tests:
- Total declared uncompressed size capped at 20 MB (`maxXlsxUncompressedBytes`), at most 100 parts, every inflation is
  capped at its declared size and the real size must match (a lying header is `XLSX_INVALID`). The 2 MB upload cap still
  applies, so a 30 MB-of-zeros bomb (about 30 KB compressed) is refused from its headers without inflating (413).
- Macros: refused by part name (`vbaProject.bin`, `macrosheets`, `dialogsheets`, `activeX`, `embeddings`) and by content
  type (`macroEnabled`, `vbaProject`). `.xls`, `.xlsm`, `.xlsb`, `.xltx`, `.xltm`, `.ods` and any OLE (`D0 CF 11 E0`)
  file are refused by extension or magic bytes with one plain message ("save as .xlsx without macros, or CSV").
- File type is decided by extension AND magic bytes: `.xlsx` must start with `PK\3\4`; a ZIP-looking file that is not
  named `.xlsx` is `FILE_TYPE_MISMATCH`; everything else is parsed as CSV exactly as before.
- XML: any `DOCTYPE`/`ENTITY` is refused (no entity expansion, no external entities); only the five predefined and
  numeric character entities are decoded; relationship targets with a scheme (external) are never followed.
- Row/column/cell limits equal the CSV ones. Only the first sheet is read (a second sheet is ignored; tested).
- Dates: a date-formatted numeric cell (built-in date formats or a custom format with d/m/y letters) becomes
  `YYYY-MM-DD`; the 1904 date system is honoured; Excel's phantom 1900-02-29 is not converted.
- A formula cell is a row error `FORMULA_NOT_ALLOWED` "Formulas are not allowed, paste values"; in the header row it is a
  file error. CSV cells that start like a formula keep their existing `FORMULA_PREFIX` row error.

The uploaded workbook is stored under the same private key as a CSV source (`.../source.csv`, content type set to the
real type). The worker never reads that object (rows come from `import_rows.data`), it only deletes it, so no worker change.

### D2. Header matching and standard columns
`resolveHeader` normalises headings (lower case, no spaces, `_`, `-`) and matches attribute labels, attribute keys and the
standard columns. Core aliases are deliberately few (`Full name`, `External ID`, `Email`, `Credential type`,
`Expiry date`/`Expires at`, `Group`) so that a type attribute named `name`, `id` or `type` is never swallowed. An
unknown heading is a warning and the column is ignored (the old file error `UNKNOWN_COLUMN` is gone); a column given
twice is `DUPLICATE_COLUMN`; missing required columns are one `MISSING_COLUMN` error naming all of them. Values in an
ignored column are never read, so they cannot cause a row error.

### D3. The type comes from the import form, not the file
The template is per type and has no "Credential type" column, so the start request takes `?credentialType=<code>`.
A file that still has the column keeps working and a row's own value wins; a missing column without the parameter is
the file-level error "Credential type". Alternative (a hidden type column in the template) was rejected: it invites
editing the one value that must not change.

### D4. Per-row preview
`status` is `READY` (no problem), `NO_PHOTO` (the only problem is the missing photo) or `ERROR`. `line` is the
spreadsheet row (header = 1) and all "row N" texts use it ("Same ID as row 2"), while `row` stays the data row index used
by the batch and the worker. Counts: `{rows, ready, needFixing, missingPhoto}`; the old `validRows`/`errorRows` are kept
(`errorRows` = needFixing + missingPhoto) so existing callers do not break. Archived holders are a row error
("Holder is archived"), caught at preview instead of at issue time. Row and file messages may echo a value from the file
(a file name, a column heading, an ID or a group name); they are returned only to the admin who uploaded it and are never
logged and never put in the audit entry.
The downloadable template's example row begins `Example: `; leaving it in is the row error `EXAMPLE_ROW`, so a stray
example can never become a holder. Expiry dates are accepted as `YYYY-MM-DD` (midnight UTC, what spreadsheets give).

### D5. Partial import records everything
`rowsToImport=ready` inserts every row: READY rows as PENDING, the others as the new `import_row_status` value
`SKIPPED` with `data = {}`, the plain-language problem in `error`, and the original cells in the new `import_rows.original`.
`import_batches.skipped_rows` and `import_batches.columns` (the original header) are new too. The worker processes only
PENDING rows (it already did) and the internal start route no longer returns SKIPPED rows. `all` (the default) keeps the
old rule: any problem is 422 and nothing is written. Audit `import.created` gains `skippedRows`, `rowsToImport`,
`sourceKind`. Groups to create are counted from READY rows only.

### D6. Problems file, same protection as the holders export
`POST /credentials/import/:id/problems.csv` (not GET): it writes an audit entry and uses quota, so it needs the CSRF header
(a GET could be triggered cross-site under SameSite=Lax); `GET` answers 405 with `Allow: POST`, as in ADR 0059. Contents:
original header + cells of every SKIPPED and worker-failed (ERROR) row + `Problem`. Every cell goes through the holders
export's `csvCell` (apostrophe before `= + - @ TAB CR`). A separate limiter family (60/hour per institution) keeps downloads
from using the import quota. Cross-tenant and unknown ids are 404.

### D7. History and live counts
`GET /credentials/import` pages with `limit`/`offset` like the holders list. `issued/skipped/failed/pending` and the status
endpoint's `counts` are counted from `import_rows` at read time, not from the batch's cached counters (which the worker
only refreshes at finish), so a reopened page shows true progress. Progress already continues without the page (a
worker job); nothing client-side is needed. "Created by" is the admin's display name from the same tenant.

## Consequences
- Requests that used to fail with `UNKNOWN_COLUMN` now succeed with a warning; two tests were updated for that.
- The import rate limit in `credential-import.test.ts` was raised for the shared app (30 per hour was reached by the added sends).
- Stored `original` cells hold the same personal data as `data` and follow the same retention (none yet; a purge job
  belongs with the retention work, not here). To limit what is kept, `original` is cleared when a row is imported
  successfully; it stays only for SKIPPED and ERROR rows, which is all `problems.csv` needs.
- Retention: there is no purge job in the MVP, so `original` cells of SKIPPED/ERROR rows and the uploaded source object stay
  until a retention job exists. Follow-up: a scheduled purge (for example 30 days after the batch finishes) that nulls
  `import_rows.original` and deletes the stored source file.
- Style hardening: a custom number format longer than 255 characters is refused (`XLSX_INVALID`); the date test is a
  linear scan (no regex) evaluated once per format id.
