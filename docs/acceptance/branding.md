# Branding studio acceptance (T-075..T-078, ADR 0052)

Traceability to white paper section 15: "The institution admin logs in and customises branding" (B1-B14, B16-B22);
"issues a credential with ... a QR code" and "Scanning the QR code shows VERIFIED" (B14, B15, B20, B21); "Editing any signed
field ... VERIFICATION FAILED" (B15); "Institution A cannot read or change Institution B's data" (B23, B24); audit chain
(B16, B18, B25); "No private key, salt or token appears in any log" (B26). Owner rules for T-074..T-078 in docs/plan.md.

## Theme (T-075, T-078)
- B1. Given an institution admin, when they PATCH `/institution/theme` with five valid colours and two listed fonts, then GET
  returns them lower-cased, one `theme.updated` audit entry exists, and a card re-render of the institution's ACTIVE
  credentials is queued.
- B2. Given `textColor` `#777777` and `backgroundColor` `#ffffff` (4.48:1), when patched, then 400 `LOW_CONTRAST` and nothing
  changes; with `#767676` (4.54:1) it succeeds.
- B3. Given an existing institution before the migration, then after it `primaryColor`/`secondaryColor` are unchanged, the
  new fields hold the ADR 0052 defaults, and its cards render without error.
- B4. Given a font id not in the list, or a colour like `red` or `#FFF`, then 400 (`UNKNOWN_FONT`, `INVALID_COLOR`).
- B5. Given a published design using `theme.text` on `theme.background`, when a theme change would drop that pair under
  4.5:1, then 409 `THEME_BREAKS_DESIGN` with the design and element ids.
- B6. Given a READY LOGO_DARK asset, when set as `logoDarkAssetId`, then cards and the holder page use it on dark fills.

## Uploads (T-075, T-076)
- B7. Given a PNG, JPEG, WebP, SVG and (for BACKGROUND) a PDF, when uploaded, then each is 202 PROCESSING and becomes READY
  with a PNG of the exact canvas size (CR80 landscape 1082 x 709 incl. bleed, A4 landscape 3508 x 2480), the source object is
  gone, the output has no metadata chunks, and no response contains a storage key.
- B8. Given a renamed file (`.png` that is a GIF, `.pdf` that is a DOCX), a PSD, an AI file without PDF compatibility or a
  CDR, then 415 `UNSUPPORTED_DESIGN_FILE` with the "export as PDF or PNG" message.
- B9. Given an SVG with `<script>`, an `onload` attribute, `<foreignObject>`, an external `href`, a `data:` URI, a CSS
  `url(https://...)`, or an XXE / billion-laughs DOCTYPE, then it becomes REJECTED `SVG_UNSAFE` and the worker made no
  network request (request-interception counter is 0, a local listener receives nothing).
- B10. Given a PDF with document JavaScript (`/OpenAction /JS`), a `/Launch` action and an embedded file, then no script
  runs and no request leaves the worker; either page 1 is rasterised (READY) or it is REJECTED, never anything else kept.
  Given an encrypted PDF, then REJECTED `PDF_ENCRYPTED`.
- B11. Given an 11 MB file, then 413; a PNG declaring 7000 x 100 px or 8000 x 8000 px, then 400 `IMAGE_TOO_LARGE` before
  decoding; a decompression-bomb PDF, then REJECTED `PDF_TOO_COMPLEX` within 30 s and the worker keeps running.
- B12. Given a background image containing a QR code, then REJECTED `ASSET_CONTAINS_QR`.

## Designs, QR and rendering (T-075, T-077, T-078)
- B13. Given a draft template without a QR, with two QRs, with the QR on the back, or with an element outside the canvas,
  then save is 400 `INVALID_TEMPLATE` with the matching `details` code. Given a template with `__proto__`, an unknown
  property, `NaN`/`1e400`, a colour `#fff;background:url(x)` or a `text` containing `https://` or `evil.example`, then 400.
- B14. Given a draft whose QR box is 19.9 mm, overlaps another element by 0.1 mm, is 0.5 mm from the edge, is coloured
  `#aaaaaa`, or whose holder name is 5.5 pt, then save succeeds with `warnings` and publish is 409 `DESIGN_NOT_PUBLISHABLE`
  naming each failure; at 20 mm, touching edges, `#000000` and 6 pt it publishes.
- B15. Given a published custom design (with background), when an ACTIVE credential is re-rendered, then the QR decoded from
  the PNG and from the PDF equals `<VERIFY_BASE_URL>/v/<verification_token>` exactly, the verification token, payload,
  `dataHash` and signature in the DB are byte-identical to before, verification returns VERIFIED, and tampering a signed field
  still returns VERIFICATION FAILED.
- B16. Given publish, then exactly one PUBLISHED row exists for the slot, the previous one is ARCHIVED, a
  `card_design.published` audit entry carries the `templateSha256` that equals SHA-256(JCS(template)), and one `card.render`
  job per ACTIVE credential in scope is queued (publishing twice quickly does not double them). SUSPENDED, REVOKED,
  SUPERSEDED and expired credentials are not rendered; reinstating a suspended one queues its render.
- B17. Given revert, then the slot falls back (type -> kind -> built-in), cards re-render with it, and revert again returns
  `reverted: false` without an audit entry.
- B18. Given an UPDATE of a PUBLISHED or ARCHIVED design's template, or a DELETE of one, run directly as the API role, then
  the database refuses it.
- B19. Given each of the six built-in layouts, then it passes publish validation and a snapshot test, and the default
  render (no design published) matches the ADR 0050 look.
- B20. Given a preview request, then the image carries the "SAMPLE - NOT VALID" watermark and sample data only, its QR is
  NOT_FOUND when verified, and the preview is gone after 1 hour.
- B21. Given the public verification page of a REVOKED credential of an institution whose primary colour is green, then the
  result banner uses the fixed iGARO red, and only the header uses the institution theme.
- B22. Given the dashboard studio, then the editor is operable by keyboard (move/resize with arrow keys), works at 768 px
  width, and Publish is disabled while the shared validator reports a QR warning.

## Tenancy, audit and logs
- B23. Given institution A's session, when it reads, updates, publishes, previews or deletes any of B's designs, assets or
  previews by id, or references B's asset id or B's credential type id inside a template or theme patch, then 404 every
  time, with the same body as an unknown id, and nothing of B changes (automated, API and RLS level).
- B24. Given a platform admin session, then every branding route answers 403.
- B25. Given every branding mutation in B1-B17, then exactly one audit entry is appended per change and `verify-chain`
  stays valid.
- B26. Given the logs of a full studio run, then no storage key of an original upload, signed URL, verification token,
  holder token or salt appears, and asset filenames do not appear in logs or audit metadata.
