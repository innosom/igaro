# ADR 0071: Holder names wrap before they are cut (T-112)

Status: accepted. Recommended option taken under the owner's standing permission.

## Decision
- Every `holderName` element is placed with `wrapName: true` and `maxLines >= 2` (layout engine, so built-ins and custom designs behave alike).
- Fit order, in the worker fitter (`FIT_SCRIPT`) and in the studio preview (`fitName`): one line shrunk from the designed size down to the floor (larger of 5 pt and 60 %); then 2 lines, then 3 ... up to `maxLines`, each shrunk the same way. Lines break only at spaces. A name that still does not fit is clamped with an ellipsis (names over about 60 characters).
- `id-classic` and `id-band` name boxes are 9 mm high with `maxLines: 3` (the next row starts at the box bottom), so a 60-character name fits without an ellipsis.
- The floor is unchanged (60 %), so legibility rules stay as in ADR 0052. No automatic re-render beyond what a design change already triggers.

## Consequences
Snapshots of the built-in layouts changed. The preview estimates glyph widths, so it can wrap a name one word differently from the real render; the Exact preview button remains authoritative.
