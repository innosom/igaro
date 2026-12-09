-- T-099 (ADR 0067): platform-admin cross-tenant reads through narrow functions.
--
-- Every function refuses to run unless the transaction carries platform scope (app_is_platform_admin()), runs as
-- SECURITY INVOKER (RLS and platform policies still apply under the guard) with a pinned search_path, has EXECUTE revoked from PUBLIC and granted only to igaro_app, and returns
-- aggregates or a small fixed column list. None returns an IP address (raw or hashed), user agent, token, token hash,
-- holder data or key material. Tenant RLS stays enabled and forced on every table; nothing here changes a policy.

-- Index for the 7/30 day scan counts and the newest-failure alert list (counted across all tenants).
CREATE INDEX "verification_logs_created_at_idx" ON "verification_logs" ("created_at");

CREATE FUNCTION "platform_guard"() RETURNS void
LANGUAGE plpgsql STABLE AS $$
BEGIN
  IF NOT app_is_platform_admin() THEN
    RAISE EXCEPTION 'platform scope required' USING ERRCODE = '42501';
  END IF;
END
$$;

-- 1. Counts only.
CREATE FUNCTION "platform_stats"() RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY INVOKER AS $$
BEGIN
  PERFORM platform_guard();
  RETURN jsonb_build_object(
    'institutions', (
      SELECT jsonb_build_object(
        'total', count(*),
        'active', count(*) FILTER (WHERE i.status = 'ACTIVE'),
        'suspended', count(*) FILTER (WHERE i.status = 'SUSPENDED'))
      FROM institutions i),
    'credentials', (
      SELECT jsonb_build_object(
        'total', count(*),
        'draft', count(*) FILTER (WHERE c.status = 'DRAFT'),
        'active', count(*) FILTER (WHERE c.status = 'ACTIVE' AND (c.expires_at IS NULL OR c.expires_at > now())),
        'expired', count(*) FILTER (WHERE c.status = 'ACTIVE' AND c.expires_at IS NOT NULL AND c.expires_at <= now()),
        'suspended', count(*) FILTER (WHERE c.status = 'SUSPENDED'),
        'revoked', count(*) FILTER (WHERE c.status = 'REVOKED'),
        'superseded', count(*) FILTER (WHERE c.status = 'SUPERSEDED'))
      FROM credentials c),
    'verifications', (
      SELECT jsonb_build_object(
        'last7Days', count(*) FILTER (WHERE v.created_at >= now() - interval '7 days'),
        'last30Days', count(*))
      FROM verification_logs v WHERE v.created_at >= now() - interval '30 days'),
    'failedVerifications', (
      SELECT jsonb_build_object('last30Days', count(*))
      FROM verification_logs v
      WHERE v.created_at >= now() - interval '30 days'
        AND v.result IN ('VERIFICATION_FAILED', 'KEY_COMPROMISED'))
  );
END
$$;

-- 2. Newest failed verifications. Time, institution name and slug, credential number if known, result. Nothing else.
CREATE FUNCTION "platform_alerts"(p_limit integer)
RETURNS TABLE ("occurred_at" timestamptz, "institution_name" text, "institution_slug" text,
               "credential_number" text, "result" text)
LANGUAGE plpgsql STABLE SECURITY INVOKER AS $$
BEGIN
  PERFORM platform_guard();
  RETURN QUERY
  SELECT v.created_at, i.name, i.slug, c.credential_number, v.result::text
    FROM verification_logs v
    JOIN institutions i ON i.id = v.institution_id
    LEFT JOIN credentials c ON c.id = v.credential_id AND c.institution_id = v.institution_id
   WHERE v.result IN ('VERIFICATION_FAILED', 'KEY_COMPROMISED')
   ORDER BY v.created_at DESC, v.id DESC
   LIMIT LEAST(GREATEST(COALESCE(p_limit, 10), 1), 100);
END
$$;

-- 3. Admins of ONE institution with invite state. id is the user id once the invite was accepted, otherwise the id of
--    the newest invite. State: ACCEPTED (a user exists), PENDING (newest invite unused and unexpired) or EXPIRED.
CREATE FUNCTION "platform_institution_admins"(p_institution uuid)
RETURNS TABLE ("admin_id" uuid, "admin_email" text, "invite_state" text, "invited_at" timestamptz,
               "invite_expires_at" timestamptz, "accepted_at" timestamptz, "is_first" boolean)
