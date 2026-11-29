# ADR 0049: Print-ready card and certificate PDFs (T-067)

Status: accepted. Recommended option taken under the owner's standing permission.

- ID_CARD PDF is CR80 landscape (85.6 x 54 mm); CERTIFICATE is A4 landscape. PNG size unchanged.
- The 20 mm minimum QR size is measured on the whole QR box (symbol plus 4-module quiet zone). ID card QR box is 210 design px (21 mm printed).
- Bleed: ID_CARD only, default 0, deployment setting `CARD_BLEED_MM` (0-5 mm), filled with the institution primary colour, no crop marks.
- Layout stays in design px; the PDF applies one uniform scale. T-068 reviews text sizing.
- Chrome rounds paper size up to whole px; `fitPdfMediaBox` patches the MediaBox in place (same byte length, no-op if unexpected) to reach the exact trim size.
- Nothing new is signed.
