# ADR 0063: Verification page polish (T-092)

Status: accepted (recommended option taken under the owner's standing permission)

- Results with no institution (NOT FOUND, unavailable) use the iGARO header: Ink `#17181C` bar, Amber rule, reversed horizontal logo (docs/brand/README.md). Institution headers keep the institution theme. The same applies to /h error states.
- The default `--brand` (institutions with no primary colour) is now Ink instead of navy, so no non-brand colour remains on public pages.
- The banner keeps the kit badge as the headline mark. The status word is a visually hidden `<h1 id="result-label" class="sr-only">`, so there is exactly one heading naming the result and the section's accessible name is unchanged. Results with no kit mark (unavailable) keep a visible word. The holder page's h1 is the holder name, so it needed no change.
- Verification order, wording and colours are unchanged; the result banner is never themed.
