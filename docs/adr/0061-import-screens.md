# ADR 0061: import screens (T-087)

Status: accepted. Recommended options taken under the owner's standing permission. Web only: no API, signing,
payload or invariant change. Builds on ADR 0033 and 0060.

## Decisions

### D1. Photo thumbnails come from the ZIP in the browser, with a minimal reader
`apps/web/src/lib/zip-reader.ts` reads the ZIP central directory and inflates single entries with
`DecompressionStream('deflate-raw')`. The ZIP is never uploaded for the preview (the dry run still uploads it, as the
API needs it to match photos, but the thumbnails are made locally). Caps: 5000 entries, 5 MB per photo (declared and
inflated), 50 MB ZIP. ZIP64, encrypted entries, unknown methods, missing `DecompressionStream` or any error mean "no
thumbnail": an initials placeholder is shown, never an error. Object URLs are revoked on unmount. No library.
CSP is unchanged (`img-src` already allows `blob:`).

### D2. The API does not send name or ID per preview row
The T-086 preview rows carry `line`, `status`, `photoFile` and messages but not the holder's name or external ID. The
screen shows `fullName` / `externalId` when present, else "Row N" and the ID taken from the matched photo's file name.
Requested from `igaro-api`: add `fullName` and `externalId` to each preview row (the person already supplied them in the
file, so nothing new is exposed).

### D3. The real run always sends `rowsToImport=ready`
Step 2 shows what will be left out, so the person's "Import N ready rows" means exactly that. The rows left out are
recorded as skipped and come back through "Download rows to fix" (POST `problems.csv`, with CSRF).

### D4. Templates are fetched as blobs, not linked
`api.getFile` (same-origin GET with credentials) so errors show as messages and no URL with a session is ever exposed.

### D5. Past imports reuse the result view
"View" on a past import loads that batch into the same progress/result screen (polling if it is still running), so
there is one place that explains an outcome. Link targets for step 4 are the credentials list and the holders page
(no per-batch filter exists yet).

### D6. Spreadsheet row count
For `.csv` the row count is counted in the browser (quote aware). For `.xlsx` it is not read in the browser (no
spreadsheet parser in the web app, same reasoning as ADR 0060 D1); the file size is shown and the count appears after
"Check files".
