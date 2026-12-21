-- T-121 (ADR 0075 D8, D9, D12): database part of the continuity status snapshot.
--   1. two allow-list views the snapshot job reads (no grant on credentials, holders or institution_keys);
--   2. the append-only table continuity_snapshots with at most ONE final snapshot per institution;
--   3. grants, and an optional least-privilege login role igaro_continuity;
--   4. key-envelope destruction: encrypted_private_key may become NULL, only through
--      igaro_destroy_institution_keys(), which refuses unless the final snapshot row exists.

-- 1. Views. Plain (owner-privilege) views with an EXPLICIT tenant filter, so the reader needs no table grant
--    and an unset app.institution_id returns no rows. Columns are a fixed allow-list: no payload, tokens,
--    holder data, reasons or private keys. security_barrier stops caller predicates leaking filtered rows.
CREATE VIEW "continuity_credential_rows" WITH (security_barrier = true) AS
SELECT
  c."institution_id",
  c."credential_number",
  c."data_hash",
  c."issuer_kid" AS "issuer_key_id",
  c."status"::text AS "status",
  COALESCE(
    (SELECT max(e."created_at") FROM "credential_events" e
      WHERE e."credential_id" = c."id"
        AND e."institution_id" = c."institution_id"
        AND e."type" IN ('ISSUED', 'SUSPENDED', 'REINSTATED', 'REVOKED', 'REISSUED')),
    c."issued_at"
  ) AS "status_since",
  c."expires_at",
  s."credential_number" AS "superseded_by_number",
  (c."erased_at" IS NOT NULL) AS "erased"
FROM "credentials" c
LEFT JOIN "credentials" s
  ON s."id" = c."superseded_by" AND s."institution_id" = c."institution_id"
WHERE c."status" <> 'DRAFT'
  AND c."institution_id" = app_institution_id();

CREATE VIEW "continuity_public_keys" WITH (security_barrier = true) AS
SELECT
  k."institution_id",
  k."kid",
  k."algorithm",
  k."public_key",
  k."status"::text AS "status",
  k."created_at",
  k."retired_at"
FROM "institution_keys" k
WHERE k."institution_id" = app_institution_id();

-- 2. Snapshot register. Append-only, RLS like the head tables.
CREATE TABLE "continuity_snapshots" (
    "id" UUID NOT NULL,
    "institution_id" UUID NOT NULL,
    "reason" TEXT NOT NULL,
    "final" BOOLEAN NOT NULL,
    "as_of" TIMESTAMPTZ(6) NOT NULL,
    "snapshot_sha256" TEXT NOT NULL,
    "signer_kid" TEXT NOT NULL,
    "credential_count" INTEGER NOT NULL,
    "storage_prefix" TEXT NOT NULL,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "continuity_snapshots_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "continuity_snapshots_reason_chk" CHECK ("reason" IN ('INSTITUTION_EXIT', 'PLATFORM_SHUTDOWN', 'DRILL')),
    CONSTRAINT "continuity_snapshots_final_chk" CHECK ("final" = ("reason" <> 'DRILL')),
    CONSTRAINT "continuity_snapshots_sha_chk" CHECK ("snapshot_sha256" ~ '^[0-9a-f]{64}$'),
    CONSTRAINT "continuity_snapshots_count_chk" CHECK ("credential_count" >= 0),
    CONSTRAINT "continuity_snapshots_institution_id_fkey" FOREIGN KEY ("institution_id")
      REFERENCES "institutions"("id") ON DELETE RESTRICT ON UPDATE RESTRICT
);
CREATE INDEX "continuity_snapshots_institution_id_idx" ON "continuity_snapshots"("institution_id", "created_at");
-- One final snapshot per institution, ever (ADR 0075 D8, review M1). DRILL rows are unlimited.
CREATE UNIQUE INDEX "continuity_snapshots_one_final_key" ON "continuity_snapshots"("institution_id") WHERE "final";

CREATE TRIGGER "continuity_snapshots_no_update_trg"
  BEFORE UPDATE OR DELETE ON "continuity_snapshots"
  FOR EACH ROW EXECUTE FUNCTION "igaro_forbid_modification"();
CREATE TRIGGER "continuity_snapshots_no_truncate_trg"
  BEFORE TRUNCATE ON "continuity_snapshots"
  FOR EACH STATEMENT EXECUTE FUNCTION "igaro_forbid_modification"();

ALTER TABLE "continuity_snapshots" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "continuity_snapshots" FORCE ROW LEVEL SECURITY;
CREATE POLICY "continuity_snapshots_select" ON "continuity_snapshots" FOR SELECT
  USING ("institution_id" = app_institution_id() OR app_is_platform_admin());

-- 3. Roles and grants. igaro_continuity is NOLOGIN here; an operator may give it a login out of band:
--      ALTER ROLE igaro_continuity WITH LOGIN PASSWORD '<secret from your secret store>';
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'igaro_continuity') THEN
    CREATE ROLE "igaro_continuity" NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
  END IF;
  EXECUTE format('GRANT USAGE ON SCHEMA %I TO "igaro_continuity"', current_schema());
END
$$;

-- A FINAL row is the only database precondition for key destruction and uses up the institution's one final slot,
-- so only the least-privilege role may write one (review M1). igaro_worker (the broad role) may write DRILL rows.
CREATE POLICY "continuity_snapshots_insert" ON "continuity_snapshots" FOR INSERT
  TO "igaro_worker", "igaro_continuity"
  WITH CHECK (
    "institution_id" = app_institution_id()
    AND (NOT "final" OR current_user = 'igaro_continuity')
  );

