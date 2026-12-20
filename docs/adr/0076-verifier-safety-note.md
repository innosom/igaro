# ADR 0076: Verifier safety note on /v/:token and /h/:token (T-119)

Status: accepted (recommended options taken under the owner's standing permission)

## Decisions
1. Where the host comes from: `VERIFY_BASE_URL`, with no guessed default in production (generic wording if unset; `deploy/compose.prod.yml` passes it to web from `DOMAIN`), otherwise `WEB_BASE_URL` / `PUBLIC_WEB_URL`. Only `URL.host` is shown (host and port): never path, query, user info or token. Implemented in `publicHost()` in `apps/web/src/lib/safety.ts`.
2. Fallback: if no usable http(s) URL exists, the note says "Only trust this result at the official iGARO address you reached by scanning the card's QR code yourself". It never guesses a host from the request (a spoofed Host header must not be echoed as "official").
3. Placement: directly under the result banner (so the banner stays first), on every /v result (including NOT FOUND, VERIFICATION FAILED and the unavailable state) and on every /h state. The old footer sentence "Verify only at this iGARO address..." moved into the note, so it appears once.
4. Fixed palette (white panel, black text, ink border, no theme tokens): the result page stays unthemed (ADR 0052 R5) and reads the same in light and dark. /h has no photo, so it carries no photo line.
5. The photo line "Compare this photo with the person in front of you." is rendered only where the photo is rendered (not erased, no photo, NOT FOUND, FAILED).
6. "How to check safely" links to a new static page `/verify-safely` (4 plain lines) rather than a section of `/developers`, because the audience is a person at a door, not a developer. It is `noindex`, `no-referrer`, follows the visitor's theme cookie, and uses the standard public footer.
7. Note links use `text-igaro-ink` underlined, not blue, to respect the off-brand-colour test.
