# ADR 0052: Institution branding studio (T-074)

Status: accepted. Every decision below is the recommended option, taken under the owner's standing permission.
Refines ADR 0008 (profile, logo), ADR 0028 (card render), ADR 0049 (print PDFs, bleed) and ADR 0050 (default layouts).
Implemented by T-075 (API, data, shared package), T-076 (uploads), T-077 (renderer, re-render), T-078 (dashboard).

## Context
The owner wants every institution to use its colours fully, change how its ID card and certificate look, and upload its
own design in several file types. Today an institution has two colours, a card title and a PNG/JPEG logo, and the worker
draws one fixed layout per kind (ADR 0050). Branding is outside the signed payload (invariant 1), so none of this may
change what is signed, the verification token, the QR content or the verification result.

## Fixed rules (apply to every decision below)
- R1. Nothing here enters `igaro.credential.v1`. A design, theme or uploaded file changes only pixels. No new `schemaVersion`.
- R2. The QR always encodes exactly `<VERIFY_BASE_URL>/v/<verification_token>`, built by the renderer (`assertVerifyUrl`,
  ADR 0028). A template has no field that sets, adds to or replaces QR content. Re-rendering never changes a token.
- R3. Every new table is tenant-scoped (`institution_id`, RLS ENABLE + FORCE, session-derived scope). Another tenant's
  design, asset or preview id is the same `404 NOT_FOUND` as an unknown or malformed id.
- R4. Every state change (theme, asset upload/delete, design create/update/discard/publish/revert) writes one audit entry in
  the same transaction, on the institution's chain. Previews are not audited (no state change).
- R5. The verification result (status banner, badge, result words, proof panel) is never themed. Institution branding is
  limited to the header area of `/v/:token`, the holder page `/h/:token`, cards, certificates and holder emails. The iGARO
  dashboard keeps the iGARO brand.
- R6. Templates are data, not code: a closed JSON schema, fixed data bindings, no expressions, HTML, CSS, URLs or scripts.

## (a) Institution theme

### Fields
| Field | Type | Default for existing rows (migration) |
|---|---|---|
| `primaryColor` | `#rrggbb` lower-case (existing column) | unchanged |
| `secondaryColor` | `#rrggbb` (existing column) | unchanged |
| `accentColor` | `#rrggbb` | the row's `primaryColor` |
| `textColor` | `#rrggbb` | the row's `secondaryColor` if it reaches 4.5:1 on `#ffffff`, else `#111111` |
| `backgroundColor` | `#rrggbb` | `#ffffff` |
| `headingFont` | font id (below) | `noto-sans` |
| `bodyFont` | font id | `noto-sans` |
| logo | existing `logo_key` | unchanged |
| dark logo (light-on-dark variant) | new `logo_dark_key`, nullable | null |

Columns: `accent_color`, `text_color`, `background_color` (CHECK `^#[0-9a-f]{6}$`), `heading_font`, `body_font` (CHECK in the
font-id list), `logo_dark_key` (nullable). Column-level UPDATE grant for the API role on these columns only.
`PATCH /institution` keeps accepting `primaryColor` and `secondaryColor` (same columns) for compatibility.

### Contrast
- Formula: WCAG 2.x relative luminance on 8-bit sRGB, ratio `(L1 + 0.05) / (L2 + 0.05)`, compared UNROUNDED. One
  implementation in the shared package (below), used by API, worker and web so they always agree.
- Blocking (400 `LOW_CONTRAST`): `textColor` on `backgroundColor` under 4.5:1.
- Not blocking (returned as `warnings`): `primaryColor`, `secondaryColor` or `accentColor` under 3:1 against `backgroundColor`
  (non-text contrast).
- Text drawn on a theme colour fill (header bar, colour band) uses the "on-colour": `#000000` or `#ffffff`, whichever has the
  higher ratio. That is at least 4.58:1 for any colour, so no fill colour is ever refused.
- A theme change is refused with 409 `THEME_BREAKS_DESIGN` (list of design ids and failing element ids) if any PUBLISHED design
  of the institution would fail the publish rules with the new theme (designs may reference theme colours).

### Fonts
Ten bundled open-licence fonts, regular (400) and bold (700), shipped with the app (licence files included), never fetched at
runtime; CSP is not widened for the web pages (`next/font/local`); the card renderer embeds them as `data:` fonts
(the card document CSP gains `font-src data:`, nothing else).

| id | Family | Licence | Notes |
|---|---|---|---|
| `montserrat` | Montserrat | OFL-1.1 | |
| `inter` | Inter | OFL-1.1 | |
| `roboto` | Roboto | OFL-1.1 / Apache-2.0 | ship the licence of the bundled release |
| `lato` | Lato | OFL-1.1 | |
| `open-sans` | Open Sans | OFL-1.1 | |
| `poppins` | Poppins | OFL-1.1 | |
| `noto-sans` | Noto Sans | OFL-1.1 | default; widest Latin/Cyrillic/Greek coverage |
| `merriweather` | Merriweather | OFL-1.1 | serif |
| `playfair-display` | Playfair Display | OFL-1.1 | serif, certificates |
| `amiri` | Amiri | OFL-1.1 | Arabic |

