-- 0008_service_dependencies (Phase 3 task 3.10; docs/PHASE3-IMPLEMENTATION-PLAN.md A4.2, A4.5, A4.6; ADR-003 section 3.7).
-- Contents: (1) service_dependencies (declared and observed edges between services of ONE project), (2) the purpose-specific id-only
-- tenant-listing function list_dependency_tenants() for the inference/prune sweeper.
-- Executed by nexus_owner. Forward-only. Rollback note: see the end of this file.
-- The additive key services (organization_id, id, project_id) needed for same-project composite FKs already exists from 0006
-- (services_org_id_project_uq), so this migration adds no further unique key.

-- ============================== 1. service_dependencies ==============================
CREATE TABLE service_dependencies (
  id uuid PRIMARY KEY,
  organization_id uuid NOT NULL,
  project_id uuid NOT NULL,                       -- project-level (topology is environment-independent)
  source_service_id uuid NOT NULL,                -- the dependent ("source depends on target"); for undirected rows the smaller uuid
  target_service_id uuid NOT NULL,
  directed boolean NOT NULL DEFAULT true,         -- false = trace co-occurrence only (no direction known)
  declared boolean NOT NULL DEFAULT false,
  declared_by uuid,                               -- user id (soft reference: users are global)
  declared_at timestamptz,
  declared_note text CHECK (length(declared_note) <= 500),
  observed_count int NOT NULL DEFAULT 0 CHECK (observed_count >= 0),
  observed_first_at timestamptz,
  observed_last_at timestamptz,                   -- per-edge watermark of the inference job (idempotency, A4.5)
  observed_via text CHECK (observed_via IN ('peer_service_attr', 'trace_cooccurrence')),
  evidence jsonb NOT NULL DEFAULT '[]'::jsonb,    -- last <= 5 samples [{via, trace_id?, event_id?, at}]
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'dismissed')),
  dismissed_by uuid,
  dismissed_at timestamptz,
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK (source_service_id <> target_service_id),                                              -- self edge forbidden
  CHECK (declared OR observed_count > 0),                                                      -- no edge without provenance
  CHECK (directed OR source_service_id < target_service_id),                                   -- undirected rows are canonical (smaller id first)
  CHECK (directed OR NOT declared),                                                            -- declared edges are always directed
  CHECK (jsonb_typeof(evidence) = 'array' AND jsonb_array_length(evidence) <= 5),
  CHECK (observed_count = 0 OR (observed_via IS NOT NULL AND observed_last_at IS NOT NULL AND observed_first_at IS NOT NULL)),
  CHECK (observed_via IS NULL OR ((observed_via = 'trace_cooccurrence') = (NOT directed))),    -- co-occurrence is undirected, attribute edges are directed
  CHECK (NOT declared OR (declared_at IS NOT NULL AND declared_by IS NOT NULL)),
  CHECK ((status = 'dismissed') = (dismissed_at IS NOT NULL AND dismissed_by IS NOT NULL)),
  UNIQUE (organization_id, id),
  UNIQUE (organization_id, project_id, source_service_id, target_service_id, directed),
  FOREIGN KEY (organization_id, project_id) REFERENCES projects (organization_id, id),
  -- Both services must belong to the SAME organization AND the SAME project: unrepresentable otherwise, whoever writes.
  FOREIGN KEY (organization_id, source_service_id, project_id) REFERENCES services (organization_id, id, project_id),
  FOREIGN KEY (organization_id, target_service_id, project_id) REFERENCES services (organization_id, id, project_id)
);
CREATE INDEX service_deps_source ON service_dependencies (organization_id, project_id, source_service_id) WHERE status = 'active';
CREATE INDEX service_deps_target ON service_dependencies (organization_id, project_id, target_service_id) WHERE status = 'active';
-- prune sweep: stale non-declared rows of one organization
CREATE INDEX service_deps_prune ON service_dependencies (organization_id, observed_last_at) WHERE NOT declared;

-- ============================== RLS (fail closed, forced even for the owner) ==============================
ALTER TABLE service_dependencies ENABLE ROW LEVEL SECURITY;
ALTER TABLE service_dependencies FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON service_dependencies
  USING      (organization_id = (SELECT nullif(current_setting('app.org_id', true), '')::uuid))
  WITH CHECK (organization_id = (SELECT nullif(current_setting('app.org_id', true), '')::uuid));

