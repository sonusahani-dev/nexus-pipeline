-- Pre-tenant API-key lookup (ADR-003 3.4). Executed as nexus_owner.
-- Variant A: function owned by nexus_owner (as ADR-003 currently specifies). Expected to FAIL under FORCE RLS.
CREATE FUNCTION auth_lookup_owner(p_prefix text)
RETURNS TABLE (key_id uuid, organization_id uuid, project_id uuid, secret_hash bytea, status text)
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
  SELECT id, organization_id, project_id, secret_hash, status FROM public.api_keys WHERE prefix = p_prefix
$$;
REVOKE ALL ON FUNCTION auth_lookup_owner(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION auth_lookup_owner(text) TO nexus_app, nexus_worker;

-- Variant B: function owned by a NOLOGIN, NOBYPASSRLS role that has SELECT on api_keys only and a
-- role-specific permissive SELECT policy. No BYPASSRLS needed.
CREATE FUNCTION auth_lookup(p_prefix text)
RETURNS TABLE (key_id uuid, organization_id uuid, project_id uuid, secret_hash bytea, status text)
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
  SELECT id, organization_id, project_id, secret_hash, status FROM public.api_keys WHERE prefix = p_prefix
$$;
ALTER FUNCTION auth_lookup(text) OWNER TO nexus_definer;
GRANT SELECT ON api_keys TO nexus_definer;
CREATE POLICY auth_lookup_definer ON api_keys FOR SELECT TO nexus_definer USING (true);
REVOKE ALL ON FUNCTION auth_lookup(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION auth_lookup(text) TO nexus_app, nexus_worker;
