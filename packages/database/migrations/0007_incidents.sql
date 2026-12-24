-- 0007_incidents (Phase 3 task 3.9; docs/PHASE3-IMPLEMENTATION-PLAN.md A1.2 and A3.2; ADR-003 section 3.7).
-- Contents: incident_counters, incidents, incident_events (append-only), incident_comments, incident_links, the foreign key
-- rule_firings.incident_id -> incidents (0006 left it soft on purpose), and the REPLACEMENT of list_rule_tenants() that adds the
-- open-incidents half. Executed by nexus_owner. Forward-only: no applied migration is edited. Rollback note: see the end of this file.

-- ============================== incident_counters (per-organization incident numbers; plan finding F2) ==============================
CREATE TABLE incident_counters (
  organization_id uuid PRIMARY KEY,
  last_number bigint NOT NULL DEFAULT 0
);

-- ============================== incidents ==============================
CREATE TABLE incidents (
  id uuid PRIMARY KEY,
  organization_id uuid NOT NULL,
  project_id uuid NOT NULL,
  environment_id uuid NOT NULL,
  service_id uuid,                                              -- primary service (NULL for project scope)
  number bigint NOT NULL,                                       -- per organization, from incident_counters
  title text NOT NULL CHECK (length(title) BETWEEN 1 AND 200),
  summary text CHECK (length(summary) <= 4000),
  status text NOT NULL DEFAULT 'triggered' CHECK (status IN ('triggered', 'investigating', 'identified', 'mitigating', 'resolved', 'postmortem')),
  severity text NOT NULL CHECK (severity IN ('critical', 'high', 'medium', 'low')),
  severity_rank smallint GENERATED ALWAYS AS (CASE severity WHEN 'critical' THEN 4 WHEN 'high' THEN 3 WHEN 'medium' THEN 2 ELSE 1 END) STORED,
  created_by_type text NOT NULL CHECK (created_by_type IN ('rule', 'user')),
  created_by_id uuid,                                           -- rule id or user id (soft references)
  assignee_user_id uuid,                                        -- must be an organization member with incident.manage (checked in the transaction)
  correlation_key text NOT NULL,                                -- '{project}:{env}:{scope}:{value}' (environment is part of the key, FD-1)
  origin_dedup_key text,                                        -- '{rule id}:{firing dedup key}' of the firing that created it (idempotent creation)
  idempotency_key text,                                         -- manual create retries
  opened_at timestamptz NOT NULL DEFAULT now(),
  first_signal_at timestamptz NOT NULL DEFAULT now(),
  last_signal_at timestamptz NOT NULL DEFAULT now(),
  resolved_at timestamptz,
  resolution_type text CHECK (resolution_type IN ('fixed', 'mitigated', 'false_positive', 'duplicate', 'no_action')),
  resolution_note text CHECK (length(resolution_note) <= 4000),
  postmortem text CHECK (length(postmortem) <= 20000),
  postmortem_at timestamptz,
  reopened_count int NOT NULL DEFAULT 0,
  last_reopened_at timestamptz,
  suppressed_until timestamptz,
  suppress_reason text,
  version int NOT NULL DEFAULT 1,
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (organization_id, id),
  UNIQUE (organization_id, number),
  FOREIGN KEY (organization_id, project_id) REFERENCES projects (organization_id, id),
  FOREIGN KEY (organization_id, environment_id) REFERENCES environments (organization_id, id),
  FOREIGN KEY (organization_id, service_id) REFERENCES services (organization_id, id),
  CHECK ((status IN ('resolved', 'postmortem')) = (resolved_at IS NOT NULL AND resolution_type IS NOT NULL AND resolution_note IS NOT NULL)),
  CHECK (status <> 'postmortem' OR postmortem IS NOT NULL)
);
CREATE UNIQUE INDEX incidents_origin_uq ON incidents (organization_id, origin_dedup_key) WHERE origin_dedup_key IS NOT NULL;
CREATE UNIQUE INDEX incidents_idem_uq   ON incidents (organization_id, created_by_id, idempotency_key) WHERE idempotency_key IS NOT NULL;
CREATE INDEX incidents_list     ON incidents (organization_id, status, severity_rank DESC, opened_at DESC);
CREATE INDEX incidents_project  ON incidents (organization_id, project_id, environment_id, status, last_signal_at DESC);
CREATE INDEX incidents_corrkey  ON incidents (organization_id, correlation_key, status, last_signal_at DESC);
CREATE INDEX incidents_assignee ON incidents (organization_id, assignee_user_id, status) WHERE assignee_user_id IS NOT NULL;

