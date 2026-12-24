-- 0014_metrics: basic metrics storage (task 3.15, plan section 6 / M.4). Owned by the metrics module. A small workstream, not an observability platform.
--   metric_series : identity of a series (project/environment/service/name/kind/unit + canonical attribute hash + bounded attributes), NOT partitioned,
--                   hard cap of 500 series per project enforced by a database trigger (the writer also checks; the trigger is the backstop).
--   metric_points : daily-partitioned by occurred_at, parent owned by nexus_partitioner (same split as error_events / log_records, 0002 / 0010),
--                   30-day retention by partition drop (RETENTION_DAYS in telemetry/partition-maintenance.ts).
-- Executed by nexus_owner. Forward-only.

-- ============================== 1. metric_series ==============================
CREATE TABLE metric_series (
  id uuid PRIMARY KEY,
  organization_id uuid NOT NULL,
  project_id uuid NOT NULL,
  environment_id uuid NOT NULL,
  service_id uuid NOT NULL,
  name text NOT NULL CHECK (length(name) BETWEEN 1 AND 200),
  kind text NOT NULL CHECK (kind IN ('gauge', 'sum_delta')),
  unit text CHECK (length(unit) <= 50),
  -- sha256 (hex) over kind + canonical (sorted-key) JSON of the bounded attributes: the identity of the attribute set
  attribute_hash text NOT NULL CHECK (attribute_hash ~ '^[0-9a-f]{64}$'),
  -- bounded by the writer (at most 8 keys, short scalar string values); the CHECK is the database-side bound
  attributes jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(attributes) = 'object' AND octet_length(attributes::text) <= 2048),
  first_seen_at timestamptz NOT NULL DEFAULT now(),
  last_seen_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (organization_id, id),
  UNIQUE (organization_id, project_id, id),
  UNIQUE (organization_id, project_id, environment_id, service_id, name, attribute_hash),
  FOREIGN KEY (organization_id, project_id) REFERENCES projects (organization_id, id),
  FOREIGN KEY (organization_id, environment_id) REFERENCES environments (organization_id, id),
  FOREIGN KEY (organization_id, service_id) REFERENCES services (organization_id, id)
);
CREATE INDEX metric_series_env_name ON metric_series (organization_id, project_id, environment_id, name, id);

ALTER TABLE metric_series ENABLE ROW LEVEL SECURITY;
ALTER TABLE metric_series FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON metric_series
  USING      (organization_id = (SELECT nullif(current_setting('app.org_id', true), '')::uuid))
  WITH CHECK (organization_id = (SELECT nullif(current_setting('app.org_id', true), '')::uuid));

REVOKE ALL ON metric_series FROM PUBLIC;
GRANT SELECT ON metric_series TO nexus_app;
GRANT SELECT, INSERT ON metric_series TO nexus_worker;
GRANT UPDATE (last_seen_at) ON metric_series TO nexus_worker;

-- Hard per-project cardinality guard (500). Serialized per project with a transaction-level advisory lock (the writer takes the same lock before it
-- counts, re-entrant within the transaction), so concurrent workers cannot overshoot. Runs as the invoker: RLS applies to the count.
CREATE FUNCTION metric_series_cap_guard() RETURNS trigger LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended('metric_series:' || NEW.project_id::text, 0));
  IF (SELECT count(*) FROM metric_series WHERE organization_id = NEW.organization_id AND project_id = NEW.project_id) >= 500 THEN
    RAISE EXCEPTION 'series_cardinality_exceeded: at most 500 metric series per project' USING ERRCODE = '54000';
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION metric_series_cap_guard() FROM PUBLIC;
CREATE TRIGGER metric_series_cap BEFORE INSERT ON metric_series FOR EACH ROW EXECUTE FUNCTION metric_series_cap_guard();

-- ============================== 2. metric_points (partitioned) ==============================
CREATE TABLE metric_points (
  organization_id uuid NOT NULL,
  project_id uuid NOT NULL,
  series_id uuid NOT NULL,
  occurred_at timestamptz NOT NULL,
  event_id uuid NOT NULL,
  received_at timestamptz NOT NULL,
  ingest_request_id uuid NOT NULL,
  value double precision NOT NULL CHECK (value NOT IN ('NaN', 'Infinity', '-Infinity')),
  -- the partition key is part of the primary key; the key doubles as the event-level dedup anchor (ADR-004 3.5 / A-3)
  PRIMARY KEY (organization_id, series_id, occurred_at, event_id),
  -- series and points stay inside one tenant AND one project
  FOREIGN KEY (organization_id, project_id, series_id) REFERENCES metric_series (organization_id, project_id, id)
) PARTITION BY RANGE (occurred_at);
-- The plan's (organization_id, series_id, occurred_at DESC) index is the primary key itself (a btree scans backwards); no second index.

ALTER TABLE metric_points ENABLE ROW LEVEL SECURITY;
ALTER TABLE metric_points FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON metric_points
  USING      (organization_id = (SELECT nullif(current_setting('app.org_id', true), '')::uuid))
  WITH CHECK (organization_id = (SELECT nullif(current_setting('app.org_id', true), '')::uuid));

-- Privileges on the parent only; runtime roles never get grants on partitions. Nobody gets UPDATE/DELETE: retention is by partition.
REVOKE ALL ON metric_points FROM PUBLIC;
GRANT SELECT ON metric_points TO nexus_app;
GRANT SELECT, INSERT ON metric_points TO nexus_worker;

-- Creating a partition clones the parent's foreign keys, which needs REFERENCES on the referenced tables (projects: granted in 0002).
GRANT REFERENCES ON metric_series TO nexus_partitioner;
ALTER TABLE metric_points OWNER TO nexus_partitioner;
