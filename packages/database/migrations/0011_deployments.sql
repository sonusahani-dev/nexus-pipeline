-- 0011_deployments (Phase 3 task 3.12; docs/PHASE3-IMPLEMENTATION-PLAN.md B2.2, FD-5 edit 2 of two, FD-12).
-- Contents: (1) the append-only `deployments` fact table, (2) error_groups.first_seen_release / last_seen_release (edit 2 of two to the
-- error-grouping change, a separate reviewed change set made after gate 3.7a; Part A's 0006 lifecycle columns are untouched).
-- Executed by nexus_owner. Forward-only: no applied migration is edited.
--
-- ROLLBACK NOTE (manual, only while no code reads the columns/table; the application is rolled back FIRST):
--   ALTER TABLE error_groups DROP COLUMN first_seen_release, DROP COLUMN last_seen_release;
--   DROP TABLE deployments;
--   DELETE FROM schema_migrations WHERE name = '0011_deployments.sql';   -- (ledger name per the runner) so a re-apply is possible
-- Nothing else references these objects (incident_links.ref_id for kind 'deployment' is a soft reference), and the error-grouping code
-- change is two nullable columns that are only written, so reverting the code alone leaves the columns harmlessly unused.

-- ============================== 1. deployments ==============================
CREATE TABLE deployments (
  id uuid PRIMARY KEY,
  organization_id uuid NOT NULL,
  project_id uuid NOT NULL,
  environment_id uuid NOT NULL,
  service_id uuid,                                              -- NULL = the whole project/environment
  event_id uuid NOT NULL,
  release text NOT NULL CHECK (length(release) BETWEEN 1 AND 128),
  status text NOT NULL CHECK (status IN ('started', 'succeeded', 'failed', 'rolled_back')),
  commit_sha text CHECK (commit_sha ~ '^[0-9a-fA-F]{7,64}$'),
  repository text CHECK (length(repository) <= 256),
  previous_release text CHECK (length(previous_release) <= 128),
  url text CHECK (url ~* '^https?://' AND length(url) <= 2048),
  occurred_at timestamptz NOT NULL,
  received_at timestamptz NOT NULL,
  ingest_request_id uuid,
  flags text[] NOT NULL DEFAULT '{}',
  attributes jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (organization_id, id),
  UNIQUE (organization_id, project_id, event_id),
  FOREIGN KEY (organization_id, project_id) REFERENCES projects (organization_id, id),
  -- Composite FKs prove "same organization AND same project" (0006 added the (organization_id, id, project_id) keys; MATCH SIMPLE lets service_id be NULL).
  FOREIGN KEY (organization_id, environment_id, project_id) REFERENCES environments (organization_id, id, project_id),
  FOREIGN KEY (organization_id, service_id, project_id) REFERENCES services (organization_id, id, project_id)
);
CREATE INDEX deployments_env_time ON deployments (organization_id, project_id, environment_id, occurred_at DESC, id DESC);
CREATE INDEX deployments_release  ON deployments (organization_id, project_id, release, occurred_at DESC);
CREATE INDEX deployments_service_time ON deployments (organization_id, service_id, occurred_at DESC) WHERE service_id IS NOT NULL;

ALTER TABLE deployments ENABLE ROW LEVEL SECURITY;
ALTER TABLE deployments FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON deployments
  USING      (organization_id = (SELECT nullif(current_setting('app.org_id', true), '')::uuid))
  WITH CHECK (organization_id = (SELECT nullif(current_setting('app.org_id', true), '')::uuid));

-- Append-only facts: no UPDATE/DELETE for anybody. The API only reads (no human-session recording path, FD-12); the worker records.
REVOKE ALL ON deployments FROM PUBLIC;
GRANT SELECT ON deployments TO nexus_app;
GRANT SELECT, INSERT ON deployments TO nexus_worker;

-- ============================== 2. error_groups release columns (FD-5 edit 2) ==============================
-- first_seen_release: fixed when the group row is inserted. last_seen_release: follows the newest occurrence (inserted events only).
-- nexus_worker already holds table-level UPDATE on error_groups (0002), which covers the new columns; nexus_app keeps only its column-level
-- lifecycle UPDATE grant (0006), so the API cannot write them.
ALTER TABLE error_groups ADD COLUMN first_seen_release text, ADD COLUMN last_seen_release text;
