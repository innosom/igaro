-- T-060 (ADR 0044): display text that verifiers and holders read next to signed values must not drift once
-- credentials exist. The type name and every existing attribute key's label are frozen while any credential uses
-- the type. New attribute keys may still be added. Invoker rights: under RLS the caller sees its own tenant's credentials.
CREATE FUNCTION "igaro_freeze_type_display"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW."name" IS DISTINCT FROM OLD."name"
     OR EXISTS (
       SELECT 1 FROM jsonb_array_elements(CASE WHEN jsonb_typeof(OLD."attribute_schema") = 'array' THEN OLD."attribute_schema" ELSE '[]'::jsonb END) o
        WHERE NOT EXISTS (
          SELECT 1 FROM jsonb_array_elements(CASE WHEN jsonb_typeof(NEW."attribute_schema") = 'array' THEN NEW."attribute_schema" ELSE '[]'::jsonb END) n
           WHERE n->>'key' = o->>'key' AND n->>'label' IS NOT DISTINCT FROM o->>'label'))
  THEN
    IF EXISTS (SELECT 1 FROM "credentials" c WHERE c."type_id" = OLD."id" AND c."institution_id" = OLD."institution_id") THEN
      RAISE EXCEPTION 'credential type % has credentials: its name and attribute labels are frozen', OLD."code"
        USING ERRCODE = 'restrict_violation';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

-- Fixed search_path, like every other igaro_* function (migration 20261124010000, part 5).
DO $$
BEGIN
  EXECUTE format(
    'ALTER FUNCTION %I.%I() SET search_path = pg_catalog, %I, pg_temp',
    current_schema(), 'igaro_freeze_type_display', current_schema()
  );
END
$$;

CREATE TRIGGER "credential_types_freeze_display_trg"
  BEFORE UPDATE OF "name", "attribute_schema" ON "credential_types"
  FOR EACH ROW EXECUTE FUNCTION "igaro_freeze_type_display"();
