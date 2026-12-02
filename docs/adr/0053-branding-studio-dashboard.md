# ADR 0053: Branding studio dashboard (T-078)

Status: accepted. Every decision below is the recommended option, taken under the owner's standing permission, where
ADR 0052 and `docs/api.md` "Branding studio" left the dashboard open. Nothing here changes the API, the signed payload, a
token or the QR content (ADR 0052 R1, R2). Only existing endpoints are used.

## What was built
`/dashboard/branding` is now a three-tab studio (Theme / ID card / Certificate) replacing the two-colour form.
- Theme: five colour pickers with hex input and live contrast notes, heading and body font selects with a sample drawn in the
  chosen font, logo and dark-logo upload (drag and drop), "Use colours from my logo", and the card title and public-field
  toggles (kept from the old page, still `PATCH /institution`).
- ID card and Certificate: slot chooser, three built-in starting layouts, live SVG preview (front/back), background upload
  (PNG, JPG, WebP, SVG, PDF), drag/resize/align with grid and snapping, per-element inspector, show/hide, safe-area and bleed
  guides, blocking problem list, Save draft, Publish (confirmation), Revert to default, Discard draft, exact preview.
- `/v/:token` header and `/h/:token` use the theme colours and fonts.

## Decisions

### D1. Browser entry for `packages/card-design`
`@igaro/card-design/browser` re-exports everything except `templateSha256` (which needs `node:crypto`). The editor and the
public pages import it; the API and worker keep the main entry. Validation, publish rules, contrast, built-ins, sample data and
the layout engine are therefore the same code the API and worker run, so the editor cannot disagree with them. `pnpm -r build`
builds the package before the web app (workspace dependency order); web tests resolve the source through the `igaro-src` condition.

### D2. Same-origin image route for signed URLs
Assets and previews are private and the API answers with signed storage URLs on another origin, which the dashboard CSP
(`img-src 'self' data: blob:`) rightly blocks. The CSP is not widened. `GET /dashboard/branding/image/{asset|front|back}/:id`
forwards the admin's own session cookie to the API (tenant check stays in the API: 401/403/404 pass through), follows the signed
URL only when its origin equals `STORAGE_PUBLIC_ORIGIN` (same SSRF rule as the holder card proxy, ADR 0032), requires PNG magic
bytes, caps the size, and answers `nosniff` with `default-src 'none'; sandbox`. It needs the same `STORAGE_PUBLIC_ORIGIN` setting
the holder card download already needs.

### D3. Publish is gated on a saved, clean draft
Publish is enabled only when the draft is saved (no unsaved edits), has no local finding, and has no server warning from the
last save. Reason: the API publishes the stored revision, and contrast over a background image can only be judged by the server
(the asset view does not carry the luminance grid). Locally the editor judges text as if there were no image and the server
`warnings` returned by Save are merged in after a save. The server stays the authority (409 `DESIGN_NOT_PUBLISHABLE` details are
shown in the same list). Save is blocked while the template fails save validation, because the API would answer 400.

### D4. Blocking QR findings
QR findings (too small, covered, too close to an edge, low contrast, notice not with the QR) are listed first, outline the
element in red, and have a "Select" button. The QR and the "Verify only at" line cannot be hidden in the UI; the QR and photo
keep their square and 4:5 shape while resizing, because the validator requires it.

### D5. Slots and drafts
"Applies to" offers "All <kind> types" and each type of that kind (type-scoped override, ADR 0052 "Scope"). Only one draft per
slot exists (API rule), so switching slot is blocked while there are unsaved edits. Each Save is an explicit PUT with
`expectedRevision` (no autosave, ADR 0052); `REVISION_CONFLICT` tells the admin to reload. "Undo unsaved changes" reloads the
saved draft (no undo stack). Changing the starting layout replaces the draft's elements and clears backgrounds (confirmed first).
Adding or removing a back side is not offered: the back exists only where the chosen layout has one.