Fallback chain everywhere: chosen font, then `noto-sans`, then `amiri` (so Arabic names render whatever font is chosen).
Emails cannot embed fonts reliably (ADR 0048: nothing remote): they use the family name followed by a system sans-serif stack.

### Logos
- Logo and dark logo are set from processed design assets (section d): `PATCH /institution/theme {logoAssetId, logoDarkAssetId}`
  with a READY asset of purpose `LOGO` / `LOGO_DARK`. The API copies the asset's output key into `logo_key` / `logo_dark_key`.
  Output keys stay under `institutions/<id>/logo/` and `institutions/<id>/logo-dark/`, so the ADR 0028 prefix check and the
  mail logo rule (ADR 0048) keep working unchanged. `null` clears.
- The existing `POST /institution/logo` (PNG/JPEG, synchronous) stays as is.
- Where a logo sits on a fill whose luminance is under 0.179 (dark), the dark logo is used if present.

### Where the theme applies
Cards and certificates (through designs), the header of `/v/:token` and the holder page (colours, heading/body font; the
result banner and status badges keep the fixed iGARO status colours, R5), holder delivery emails (colours, logo). The
`institution` object in `GET /verify/:token` and `GET /holder/:holderToken` gains `accentColor, textColor, backgroundColor,
headingFont, bodyFont` (additive; still `null` for NOT_FOUND and VERIFICATION_FAILED, so a failed result shows the iGARO look).

## (b) Card designs

### Shared package
New workspace package `packages/card-design` (pure TypeScript, no I/O): template schema and validator, contrast maths, font
list, the six built-in layouts, sample data, and the layout engine (template + theme + data -> positioned boxes in mm). The API
validates with it, the worker renders with it and the web editor previews and warns with it, so the three cannot drift.
T-075 creates it (schema, validation, built-ins, fonts, contrast); T-077 adds the layout engine and HTML output; T-078 reuses
both. It uses `packages/core` only for `canonicalize` and SHA-256. It never sees a token other than the finished verify URL.

### Scope and resolution
A design targets a slot: `(institution, kind)` or `(institution, kind, credentialTypeId)`. The type-specific slot is an
optional override (e.g. a different staff card). When rendering a credential: PUBLISHED design of its type, else PUBLISHED
design of its kind, else the built-in default of its kind. The type's kind must equal the design's kind.

### Built-in layouts (3 per kind)
`id-classic` (CR80 landscape, the ADR 0050 look; default for ID_CARD), `id-band` (CR80 landscape, colour band left),
`id-portrait` (CR80 portrait); `cert-classic` (A4 landscape, the ADR 0050 look; default for CERTIFICATE), `cert-modern`
(A4 landscape, side band), `cert-portrait` (A4 portrait). They are templates in the package, use theme references only, and a
test proves each passes the publish rules with the default theme and with every theme the migration can produce.

### Template format `igaro.card-design.v1`
Stored as JSONB in `card_designs.template`. `templateSha256` = lowercase hex SHA-256 of the RFC 8785 (JCS) canonical UTF-8 bytes
of the template (`packages/core` canonicalize). It is not signed and not used for verification; it pins in the audit log
exactly what was published. Any incompatible change to the format needs `igaro.card-design.v2`; v1 rows stay readable.

Units: lengths in millimetres from the top-left corner of the trim box, JSON numbers, finite, 0 to 1000, at most 2 decimals
(0.01 mm). Font sizes in points, 4 to 96, at most 1 decimal. Colours: `#rrggbb` lower-case, or a theme reference
`theme.primary | theme.secondary | theme.accent | theme.text | theme.background`. Objects are closed: an unknown property, a
missing required property, `__proto__`/`constructor`/`prototype` keys, duplicate keys, non-finite numbers are all 400.

```
Template = {
  "schema": "igaro.card-design.v1",
  "canvas": "CR80_LANDSCAPE" | "CR80_PORTRAIT" | "A4_LANDSCAPE" | "A4_PORTRAIT",
  "front": Side,
  "back": Side | null                     // CR80 only; must be null for A4
}
Side = {
  "backgroundColor": Colour,
  "backgroundAssetId": uuid | null,       // READY BACKGROUND asset of the same institution and canvas
  "elements": Element[]                   // 0..80; array order = z-order; the QR is always drawn last
}
Element = {
  "id": string /^[a-z0-9-]{1,40}$/,       // unique within the template
  "type": ElementType,
  "x": mm, "y": mm, "width": mm, "height": mm,   // box fully inside the trim box; width, height > 0
  "hidden": boolean,                      // default false; never true for qr and verifyNotice
  ...type-specific properties
}
```
Canvas trim sizes (mm): CR80_LANDSCAPE 85.6 x 54, CR80_PORTRAIT 54 x 85.6, A4_LANDSCAPE 297 x 210, A4_PORTRAIT 210 x 297.
ID_CARD designs use CR80 canvases; CERTIFICATE designs use A4 canvases (400 `CANVAS_KIND_MISMATCH`).

