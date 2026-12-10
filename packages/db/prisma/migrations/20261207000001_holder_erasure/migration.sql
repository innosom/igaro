-- ===========================================================================
-- T-104 (ADR 0069 D3, D1): holder erasure, database part. Part 2 of 2 (the ERASED enum value
-- is added by the previous migration). Earlier migrations are not edited.
--
-- Erasure replaces a credential's stored payload by an unsigned tombstone (document type
-- igaro.credential.erased.v1) and clears the holder row. data_hash, signature and every other
-- column stay. The triggers below make that the ONLY way a credential payload can change after
-- issuance, and freeze erased rows. Error codes follow T-006: check_violation (23514).
-- ===========================================================================

-- ---------------------------------------------------------------------------
-- 1. Columns, CHECKs, grants.
-- ---------------------------------------------------------------------------
ALTER TABLE "credentials" ADD COLUMN "erased_at" TIMESTAMPTZ(6);
ALTER TABLE "credential_holders" ADD COLUMN "erased_at" TIMESTAMPTZ(6);

ALTER TABLE "credential_holders" ALTER COLUMN "full_name" DROP NOT NULL;
ALTER TABLE "credential_holders" ADD CONSTRAINT "credential_holders_name_present_chk"
  CHECK ("erased_at" IS NOT NULL OR "full_name" IS NOT NULL);
ALTER TABLE "credential_holders" ADD CONSTRAINT "credential_holders_erased_cleared_chk"
  CHECK ("erased_at" IS NULL OR (
    num_nonnulls("full_name", "external_id", "email", "photo_key", "photo_sha256", "group_id") = 0
    AND "archived_at" IS NOT NULL));

-- Column-level grants (the app role never gets table-wide UPDATE). full_name, external_id, email,
-- photo_key, photo_sha256, group_id, archived_at, and import_rows.error/original are already granted.
-- DEVIATION from ADR 0069 D3 (flagged in the T-104 report): igaro_app gets NO column grant on
-- credentials.payload. The existing tests (lifecycle "igaro_app has no UPDATE grant on signed columns",
-- migration "refuses UPDATE of identity columns") require UPDATE of payload to stay 42501 for the app
-- role, and the task says they must pass unchanged. The erasure rewrites the payload only through the
-- narrow SECURITY DEFINER function igaro_erase_credential_payload() in section 3b, which still runs the
-- erasure trigger below (exact tombstone, ERASED event, erased_at = now()).
GRANT UPDATE ("erased_at") ON "credentials" TO "igaro_app";
GRANT UPDATE ("erased_at") ON "credential_holders" TO "igaro_app";
GRANT UPDATE ("data") ON "import_rows" TO "igaro_app";

-- ---------------------------------------------------------------------------
-- 2. credential_events: one status change per credential per transaction (unchanged for every
--    type but ERASED); erasure at most once per credential, and it may share a transaction with the
--    REVOKED event (the erase revokes and erases in one action).
-- ---------------------------------------------------------------------------
ALTER TABLE "credential_events" DROP CONSTRAINT "credential_events_credential_txid_key";
CREATE UNIQUE INDEX "credential_events_credential_txid_status_key"
  ON "credential_events" ("credential_id", "txid") WHERE "type" <> 'ERASED';
CREATE UNIQUE INDEX "credential_events_credential_erased_key"
  ON "credential_events" ("credential_id") WHERE "type" = 'ERASED';

-- ---------------------------------------------------------------------------
-- 3. Credential update guard: erasure branch + erased rows frozen. The rest is the T-006 function
--    unchanged.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION "igaro_guard_credential_update"() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  needed_event "credential_event_type";
  target_status "credential_status";
  target_txid bigint;
  keys text[];
  p jsonb;
