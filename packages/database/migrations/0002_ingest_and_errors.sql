-- 0002_ingest_and_errors: durable inbox, idempotency, error groups and partitioned error events.
-- Partitioned parents are owned by nexus_partitioner (ADR-003 3.1): partition DDL needs ownership of the parent, and
-- BYPASSRLS confers none. Partitions are provisioned by the maintenance job (nexus_maint), never by this migration.

-- ---- error_groups (fingerprint v1 grouping, Phase 1) -----------------------------------------------------------------
CREATE TABLE error_groups (
  id uuid PRIMARY KEY,
  organization_id uuid NOT NULL,
  project_id uuid NOT NULL,
  environment_id uuid NOT NULL,
  service_id uuid NOT NULL,
  fingerprint text NOT NULL,
  fp_version text NOT NULL,
  type text NOT NULL,
  title text,
  culprit text,
  status text NOT NULL DEFAULT 'unresolved' CHECK (status IN ('unresolved', 'resolved', 'ignored')),
  first_seen_at timestamptz NOT NULL,
  last_seen_at timestamptz NOT NULL,
  occurrence_count bigint NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (organization_id, project_id, environment_id, service_id, fingerprint),
  UNIQUE (organization_id, id),
  FOREIGN KEY (organization_id, project_id) REFERENCES projects (organization_id, id),
  FOREIGN KEY (organization_id, environment_id) REFERENCES environments (organization_id, id),
  FOREIGN KEY (organization_id, service_id) REFERENCES services (organization_id, id)
);
CREATE INDEX error_groups_project_status_seen ON error_groups (organization_id, project_id, status, last_seen_at DESC);
CREATE INDEX error_groups_service_seen ON error_groups (organization_id, service_id, last_seen_at DESC);

-- ---- request-level idempotency (small rows, NOT partitioned: uniqueness cannot span partitions, ADR-004 3.5) --------
CREATE TABLE ingest_idempotency (
  organization_id uuid NOT NULL,
  project_id uuid NOT NULL,
  idempotency_key text NOT NULL,
  request_id uuid NOT NULL,
  request_received_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (organization_id, project_id, idempotency_key),
  FOREIGN KEY (organization_id, project_id) REFERENCES projects (organization_id, id)
);

-- ---- durable inbox (daily partitions by received_at, 72 h retention) --------------------------------------------------
CREATE TABLE ingest_requests (
  id uuid NOT NULL,
  organization_id uuid NOT NULL,
  project_id uuid NOT NULL,
  environment_id uuid NOT NULL,
  api_key_id uuid NOT NULL,
  source text NOT NULL CHECK (source IN ('sdk', 'otlp', 'api')),
  received_at timestamptz NOT NULL,
  payload jsonb NOT NULL,
  payload_bytes integer NOT NULL,
  event_count integer NOT NULL,
  processed_at timestamptz,
  process_attempts integer NOT NULL DEFAULT 0,
  PRIMARY KEY (received_at, id),
  FOREIGN KEY (organization_id, project_id) REFERENCES projects (organization_id, id),
  FOREIGN KEY (organization_id, environment_id) REFERENCES environments (organization_id, id)
) PARTITION BY RANGE (received_at);
CREATE INDEX ingest_requests_org_id ON ingest_requests (organization_id, id);
CREATE INDEX ingest_requests_unprocessed ON ingest_requests (organization_id, received_at) WHERE processed_at IS NULL;

-- ---- error events (daily partitions by occurred_at, 30 d retention) ---------------------------------------------------
CREATE TABLE error_events (
  id uuid NOT NULL,
  organization_id uuid NOT NULL,
  project_id uuid NOT NULL,
  environment_id uuid NOT NULL,
  service_id uuid NOT NULL,
  group_id uuid NOT NULL,
  event_id uuid NOT NULL,
  ingest_request_id uuid NOT NULL,
  occurred_at timestamptz NOT NULL,
  received_at timestamptz NOT NULL,
  release text,
  severity text NOT NULL,
  type text NOT NULL,
  message text,
  handled boolean NOT NULL DEFAULT true,
  frames jsonb,
  trace_id text,
  span_id text,
  attributes jsonb NOT NULL DEFAULT '{}'::jsonb,
  flags text[] NOT NULL DEFAULT '{}',
  PRIMARY KEY (occurred_at, id),
  FOREIGN KEY (organization_id, project_id) REFERENCES projects (organization_id, id),
  FOREIGN KEY (organization_id, environment_id) REFERENCES environments (organization_id, id),
  FOREIGN KEY (organization_id, service_id) REFERENCES services (organization_id, id),
  FOREIGN KEY (organization_id, group_id) REFERENCES error_groups (organization_id, id)
) PARTITION BY RANGE (occurred_at);
-- Event-level dedup holds only for identical occurred_at (partition key must be in the unique index): ADR-004 3.5 / A-3.
CREATE UNIQUE INDEX error_events_dedup ON error_events (organization_id, project_id, event_id, occurred_at);
CREATE INDEX error_events_group_time ON error_events (organization_id, group_id, occurred_at DESC);
CREATE INDEX error_events_service_time ON error_events (organization_id, project_id, service_id, occurred_at DESC);
CREATE INDEX error_events_trace ON error_events (organization_id, trace_id) WHERE trace_id IS NOT NULL;

-- ---- RLS (parents; provisioning adds ENABLE + FORCE + policy on every partition) --------------------------------------
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['error_groups', 'ingest_idempotency', 'ingest_requests', 'error_events'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format($f$CREATE POLICY tenant_isolation ON %I
      USING      (organization_id = (SELECT nullif(current_setting('app.org_id', true), '')::uuid))
      WITH CHECK (organization_id = (SELECT nullif(current_setting('app.org_id', true), '')::uuid))$f$, t);
  END LOOP;
END $$;

-- ---- Privileges (parents only; runtime roles never get grants on partitions) ------------------------------------------
REVOKE ALL ON error_groups, ingest_idempotency, ingest_requests, error_events FROM PUBLIC;
GRANT SELECT ON error_groups TO nexus_app;
GRANT SELECT, INSERT, UPDATE ON error_groups TO nexus_worker;
GRANT SELECT, INSERT ON ingest_idempotency TO nexus_app;
GRANT SELECT, DELETE ON ingest_idempotency TO nexus_worker;       -- retention delete runs per tenant (job: pending)
GRANT SELECT, INSERT ON ingest_requests TO nexus_app;
GRANT SELECT, UPDATE ON ingest_requests TO nexus_worker;
GRANT SELECT ON error_events TO nexus_app;
GRANT SELECT, INSERT ON error_events TO nexus_worker;

-- ---- Partition ownership split (ADR-003 3.1; verified by packages/database/test) -------------------------------------
-- Creating a partition clones the parent's foreign keys, which needs REFERENCES on the referenced tables.
GRANT REFERENCES ON projects, environments, services, error_groups TO nexus_partitioner;
ALTER TABLE ingest_requests OWNER TO nexus_partitioner;
ALTER TABLE error_events OWNER TO nexus_partitioner;