Element types and their data source (fixed; nothing else is reachable):
| type | Content | Extra properties |
|---|---|---|
| `logo` | institution logo (or dark logo) | `variant: "default" \| "dark"`; drawn `contain`; omitted if none |
| `institutionName` | institution name | Text |
| `cardTitle` | institution `cardTitle` | Text |
| `typeName` | credential type name (ADR 0044 rules) | Text |
| `holderName` | signed `holder.fullName` | Text |
| `idNumber` | signed holder external id | Text, `label: string \| null` |
| `credentialNumber` | signed `credentialNumber` | Text, `label` |
| `attribute` | one signed attribute | Text, `key` (`^[a-z][A-Za-z0-9]{0,49}$`), `showLabel: boolean`; omitted if absent |
| `attributeList` | signed attributes, label: value lines | Text, `exclude: key[]` (max 30), `max: 1..30` |
| `issuedAt` / `expiresAt` | signed dates | Text, `label`, `dateFormat: "YYYY-MM-DD" \| "DD/MM/YYYY" \| "D MMMM YYYY"`; `expiresAt` omitted when null |
| `signedBy` | "Signed digitally by <institution name>" (ADR 0050) | Text |
| `verifyNotice` | "Verify only at <VERIFY_BASE_URL host>" (fixed wording) | Text |
| `text` | static institution text | Text, `content` 1..300 chars, no control/bidi characters, no URL or domain-like token (400 `TEXT_CONTAINS_URL`) |
| `photo` | holder photo, only if its hash equals the signed `photoSha256` (ADR 0028) | `frame: "rect" \| "rounded" \| "circle"`, `borderColor: Colour \| null`; box ratio 4:5 (height = width x 1.25 +/- 0.1 mm), cover, top-anchored |
| `qr` | the verify URL (R2) | `color: Colour` (default `#000000`); box square; quiet zone of 4 modules drawn INSIDE the box on an opaque `#ffffff` tile |
| `rect` | shape | `fill: Colour \| null`, `stroke: Colour \| null`, `strokeWidth` 0.1..5 mm, `radius` 0..20 mm |
| `line` | shape | `orientation: "horizontal" \| "vertical"`, `color`, thickness = height (horizontal) or width (vertical), 0.1..5 mm |

Text properties: `font: fontId | "heading" | "body"`, `size` (pt), `weight: 400 | 700`, `color`, `align: "left" | "center" |
"right"`, `verticalAlign: "top" | "middle" | "bottom"`, `uppercase: boolean`, `fill: Colour | null` (box background),
`maxLines: 1..5`. `label` strings: 0..60 chars, same character rules as `text`. Rendering: every value is escaped (ADR 0028
`esc`), text shrinks to fit its box down to the larger of 5 pt and 60 % of `size`, then truncates with an ellipsis.

Other limits: template JSON at most 64 KiB; at most 80 elements per side; object depth fixed by the schema.

### Validation: on save (400 `INVALID_TEMPLATE`, `details: [{path, code}]`)
Schema and limits; boxes inside the trim box; unique ids; canvas matches kind; `back` only for CR80; exactly one `qr` in the
whole template, on `front`, square, not hidden (`QR_COUNT`, `QR_ON_BACK`, `QR_NOT_SQUARE`, `HIDDEN_REQUIRED`); exactly one
`verifyNotice`, not hidden; photo ratio; known font ids; every asset id is a READY asset of this institution with the right
purpose and canvas (`ASSET_NOT_FOUND`, `ASSET_NOT_READY`, `ASSET_CANVAS_MISMATCH`); for a type-scoped design every `attribute`
key exists in that type (`UNKNOWN_ATTRIBUTE`); `text` without URLs. A draft that passes these is saved; publish-rule failures
are returned as `warnings` so the editor can show them while the admin works.

### Validation: on publish (409 `DESIGN_NOT_PUBLISHABLE`, `details`)
- `QR_TOO_SMALL`: QR box (symbol + quiet zone) under 20 mm.
- `QR_OVERLAP`: any other non-hidden element's box intersects the QR box (touching edges is allowed).
- `QR_TOO_CLOSE_TO_EDGE`: QR box less than 1 mm from the trim edge.
- `QR_LOW_CONTRAST`: QR `color` under 4.5:1 against `#ffffff` (this also forbids inverted QRs).
- `NOTICE_NOT_WITH_QR`: `verifyNotice` not on the same side as the QR.
- `REQUIRED_ELEMENT_MISSING`: `holderName`, `credentialNumber` (both kinds) and `photo` (ID_CARD front) must be present and visible.
- `FONT_TOO_SMALL`: `holderName`, `credentialNumber`, `verifyNotice` under 6 pt; any other text under 5 pt.
- `LOW_CONTRAST`: a text element's colour under 4.5:1 against its effective background: its own `fill`; else the topmost
  `rect` below it with a `fill` whose box contains the text box; else, with a background asset, the WORST case of the asset's
  luminance grid cells under the box (both the cell minimum and maximum luminance are checked); else the side `backgroundColor`.