BEGIN
  -- Erasure (ADR 0069 D3): the one narrow exception, checked before the REVOKED-final rule.
  IF OLD."erased_at" IS NULL AND NEW."erased_at" IS NOT NULL THEN
    IF OLD."status" NOT IN ('REVOKED', 'SUPERSEDED') OR NEW."status" IS DISTINCT FROM OLD."status" THEN
      RAISE EXCEPTION 'only a REVOKED or SUPERSEDED credential can be erased (status stays %)', OLD."status"
        USING ERRCODE = 'check_violation';
    END IF;
    IF to_jsonb(NEW) - 'payload' - 'erased_at' IS DISTINCT FROM to_jsonb(OLD) - 'payload' - 'erased_at' THEN
      RAISE EXCEPTION 'erasing a credential may change only payload and erased_at'
        USING ERRCODE = 'check_violation';
    END IF;
    IF NEW."erased_at" IS DISTINCT FROM now() THEN
      RAISE EXCEPTION 'erased_at must be the transaction time'
        USING ERRCODE = 'check_violation';
    END IF;
    p := NEW."payload";
    IF p IS NULL OR jsonb_typeof(p) <> 'object' THEN
      RAISE EXCEPTION 'the erased payload must be a tombstone object' USING ERRCODE = 'check_violation';
    END IF;
    SELECT array_agg(k ORDER BY k) INTO keys FROM jsonb_object_keys(p) AS k;
    IF keys IS DISTINCT FROM ARRAY['credentialId', 'credentialNumber', 'credentialType', 'dataHash', 'erasedAt',
         'expiresAt', 'institutionId', 'issuedAt', 'issuerKeyId', 'originalSchemaVersion', 'schemaVersion']::text[]
       OR p -> 'schemaVersion' IS DISTINCT FROM to_jsonb('igaro.credential.erased.v1'::text)
       OR p -> 'originalSchemaVersion' IS DISTINCT FROM OLD."payload" -> 'schemaVersion'
       OR p -> 'credentialId' IS DISTINCT FROM to_jsonb(OLD."id"::text)
       OR p -> 'credentialNumber' IS DISTINCT FROM to_jsonb(OLD."credential_number")
       OR p -> 'institutionId' IS DISTINCT FROM to_jsonb(OLD."institution_id"::text)
       OR p -> 'issuerKeyId' IS DISTINCT FROM to_jsonb(OLD."issuer_kid")
       OR p -> 'credentialType' IS DISTINCT FROM OLD."payload" -> 'credentialType'
       OR p -> 'issuedAt' IS DISTINCT FROM OLD."payload" -> 'issuedAt'
       OR p -> 'expiresAt' IS DISTINCT FROM OLD."payload" -> 'expiresAt'
       OR p -> 'dataHash' IS DISTINCT FROM to_jsonb(OLD."data_hash")
       OR p -> 'erasedAt' IS DISTINCT FROM to_jsonb(
            to_char(date_trunc('second', NEW."erased_at") AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"')) THEN
      RAISE EXCEPTION 'the erased payload is not the exact tombstone of credential %', OLD."id"
        USING ERRCODE = 'check_violation';
    END IF;
    IF NOT EXISTS (
      SELECT 1 FROM "credential_events" e
       WHERE e."credential_id" = OLD."id"
         AND e."institution_id" = OLD."institution_id"
         AND e."type" = 'ERASED'
         AND e."txid" = txid_current()
    ) THEN
      RAISE EXCEPTION 'erasing a credential requires an ERASED credential_events row in the same transaction'
        USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
  END IF;

  -- An erased credential is frozen: no un-erasing, no tombstone edits, nothing.
  IF OLD."erased_at" IS NOT NULL THEN
    RAISE EXCEPTION 'credential % is erased and cannot be changed', OLD."id"
      USING ERRCODE = 'check_violation';
  END IF;

  -- REVOKED is terminal: nothing in the row may change.
  IF OLD."status" = 'REVOKED' THEN
    IF to_jsonb(NEW) IS DISTINCT FROM to_jsonb(OLD) THEN
      RAISE EXCEPTION 'credential % is REVOKED and cannot be changed', OLD."id"
        USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
  END IF;

  -- Identity is immutable in every status.
  IF NEW."id" IS DISTINCT FROM OLD."id"
     OR NEW."institution_id" IS DISTINCT FROM OLD."institution_id"
     OR NEW."credential_number" IS DISTINCT FROM OLD."credential_number"
     OR NEW."verification_token" IS DISTINCT FROM OLD."verification_token"
     OR NEW."created_txid" IS DISTINCT FROM OLD."created_txid"
     OR NEW."created_at" IS DISTINCT FROM OLD."created_at" THEN
    RAISE EXCEPTION 'credential identity columns are immutable'
      USING ERRCODE = 'check_violation';
  END IF;

  -- Signed and issuance columns are writable only while DRAFT (they are fixed at issuance).
  -- Corrections after issuance are reissues (new credential), never edits.
  IF OLD."status" <> 'DRAFT' AND (
       NEW."payload" IS DISTINCT FROM OLD."payload"
    OR NEW."data_hash" IS DISTINCT FROM OLD."data_hash"
    OR NEW."signature" IS DISTINCT FROM OLD."signature"
    OR NEW."issuer_kid" IS DISTINCT FROM OLD."issuer_kid"
    OR NEW."holder_id" IS DISTINCT FROM OLD."holder_id"
    OR NEW."type_id" IS DISTINCT FROM OLD."type_id"
    OR NEW."issued_at" IS DISTINCT FROM OLD."issued_at"
    OR NEW."expires_at" IS DISTINCT FROM OLD."expires_at") THEN
    RAISE EXCEPTION 'signed credential data is immutable once issued (reissue instead)'
      USING ERRCODE = 'check_violation';
  END IF;

  -- status_txid is trigger-owned: it only moves (to this transaction) with a status change below.
  NEW."status_txid" := OLD."status_txid";

  IF NEW."status" IS NOT DISTINCT FROM OLD."status" THEN
    IF NEW."superseded_by" IS DISTINCT FROM OLD."superseded_by" THEN
      RAISE EXCEPTION 'superseded_by can only be set by the transition to SUPERSEDED'
        USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
  END IF;

  needed_event := CASE
    WHEN OLD."status" = 'DRAFT'     AND NEW."status" = 'ACTIVE'     THEN 'ISSUED'
    WHEN OLD."status" = 'ACTIVE'    AND NEW."status" = 'SUSPENDED'  THEN 'SUSPENDED'
    WHEN OLD."status" = 'SUSPENDED' AND NEW."status" = 'ACTIVE'     THEN 'REINSTATED'
    WHEN OLD."status" = 'ACTIVE'    AND NEW."status" = 'REVOKED'    THEN 'REVOKED'
    WHEN OLD."status" = 'ACTIVE'    AND NEW."status" = 'SUPERSEDED' THEN 'REISSUED'
    ELSE NULL
  END;
  IF needed_event IS NULL THEN
    RAISE EXCEPTION 'credential status transition % -> % is not allowed', OLD."status", NEW."status"
      USING ERRCODE = 'check_violation';
  END IF;

  -- Reissue target: see 20261124010000_lifecycle_triggers.
  IF NEW."status" = 'SUPERSEDED' THEN
    SELECT t."status", t."created_txid" INTO target_status, target_txid
      FROM "credentials" t
     WHERE t."id" = NEW."superseded_by" AND t."institution_id" = OLD."institution_id"
       FOR SHARE;
    IF NOT FOUND
       OR NEW."superseded_by" = OLD."id"
       OR NOT (target_status = 'ACTIVE' OR (target_status = 'DRAFT' AND target_txid = txid_current())) THEN
      RAISE EXCEPTION 'superseded_by must reference another ACTIVE credential (or a DRAFT created in this transaction)'
        USING ERRCODE = 'check_violation';
    END IF;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM "credential_events" e
     WHERE e."credential_id" = OLD."id"
       AND e."institution_id" = OLD."institution_id"
       AND e."type" = needed_event
       AND e."txid" = txid_current()
  ) THEN
    RAISE EXCEPTION 'status change % -> % requires a % credential_events row in the same transaction',
      OLD."status", NEW."status", needed_event
      USING ERRCODE = 'check_violation';
  END IF;

  NEW."status_txid" := txid_current();
  RETURN NEW;
END;
$$;

-- 3b. The only path by which igaro_app can write credentials.payload: erase one credential of the
--     current tenant. SECURITY DEFINER (owner rights) but it does nothing the trigger above would
--     not allow: the UPDATE sets payload and erased_at = now() and nothing else, so the erasure
--     branch runs in full (REVOKED/SUPERSEDED only, exact tombstone, ERASED event in this txid).
--     Tenancy is explicit: the row must belong to app.institution_id (never the argument); a
--     platform session (no app.institution_id) or another tenant's id finds no row -> P0002.
CREATE FUNCTION "igaro_erase_credential_payload"(p_credential_id uuid, p_tombstone jsonb) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER AS $$
DECLARE
  inst uuid;
BEGIN
  inst := nullif(current_setting('app.institution_id', true), '')::uuid;
  IF inst IS NULL THEN
    RAISE EXCEPTION 'credential not found' USING ERRCODE = 'no_data_found';
  END IF;
  UPDATE "credentials" SET "payload" = p_tombstone, "erased_at" = now()
   WHERE "id" = p_credential_id AND "institution_id" = inst;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'credential not found' USING ERRCODE = 'no_data_found';
  END IF;
END;
$$;
REVOKE ALL ON FUNCTION "igaro_erase_credential_payload"(uuid, jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION "igaro_erase_credential_payload"(uuid, jsonb) TO "igaro_app";

-- ---------------------------------------------------------------------------
-- 4. Credential insert guard: T-006 rules plus no erased_at on insert and no credential for an
--    erased holder. The holder is read FOR SHARE, so an insert waits for a concurrent erasure
--    (which holds the holder FOR UPDATE) and then sees erased_at.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION "igaro_guard_credential_insert"() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  holder_erased timestamptz;
BEGIN
  IF NEW."status" NOT IN ('DRAFT', 'ACTIVE') THEN
    RAISE EXCEPTION 'a credential must be inserted as DRAFT or ACTIVE, not %', NEW."status"
      USING ERRCODE = 'check_violation';
  END IF;
  IF NEW."erased_at" IS NOT NULL THEN
    RAISE EXCEPTION 'a credential cannot be inserted already erased'
      USING ERRCODE = 'check_violation';
  END IF;
  SELECT h."erased_at" INTO holder_erased FROM "credential_holders" h
   WHERE h."id" = NEW."holder_id" AND h."institution_id" = NEW."institution_id"
     FOR SHARE;
  IF holder_erased IS NOT NULL THEN
    RAISE EXCEPTION 'holder % is erased; no credential can be created for it', NEW."holder_id"
      USING ERRCODE = 'check_violation';
  END IF;
  NEW."created_txid" := txid_current();
  NEW."status_txid" := txid_current();
  RETURN NEW;
END;
$$;

-- ---------------------------------------------------------------------------
-- 5. Event/status consistency at COMMIT, extended for ERASED. Every other type is unchanged.
--    ERASED: the credential is REVOKED or SUPERSEDED, erased now (erased_at = now()), holds a
--    tombstone payload, the event payload is exactly {dataHash, tombstoneSha256} with dataHash equal
--    to the row's, and its holder is erased now (erasure only as part of a holder erasure).
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION "igaro_check_event_status"() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  expected "credential_status";
  actual "credential_status";
  changed_in bigint;
  c_erased timestamptz;
  c_payload jsonb;
  c_hash text;
  c_holder uuid;
  h_erased timestamptz;
BEGIN
  IF NEW."type" = 'ERASED' THEN
    SELECT c."status", c."erased_at", c."payload", c."data_hash", c."holder_id"
      INTO actual, c_erased, c_payload, c_hash, c_holder
      FROM "credentials" c
     WHERE c."id" = NEW."credential_id" AND c."institution_id" = NEW."institution_id";
    SELECT h."erased_at" INTO h_erased FROM "credential_holders" h
     WHERE h."id" = c_holder AND h."institution_id" = NEW."institution_id";
    IF actual IS NULL OR actual NOT IN ('REVOKED', 'SUPERSEDED')
       OR c_erased IS DISTINCT FROM now()
       OR c_payload -> 'schemaVersion' IS DISTINCT FROM to_jsonb('igaro.credential.erased.v1'::text)
       OR h_erased IS DISTINCT FROM now()
       OR jsonb_typeof(NEW."payload") IS DISTINCT FROM 'object'
       OR (SELECT array_agg(k ORDER BY k) FROM jsonb_object_keys(NEW."payload") AS k)
            IS DISTINCT FROM ARRAY['dataHash', 'tombstoneSha256']::text[]
       OR NEW."payload" -> 'dataHash' IS DISTINCT FROM to_jsonb(c_hash)
       OR jsonb_typeof(NEW."payload" -> 'tombstoneSha256') IS DISTINCT FROM 'string'
       OR (NEW."payload" ->> 'tombstoneSha256') !~ '^[0-9a-f]{64}$' THEN
      RAISE EXCEPTION 'credential % ERASED event is not backed by an erased credential and holder in the same transaction',
        NEW."credential_id"
        USING ERRCODE = 'check_violation';
    END IF;
    RETURN NULL;
  END IF;

  expected := CASE NEW."type"
    WHEN 'ISSUED' THEN 'ACTIVE'
    WHEN 'SUSPENDED' THEN 'SUSPENDED'
    WHEN 'REINSTATED' THEN 'ACTIVE'
    WHEN 'REVOKED' THEN 'REVOKED'
    WHEN 'REISSUED' THEN 'SUPERSEDED'
  END;
  SELECT c."status", c."status_txid" INTO actual, changed_in FROM "credentials" c
   WHERE c."id" = NEW."credential_id" AND c."institution_id" = NEW."institution_id";
  IF actual IS DISTINCT FROM expected OR changed_in IS DISTINCT FROM NEW."txid" THEN
    RAISE EXCEPTION 'credential % event % is not backed by a matching status change in the same transaction (status %)',
      NEW."credential_id", NEW."type", actual
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NULL;
END;
$$;

-- ---------------------------------------------------------------------------
-- 6. Holders: erasure rules.
--    BEFORE UPDATE: an erased holder row is frozen (no change at all, so no un-erasing); erasing
--    needs erased_at = now(). The CHECKs above force the cleared columns and archived_at.
--    BEFORE INSERT: a holder cannot be created erased.
--    Deferred: a holder erased in this transaction must have no credential with erased_at NULL at
--    COMMIT (this also refuses erasing a holder that has a DRAFT, ACTIVE or SUSPENDED credential).
-- ---------------------------------------------------------------------------
CREATE FUNCTION "igaro_guard_holder_update"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF OLD."erased_at" IS NOT NULL THEN
    RAISE EXCEPTION 'holder % is erased and cannot be changed', OLD."id"
      USING ERRCODE = 'check_violation';
  END IF;
  IF NEW."erased_at" IS NOT NULL AND NEW."erased_at" IS DISTINCT FROM now() THEN
    RAISE EXCEPTION 'holder erased_at must be the transaction time'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER "credential_holders_guard_update_trg"
  BEFORE UPDATE ON "credential_holders"
  FOR EACH ROW EXECUTE FUNCTION "igaro_guard_holder_update"();

CREATE FUNCTION "igaro_guard_holder_insert"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW."erased_at" IS NOT NULL THEN
    RAISE EXCEPTION 'a holder cannot be inserted already erased'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER "credential_holders_guard_insert_trg"
  BEFORE INSERT ON "credential_holders"
  FOR EACH ROW EXECUTE FUNCTION "igaro_guard_holder_insert"();

CREATE FUNCTION "igaro_check_holder_erased"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW."erased_at" IS NOT NULL AND EXISTS (
    SELECT 1 FROM "credentials" c
     WHERE c."holder_id" = NEW."id" AND c."institution_id" = NEW."institution_id" AND c."erased_at" IS NULL
  ) THEN
    RAISE EXCEPTION 'holder % erased while one of its credentials is not erased', NEW."id"
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NULL;
END;
$$;
CREATE CONSTRAINT TRIGGER "credential_holders_erased_ctrg"
  AFTER UPDATE OF "erased_at" ON "credential_holders"
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION "igaro_check_holder_erased"();

-- ---------------------------------------------------------------------------
-- 7. Fixed search_path on every function defined or replaced here (CREATE OR REPLACE drops the
--    setting of the earlier definition). The current schema is substituted at migration time.
-- ---------------------------------------------------------------------------
DO $$
DECLARE
  fn text;
BEGIN
  FOREACH fn IN ARRAY ARRAY[
    'igaro_guard_credential_update',
    'igaro_guard_credential_insert',
    'igaro_check_event_status',
    'igaro_guard_holder_update',
    'igaro_guard_holder_insert',
    'igaro_check_holder_erased'
  ] LOOP
    EXECUTE format(
      'ALTER FUNCTION %I.%I() SET search_path = pg_catalog, %I, pg_temp',
      current_schema(), fn, current_schema()
    );
  END LOOP;
  -- SECURITY DEFINER: a fixed search_path is essential.
  EXECUTE format(
    'ALTER FUNCTION %I.igaro_erase_credential_payload(uuid, jsonb) SET search_path = pg_catalog, %I, pg_temp',
    current_schema(), current_schema()
  );
END
$$;
