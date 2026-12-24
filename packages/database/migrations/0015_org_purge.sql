-- 0015_org_purge (Phase 3 task 3.17; plan FD-6, R-3.0b-2/-4). Mechanism ONLY: the retention duration is a pending OWNER DECISION (task 3.17a) and is
-- NOT a database setting; it is passed in by the worker from NEXUS_ORG_PURGE_RETENTION_DAYS (unset = purge disabled). Forward-only.
--
-- Design (decided here, "DELETE mechanism chosen at 3.17"):
--  * The purge runs as nexus_worker UNDER THE TENANT'S RLS CONTEXT (set_config app.org_id), never as the owner and never with BYPASSRLS.
--  * Every tenant table gets a DELETE grant for nexus_worker AND a RESTRICTIVE DELETE policy that only passes while the row's organization is
--    soft-deleted (`organizations.deleted_at IS NOT NULL`, read through the worker's own RLS, so only the current tenant is visible). A live
--    organization's data can therefore never be deleted by the worker role, whatever the application does; the permissive tenant_isolation
--    policy still confines every statement to the current tenant.
--  * audit_logs is NOT purged (append-only, retention for deleted organizations is an owner decision, 3.17a): no grant, no policy. Because
--    audit_logs.organization_id references organizations(id), the organization row stays as a tombstone: `data_purged_at` marks it purged.
--  * Partitioned telemetry parents (owned by nexus_partitioner, 0002/0010/0014) are deleted per tenant THROUGH THE PARENT in batches: the
--    grants and policies are created as nexus_partitioner (SET LOCAL ROLE; nexus_owner is a member). Partitions are never dropped or detached
--    for a tenant (that would destroy other tenants' rows); expired partitions keep being retired by the maintenance job.
--  * incident_events carries an append-only trigger: its DELETE branch now also allows deleting rows of a soft-deleted organization (UPDATE and
--    TRUNCATE stay forbidden; the grant plus the restrictive policy above are what limit who can reach it).

-- 1. Tombstone marker. NULL = data not yet purged.
ALTER TABLE organizations ADD COLUMN data_purged_at timestamptz;
GRANT SELECT (data_purged_at) ON organizations TO nexus_worker;
GRANT UPDATE (data_purged_at) ON organizations TO nexus_worker;
GRANT SELECT (data_purged_at) ON organizations TO nexus_definer;
-- Worker may stamp the marker only on a soft-deleted organization (the only UPDATE column is data_purged_at; tenant_isolation limits it to the tenant).
CREATE POLICY purge_stamp_deleted_only ON organizations AS RESTRICTIVE FOR UPDATE TO nexus_worker
  USING (deleted_at IS NOT NULL) WITH CHECK (deleted_at IS NOT NULL);

-- 2. Plain tenant tables: DELETE for the worker, restrictive to soft-deleted organizations.
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'rule_channels', 'rule_environments', 'rule_state', 'rule_firings', 'notification_deliveries', 'notification_channels',
    'incident_comments', 'incident_links', 'incident_events', 'incident_counters', 'incidents', 'deployments',
    'error_groups', 'metric_series', 'ingest_idempotency', 'quotas', 'usage_counters', 'api_keys', 'rules',
    'services', 'environments', 'invitations', 'organization_members', 'projects'
  ] LOOP
    EXECUTE format('GRANT DELETE ON public.%I TO nexus_worker', t);
    EXECUTE format($p$CREATE POLICY purge_deleted_org_only ON public.%I AS RESTRICTIVE FOR DELETE TO nexus_worker
      USING (organization_id IN (SELECT o.id FROM public.organizations AS o WHERE o.deleted_at IS NOT NULL))$p$, t);
  END LOOP;
END $$;

-- service_dependencies already lets the worker delete UNDECLARED rows (inference prune, 0008). Purge must also delete declared rows of a
-- soft-deleted organization: widen that one restrictive policy instead of adding a second (restrictive policies are ANDed).
ALTER POLICY worker_delete_undeclared ON service_dependencies TO nexus_worker
  USING ((NOT declared) OR organization_id IN (SELECT o.id FROM public.organizations AS o WHERE o.deleted_at IS NOT NULL));

-- 3. Partitioned telemetry parents (owner nexus_partitioner). Deleting through the parent applies the parent's tenant_isolation policy.
SET LOCAL ROLE nexus_partitioner;
GRANT DELETE ON error_events, ingest_requests, log_records, metric_points TO nexus_worker;
CREATE POLICY purge_deleted_org_only ON error_events AS RESTRICTIVE FOR DELETE TO nexus_worker
  USING (organization_id IN (SELECT o.id FROM public.organizations AS o WHERE o.deleted_at IS NOT NULL));
CREATE POLICY purge_deleted_org_only ON ingest_requests AS RESTRICTIVE FOR DELETE TO nexus_worker
  USING (organization_id IN (SELECT o.id FROM public.organizations AS o WHERE o.deleted_at IS NOT NULL));
CREATE POLICY purge_deleted_org_only ON log_records AS RESTRICTIVE FOR DELETE TO nexus_worker
  USING (organization_id IN (SELECT o.id FROM public.organizations AS o WHERE o.deleted_at IS NOT NULL));
CREATE POLICY purge_deleted_org_only ON metric_points AS RESTRICTIVE FOR DELETE TO nexus_worker
  USING (organization_id IN (SELECT o.id FROM public.organizations AS o WHERE o.deleted_at IS NOT NULL));
RESET ROLE;

-- 4. incident_events: allow DELETE of a soft-deleted organization's rows only (the trigger runs as the deleting role, whose RLS exposes the tenant's organization row).
CREATE OR REPLACE FUNCTION public.incident_events_immutable() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF EXISTS (SELECT 1 FROM public.organizations AS o WHERE o.id = OLD.organization_id AND o.deleted_at IS NOT NULL) THEN
      RETURN OLD;
    END IF;
  END IF;
  RAISE EXCEPTION 'incident_events is append-only' USING ERRCODE = '42501';