-- ============================== incident_events (the timeline; append-only) ==============================
CREATE TABLE incident_events (
  id uuid PRIMARY KEY,
  organization_id uuid NOT NULL,
  incident_id uuid NOT NULL,
  occurred_at timestamptz NOT NULL DEFAULT now(),
  actor_type text NOT NULL CHECK (actor_type IN ('user', 'rule', 'system', 'ai')),
  actor_id uuid,
  kind text NOT NULL CHECK (kind IN ('created', 'status_changed', 'severity_changed', 'assigned', 'unassigned', 'title_changed', 'summary_changed', 'signal_recorded', 'condition_cleared',
        'link_attached', 'link_detached', 'reopened', 'suppressed', 'unsuppressed', 'comment_added', 'comment_deleted', 'resolution_updated', 'postmortem_saved',
        'investigation_started', 'recommendation_decision')),  -- the last two are reserved for Phase 5
  data jsonb NOT NULL DEFAULT '{}'::jsonb,
  dedup_key text,
  UNIQUE (organization_id, id),
  FOREIGN KEY (organization_id, incident_id) REFERENCES incidents (organization_id, id)
);
CREATE UNIQUE INDEX incident_events_dedup ON incident_events (organization_id, incident_id, dedup_key) WHERE dedup_key IS NOT NULL;
CREATE INDEX incident_events_timeline ON incident_events (organization_id, incident_id, occurred_at, id);

-- Immutability (same pattern as audit_logs in 0003): the runtime roles hold no UPDATE/DELETE/TRUNCATE grant, and the trigger also stops the owner.
CREATE FUNCTION public.incident_events_immutable() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN RAISE EXCEPTION 'incident_events is append-only' USING ERRCODE = '42501'; END $$;
CREATE TRIGGER incident_events_no_update BEFORE UPDATE OR DELETE ON incident_events FOR EACH ROW EXECUTE FUNCTION public.incident_events_immutable();
CREATE TRIGGER incident_events_no_truncate BEFORE TRUNCATE ON incident_events FOR EACH STATEMENT EXECUTE FUNCTION public.incident_events_immutable();

-- ============================== incident_comments ==============================
CREATE TABLE incident_comments (
  id uuid PRIMARY KEY,
  organization_id uuid NOT NULL,
  incident_id uuid NOT NULL,
  author_id uuid NOT NULL,
  body text NOT NULL CHECK (length(body) BETWEEN 1 AND 10000),
  idempotency_key text,
  created_at timestamptz NOT NULL DEFAULT now(),
  edited_at timestamptz,
  deleted_at timestamptz,
  deleted_by uuid,
  UNIQUE (organization_id, id),
  FOREIGN KEY (organization_id, incident_id) REFERENCES incidents (organization_id, id)
);
CREATE UNIQUE INDEX incident_comments_idem ON incident_comments (organization_id, author_id, idempotency_key) WHERE idempotency_key IS NOT NULL;
CREATE INDEX incident_comments_list ON incident_comments (organization_id, incident_id, created_at, id);

-- ============================== incident_links (A3.2: created now; the correlation algorithms belong to task 3.11) ==============================
CREATE TABLE incident_links (
  id uuid PRIMARY KEY,
  organization_id uuid NOT NULL,
  incident_id uuid NOT NULL,
  kind text NOT NULL CHECK (kind IN ('error_group', 'rule_firing', 'deployment', 'metric_series', 'trace')),
  ref_id uuid,
  ref_text text,                                                -- uuid for rows, text for trace ids (32 hex); soft references, no FK to partitioned or other-owned data
  ref_key text GENERATED ALWAYS AS (coalesce(ref_id::text, ref_text)) STORED NOT NULL,
  reason text NOT NULL CHECK (reason IN ('rule_fired', 'same_trace', 'dependency', 'deployment_window', 'manual')),
  correlator text NOT NULL,
  correlator_version int NOT NULL DEFAULT 1,
  evidence jsonb NOT NULL CHECK (pg_column_size(evidence) <= 8192),
  added_by_type text NOT NULL CHECK (added_by_type IN ('rule', 'system', 'user')),
  added_by_id uuid,
  added_at timestamptz NOT NULL DEFAULT now(),
  removed_at timestamptz,
  removed_by uuid,
  CHECK (ref_id IS NOT NULL OR ref_text IS NOT NULL),
  UNIQUE (organization_id, id),
  FOREIGN KEY (organization_id, incident_id) REFERENCES incidents (organization_id, id)
);
CREATE UNIQUE INDEX incident_links_uq ON incident_links (organization_id, incident_id, kind, ref_key);   -- a removed link keeps its row: the unique index holds the tombstone
CREATE INDEX incident_links_ref ON incident_links (organization_id, kind, ref_key) WHERE removed_at IS NULL;

