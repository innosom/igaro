# ADR 0065: Overview page (T-094)

Status: accepted (recommended option taken under the owner's standing permission)

## Decisions
- **Layout order.** Quick actions sit in the title row; status tiles span the full width; below, two columns on desktop (left: Needs your attention, Recent activity; right: Getting started, Scan activity). On a phone it is one column in that DOM order, so attention comes first.
- **Old "Recent credentials" table removed.** "Recent activity" (from `/overview`) replaces it; the credentials list is one tap away from the tiles.
- **Scan chart.** 30 plain divs in Garo Amber (no chart library), hidden from assistive technology, with a visually hidden table of the same 30 days. Heights scale to the busiest day; a non-zero day is never shorter than 4 percent. With zero scans in 30 days the chart is replaced by an empty-state message.
- **Kit pills.** Revoked, suspended and expired use the T-091 status badge images (alt text is the word); the tiles keep the existing status chips.
- **Hide this.** Posts the dismiss, then hides the card locally and reloads; on failure the card stays and an error shows. The card also disappears when all six steps are done.
- **Filtered links.** The target pages did not read these filters, so: `/dashboard/holders?photo=missing` now works (the holders page reads it on mount). `/dashboard/credentials?status=ACTIVE&expiring=30` and `/dashboard/import?batch=<id>` are linked as planned but the pages ignore the extra parameter for now (the status filter works; the batch is not yet opened). Follow-up for a later task.
- **Wording.** The signing-key line says "N months old" using `floor(ageDays / 30)`.
- **Recent activity time** is shown in UTC using the existing `formatDateTime`.
