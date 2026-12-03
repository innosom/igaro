# 0058 Holders UI decisions

Status: accepted (recommended option taken under the owner's standing permission)

- Holder photo on the profile is served by a same-origin proxy (`/dashboard/holders/[id]/photo`) because the CSP has `img-src 'self'`. It validates a UUID id, follows only the `STORAGE_PUBLIC_ORIGIN` host, refuses redirects and checks PNG/JPEG magic bytes.
- No inline styles (CSP): native `<progress>`, fixed Tailwind swatch classes; the group name is always printed beside the colour.
- "Select all N matching" collects ids by paging `GET /holders` with the same filters; disabled above 1000.
- Archived view offers only "Move" as a bulk action; no "Send a new link" for archived holders.
- Suggested group sets: School (Students, Staff, Alumni) and Clinic (Staff, Doctors, Nurses, Interns).
- Group names are rendered as text only.