### D6. Editing model and accessibility
Elements are SVG hit areas that are focusable buttons. Pointer: drag to move, corner handles to resize. Keyboard: Tab to an
element, arrow keys move one grid step (0.5 mm with no grid), Shift+arrows resize, Escape deselects. The inspector offers numeric
X/Y/W/H and six align buttons (to the 3 mm safe area or the centre lines) as a non-drag alternative. Snapping: grid (off, 0.5, 1,
2, 5 mm) and guide lines (edges, centres, safe area, other elements' edges and centres, threshold 1.2 mm). Confirmation dialogs trap
focus, close on Escape and return focus. Layout is one column below `lg` (tablet portrait) and canvas plus 21 rem panel above.
Selection and problem colours are violet and red (the iGARO dashboard keeps its own brand: no blue).

### D7. Live preview is an approximation, exact preview is separate
The SVG preview uses `layoutTemplate` from the package with sample data, estimated text widths, a placeholder silhouette and a
fixed decorative QR pattern (not a code, no token). The "Make exact preview" button calls the existing preview endpoint (the real
render with the "SAMPLE - NOT VALID" watermark) and shows the result through the image route.

### D8. Theme tab behaviour
Colours and fonts save with one `PATCH /institution/theme` (changed fields only). Text-on-background under 4.5:1 blocks Save
(the API would answer `LOW_CONTRAST`); brand colours under 3:1 are advice only. `THEME_BREAKS_DESIGN` is explained in plain words.
Logos use the design-asset flow (upload, poll until READY or REJECTED with a worded reason, then `PATCH` the asset id); the legacy
`POST /institution/logo` is no longer used by the UI. A logo set before the studio shows as "a logo is set" but has no preview
(its asset id is null). "Use colours from my logo" reads the processed PNG in the browser (96 px canvas, 4-bit buckets, transparent,
near-white and near-black ignored, near duplicates merged) and fills the draft only after a click; nothing is saved until Save theme.

### D9. Public pages
`parsePublicTheme` accepts only hex colours and the ten font ids; `brandThemeCss` emits only sanitised hex values and whitelisted
font names into the nonce'd style tag. `/v/:token`: header bar (primary colour, black or white on-colour, accent edge, heading font)
only; the result banner, badges and proof panel are never themed (R5). `/h/:token`: header as above, body font for the page,
heading font and (only if it reads on white at 4.5:1) text colour for headings, accent edge on each panel. The page background
colour is not applied because panels sit on white by design. NOT_FOUND and VERIFICATION_FAILED carry no institution, so they keep
the iGARO look.

### D10. Fonts
Font families are named in CSS with the renderer's fallback chain (chosen font, Noto Sans, Amiri, then the page font). Font files
are not bundled yet (same open item as ADR 0052 addendum T-077), so a font renders only where installed; otherwise the next one in
the chain is used. No remote font is ever requested and the CSP is unchanged. Bundling needs the ten woff2 families and licences
and a per-institution `@font-face` served from `'self'`.

### D11. Panels stay mounted
A design tab is mounted on first open and then hidden, not unmounted, so unsaved edits survive a visit to another tab; the tab
shows "(unsaved)". A `beforeunload` prompt guards a page leave with unsaved edits.

## API gaps for `igaro-api` (no change made)
1. The asset view has no luminance grid, so the editor cannot show text-over-image contrast before Save. Suggested: return
   `luminanceGrid` on single-asset GET (or a `contrastRisk` summary).
2. `GET /institution/card-designs` has no filter for "kind-wide only" (`credentialTypeId` null); the editor lists the kind and
   filters in the browser.
3. Theme `PATCH`, publish and revert return no count of cards queued for re-making, so the UI can only say they are being re-made.
4. A logo set through the legacy `POST /institution/logo` reports `logoAssetId: null`, so it cannot be previewed or recoloured.
5. The Next route needs the browser's session cookie name to be forwarded as is; no API change, noted for the deploy kit
   (`STORAGE_PUBLIC_ORIGIN` must be set on the web service).
