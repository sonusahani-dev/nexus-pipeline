-- 0001_catalog: tenancy root, projects, environments, services, API keys, and the pre-tenant API-key lookup.
-- Executed by nexus_owner (never a superuser). Hand-written SQL per ADR-002 (FORCE RLS, grants, functions).
-- Phase 1: users/memberships arrive in Phase 2, so `organizations` carries the plain tenant policy only.

CREATE TABLE organizations (
  id uuid PRIMARY KEY,
  name text NOT NULL,
  slug text NOT NULL UNIQUE,
  created_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz
);

CREATE TABLE projects (
  id uuid PRIMARY KEY,
  organization_id uuid NOT NULL REFERENCES organizations (id),
  name text NOT NULL,
  slug text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  archived_at timestamptz,
  UNIQUE (organization_id, slug),
  UNIQUE (organization_id, id)
);

CREATE TABLE environments (
  id uuid PRIMARY KEY,
  organization_id uuid NOT NULL,
  project_id uuid NOT NULL,
  name text NOT NULL CHECK (name IN ('development', 'staging', 'production')),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (organization_id, project_id, name),
  UNIQUE (organization_id, id),
  FOREIGN KEY (organization_id, project_id) REFERENCES projects (organization_id, id)
);

CREATE TABLE services (
  id uuid PRIMARY KEY,
  organization_id uuid NOT NULL,
  project_id uuid NOT NULL,
  name text NOT NULL,
  technology text,
  metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
  first_seen_at timestamptz NOT NULL DEFAULT now(),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (organization_id, project_id, name),
  UNIQUE (organization_id, id),
  FOREIGN KEY (organization_id, project_id) REFERENCES projects (organization_id, id)
);
CREATE INDEX services_org_project ON services (organization_id, project_id);

-- api_keys.prefix is globally unique BY DESIGN (DATABASE.md): random, carries no secret, required by the pre-tenant lookup.
CREATE TABLE api_keys (
  id uuid PRIMARY KEY,
  organization_id uuid NOT NULL,
  project_id uuid NOT NULL,
  environment_id uuid NOT NULL,
  name text NOT NULL,
  prefix text NOT NULL UNIQUE,
  secret_hash bytea NOT NULL,
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'rotating', 'revoked')),
  created_at timestamptz NOT NULL DEFAULT now(),
  last_used_at timestamptz,
  revoke_at timestamptz,
  revoked_at timestamptz,
  FOREIGN KEY (organization_id, project_id) REFERENCES projects (organization_id, id),
  FOREIGN KEY (organization_id, environment_id) REFERENCES environments (organization_id, id)
);
CREATE INDEX api_keys_org_project_env ON api_keys (organization_id, project_id, environment_id);

-- ---- Row-level security: fail closed (missing app.org_id => no rows), forced even for the table owner -------------
ALTER TABLE organizations ENABLE ROW LEVEL SECURITY;
ALTER TABLE organizations FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON organizations
  USING      (id = (SELECT nullif(current_setting('app.org_id', true), '')::uuid))
  WITH CHECK (id = (SELECT nullif(current_setting('app.org_id', true), '')::uuid));

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['projects', 'environments', 'services', 'api_keys'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format($f$CREATE POLICY tenant_isolation ON %I
      USING      (organization_id = (SELECT nullif(current_setting('app.org_id', true), '')::uuid))
      WITH CHECK (organization_id = (SELECT nullif(current_setting('app.org_id', true), '')::uuid))$f$, t);
  END LOOP;
END $$;

-- ---- Privileges: runtime roles get the minimum; none of them can DDL ------------------------------------------------
REVOKE ALL ON organizations, projects, environments, services, api_keys FROM PUBLIC;
GRANT SELECT ON organizations, projects, environments TO nexus_app, nexus_worker;
GRANT SELECT ON services TO nexus_app;
GRANT SELECT, INSERT ON services TO nexus_worker;
GRANT SELECT, UPDATE (last_used_at) ON api_keys TO nexus_app;

-- ---- Pre-tenant API-key lookup (ADR-003 3.4, validated in spike S-3) -------------------------------------------------
-- Owned by the NOLOGIN, NOBYPASSRLS role nexus_definer, which can read ONLY these columns of api_keys, and only through
-- the role-specific policy below. A function owned by nexus_owner would return zero rows under FORCE RLS (verified).
GRANT SELECT (id, organization_id, project_id, environment_id, prefix, secret_hash, status, revoke_at) ON api_keys TO nexus_definer;
CREATE POLICY auth_lookup_definer ON api_keys FOR SELECT TO nexus_definer USING (true);

CREATE FUNCTION public.auth_lookup_api_key(p_prefix text)
RETURNS TABLE (key_id uuid, organization_id uuid, project_id uuid, environment_id uuid, secret_hash bytea, status text, revoke_at timestamptz)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
  SELECT k.id, k.organization_id, k.project_id, k.environment_id, k.secret_hash, k.status, k.revoke_at
  FROM public.api_keys AS k
  WHERE k.prefix = p_prefix
$$;
ALTER FUNCTION public.auth_lookup_api_key(text) OWNER TO nexus_definer;
REVOKE ALL ON FUNCTION public.auth_lookup_api_key(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.auth_lookup_api_key(text) TO nexus_app, nexus_worker;
