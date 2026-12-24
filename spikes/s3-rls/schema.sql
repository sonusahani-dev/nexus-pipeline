-- S-3 spike schema. Executed as nexus_owner (NOT superuser). Hand-written SQL, as ADR-002 prescribes
-- for roles/RLS/partitions. Tenant context: set_config('app.org_id', $1, true) (transaction-local).

CREATE TABLE users (
  id uuid PRIMARY KEY,
  email text NOT NULL UNIQUE
);

CREATE TABLE organizations (
  id uuid PRIMARY KEY,
  name text NOT NULL,
  slug text NOT NULL UNIQUE
);

CREATE TABLE organization_members (
  id uuid PRIMARY KEY,
  organization_id uuid NOT NULL REFERENCES organizations(id),
  user_id uuid NOT NULL REFERENCES users(id),
  role text NOT NULL CHECK (role IN ('owner','admin','engineer','viewer')),
  UNIQUE (organization_id, user_id)
);

CREATE TABLE projects (
  id uuid PRIMARY KEY,
  organization_id uuid NOT NULL REFERENCES organizations(id),
  name text NOT NULL,
  slug text NOT NULL,
  UNIQUE (organization_id, slug),
  UNIQUE (organization_id, id)
);

CREATE TABLE api_keys (
  id uuid PRIMARY KEY,
  organization_id uuid NOT NULL,
  project_id uuid NOT NULL,
  prefix text NOT NULL UNIQUE,          -- deliberately global (pre-tenant lookup)
  secret_hash bytea NOT NULL,
  status text NOT NULL DEFAULT 'active',
  FOREIGN KEY (organization_id, project_id) REFERENCES projects (organization_id, id)
);

-- Composite FK (correct design)
CREATE TABLE error_events (
  id uuid PRIMARY KEY,
  organization_id uuid NOT NULL,
  project_id uuid NOT NULL,
  occurred_at timestamptz NOT NULL,
  message text,
  FOREIGN KEY (organization_id, project_id) REFERENCES projects (organization_id, id)
);
CREATE INDEX error_events_org_proj_time ON error_events (organization_id, project_id, occurred_at DESC);

-- Negative control: simple FK on project_id only (what happens without composite FKs)
CREATE TABLE bad_fk_events (
  id uuid PRIMARY KEY,
  organization_id uuid NOT NULL,
  project_id uuid NOT NULL REFERENCES projects (id),
  message text
);

-- Partitioned table (ADR-003 3.3: policy on parent AND each partition; no runtime grants on partitions)
CREATE TABLE error_events_p (
  id uuid NOT NULL,
  organization_id uuid NOT NULL,
  project_id uuid NOT NULL,
  occurred_at timestamptz NOT NULL,
  message text,
  PRIMARY KEY (occurred_at, id)
) PARTITION BY RANGE (occurred_at);
CREATE TABLE error_events_p_2026_11_17 PARTITION OF error_events_p
  FOR VALUES FROM ('2026-11-17') TO ('2026-11-18');
CREATE TABLE error_events_p_2026_11_18 PARTITION OF error_events_p
  FOR VALUES FROM ('2026-11-18') TO ('2026-11-19');
-- Negative-control partition: has a runtime grant but NO RLS (shows the leak ADR-003 warns about)
CREATE TABLE error_events_p_leaky PARTITION OF error_events_p
  FOR VALUES FROM ('2026-11-19') TO ('2026-11-20');

-- Non-RLS twin used only for overhead measurement
CREATE TABLE error_events_norls (LIKE error_events INCLUDING ALL);

-- ---- RLS ------------------------------------------------------------------------------------
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['organizations','organization_members','projects','api_keys',
                           'error_events','bad_fk_events','error_events_p',
                           'error_events_p_2026_11_17','error_events_p_2026_11_18']
  LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
  END LOOP;
END $$;

-- Standard tenant policy (DATABASE.md 3.1)
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['projects','api_keys','error_events','bad_fk_events','error_events_p',
                           'error_events_p_2026_11_17','error_events_p_2026_11_18']
  LOOP
    EXECUTE format($f$CREATE POLICY tenant_isolation ON %I
      USING      (organization_id = (SELECT nullif(current_setting('app.org_id', true), '')::uuid))
      WITH CHECK (organization_id = (SELECT nullif(current_setting('app.org_id', true), '')::uuid))$f$, t);
  END LOOP;
END $$;

-- User-context exceptions (DATABASE.md 3.2)
CREATE POLICY members_isolation ON organization_members
  USING      (organization_id = (SELECT nullif(current_setting('app.org_id', true), '')::uuid)
              OR user_id = (SELECT nullif(current_setting('app.user_id', true), '')::uuid))
  WITH CHECK (organization_id = (SELECT nullif(current_setting('app.org_id', true), '')::uuid));

CREATE POLICY orgs_isolation ON organizations
  USING      (id = (SELECT nullif(current_setting('app.org_id', true), '')::uuid)
              OR id IN (SELECT organization_id FROM organization_members
                        WHERE user_id = (SELECT nullif(current_setting('app.user_id', true), '')::uuid)))
  WITH CHECK (id = (SELECT nullif(current_setting('app.org_id', true), '')::uuid));

-- ---- Grants ---------------------------------------------------------------------------------
REVOKE ALL ON ALL TABLES IN SCHEMA public FROM PUBLIC;
GRANT USAGE ON SCHEMA public TO nexus_app, nexus_worker, nexus_system;
GRANT SELECT, INSERT, UPDATE, DELETE ON
  users, organizations, organization_members, projects, api_keys, error_events, bad_fk_events,
  error_events_p, error_events_norls
TO nexus_app, nexus_worker;
GRANT SELECT ON users, organizations, organization_members, projects, api_keys, error_events,
  error_events_p, error_events_norls TO nexus_system;
-- Leaky negative-control partition is (wrongly) granted directly:
GRANT SELECT ON error_events_p_leaky TO nexus_app;
-- Properly-protected partitions get NO runtime grants (direct access must fail).
