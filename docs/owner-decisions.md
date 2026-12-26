# Owner decisions

Decisions the owner made or asked to have made "in the best interest of iGARO". Agents follow these; an ADR that
contradicts one needs the owner's explicit approval.

## 2026-12-21: positioning, pricing and continuity

1. **Government.** iGARO is complementary to national ID systems, not a competitor. National ID proves who someone is;
   iGARO proves what institutions say about them. iGARO never issues national IDs, passports, birth certificates or
   school-leaving certificates. Linking a credential to a national ID check stays a Phase 2 option, only after a legal and
   privacy review, and national ID numbers are never stored in credentials.
2. **Public story.** Global and sector-neutral; English only. No single sector or place is favoured on the website or in
   product copy. Pilots are chosen by incentive (institutions that gain from being checkable), not by sector.
3. **Pricing model.** Yearly subscription per institution, in tiers by the number of people holding active credentials.
   Verification is always free. Pilot: free for the agreed pilot period in return for a signed letter of intent and
   feedback. Amounts are set by the owner (not yet set). No billing code before Phase 1 (unchanged).
4. **Blockchain.** Unchanged: signatures are the proof; public-blockchain anchoring is an optional extra in Phase 1;
   nothing depends on a chain.
5. **Competitors** are never named on the website or in product copy.
6. **Continuity (ADR 0075).** Q1: after an institution leaves, `/v/:token` keeps answering with the frozen final status.
   Q2: a leaving institution does not receive its private key. Q3: `CONTINUITY_KEY_YEARS` = 10 (minimum 5). Besides the
   live server, the platform keys file and each final status snapshot are also published as static files in the public
   repository (for example under `continuity/`) and archived, so they stay reachable at near-zero cost if the servers
   stop. Q4 (contract wording) is open: it needs the owner's lawyer.

## 2026-12-26: holder data after an institution has left

7. **Who deletes the remaining holder data (clause Y.5, open question in ADR 0089).** When an institution has left and has no
   admin left, iGARO's Platform Admin deletes the remaining holder data, on a date set in the contract. The date itself and the
   contract wording are not decided: they need the owner's lawyer. Until then nothing is deleted automatically and no
   Platform Admin deletion is built (design first, T-142).
8. **Only the holder can download the signed credential file.** Scanning the QR code (or opening `/v/:token`) shows a verifier the
   public result and only the public fields the institution chose. It never gives out the signed file (`credential.json`), which
   holds the ID number, all attributes and the salt. The holder downloads it from their private link (`/h/:token`) and may give
   it to a verifier who wants to check offline. This replaces ADR 0022 item 7 and the white paper lines that offer the file on the
   verification page. Must be live before any pilot (T-143).
