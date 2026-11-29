# ADR 0050: Card and certificate design (T-068)

Status: accepted (recommended options taken under the owner's standing permission)

## Decisions
- Template-only change in `apps/worker/src/card-template.ts`. Nothing new is signed; everything shown comes from the signed payload, the credential type definition, or the institution header already shown.
- Certificate: centred header (logo, institution, title), large holder name, credential type as the award, programme line, "Awarded on <issuedAt date>", and the line "Signed digitally by <institution name>".
- Programme is the first non-empty attribute whose key is programme/program/course/degree; it is shown prominently and not repeated in the detail list. No match: the line is omitted ("holds" wording).
- Photo frame is a fixed 4:5 box, `object-fit: cover`, top-anchored.
- Certificate lists at most 6 further attributes (ID card still 8) to keep the layout readable; the verify page shows the full record.

## Known limits (reviewer Low findings)
- The signature line uses the institution's current name, not a signed value. Same value the header already used.
- "Awarded on" is `issuedAt`.
