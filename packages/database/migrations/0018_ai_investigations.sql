-- Phase 5: AI Investigation Engine (ADR-006, AI-GOVERNANCE).
-- Tables: ai_investigations, ai_findings, ai_recommendations.
-- Strictly tenant-isolated (FORCE ROW LEVEL SECURITY, app.org_id), least-privilege grants.

CREATE TABLE ai_investigations (
  id uuid PRIMARY KEY,
  organization_id uuid NOT NULL REFERENCES organizations (id),
  incident_id uuid NOT NULL,
  status text NOT NULL DEFAULT 'queued'
    CHECK (status IN ('queued', 'running', 'completed', 'failed_validation', 'failed', 'cancelled')),
  provider text NOT NULL,
  model text NOT NULL,
  prompt_version text NOT NULL,
  schema_version text NOT NULL,
  pack_hash text,
  pack jsonb, -- redacted evidence pack snapshot
  input_tokens integer NOT NULL DEFAULT 0,
  output_tokens integer NOT NULL DEFAULT 0,
  cost_usd double precision NOT NULL DEFAULT 0,
  calls_used integer NOT NULL DEFAULT 0,
  summary text,
  insufficient_evidence boolean NOT NULL DEFAULT false,
  evidence_strength jsonb,
  validation_stats jsonb,
  failure_reason text,
  requested_by uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  started_at timestamptz,
  completed_at timestamptz,
  cancelled_at timestamptz,
  UNIQUE (organization_id, id),
  FOREIGN KEY (organization_id, incident_id) REFERENCES incidents (organization_id, id) ON DELETE CASCADE
);

-- One active investigation per incident (AI-GOVERNANCE section 8).
CREATE UNIQUE INDEX ai_investigations_one_active
  ON ai_investigations (organization_id, incident_id)
  WHERE status IN ('queued', 'running');

CREATE INDEX ai_investigations_org_created
  ON ai_investigations (organization_id, created_at DESC);

CREATE INDEX ai_investigations_org_incident
  ON ai_investigations (organization_id, incident_id, created_at DESC);

CREATE TABLE ai_findings (
  id uuid PRIMARY KEY,
  organization_id uuid NOT NULL,
  investigation_id uuid NOT NULL,
  kind text NOT NULL CHECK (kind IN ('fact', 'hypothesis')),
  statement text NOT NULL,
  rank integer,
  evidence_ids text[] NOT NULL DEFAULT '{}',
  contradicting_evidence_ids text[] NOT NULL DEFAULT '{}',
  quoted_values jsonb NOT NULL DEFAULT '[]'::jsonb,
  gaps text[] NOT NULL DEFAULT '{}',
  evidence_strength jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (organization_id, id),
  FOREIGN KEY (organization_id, investigation_id) REFERENCES ai_investigations (organization_id, id) ON DELETE CASCADE
);

CREATE INDEX ai_findings_investigation
  ON ai_findings (organization_id, investigation_id);

CREATE TABLE ai_recommendations (
  id uuid PRIMARY KEY,
  organization_id uuid NOT NULL,
  investigation_id uuid NOT NULL,
  hypothesis_id uuid NOT NULL,
  text text NOT NULL,
  risk text NOT NULL CHECK (risk IN ('low', 'medium', 'high')),
  status text NOT NULL DEFAULT 'proposed' CHECK (status IN ('proposed', 'approved', 'rejected')),
  decided_by uuid,
  decision_note text,
  decided_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (organization_id, id),
  FOREIGN KEY (organization_id, investigation_id) REFERENCES ai_investigations (organization_id, id) ON DELETE CASCADE,
  FOREIGN KEY (organization_id, hypothesis_id) REFERENCES ai_findings (organization_id, id) ON DELETE CASCADE
);

CREATE INDEX ai_recommendations_investigation
  ON ai_recommendations (organization_id, investigation_id);

-- ============================== RLS (fail closed, forced even for the owner) ==============================
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['ai_investigations', 'ai_findings', 'ai_recommendations'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format($f$CREATE POLICY tenant_isolation ON %I
      USING      (organization_id = (SELECT nullif(current_setting('app.org_id', true), '')::uuid))
      WITH CHECK (organization_id = (SELECT nullif(current_setting('app.org_id', true), '')::uuid))$f$, t);
  END LOOP;
END $$;

-- ============================== privileges ==============================
REVOKE ALL ON ai_investigations, ai_findings, ai_recommendations FROM PUBLIC;

GRANT SELECT, INSERT, UPDATE ON ai_investigations TO nexus_app, nexus_worker;
GRANT SELECT, INSERT ON ai_findings TO nexus_app, nexus_worker;
GRANT SELECT, INSERT, UPDATE ON ai_recommendations TO nexus_app, nexus_worker;
