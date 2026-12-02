# iGARO brand (v1.0)

Source: the owner's **iGARO brand assets v1.0** kit (2026-12-02), following the iGARO Brand Guidelines v1.0. It
replaces the earlier logo and the orange `#FBB03C` / grey `#4D4D4D` colours from 2026-11-29. Every iGARO surface follows
this file: the app, emails, public pages, the website and the deck.

`v1.0/` holds the part of the kit the product needs: logos (SVG and PNG), favicons and app icons, the link-preview image,
patterns, interface icons, status and trust badges, colour tokens and fonts. The kit's own guide is `v1.0/README.md`.
The social-media templates, print PDFs and email signature are kept by the owner, outside this public repository.

## Logo

| Use | File |
|---|---|
| Default, on white or Paper | `v1.0/01-logo/horizontal/svg/igaro-horizontal-full-colour.svg` |
| On Ink or other dark backgrounds (dark mode) | `.../igaro-horizontal-reversed.svg` |
| On a Garo Amber background (e.g. the amber top bar) | `.../igaro-horizontal-on-amber.svg` |
| Square spaces | `v1.0/01-logo/stacked/` |
| Symbol only | `v1.0/01-logo/symbol/`; below 32 px use `igaro-symbol-small-size` |
| One colour | the `black` / `white` files |

Rules: clear space of half the symbol height on every side; minimum width 120 px (lockup) and 16 px (symbol). Never
stretch, rotate, recolour, add effects, rearrange or retype the logo. Scale by height with width auto.

## Colours

| Name | Hex | Use |
|---|---|---|
| Garo Amber | `#F5A524` | Signature: the tile, primary buttons, highlights, active states |
| Ink | `#17181C` | Text; dark surfaces (dark mode) |
| Sand | `#FCEBC7` | Soft fills: selected/active backgrounds, notices |
| Paper | `#F6F3EC` | Page backgrounds |
| Stone | `#6B6862` | Secondary text |
| White | `#FFFFFF` | Cards, panels, screens |

Status colours, **only** for verification and credential status (never decoration, never brand amber):
Verified `#1E7A46`, Suspended `#9A5B00`, Revoked `#B42318`, Expired `#5F5E5A`, Superseded `#3446B8`.

Accessibility:
- Ink on Amber passes (about 8.7:1): use it for text on amber, including primary button labels.
- **Never put white text on amber** (about 2.0:1): it fails WCAG.
- Amber is not a text colour on white or Paper (about 2.0:1). For a link or accent on white, use Ink with an underline,
  or an amber underline or bar.
- Stone is about 5.6:1 on white and 5.0:1 on Paper: fine for secondary text.

Tokens in every format: `v1.0/07-colour/` (CSS, SCSS, JSON, Tailwind).

## Type

- **Urbanist** (Medium 500, SemiBold 600, Bold 700, ExtraBold 800): headlines and the wordmark.
- **Inter** (Regular 400, Medium 500, SemiBold 600, Bold 700): body text and interfaces.
- Type scale (from the kit's tokens): display 64/1.05; h1 40/1.1; h2 26/1.2 (Urbanist); body 16/1.6; small 13/1.5;
  label 12, 0.16em tracking, uppercase (Inter).
- Both are SIL Open Font License, files in `v1.0/09-fonts/` (Latin: English and Somali). In the web app, bundle them with
  `next/font/local`: no runtime request to Google (CSP and privacy). Arial is the fallback.

## Icons and badges

- Favicons and app icons: `v1.0/02-app-icons-favicons/` (with `site.webmanifest`, theme colour Ink `#17181C`, background
  Paper `#F6F3EC`).
- Interface icons for iGARO concepts (credential, holder, institution, issue, scan, signed, and one per status):
  `v1.0/05-icons/`. 24 px outline icons that use `currentColor`, the same style as the app's lucide set.
- Status badges: `v1.0/06-badges/status-*.svg`.
- "Credentials secured by iGARO" trust badge (light/dark): `v1.0/06-badges/trust-badge-*`, for institutions to place
  on their own sites.

## Where the iGARO brand goes, and where it doesn't

- **iGARO brand:** the dashboard and platform-admin chrome, login and account pages, the favicon and app icons, the
  public verification and holder pages' frame and footer ("Verification service by iGARO", ADR 0051), platform emails
  (footer), link previews, the website and the deck.
- **Institution brand, not iGARO:** cards and certificates, and the institution's header and theme on the verification
  and holder pages (branding studio, ADR 0052). An institution's credential must look like that institution's.
- **The verification result itself is never themed** (ADR 0052 R5): the status banner keeps the status colours above.
