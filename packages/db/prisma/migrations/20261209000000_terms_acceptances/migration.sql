-- T-105 (ADR 0070): which Terms of Service version each institution admin accepted, and when. Append-only: the app
-- role can only SELECT and INSERT, and a trigger refuses UPDATE, DELETE and TRUNCATE for everyone else.
CREATE TABLE "terms_acceptances" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "institution_id" UUID NOT NULL,
  "user_id" UUID NOT NULL,
  "version" TEXT NOT NULL,
  "accepted_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "terms_acceptances_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "terms_acceptances_user_fkey" FOREIGN KEY ("institution_id", "user_id")
    REFERENCES "users"("institution_id", "id") ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT "terms_acceptances_version_chk" CHECK (char_length("version") BETWEEN 1 AND 64)
);
CREATE UNIQUE INDEX "terms_acceptances_user_id_version_key" ON "terms_acceptances" ("user_id", "version");
CREATE INDEX "terms_acceptances_institution_id_accepted_at_idx" ON "terms_acceptances" ("institution_id", "accepted_at");

ALTER TABLE "terms_acceptances" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "terms_acceptances" FORCE ROW LEVEL SECURITY;
CREATE POLICY "terms_acceptances_tenant" ON "terms_acceptances" FOR ALL
  USING ("institution_id" = app_institution_id()) WITH CHECK ("institution_id" = app_institution_id());
CREATE POLICY "terms_acceptances_platform_read" ON "terms_acceptances" FOR SELECT USING (app_is_platform_admin());

CREATE TRIGGER "terms_acceptances_no_update_trg"
  BEFORE UPDATE OR DELETE ON "terms_acceptances"
  FOR EACH ROW EXECUTE FUNCTION "igaro_forbid_modification"();
CREATE TRIGGER "terms_acceptances_no_truncate_trg"
  BEFORE TRUNCATE ON "terms_acceptances"
  FOR EACH STATEMENT EXECUTE FUNCTION "igaro_forbid_modification"();

GRANT SELECT, INSERT ON "terms_acceptances" TO "igaro_app";