-- ============================== rule_firings.incident_id gets its foreign key (0006 deliberately left it soft) ==============================
-- Composite and MATCH SIMPLE: a firing without an incident (incident_id NULL) is unconstrained; a set value must be an incident of the SAME organization.
ALTER TABLE rule_firings ADD CONSTRAINT rule_firings_incident_fk FOREIGN KEY (organization_id, incident_id) REFERENCES incidents (organization_id, id);

-- ============================== RLS (fail closed, forced even for the owner) ==============================
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['incident_counters', 'incidents', 'incident_events', 'incident_comments', 'incident_links'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format($f$CREATE POLICY tenant_isolation ON %I
      USING      (organization_id = (SELECT nullif(current_setting('app.org_id', true), '')::uuid))
      WITH CHECK (organization_id = (SELECT nullif(current_setting('app.org_id', true), '')::uuid))$f$, t);
  END LOOP;
END $$;

-- ============================== privileges (no DELETE anywhere on incident data) ==============================
REVOKE ALL ON incident_counters, incidents, incident_events, incident_comments, incident_links FROM PUBLIC;

GRANT SELECT, INSERT, UPDATE ON incident_counters TO nexus_app, nexus_worker;
GRANT SELECT, INSERT, UPDATE ON incidents TO nexus_app, nexus_worker;
GRANT SELECT, INSERT ON incident_events TO nexus_app, nexus_worker;
GRANT SELECT, INSERT ON incident_comments TO nexus_app;
GRANT UPDATE (body, edited_at, deleted_at, deleted_by) ON incident_comments TO nexus_app;
GRANT SELECT ON incident_comments TO nexus_worker;
GRANT SELECT, INSERT ON incident_links TO nexus_app, nexus_worker;
GRANT UPDATE (removed_at, removed_by) ON incident_links TO nexus_app;

-- ============================== list_rule_tenants(): REPLACED to add the open-incidents half (ADR-003 section 3.7) ==============================
-- Same signature, so CREATE OR REPLACE keeps the owner (nexus_definer), the ACL and the hardening; they are re-asserted below anyway.
-- The only new capability of nexus_definer: SELECT (organization_id, status) on incidents, through a SELECT-only role-specific policy.
GRANT SELECT (organization_id, status) ON incidents TO nexus_definer;
CREATE POLICY enum_definer ON incidents FOR SELECT TO nexus_definer USING (true);

CREATE OR REPLACE FUNCTION public.list_rule_tenants(p_after uuid DEFAULT NULL, p_limit integer DEFAULT 500)
RETURNS TABLE (organization_id uuid)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
  SELECT o.id
  FROM public.organizations AS o
  WHERE o.deleted_at IS NULL
    AND (p_after IS NULL OR o.id > p_after)
    AND (
      EXISTS (
        SELECT 1 FROM public.rules AS r
        WHERE r.organization_id = o.id AND r.enabled AND r.deleted_at IS NULL AND r.eval_interval_seconds IS NOT NULL
      )
      OR EXISTS (
        SELECT 1 FROM public.incidents AS i
        WHERE i.organization_id = o.id AND i.status NOT IN ('resolved', 'postmortem')
      )
    )
  ORDER BY o.id
  LIMIT least(greatest(coalesce(p_limit, 500), 1), 1000)
$$;
ALTER FUNCTION public.list_rule_tenants(uuid, integer) OWNER TO nexus_definer;
REVOKE ALL ON FUNCTION public.list_rule_tenants(uuid, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.list_rule_tenants(uuid, integer) TO nexus_worker;   -- not nexus_app

-- ============================== rollback note ==============================
-- Forward-only runner; a rollback is a NEW migration, in this order:
--   re-create list_rule_tenants() from 0006 (rules half only); DROP POLICY enum_definer ON incidents; REVOKE SELECT (organization_id, status) ON incidents FROM nexus_definer;
--   ALTER TABLE rule_firings DROP CONSTRAINT rule_firings_incident_fk;
--   DROP TABLE incident_links, incident_comments, incident_events, incidents, incident_counters; DROP FUNCTION public.incident_events_immutable();
-- Safe only while no incident data matters.
