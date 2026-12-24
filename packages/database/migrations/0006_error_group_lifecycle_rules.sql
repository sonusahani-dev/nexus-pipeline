-- 0006_error_group_lifecycle_rules (Phase 3 task 3.6; docs/PHASE3-IMPLEMENTATION-PLAN.md A2.2, FD-1, FD-5; ADR-003 section 3.7).
-- Contents: (1) error_groups lifecycle columns (edit 1 of two, FD-5), (2) rules, rule_environments, rule_state, rule_firings,
-- (3) the id-only tenant-listing function list_rule_tenants() (rules half; the incidents half arrives with 0007).
-- Executed by nexus_owner. Forward-only: no applied migration (0001-0005) is edited. Rollback note: see the end of this file.

-- ============================== 1. error_groups lifecycle (prerequisite for regression, plan F1) ==============================
ALTER TABLE error_groups
  ADD COLUMN regressed boolean NOT NULL DEFAULT false,
  ADD COLUMN regressed_at timestamptz,
  ADD COLUMN resolved_at timestamptz,
  ADD COLUMN resolved_by uuid,                    -- user id (soft reference: users are global, no FK)
  ADD COLUMN resolved_in_release text,
  ADD COLUMN ignored_until timestamptz,
  ADD CONSTRAINT error_groups_resolved_chk CHECK (status <> 'resolved' OR resolved_at IS NOT NULL);

-- The API may change the lifecycle columns (and only those); the worker already holds table-level UPDATE (0002).
GRANT UPDATE (status, regressed, regressed_at, resolved_at, resolved_by, resolved_in_release, ignored_until) ON error_groups TO nexus_app;

-- ============================== 2. rules ==============================
-- Additive keys that let child tables prove "same organization AND same project" with composite foreign keys (FD-1).
ALTER TABLE environments ADD CONSTRAINT environments_org_id_project_uq UNIQUE (organization_id, id, project_id);
ALTER TABLE services     ADD CONSTRAINT services_org_id_project_uq     UNIQUE (organization_id, id, project_id);

CREATE TABLE rules (
  id uuid PRIMARY KEY,
  organization_id uuid NOT NULL,
  project_id uuid NOT NULL,                       -- FD-1: a rule belongs to a project; environments are targeted via rule_environments (no rows = all)
  service_id uuid,                                -- NULL = every service in the project; when set it must belong to the same project (composite FK)
  name text NOT NULL CHECK (length(name) BETWEEN 1 AND 120),
  description text CHECK (length(description) <= 1000),
  enabled boolean NOT NULL DEFAULT true,
  condition_type text NOT NULL CHECK (condition_type IN ('error_count_threshold', 'new_error_group', 'error_regression', 'metric_threshold', 'deployment_failed')),
  params jsonb NOT NULL,
  params_version int NOT NULL DEFAULT 1,
  window_seconds int,                             -- NULL for fast-path types
  eval_interval_seconds int,                      -- NULL for fast-path types
  severity text NOT NULL CHECK (severity IN ('critical', 'high', 'medium', 'low')),
  correlation_scope text NOT NULL DEFAULT 'service' CHECK (correlation_scope IN ('rule', 'service', 'project')),
  cooldown_seconds int NOT NULL DEFAULT 300 CHECK (cooldown_seconds BETWEEN 30 AND 86400),
  actions jsonb NOT NULL,                         -- {"open_incident":true,"notify":{"channel_ids":[...]}}; channel ids are soft references (no FK: Part B owns channels)
  version int NOT NULL DEFAULT 1,                 -- optimistic concurrency (expected_version)
  created_by uuid NOT NULL,                       -- user ids are soft references (users are global)
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_by uuid,
  updated_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz,
  UNIQUE (organization_id, id),
  UNIQUE (organization_id, id, project_id),
  FOREIGN KEY (organization_id, project_id) REFERENCES projects (organization_id, id),
  FOREIGN KEY (organization_id, service_id, project_id) REFERENCES services (organization_id, id, project_id),
  CHECK (
    (condition_type IN ('new_error_group', 'error_regression', 'deployment_failed') AND window_seconds IS NULL AND eval_interval_seconds IS NULL)
    OR (condition_type IN ('error_count_threshold', 'metric_threshold') AND window_seconds BETWEEN 30 AND 86400 AND eval_interval_seconds >= 30)
  ),
  CHECK (jsonb_typeof(params) = 'object'),
  CHECK (jsonb_typeof(actions) = 'object' AND (actions ? 'open_incident' OR actions ? 'notify'))
);
CREATE UNIQUE INDEX rules_name_uq ON rules (organization_id, project_id, lower(name)) WHERE deleted_at IS NULL;   -- unique per project among live rules
CREATE INDEX rules_eval ON rules (organization_id, project_id, condition_type) WHERE enabled AND deleted_at IS NULL;