-- DELETE is restricted per role by RESTRICTIVE policies (ANDed with tenant_isolation; a permissive second policy would only widen access).
-- Worker (pruning): never a declared row (plan A4.5; the staleness window is enforced by the prune job).
CREATE POLICY worker_delete_undeclared ON service_dependencies AS RESTRICTIVE FOR DELETE TO nexus_worker USING (NOT declared);
-- API: only to withdraw a declaration that has no observed evidence (such a row would violate the provenance CHECK once undeclared).
CREATE POLICY app_delete_declared_only ON service_dependencies AS RESTRICTIVE FOR DELETE TO nexus_app USING (declared AND observed_count = 0);

-- ============================== privileges ==============================
REVOKE ALL ON service_dependencies FROM PUBLIC;

-- API: reads; creates declared edges (column-level INSERT: it can never forge observations); changes only human-owned columns.
GRANT SELECT ON service_dependencies TO nexus_app;
GRANT INSERT (id, organization_id, project_id, source_service_id, target_service_id, directed, declared, declared_by, declared_at, declared_note, updated_at) ON service_dependencies TO nexus_app;
GRANT UPDATE (declared, declared_by, declared_at, declared_note, status, dismissed_by, dismissed_at, updated_at) ON service_dependencies TO nexus_app;
GRANT DELETE ON service_dependencies TO nexus_app;      -- limited by the RESTRICTIVE policy app_delete_declared_only

-- Worker: records observations (column-level: it can never touch declared or dismissed state); prunes stale undeclared rows.
GRANT SELECT ON service_dependencies TO nexus_worker;
GRANT INSERT (id, organization_id, project_id, source_service_id, target_service_id, directed, observed_count, observed_first_at, observed_last_at, observed_via, evidence, updated_at) ON service_dependencies TO nexus_worker;
GRANT UPDATE (observed_count, observed_first_at, observed_last_at, observed_via, evidence, updated_at) ON service_dependencies TO nexus_worker;
GRANT DELETE ON service_dependencies TO nexus_worker;   -- limited by the RESTRICTIVE policy worker_delete_undeclared

-- ============================== 2. id-only tenant listing for the dependency sweeper (ADR-003 section 3.7) ==============================
-- A distinct purpose gets its OWN function carrying only the columns it needs: organizations (id, deleted_at) and services (organization_id,
-- project_id) to find organizations with a project of at least two services. Ids only: no names, no counts in the result.
GRANT SELECT (organization_id, project_id) ON services TO nexus_definer;
CREATE POLICY enum_definer ON services FOR SELECT TO nexus_definer USING (true);
-- organizations (id, deleted_at) and its enum_definer policy already exist (0006); nothing is added there.

CREATE FUNCTION public.list_dependency_tenants(p_after uuid DEFAULT NULL, p_limit integer DEFAULT 500)
RETURNS TABLE (organization_id uuid)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
  SELECT o.id
  FROM public.organizations AS o
  WHERE o.deleted_at IS NULL
    AND (p_after IS NULL OR o.id > p_after)
    AND EXISTS (
      SELECT 1 FROM public.services AS s
      WHERE s.organization_id = o.id
      GROUP BY s.project_id
      HAVING count(*) >= 2
    )
  ORDER BY o.id
  LIMIT least(greatest(coalesce(p_limit, 500), 1), 1000)
$$;
ALTER FUNCTION public.list_dependency_tenants(uuid, integer) OWNER TO nexus_definer;
REVOKE ALL ON FUNCTION public.list_dependency_tenants(uuid, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.list_dependency_tenants(uuid, integer) TO nexus_worker;   -- not nexus_app (ADR-003 3.7)

-- ============================== rollback note ==============================
-- Forward-only runner; a rollback is a NEW migration, in this order:
--   DROP FUNCTION public.list_dependency_tenants(uuid, integer);
--   DROP POLICY enum_definer ON services; REVOKE SELECT (organization_id, project_id) ON services FROM nexus_definer;
--   DROP TABLE service_dependencies;   (drops its policies, indexes and grants)