- The institution is ACTIVE (`INSTITUTION_SUSPENDED` 409 otherwise; a suspended tenant cannot re-make its cards).

## (c) Versions, publish, revert, existing cards

### Table `card_designs`
`id uuid`, `institution_id`, `kind credential_kind`, `credential_type_id uuid NULL` (composite FK with `institution_id`, so a
design cannot point at another tenant's type), `version int` (per slot, from 1, assigned under the slot lock), `status
card_design_status` (`DRAFT | PUBLISHED | ARCHIVED`), `revision int` (draft edit counter for optimistic concurrency),
`template jsonb`, `template_sha256 char(64)`, `created_by`, `created_at`, `updated_at`, `published_by`, `published_at`,
`archived_at`. At most one DRAFT and one PUBLISHED per slot (partial unique indexes on `(institution_id, kind,
coalesce(credential_type_id, nil uuid))`). DB trigger: PUBLISHED and ARCHIVED rows are immutable except the transitions
DRAFT -> PUBLISHED and PUBLISHED -> ARCHIVED; only DRAFT rows may be deleted. ARCHIVED (beyond T-075's DRAFT/PUBLISHED) keeps
the history so an earlier version can be copied into a new draft.

### Flow
- Create: a new DRAFT from a built-in layout, from any version of the same slot, or from a full template. 409 `DRAFT_EXISTS`
  if the slot already has one.
- Update: replace the draft's template with `expectedRevision`; 409 `REVISION_CONFLICT` if another tab saved first. Explicit
  "Save draft" only, no autosave (each save is an audit entry).
- Discard: delete the DRAFT row (audited).
- Publish: in one transaction under the slot lock, validate publish rules, current PUBLISHED -> ARCHIVED, DRAFT -> PUBLISHED.
- Revert to default: current PUBLISHED -> ARCHIVED; the slot then resolves to the kind design or the built-in default.
  Idempotent (`reverted: false` when nothing was published). Copying an ARCHIVED version into a draft and publishing it is
  how an admin goes back to an earlier design.

### Existing cards
- A design only changes pixels; every card, old or new, still verifies, because the QR and token are unchanged (R1, R2).
- On publish, revert and a theme change that affects rendering (colours, fonts, logos, card title), the API enqueues one
  fan-out job `card.rerender_scope {institutionId, kind | null, credentialTypeId | null}` (ids only; singletonKey
  `card.rerender:<institutionId>:<kind|*>:<typeId|*>`). The worker pages through the scope's ACTIVE, unexpired credentials
  (for a kind publish it skips types that have their own published design) and enqueues `card.render` per credential with the
  existing singletonKey `card.render:<credentialId>`, so repeated publishes collapse. Renders always use the design published
  at render time, not at issue time.
- The old card files stay downloadable until the new render overwrites them (same object keys, ADR 0028). PNG and PDF are
  written by the same job; a short window where one is newer is accepted.
- SUSPENDED credentials are not rendered (ADR 0028 skips non-ACTIVE); `POST /credentials/:id/reinstate` now enqueues a
  `card.render` after commit, so a reinstated card picks up the current design.
- Cards already printed or saved by holders are not recalled; they keep verifying.
- Back side: the PDF gets a second page when `back` is set; `card.png` stays the front. No back PNG endpoint in the MVP.
- Bleed (ADR 0049, `CARD_BLEED_MM`): filled with the side's background image (rasterised with 3 mm bleed) or `backgroundColor`,
  replacing the primary-colour fill.

### Preview
`POST /institution/card-designs/preview` renders any template that passes save validation with fixed sample data from the
package (name "Alex Sample", number `SAMPLE-0000`, placeholder silhouette photo, sample attribute values from the type
definition, QR encoding `<VERIFY_BASE_URL>/v/AAAAAAAAAAAAAAAAAAAAAA`, which is NOT_FOUND) and a fixed diagonal "SAMPLE - NOT
VALID" watermark, so a preview can never pass for a card. No real holder data is used. Rendering is asynchronous in the worker
(`card.preview {institutionId, previewId}`, template kept in a tenant-scoped `card_design_previews` row, not in the job);
output at `institutions/<id>/design-previews/<previewId>.png` (and `-back.png`), deleted with the row after 1 hour by the
worker. The dashboard's live preview while dragging uses the package layout engine in the browser and is approximate; the
preview endpoint is the exact render.

## (d) Uploads

### Accepted types (decided from magic bytes; file name and client content type ignored)
| Type | Detection | Purposes |
|---|---|---|
| PNG | `89 50 4E 47 0D 0A 1A 0A` at 0 | LOGO, LOGO_DARK, BACKGROUND |
| JPEG | `FF D8 FF` at 0 | LOGO, LOGO_DARK, BACKGROUND |
| WebP | `RIFF` at 0 and `WEBP` at 8 | LOGO, LOGO_DARK, BACKGROUND |
| SVG | valid UTF-8; after optional BOM and whitespace, `<?xml` or `<svg`; root element `svg` in the SVG namespace | LOGO, LOGO_DARK, BACKGROUND |
| PDF | `%PDF-` at 0 | BACKGROUND only |

Everything else (GIF, BMP, TIFF, HEIC, EPS, PSD, CDR, DOCX, ...) is 415 `UNSUPPORTED_DESIGN_FILE` with the message "This file
type is not supported. Export your design as PDF or PNG and upload that file." An Illustrator file saved PDF-compatible
starts with `%PDF-` and is processed as a PDF; that is intended.

### Two-stage handling
1. API (`POST /institution/design-assets`, T-075): one multipart file, purpose and canvas in the query (no text fields,
   ADR 0008), magic-byte check, at most 10 MB (`DESIGN_ASSET_MAX_BYTES`), raster header dimensions at most 6000 x 6000 px and
   36 MP, then stores the bytes privately at `institutions/<id>/design-assets/<assetId>/source` (quarantine), inserts a
   `design_assets` row with status `PROCESSING` and enqueues `design.asset.process {institutionId, assetId}` (ids only). 202.
2. Worker (T-076): reads the source, processes it in a fresh locked-down headless Chrome (JS disabled except the bundled
   PDF harness below, request interception, `--host-resolver-rules`, sandbox required in production, ADR 0028), writes the
   PNG output, deletes the source in every outcome, and sets `READY` or `REJECTED` with a fixed `rejectionCode`
   (`IMAGE_INVALID`, `IMAGE_TOO_LARGE`, `SVG_INVALID`, `SVG_UNSAFE`, `PDF_INVALID`, `PDF_ENCRYPTED`, `PDF_TOO_COMPLEX`,
   `ASSET_CONTAINS_QR`). Parser error text is never stored or returned. The original is never served.

### Safety rules
- Every upload is re-encoded: rasters are decoded and redrawn by Chrome and saved as a fresh PNG, so EXIF/XMP/ICC text,
  trailing data and polyglot payloads do not survive. Animated images keep the first frame.
- SVG: at most 1 MB, nesting depth 50, 10 000 nodes. Rejected (`SVG_UNSAFE`): DOCTYPE or ENTITY declarations, processing
  instructions other than the XML declaration, `script`, `foreignObject`, `iframe`, `embed`, `object`, `image`, `feImage`,
  `animate*`/`set`, any `on*` attribute, any `href`/`xlink:href` that is not a same-document `#fragment`, any `url(` other than
  `url(#fragment)`, `@import`, `data:` or `javascript:` anywhere. Sanitised with an allow-list of elements and attributes, then
  rasterised; the sanitised SVG is not kept either.
- PDF: at most 10 MB, not encrypted, at most 100 pages, page 1 only, MediaBox at most 1200 x 1200 mm. Rendered with a pinned,
  bundled pdf.js inside the locked-down Chrome (`enableScripting: false`, `isEvalSupported: false`, no XFA, bundled fonts and
  CMaps, no network); PDF JavaScript, actions, forms, annotations, attachments and links are never executed or kept. 30 s
  time limit per job (`PDF_TOO_COMPLEX`). This page is the only place the worker enables JavaScript, and only for the
  bundled harness (CSP `script-src` by hash).
- Output sizes: BACKGROUND is fitted `cover` (centred) to its canvas at 300 dpi: CR80 landscape 1082 x 709 px including 3 mm bleed
  on each side (trim 1011 x 638), CR80 portrait 709 x 1082, A4 landscape 3508 x 2480, A4 portrait 2480 x 3508 (no bleed on A4).
  LOGO/LOGO_DARK fit inside 1200 x 1200 px keeping aspect ratio.
- Backgrounds containing a decodable QR code are rejected (`ASSET_CONTAINS_QR`): the only QR on a card is iGARO's.
- For a background, the worker also stores a luminance grid used by the publish contrast rule: 1 mm cells for CR80, 2 mm
  for A4, each cell's minimum and maximum relative luminance as integers 0..10000.
- Keys: LOGO `institutions/<id>/logo/<assetId>.png`, LOGO_DARK `institutions/<id>/logo-dark/<assetId>.png`, BACKGROUND
  `institutions/<id>/design-assets/<assetId>.png`. All server-generated, private bucket, signed GET URLs of 300 s for the
  dashboard only.
- Quotas: 30 uploads per hour per institution, at most 5 PROCESSING, at most 100 assets kept. An asset used by the theme, a
  DRAFT or a PUBLISHED design cannot be deleted (409 `ASSET_IN_USE`).

### Table `design_assets`
`id`, `institution_id`, `purpose` (`LOGO | LOGO_DARK | BACKGROUND`), `canvas` (null for logos), `source_type`
(`PNG | JPEG | WEBP | SVG | PDF`), `status` (`PROCESSING | READY | REJECTED`), `rejection_code`, `original_filename` (sanitised,
max 200 chars, display only, never in logs or audit), `width_px`, `height_px`, `sha256` (of the output PNG, lowercase hex),
`output_key`, `luminance_grid jsonb`, `created_by`, `created_at`, `processed_at`. The worker role gets SELECT on the
processing columns and UPDATE on status/output columns only; the API role never reads storage keys into responses.

## Audit actions (R4)
`theme.updated` `{fields, values}` (colour hex, font ids, logo asset ids; never keys) · `design_asset.uploaded` `{assetId,
purpose, sourceType, canvas}` · `design_asset.deleted` `{assetId}` · `card_design.created` `{designId, kind, credentialTypeId,
version, from}` · `card_design.updated` `{designId, revision, templateSha256}` · `card_design.discarded` `{designId}` ·
`card_design.published` `{designId, version, templateSha256, archivedDesignId}` · `card_design.reverted` `{kind,
credentialTypeId, archivedDesignId}`.

## Rate limits
Branding writes (theme PATCH, publish, revert): 30 per hour per institution (`RATE_LIMIT_BRANDING_*`); uploads as above;
previews 60 per hour with at most 3 pending. All in the Postgres limiter (ADR 0040); 429 with `Retry-After`.

## Consequences
- Branding can no longer accidentally reach the signed payload, the QR or the result banner; the remaining risk is an
  institution's own image text (threat model T20).
- Re-rendering a large institution takes time (one Chrome at a time); old cards remain valid meanwhile.
- Adding a font is a migration (CHECK list) plus files in the package.

## Implementation notes (T-075)
Decisions the sections above left open, taken while building the API and data layer:
- Migration `20261201000000_branding_studio`: theme columns (backfilled as in (a)), `design_assets`, `card_designs` (with the
  immutability trigger and partial unique indexes), `card_design_previews`, RLS ENABLE+FORCE on all three, column-level grants.
  The API role has SELECT/INSERT/DELETE on assets (no UPDATE: the worker owns status and output columns) and UPDATE on the listed
  `card_designs` columns; the worker role gets the column grants named in the migration. `credential_types` rows with designs
  cannot be deleted (composite FK RESTRICT; the existing delete maps it to 409).
- Colour references: five refs are not enough to write a header bar whose text is readable on ANY theme colour, so the package
  adds `theme.onPrimary`, `theme.onSecondary`, `theme.onAccent` (black or white, whichever has the higher ratio; 4.58:1 or more).
  The built-in layouts use them; the renderer (T-077) must resolve them with the same `resolveColour`.
- Luminance grid (T-076 writes it, publish rule reads it): `{cellMm, cols, rows, min: int[], max: int[]}`, row-major, covering the
  TRIM box (not the bleed), values 0..10000. A background asset without a usable grid makes every text element over it
  `LOW_CONTRAST` (contrast cannot be proved).
- Logo asset ids are not stored: `logoAssetId` is derived by matching `institutions.logo_key` to `design_assets.output_key`
  (keys are unique per asset). A logo set through the legacy `POST /institution/logo` therefore reports `logoAssetId: null`.
- A theme PATCH that changes nothing writes no audit entry and queues no re-render. `PATCH /institution` (colours, card title)
  now also runs the `THEME_BREAKS_DESIGN` check (colours) and queues the same re-render.
- Publish re-validates the stored template (assets may have been deleted or rejected since the save) and applies the publish rules
  in the same transaction; a design copied from an older version has a deleted background asset cleared instead of failing.
- Slot lock: `pg_advisory_xact_lock('igaro.design-slot:<institution>:<kind>:<type|*>')`. Revert on a slot with no published design
  is a no-op without audit; previews are not audited. The error envelope gained optional `details` and `draftId` members.
- Previews: the API validates, stores the template in `card_design_previews` (expires after 1 hour; at most 3 PENDING; 60 per hour),
  and enqueues `card.preview {institutionId, previewId}`. If the queue rejects the job the row becomes FAILED and the API answers
  503 `QUEUE_UNAVAILABLE`. Output keys are `institutions/<id>/design-previews/<previewId>.png` and `-back.png`.
- Uploads: stage 1 only (magic bytes, 10 MB cap, header dimensions, SVG at most 1 MB, quotas, quarantine key
  `institutions/<id>/design-assets/<assetId>/source`, `design.asset.process` enqueue). If the job cannot be queued the row and the
  source object are removed (and `design_asset.deleted` is audited).
- Queue interfaces `CardRerenderQueue`, `DesignAssetQueue`, `CardPreviewQueue` exist in `apps/api/src/notifications.ts` with Noop
  and Memory implementations. Nothing consumes them yet.

### Deferred
- (T-076 done, see "Implemented (T-076)" below.) T-077: the `card.rerender_scope` and
  `card.preview` consumers and the pg-boss producers, the layout engine, and `server.ts` wiring of the three queues (defaults to
  Noop, so publishing works today but nothing re-renders). Rate limits are fixed defaults (30/30/60 per hour); the
  `RATE_LIMIT_BRANDING_*` env settings are not read yet. Duplicate JSON keys in a template cannot be detected after parsing
  (Fastify's parser already rejects `__proto__`); the last duplicate wins.

## Implemented (T-076)
The `design.asset.process {institutionId, assetId}` consumer, in `apps/worker` (`design-asset*.ts`; registered next to
`card.render`, so it needs the same `S3_*` and Chrome settings and the `igaro_worker` login):
- Wiring: queue and options in `design-asset-job.ts` (singleton key `design.asset:<assetId>`, 3 retries with backoff),
  producer `PgBossDesignAssetQueue` (returned by `connectProducerQueues` as `designAsset`), queue added to `PGBOSS_QUEUES`
  (external schema mode), and `apps/api/src/server.ts` now passes it as `designAssetQueue` when `ACCOUNT_MAIL_QUEUE=pgboss`.
  The `card.rerender_scope` and `card.preview` producers stay with T-077.
- Flow: read the tenant-scoped row (column grants of the migration were enough; the worker reads no file name, sha256 or
  rejection code), re-check the magic bytes against the recorded `source_type`, process, write the output, `UPDATE ... WHERE
  status = 'PROCESSING'`, delete the source. The source is deleted on READY, on every REJECTED outcome, for a missing or
  already finished row, and by `failDesignAsset` on the last failed attempt; an infrastructure error keeps it for the retry. If
  the admin deleted the asset while it was processing, the fresh output is deleted too. Logs carry ids, the outcome and the
  fixed rejection code only.
- Chrome (`design-asset-render.ts`, launcher shared with card.render in `chrome.ts`): every request is answered from memory on
  a fake origin and everything else is aborted; each document has a CSP. Rasters and the SANITISED SVG are drawn by an `<img>`
  with JavaScript disabled and screenshotted (SVG as an image cannot run script or load anything either). Intrinsic size is
  read from the DOM through CDP, and must equal the header size (or its transpose, EXIF rotation), otherwise `IMAGE_INVALID`.
- Sizes: BACKGROUND is `object-fit: cover` on a white page (backgrounds are flattened so luminance is defined everywhere) at the
  300 dpi sizes of section (d); LOGO and LOGO_DARK keep their alpha, rasters are never enlarged, SVG logos scale to fit 1200 x
  1200. Animated PNG and WebP are rewritten to their first frame before Chrome sees them.
- SVG (`design-asset-svg.ts`): a small strict XML tokenizer, the rejection list of (d) (everything on it is `SVG_UNSAFE`,
  including inside comments and CDATA for DOCTYPE/ENTITY), then re-serialisation from an element and attribute allow-list
  (unknown elements and attributes, such as editor metadata, are dropped; `a`, `title`, `desc`, `metadata` are dropped too).
  CSS (style attribute and element) must contain only `url(#fragment)`, no backslash escapes, and no at-rule except `@media`
  (stricter than the ADR's `@import`). Over 1 MB is `IMAGE_TOO_LARGE`; not well-formed, no usable size, nesting over 50 or over
  10 000 elements is `SVG_INVALID`. The root gets explicit pixel width, height and a viewBox.
- PDF: pinned `pdfjs-dist` 6.5.438 (exact version, legacy minified build, with its CMaps, standard fonts, wasm and ICC data,
  all served from the dependency through the interception layer) runs on the page's main thread (no worker, no extra origin).
  The only script is a constant inline harness allowed by CSP hash, plus the two pdf.js modules by exact URL (`'wasm-unsafe-eval'`
  is allowed for pdf.js's bundled JPX/JBIG2/colour wasm); annotations are not rendered (`AnnotationMode.DISABLE`), so PDF
  JavaScript, actions, forms, links and attachments never run. The page is the effective page box of page 1 (pdf.js `view`, the
  CropBox clipped to the MediaBox). Encrypted: an `/Encrypt` name (also `#xx`-escaped) in the bytes, or pdf.js reporting a
  password, is `PDF_ENCRYPTED`. More than 100 pages, a page over 1200 mm, a render over 30 s (hard timer, the browser is
  killed) or a renderer crash is `PDF_TOO_COMPLEX`; a file pdf.js cannot read is `PDF_INVALID`.
- Raster limits are re-checked from the file header (6000 px a side, 36 MP, 10 MB) before Chrome: `IMAGE_TOO_LARGE`.
- QR: `jsqr` 1.4.0 (pure JS) runs on the 300 dpi output, then on 2x and 4x box-downscaled copies, and refuses a BACKGROUND
  with a decodable code (`ASSET_CONTAINS_QR`). Logos are not scanned.
- Luminance grid: computed from the output PNG with the same WCAG formula as `@igaro/card-design` (a test compares them), over the
  trim box only, cells of 1 mm (CR80) or 2 mm (A4), the last cell partial.
- A job that fails for an infrastructure reason on its last attempt ends the asset as REJECTED with the code of its type
  (`PDF_TOO_COMPLEX` for a PDF, `SVG_INVALID` for an SVG, else `IMAGE_INVALID`) so it never stays PROCESSING (the API allows
  five at a time). The admin can upload again.
- Review fixes: style text and every other text node is written ESCAPED (no CDATA or `&#x..;` can become `url(` or `@import` in
  Chrome after the check); a backslash in any attribute value (except `xmlns*`) is `SVG_UNSAFE`; at most 200 `use` elements and a
  `use` may not target a `use` or anything containing one. Image and SVG renders have the same hard timer as PDFs (browser
  killed; `IMAGE_INVALID` / `SVG_INVALID`), Chrome has an explicit `protocolTimeout` (120 s). A sweep (at start and every 5 min)
  reads FAILED `design.asset.process` jobs of the last day from the pg-boss table (worker role owns that schema; no new
  grant) and ends any asset still PROCESSING with its source deleted. Deletes happen only when a row matched; a fresh output is
  removed unless the row is READY; pdf.js data file names cannot start with a dot.
- Not covered: an EXIF-rotated JPEG is rotated by Chrome as the viewer would show it; no output-side content moderation beyond
  the QR rule (threat model T20).

## Implemented (T-077) - recommended options taken under the owner's standing permission
- Layout engine in `packages/card-design/src/layout.ts`; QR always last on an opaque white tile; a resolved QR colour under 4.5:1 against white is drawn `#000000`.
- Card pages run with JavaScript disabled; text-fit runs via the DevTools protocol. CSP `font-src data:; script-src 'none'`.
- Design resolution: published for the type, else the kind, else built-in; invalid stored templates fall back to built-in; an unusable background is dropped.
- `card.rerender_scope` fans out one `card.render` per ACTIVE credential (singleton `card.render:<id>`); `card.preview` renders sample data with a "SAMPLE - NOT VALID" watermark, swept every 10 minutes.
- Publish rule `NOTICE_COVERED` added. Dark logo on dark fills; one logo serves both if only one exists.
- 300 dpi PNG via CDP clip scale 3.125 (exact 1011x638); PDF is trim plus bleed, one page per side.
- Fonts (T-146, closed 2026-12-27): the 44 files (`packages/card-design/fonts/<id>/<id>-<subset>-<400|700>.woff2`, OFL-1.1 licence per family, SHA-256 in the README) are committed and tested (`card-fonts-bundle.test.ts`; Chrome render of every family in `card-fonts.chrome.test.ts`). `CARD_FONT_DIR` still overrides the directory; the production image copies the whole repo. Amiri has no `latin-ext` subset in the loader, so letters such as Ł and Ş fall back to Noto Sans (kept on purpose). Earlier cards are not re-rendered automatically (see docs/dev-setup.md).

- Header without a logo (T-147, 2026-12-27): when an institution has neither logo nor dark logo, the four built-ins `id-classic`, `id-portrait`, `cert-portrait` and `cert-classic` lay `institutionName` and `cardTitle` out as if the logo box did not exist (`withoutLogoSpace` in `packages/card-design`, used by `layoutTemplate` only when the caller passes `builtInId`). `id-band` and `cert-modern` are unchanged. The worker passes `builtInId` only when no design is published (source `builtin`) and the picker thumbnails pass it; a saved or published design is always drawn exactly as saved. With a logo the output is byte-identical (snapshots unchanged). No change to the signed payload or `schemaVersion`; existing cards change only when re-rendered, and a logo upload or removal already queues a re-render.
- Text fitter and picked layouts (T-148, 2026-12-27; recommended option taken under the owner's standing permission):
  (A) `FIT_SCRIPT` compared `scrollWidth` with `clientWidth + 0.5`, both whole numbers, so text 76.16 px wide in a 75.58 px box counted as fitting and CSS cut it with an ellipsis while `truncated` stayed 0. It now measures the real fractional text width (a `Range` rectangle) against the real content-box width (tolerance 0.01 px) for single lines, list rows and the one-line holder name. The floor and the 0.25 pt step are unchanged, `builtins.ts` positions are unchanged, and whatever still does not fit at the floor is cut as before and counted in `truncated`. Multi-line wrapping still uses `scrollWidth` plus the height checks. A real-Chrome test (`card-fit.chrome.test.ts`: six built-ins x 10 fonts x logo/no logo x ordinary/long ID, one browser) fails on the old fitter.
  (B) Picking a layout in the studio saves a copy, so `builtInId` alone missed it. `matchBuiltIn(template)` in `packages/card-design` returns the built-in id when a validated template equals a shipped built-in in content (key order ignored), else null. `layoutTemplate` uses `opts.builtInId ?? matchBuiltIn(t)` when there is no logo of either kind, so the worker, the exact preview (same compose code) and the studio canvas agree, with no new column, no template schema change and no change to the signed payload. Any changed value makes the match fail and the design is drawn exactly as saved; the editor shows a one-line note while a logo-less draft is unchanged. With a logo of either kind nothing moves. Existing cards change only when re-rendered.

## Not done here (Phase 1/2 or later)
Logo on the public verification page (needs a public logo route), per-card record of which design version rendered it,
custom fonts upload, rotation of elements, multi-page certificates, back-side PNG downloads, AI/PSD/CDR import.