GRANT SELECT ON "continuity_credential_rows", "continuity_public_keys" TO "igaro_worker", "igaro_continuity";
GRANT SELECT, INSERT ON "continuity_snapshots" TO "igaro_worker", "igaro_continuity";
GRANT SELECT ON "continuity_snapshots" TO "igaro_app";
-- D8 column lists: nothing else is readable by igaro_continuity (no audit_logs.metadata).
GRANT SELECT ("id", "slug", "name", "status") ON "institutions" TO "igaro_continuity";
GRANT SELECT ("seq", "entry_hash", "institution_id") ON "audit_logs" TO "igaro_continuity";

-- 4. Key-envelope destruction (ADR 0075 D12).
ALTER TABLE "institution_keys" ALTER COLUMN "encrypted_private_key" DROP NOT NULL;

-- The guard keeps key material immutable, with one exception: value -> NULL inside the destruction function.
CREATE OR REPLACE FUNCTION "igaro_guard_institution_key"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW."id" IS DISTINCT FROM OLD."id"
     OR NEW."institution_id" IS DISTINCT FROM OLD."institution_id"
     OR NEW."kid" IS DISTINCT FROM OLD."kid"
     OR NEW."algorithm" IS DISTINCT FROM OLD."algorithm"
     OR NEW."public_key" IS DISTINCT FROM OLD."public_key"
     OR NEW."created_at" IS DISTINCT FROM OLD."created_at" THEN
    RAISE EXCEPTION 'institution key identity and key material are immutable'
      USING ERRCODE = 'check_violation';
  END IF;
  -- value -> NULL only inside igaro_destroy_institution_keys(). The setting alone is not trusted (any role can set it):
  -- the key must also be non-ACTIVE and the institution must have a final snapshot row (review L2).
  IF NEW."encrypted_private_key" IS DISTINCT FROM OLD."encrypted_private_key"
     AND NOT (NEW."encrypted_private_key" IS NULL
              AND COALESCE(current_setting('igaro.key_destruction', true), '') = 'on'
              AND OLD."status" <> 'ACTIVE'
              AND EXISTS (SELECT 1 FROM "continuity_snapshots" s
                           WHERE s."institution_id" = OLD."institution_id" AND s."final")) THEN
    RAISE EXCEPTION 'institution key identity and key material are immutable'
      USING ERRCODE = 'check_violation';
  END IF;
  IF OLD."status" = 'COMPROMISED' AND NEW."status" IS DISTINCT FROM OLD."status" THEN
    RAISE EXCEPTION 'COMPROMISED key status is final'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;

-- CREATE OR REPLACE drops function settings: restore the fixed search_path every igaro_* function has.
DO $$
BEGIN
  EXECUTE format(
    'ALTER FUNCTION %I.%I() SET search_path = pg_catalog, %I, pg_temp',
    current_schema(), 'igaro_guard_institution_key', current_schema()
  );
END
$$;

-- Operator procedure. Not granted to igaro_app, igaro_worker or igaro_continuity: run it as the database owner
-- (deploy/continuity-snapshot.sh documents the call). Refused unless the institution's FINAL snapshot row exists and
-- no key of the institution is still ACTIVE. Returns the kids whose envelope was destroyed (public data only).
CREATE FUNCTION "igaro_destroy_institution_keys"(p_institution uuid) RETURNS text[]
LANGUAGE plpgsql AS $$
DECLARE
  destroyed text[];
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM "continuity_snapshots" s WHERE s."institution_id" = p_institution AND s."final"
  ) THEN
    RAISE EXCEPTION 'key destruction refused: no final continuity snapshot for this institution'
      USING ERRCODE = 'check_violation';
  END IF;
  IF EXISTS (
    SELECT 1 FROM "institution_keys" k WHERE k."institution_id" = p_institution AND k."status" = 'ACTIVE'
  ) THEN
    RAISE EXCEPTION 'key destruction refused: retire every key of the institution first'
      USING ERRCODE = 'check_violation';
  END IF;
  PERFORM set_config('igaro.key_destruction', 'on', true);
  WITH d AS (
    UPDATE "institution_keys" k SET "encrypted_private_key" = NULL
     WHERE k."institution_id" = p_institution AND k."encrypted_private_key" IS NOT NULL AND k."status" <> 'ACTIVE'
    RETURNING k."kid"
  )
  SELECT COALESCE(array_agg("kid" ORDER BY "kid"), ARRAY[]::text[]) INTO destroyed FROM d;
  PERFORM set_config('igaro.key_destruction', 'off', true);
  RETURN destroyed;
END;
$$;
DO $$
BEGIN
  EXECUTE format(
    'ALTER FUNCTION %I.%I(uuid) SET search_path = pg_catalog, %I, pg_temp',
    current_schema(), 'igaro_destroy_institution_keys', current_schema()
  );
  EXECUTE format('REVOKE ALL ON FUNCTION %I.%I(uuid) FROM PUBLIC', current_schema(), 'igaro_destroy_institution_keys');
END
$$;

-- A new key must carry its envelope: NULL is only ever the result of destruction (review L3).
CREATE FUNCTION "igaro_key_envelope_required"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW."encrypted_private_key" IS NULL THEN
    RAISE EXCEPTION 'a new institution key needs its encrypted private key' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;
DO $$
BEGIN
  EXECUTE format(
    'ALTER FUNCTION %I.%I() SET search_path = pg_catalog, %I, pg_temp',
    current_schema(), 'igaro_key_envelope_required', current_schema()
  );
END
$$;
CREATE TRIGGER "institution_keys_envelope_required_trg"
  BEFORE INSERT ON "institution_keys"
  FOR EACH ROW EXECUTE FUNCTION "igaro_key_envelope_required"();
