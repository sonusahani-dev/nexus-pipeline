-- Phase 6: Integrations (GitHub least-privilege connection + commit context, Slack).
-- Strictly tenant-isolated (FORCE ROW LEVEL SECURITY, app.org_id).

CREATE TABLE integrations (
  id uuid PRIMARY KEY,
  organization_id uuid NOT NULL REFERENCES organizations (id),
  kind text NOT NULL CHECK (kind IN ('github', 'slack')),
  name text NOT NULL,
  config_encrypted bytea,
  key_id text,
  display_hint text NOT NULL,
  enabled boolean NOT NULL DEFAULT true,
  created_by uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz,
  UNIQUE (organization_id, id)
);

CREATE INDEX integrations_org_kind ON integrations (organization_id, kind) WHERE deleted_at IS NULL;

CREATE TABLE github_commit_contexts (
  id uuid PRIMARY KEY,
  organization_id uuid NOT NULL REFERENCES organizations (id),
  deployment_id uuid,
  repository text NOT NULL,
  commit_sha text NOT NULL,
  previous_sha text,
  compare_url text,
  commit_summary text,
  files_changed integer NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX github_commit_contexts_org_deploy ON github_commit_contexts (organization_id, deployment_id);

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['integrations', 'github_commit_contexts'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format($f$CREATE POLICY tenant_isolation ON %I
      USING      (organization_id = (SELECT nullif(current_setting('app.org_id', true), '')::uuid))
      WITH CHECK (organization_id = (SELECT nullif(current_setting('app.org_id', true), '')::uuid))$f$, t);
  END LOOP;
END $$;

REVOKE ALL ON integrations, github_commit_contexts FROM PUBLIC;
GRANT SELECT (id, organization_id, kind, name, display_hint, enabled, created_by, created_at, updated_at, deleted_at) ON integrations TO nexus_app;
GRANT INSERT, UPDATE ON integrations TO nexus_app;
GRANT SELECT ON integrations TO nexus_worker;
GRANT SELECT, INSERT ON github_commit_contexts TO nexus_app, nexus_worker;