LANGUAGE plpgsql STABLE SECURITY INVOKER AS $$
#variable_conflict use_column
BEGIN
  PERFORM platform_guard();
  RETURN QUERY
  WITH emails AS (
    SELECT inv.email FROM invites inv WHERE inv.institution_id = p_institution
    UNION
    SELECT u.email FROM users u WHERE u.institution_id = p_institution AND u.role = 'INSTITUTION_ADMIN'
  ), adm AS (
    SELECT e.email,
           u.id AS user_id, u.created_at AS user_created,
           li.id AS invite_id, li.created_at AS li_created, li.expires_at AS li_expires, li.used_at AS li_used,
           (SELECT min(f.created_at) FROM invites f
             WHERE f.institution_id = p_institution AND f.email = e.email) AS first_invited
      FROM emails e
      LEFT JOIN users u
        ON u.email = e.email AND u.institution_id = p_institution AND u.role = 'INSTITUTION_ADMIN'
      LEFT JOIN LATERAL (
        SELECT x.id, x.created_at, x.expires_at, x.used_at FROM invites x
         WHERE x.institution_id = p_institution AND x.email = e.email
         ORDER BY x.created_at DESC, x.id DESC LIMIT 1) li ON true
  )
  SELECT COALESCE(a.user_id, a.invite_id),
         a.email,
         CASE WHEN a.user_id IS NOT NULL OR a.li_used IS NOT NULL THEN 'ACCEPTED'
              WHEN a.li_expires > now() THEN 'PENDING'
              ELSE 'EXPIRED' END,
         a.li_created,
         a.li_expires,
         COALESCE(a.user_created, a.li_used),
         (row_number() OVER (ORDER BY COALESCE(a.first_invited, a.user_created), COALESCE(a.user_id, a.invite_id)) = 1)
    FROM adm a
   ORDER BY COALESCE(a.first_invited, a.user_created), COALESCE(a.user_id, a.invite_id);
END
$$;

-- 4. Institution list with filters, credential count (non-draft), first-admin invite state and last suspension reason.
--    Keyset on (created_at, id); the cursor timestamp travels as text so microseconds survive.
CREATE FUNCTION "platform_institutions"(
  p_q text, p_status text, p_after_created text, p_after_id uuid, p_limit integer)
RETURNS TABLE ("id" uuid, "name" text, "slug" text, "status" text, "created_at" timestamptz, "updated_at" timestamptz,
               "created_cursor" text, "active_kid" text, "credential_count" bigint,
               "first_admin_invite" text, "last_suspension_reason" text)
LANGUAGE plpgsql STABLE SECURITY INVOKER AS $$
#variable_conflict use_column
DECLARE
  pat text;
BEGIN
  PERFORM platform_guard();
  pat := CASE WHEN p_q IS NULL OR p_q = '' THEN NULL
              ELSE '%' || replace(replace(replace(p_q, '\', '\\'), '%', '\%'), '_', '\_') || '%' END;
  RETURN QUERY
  SELECT i.id, i.name, i.slug, i.status::text, i.created_at, i.updated_at,
         i.created_at::text,
         (SELECT k.kid FROM institution_keys k WHERE k.institution_id = i.id AND k.status = 'ACTIVE'),
         (SELECT count(*) FROM credentials c WHERE c.institution_id = i.id AND c.status <> 'DRAFT'),
         (SELECT a.invite_state FROM platform_institution_admins(i.id) a WHERE a.is_first),
         (SELECT l.metadata ->> 'reason' FROM audit_logs l
           WHERE l.institution_id = i.id AND l.action = 'institution.suspended'
           ORDER BY l.seq DESC LIMIT 1)
    FROM institutions i
   WHERE (pat IS NULL OR i.name ILIKE pat OR i.slug ILIKE pat)
     AND (p_status IS NULL OR i.status::text = p_status)
     AND (p_after_created IS NULL OR (i.created_at, i.id) > (p_after_created::timestamptz, p_after_id))
   ORDER BY i.created_at, i.id
   LIMIT LEAST(GREATEST(COALESCE(p_limit, 50), 1), 500);
END
$$;

DO $$
DECLARE
  fn text;
BEGIN
  FOREACH fn IN ARRAY ARRAY[
    'platform_guard()',
    'platform_stats()',
    'platform_alerts(integer)',
    'platform_institution_admins(uuid)',
    'platform_institutions(text, text, text, uuid, integer)'
  ] LOOP
    EXECUTE format('ALTER FUNCTION %I.%s SET search_path = pg_catalog, %I, pg_temp',
      current_schema(), fn, current_schema());
    EXECUTE format('REVOKE ALL ON FUNCTION %I.%s FROM PUBLIC', current_schema(), fn);
    EXECUTE format('GRANT EXECUTE ON FUNCTION %I.%s TO "igaro_app"', current_schema(), fn);
  END LOOP;
END
$$;
