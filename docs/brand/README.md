# iGARO brand

The owner's logo (2026-11-29). These files are the source for every iGARO surface: the app, emails, the website and the deck.

| File | Use |
|---|---|
| `igaro-logo.png` | Full logo (mark + wordmark), 2000 x 520 (about 3.85 : 1); always scale by height with width auto, never stretch |
| `igaro-icon.png`, `igaro-icon-512.png` | The mark alone (person + check on orange): favicon, app icon, small spaces |

## Colours

| Name | Hex | Use |
|---|---|---|
| iGARO Orange | `#FBB03C` | Logo mark, buttons, highlights, backgrounds behind dark text |
| iGARO Grey | `#4D4D4D` | Wordmark, headings, body text, icons |
| White | `#FFFFFF` | Page background |
| Light grey | `#F5F5F5` | Panels, table stripes |

Accessibility (WCAG AA):
- Grey on white is 8.5:1. Use it for text.
- Grey on orange is 4.7:1. Use it for button text.
- **Never use orange for text or thin lines on white** (1.8:1, unreadable). For a link or accent on white, use grey with an underline or an orange underline.

## Font
The wordmark uses **Montserrat Bold**. Use Montserrat (SemiBold/Bold) for headings and Montserrat or the system sans-serif for body text.
Montserrat is free (SIL Open Font License). In the web app, bundle it with `next/font`; don't load it from Google at runtime, because of the CSP and privacy.

## Logo rules
- Keep clear space around the logo of at least the height of the "i" dot.
- Minimum size: 24 px tall for the full logo; below that, use the icon alone.
- Don't stretch, recolour, rotate, add shadows, or put the logo on busy photos.
- On dark backgrounds, use the icon with a white wordmark (to be drawn) or place the logo on a white panel.

## Where the brand goes and where it doesn't
- **iGARO brand:** the dashboard chrome and login page, the favicon, the public verification page's frame and footer ("Verified by iGARO"), the holder page footer, platform emails (footer), the website, the deck.
- **Institution brand, not iGARO:** the card and certificate design and the institution's header on the verification page. An institution's credential must look like that institution's.
- **Status colours stay separate:** verification results keep their own green / red / amber. Brand orange must never be used to show a status, so that "VALID WITH WARNING" (amber) can't be confused with decoration.
