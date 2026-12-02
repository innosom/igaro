# iGARO brand assets — v1.0

Everything here follows the iGARO Brand Guidelines v1.0. All logo artwork has its lettering converted to outlines, so it looks right on any computer whether or not the fonts are installed.

## Which file do I use?

| I need… | Use |
|---|---|
| Logo on a website or app | `01-logo/horizontal/svg/igaro-horizontal-full-colour.svg` |
| Logo in Word, PowerPoint, Canva | `01-logo/horizontal/png/…-2000px.png` (transparent background) |
| Logo for a printer or signage maker | `01-logo/…/pdf/` (vector) |
| Logo on a dark background | the `reversed` files |
| Logo on an amber background | the `on-amber` files |
| One-colour print (stamp, emboss, engraving, fax) | the `black` or `white` files. The mark is cut out of the tile, so the background shows through |
| Square spaces | `01-logo/stacked/` |
| Just the symbol | `01-logo/symbol/`. Use `igaro-symbol-small-size` below 32 px |
| Website favicon / app icon | `02-app-icons-favicons/` (see below) |
| Social profile picture | `03-social/igaro-profile-avatar-amber-1080.png` |
| Covers, link preview, post/story, video-call background | `03-social/` |
| Backgrounds and decoration | `04-patterns-graphics/` |
| Interface icons | `05-icons/`. They use `currentColor`, so they take the text colour |
| Credential status labels | `06-badges/status-*.svg` |
| "Credentials secured by iGARO" badge for institutions | `06-badges/trust-badge-light` / `-dark` |
| Colours for designers or developers | `07-colour/` (CSS, SCSS, JSON, Tailwind, Adobe ASE, GIMP/Inkscape GPL) |
| Email signature | `08-email-signature/` |
| Fonts | `09-fonts/` |

## Logo versions

- **full-colour**: amber tile, ink mark, ink wordmark with an amber dot. This is the default; use it on white or Paper.
- **reversed**: as above, with a white wordmark. Use it on Ink and other dark backgrounds.
- **on-amber**: ink tile and ink dot. Use it on Garo Amber backgrounds.
- **black / white**: true one-colour knockout artwork.

PNG sizes are in the file name. SVG and PDF files scale to any size.

## Colours

| Name | HEX | RGB | CMYK | Pantone | Use |
|---|---|---|---|---|---|
| Garo Amber | #F5A524 | 245 165 36 | 0 35 90 0 | 136 C | Signature colour: the tile and highlights |
| Ink | #17181C | 23 24 28 | 75 65 55 85 | Black 6 C | Text, dark surfaces |
| Sand | #FCEBC7 | 252 235 199 | 0 7 25 0 | — | Soft fills |
| Paper | #F6F3EC | 246 243 236 | 2 3 6 0 | — | Backgrounds |
| Stone | #6B6862 | 107 104 98 | 0 3 8 58 | — | Secondary text |

**Status colours** are only for verification results: Verified #1E7A46, Suspended #9A5B00, Revoked #B42318, Expired #5F5E5A, Superseded #3446B8.

Always put Ink text on amber. Never use white text on amber, because it fails accessibility contrast. Pantone and CMYK values are close matches; ask the printer for a proof before a large print run.

## Fonts

- **Urbanist** (Medium, SemiBold, Bold, ExtraBold) for headlines and the wordmark.
- **Inter** (Regular, Medium, SemiBold, Bold) for body text and interfaces.

Both are free under the SIL Open Font License (included). These files cover Latin characters, which is enough for English and Somali. For other scripts, download the full families from fonts.google.com. Where the fonts can't be installed, such as on shared Office machines, use Arial.

## Favicons (for the web developer)

Copy everything in `02-app-icons-favicons/` to the site root and paste `head-snippet.html` into the page `<head>`. Use `app-icon-1024.png` for App Store and Play Store submissions; it has no transparency, as the stores require.

## Email signature

1. Upload `igaro-signature-symbol-120px.png` to the website.
2. In `email-signature.html`, replace `SYMBOL_URL` and the [bracketed] details.
3. Open the file in a browser, select all, copy, and paste it into the signature settings in Gmail or Outlook.

## Rules (short version)

Keep clear space of half the symbol height on every side. Minimum sizes: lockup 120 px or 30 mm wide, symbol 16 px or 6 mm. Don't stretch, rotate, recolour, add effects, rearrange or retype the logo. See the full Brand Guidelines for details.

Questions or new artwork: INNOSOM · info@innosom.com · +252 904 636 102 · www.innosom.com
