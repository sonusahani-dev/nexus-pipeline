-- 0010_log_records: daily-partitioned log storage (task 3.14, plan B1.2, FD-3). Owned by the logs module.
-- Same ownership split as error_events (0002): the parent is owned by nexus_partitioner, partitions are provisioned by the
-- maintenance job (nexus_maint), which also enables, forces and adds the tenant policy on every partition.
-- NO text-search or message index here: the S-4 log-search architecture is an explicit decision gate (FD-4, tasks 3.4/3.4a).

CREATE TABLE log_records (
  id uuid NOT NULL,
  organization_id uuid NOT NULL,
  project_id uuid NOT NULL,
  environment_id uuid NOT NULL,
  service_id uuid NOT NULL,
  ingest_request_id uuid NOT NULL,
  event_id uuid NOT NULL,
  occurred_at timestamptz NOT NULL,
  received_at timestamptz NOT NULL,
  severity text NOT NULL CHECK (severity IN ('debug', 'info', 'warn', 'error', 'fatal')),
  message text NOT NULL,
  body jsonb,
  logger text,
  trace_id text,
  span_id text,
  release text,
  attributes jsonb NOT NULL DEFAULT '{}'::jsonb,
  flags text[] NOT NULL DEFAULT '{}',
  PRIMARY KEY (occurred_at, id),
  FOREIGN KEY (organization_id, project_id) REFERENCES projects (organization_id, id),
  FOREIGN KEY (organization_id, environment_id) REFERENCES environments (organization_id, id),
  FOREIGN KEY (organization_id, service_id) REFERENCES services (organization_id, id)
) PARTITION BY RANGE (occurred_at);

-- Event-level dedup holds for an identical occurred_at (the partition key must be in the unique index): ADR-004 3.5 / A-3.
CREATE UNIQUE INDEX log_records_dedup ON log_records (organization_id, project_id, event_id, occurred_at);
CREATE INDEX log_records_env_time ON log_records (organization_id, project_id, environment_id, occurred_at DESC, id DESC);
CREATE INDEX log_records_service_time ON log_records (organization_id, project_id, service_id, occurred_at DESC, id DESC);
CREATE INDEX log_records_trace ON log_records (organization_id, trace_id) WHERE trace_id IS NOT NULL;

ALTER TABLE log_records ENABLE ROW LEVEL SECURITY;
ALTER TABLE log_records FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON log_records
  USING      (organization_id = (SELECT nullif(current_setting('app.org_id', true), '')::uuid))
  WITH CHECK (organization_id = (SELECT nullif(current_setting('app.org_id', true), '')::uuid));

-- Privileges on the parent only; runtime roles never get grants on partitions. Nobody gets UPDATE/DELETE: retention is by partition.
REVOKE ALL ON log_records FROM PUBLIC;
GRANT SELECT ON log_records TO nexus_app;
GRANT SELECT, INSERT ON log_records TO nexus_worker;

-- REFERENCES on projects, environments and services was granted to nexus_partitioner in 0002 (partition creation clones the FKs).
ALTER TABLE log_records OWNER TO nexus_partitioner;
