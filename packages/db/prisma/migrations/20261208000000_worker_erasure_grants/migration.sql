-- T-109 (ADR 0069 D8): the worker must see which credentials and holders are erased: the card render and holder
-- email jobs skip them, and the erasure cleanup sweep finds holders erased in the last 30 days. One column each,
-- read only. RLS (app.institution_id) applies to igaro_worker unchanged; no personal data is in these columns.
GRANT SELECT ("erased_at") ON "credentials" TO "igaro_worker";
GRANT SELECT ("erased_at") ON "credential_holders" TO "igaro_worker";