-- FD-1: optional environment targeting. No rows for a rule = all environments of the project. Both foreign keys carry project_id, so an
-- environment of another project or of another tenant is unrepresentable, whoever inserts (defence in depth on top of RLS).
CREATE TABLE rule_environments (
  organization_id uuid NOT NULL,
  rule_id uuid NOT NULL,
  project_id uuid NOT NULL,
  environment_id uuid NOT NULL,
  PRIMARY KEY (organization_id, rule_id, environment_id),
  FOREIGN KEY (organization_id, rule_id, project_id) REFERENCES rules (organization_id, id, project_id) ON DELETE CASCADE,
  FOREIGN KEY (organization_id, environment_id, project_id) REFERENCES environments (organization_id, id, project_id) ON DELETE RESTRICT
);
CREATE INDEX rule_environments_env ON rule_environments (organization_id, environment_id, rule_id);

-- ============================== rule_state, rule_firings ==============================
-- One row per (rule, environment): windows, hysteresis and cooldown are per rule x environment (FD-1).
CREATE TABLE rule_state (
  organization_id uuid NOT NULL,
  rule_id uuid NOT NULL,
  environment_id uuid NOT NULL,
  state text NOT NULL DEFAULT 'ok' CHECK (state IN ('ok', 'firing')),
  consecutive_ok int NOT NULL DEFAULT 0,
  last_evaluated_at timestamptz,
  last_fired_at timestamptz,
  cooldown_until timestamptz,
  last_value double precision,
  PRIMARY KEY (organization_id, rule_id, environment_id),
  FOREIGN KEY (organization_id, rule_id) REFERENCES rules (organization_id, id) ON DELETE CASCADE,
  FOREIGN KEY (organization_id, environment_id) REFERENCES environments (organization_id, id)
);

-- A firing is the idempotency anchor of detection: UNIQUE (organization_id, rule_id, dedup_key); every dedup key includes the environment id.
CREATE TABLE rule_firings (
  id uuid PRIMARY KEY,
  organization_id uuid NOT NULL,
  rule_id uuid NOT NULL,
  environment_id uuid NOT NULL,
  kind text NOT NULL CHECK (kind IN ('fired', 'signal')),     -- 'fired' = ok->firing or fast-path hit; 'signal' = repeat while firing after cooldown
  fired_at timestamptz NOT NULL DEFAULT now(),
  window_start timestamptz,
  window_end timestamptz,
  observed_value double precision,
  subject_type text CHECK (subject_type IN ('error_group', 'deployment')),
  subject_id uuid,
  dedup_key text NOT NULL,
  incident_id uuid,                               -- set by the incident engine (0007 adds the table; no FK yet)
  details jsonb NOT NULL DEFAULT '{}'::jsonb,
  UNIQUE (organization_id, rule_id, dedup_key),
  UNIQUE (organization_id, id),
  FOREIGN KEY (organization_id, rule_id) REFERENCES rules (organization_id, id),
  FOREIGN KEY (organization_id, environment_id) REFERENCES environments (organization_id, id)
);
CREATE INDEX rule_firings_rule_time ON rule_firings (organization_id, rule_id, fired_at DESC);