END $$;

-- 5. Candidate listing: ids only, SECURITY DEFINER owned by nexus_definer (same pattern as list_rule_tenants). Soft-deleted, not yet purged, and
-- deleted at least p_retention_days days ago. The floor of 1 day is enforced HERE as well as in the application: 0 or negative raises.
CREATE FUNCTION public.list_purgeable_organizations(p_retention_days integer, p_limit integer DEFAULT 100)
RETURNS TABLE (organization_id uuid)
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF p_retention_days IS NULL OR p_retention_days < 1 OR p_retention_days > 3650 THEN
    RAISE EXCEPTION 'list_purgeable_organizations: p_retention_days must be 1..3650' USING ERRCODE = '22023';
  END IF;
  RETURN QUERY
    SELECT o.id
    FROM public.organizations AS o
    WHERE o.deleted_at IS NOT NULL
      AND o.data_purged_at IS NULL
      AND o.deleted_at < now() - pg_catalog.make_interval(days => p_retention_days)
    ORDER BY o.deleted_at, o.id
    LIMIT least(greatest(coalesce(p_limit, 100), 1), 1000);
END
$$;
ALTER FUNCTION public.list_purgeable_organizations(integer, integer) OWNER TO nexus_definer;
REVOKE ALL ON FUNCTION public.list_purgeable_organizations(integer, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.list_purgeable_organizations(integer, integer) TO nexus_worker;   -- not nexus_app

-- Rollback note: a NEW migration drops the function, the policies purge_deleted_org_only / purge_stamp_deleted_only, restores worker_delete_undeclared
-- and the incident_events trigger function, REVOKEs the DELETE grants (the partitioned ones as nexus_partitioner) and drops organizations.data_purged_at.