-- ============================== RLS (fail closed, forced even for the owner) ==============================
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['rules', 'rule_environments', 'rule_state', 'rule_firings'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format($f$CREATE POLICY tenant_isolation ON %I
      USING      (organization_id = (SELECT nullif(current_setting('app.org_id', true), '')::uuid))
      WITH CHECK (organization_id = (SELECT nullif(current_setting('app.org_id', true), '')::uuid))$f$, t);
  END LOOP;
END $$;

-- ============================== privileges ==============================
REVOKE ALL ON rules, rule_environments, rule_state, rule_firings FROM PUBLIC;

-- API (nexus_app): manages rules (soft delete only: no DELETE), replaces the environment target set, reads state and firings.
GRANT SELECT, INSERT, UPDATE ON rules TO nexus_app;
GRANT SELECT, INSERT, DELETE ON rule_environments TO nexus_app;
GRANT SELECT ON rule_state, rule_firings TO nexus_app;

-- Worker (nexus_worker): evaluates (reads rules), owns state, records firings and links them to incidents later.
GRANT SELECT ON rules, rule_environments TO nexus_worker;
GRANT SELECT, INSERT, UPDATE ON rule_state TO nexus_worker;
GRANT SELECT, INSERT ON rule_firings TO nexus_worker;
GRANT UPDATE (incident_id) ON rule_firings TO nexus_worker;

-- ============================== 3. id-only tenant listing for the sweeper (ADR-003 section 3.7) ==============================
-- The scheduler must know which organizations have scheduled rules before any tenant context exists. No BYPASSRLS role is introduced:
-- a SECURITY DEFINER function owned by the NOLOGIN, NOBYPASSRLS role nexus_definer returns organization ids ONLY.
GRANT SELECT (id, deleted_at) ON organizations TO nexus_definer;
GRANT SELECT (organization_id, enabled, deleted_at, eval_interval_seconds) ON rules TO nexus_definer;
CREATE POLICY enum_definer ON organizations FOR SELECT TO nexus_definer USING (true);
CREATE POLICY enum_definer ON rules FOR SELECT TO nexus_definer USING (true);

CREATE FUNCTION public.list_rule_tenants(p_after uuid DEFAULT NULL, p_limit integer DEFAULT 500)
RETURNS TABLE (organization_id uuid)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
  SELECT o.id
  FROM public.organizations AS o
  WHERE o.deleted_at IS NULL
    AND (p_after IS NULL OR o.id > p_after)
    AND EXISTS (
      SELECT 1 FROM public.rules AS r
      WHERE r.organization_id = o.id AND r.enabled AND r.deleted_at IS NULL AND r.eval_interval_seconds IS NOT NULL
    )
  ORDER BY o.id
  LIMIT least(greatest(coalesce(p_limit, 500), 1), 1000)
$$;
ALTER FUNCTION public.list_rule_tenants(uuid, integer) OWNER TO nexus_definer;
REVOKE ALL ON FUNCTION public.list_rule_tenants(uuid, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.list_rule_tenants(uuid, integer) TO nexus_worker;   -- not nexus_app (ADR-003 3.7)

-- ============================== rollback note (FD-5: each change set carries one) ==============================
-- Forward-only migration runner; a rollback is a NEW migration, written only if ever needed, in this order:
--   DROP FUNCTION public.list_rule_tenants(uuid, integer);
--   DROP POLICY enum_definer ON rules; DROP POLICY enum_definer ON organizations;
--   REVOKE SELECT (id, deleted_at) ON organizations FROM nexus_definer; REVOKE SELECT (organization_id, enabled, deleted_at, eval_interval_seconds) ON rules FROM nexus_definer;
--   DROP TABLE rule_firings, rule_state, rule_environments, rules;
--   ALTER TABLE services DROP CONSTRAINT services_org_id_project_uq; ALTER TABLE environments DROP CONSTRAINT environments_org_id_project_uq;
--   REVOKE UPDATE (status, regressed, regressed_at, resolved_at, resolved_by, resolved_in_release, ignored_until) ON error_groups FROM nexus_app;
--   ALTER TABLE error_groups DROP CONSTRAINT error_groups_resolved_chk, DROP COLUMN ignored_until, DROP COLUMN resolved_in_release,
--     DROP COLUMN resolved_by, DROP COLUMN resolved_at, DROP COLUMN regressed_at, DROP COLUMN regressed;
-- Safe only while no rule data and no regression state matter (the lifecycle columns carry no data before 3.7 ships).
