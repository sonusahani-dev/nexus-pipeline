-- 0016_org_purge_definer (Phase 3 task 3.17, corrective follow-up of 0015, which was already applied and is therefore not edited). Forward-only.
-- Defect found by the purge tests running as nexus_worker: `organizations` carries the permissive policy member_read, which reads organization_members,
-- and nexus_worker has (rightly) no SELECT on organization_members. Every statement of the worker that touches `organizations` therefore fails with
-- "permission denied for table organization_members": the restrictive DELETE policies of 0015 (their subquery on organizations), the stamp UPDATE and
-- the incident_events trigger could never run. Granting the worker access to organization_members would widen it for no good reason.
--
-- Fix: the three checks go through TENANT-BOUND SECURITY DEFINER functions owned by nexus_definer (same pattern as list_rule_tenants). Each answers only
-- about the organization that is the CURRENT tenant context (app.org_id): asking about any other id returns false/no row, so they cannot be used to
-- probe other tenants. The worker never gets column or table access to organizations beyond the SELECT it already had (0003/0006).

-- 1. Definer needs to read and stamp the tombstone marker. Its UPDATE is limited to ONE column and ONE state transition by policy.
GRANT UPDATE (data_purged_at) ON organizations TO nexus_definer;
CREATE POLICY purge_stamp_definer ON organizations FOR UPDATE TO nexus_definer
  USING (deleted_at IS NOT NULL AND data_purged_at IS NULL) WITH CHECK (deleted_at IS NOT NULL);

-- 2. Remove the worker-side stamp path of 0015 (superseded by stamp_org_purged below; the worker keeps no privilege on the new column).
DROP POLICY purge_stamp_deleted_only ON organizations;
REVOKE SELECT (data_purged_at), UPDATE (data_purged_at) ON organizations FROM nexus_worker;

-- 3. Functions. All: SECURITY DEFINER, owner nexus_definer, pinned search_path, EXECUTE for nexus_worker only, bound to the current tenant context.
CREATE FUNCTION public.org_deleted_in_context(p_org uuid)
RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
  SELECT EXISTS (
    SELECT 1 FROM public.organizations AS o
    WHERE o.id = p_org AND o.deleted_at IS NOT NULL
      AND o.id = nullif(pg_catalog.current_setting('app.org_id', true), '')::uuid
  )
$$;

CREATE FUNCTION public.org_purge_state(p_org uuid, p_retention_days integer)
RETURNS TABLE (deleted boolean, purged boolean, past_retention boolean)
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF p_retention_days IS NULL OR p_retention_days < 1 OR p_retention_days > 3650 THEN
    RAISE EXCEPTION 'org_purge_state: p_retention_days must be 1..3650' USING ERRCODE = '22023';
  END IF;
  RETURN QUERY
    SELECT o.deleted_at IS NOT NULL,
           o.data_purged_at IS NOT NULL,
           (o.deleted_at IS NOT NULL AND o.deleted_at < now() - pg_catalog.make_interval(days => p_retention_days))
    FROM public.organizations AS o
    WHERE o.id = p_org AND o.id = nullif(pg_catalog.current_setting('app.org_id', true), '')::uuid;
END
$$;

CREATE FUNCTION public.stamp_org_purged(p_org uuid)
RETURNS boolean
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE v_rows integer;
BEGIN
  UPDATE public.organizations AS o SET data_purged_at = now()
   WHERE o.id = p_org AND o.deleted_at IS NOT NULL AND o.data_purged_at IS NULL
     AND o.id = nullif(pg_catalog.current_setting('app.org_id', true), '')::uuid;
  GET DIAGNOSTICS v_rows = ROW_COUNT;
  RETURN v_rows = 1;
END
$$;

ALTER FUNCTION public.org_deleted_in_context(uuid) OWNER TO nexus_definer;
ALTER FUNCTION public.org_purge_state(uuid, integer) OWNER TO nexus_definer;
ALTER FUNCTION public.stamp_org_purged(uuid) OWNER TO nexus_definer;
REVOKE ALL ON FUNCTION public.org_deleted_in_context(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.org_purge_state(uuid, integer) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.stamp_org_purged(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.org_deleted_in_context(uuid) TO nexus_worker;
GRANT EXECUTE ON FUNCTION public.org_purge_state(uuid, integer) TO nexus_worker;
GRANT EXECUTE ON FUNCTION public.stamp_org_purged(uuid) TO nexus_worker;

-- 4. Re-point the DELETE policies of 0015 at the function (plain tables, then the partitioned parents as their owner nexus_partitioner).
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'rule_channels', 'rule_environments', 'rule_state', 'rule_firings', 'notification_deliveries', 'notification_channels',
    'incident_comments', 'incident_links', 'incident_events', 'incident_counters', 'incidents', 'deployments',
    'error_groups', 'metric_series', 'ingest_idempotency', 'quotas', 'usage_counters', 'api_keys', 'rules',
    'services', 'environments', 'invitations', 'organization_members', 'projects'
  ] LOOP
    EXECUTE format('ALTER POLICY purge_deleted_org_only ON public.%I USING (public.org_deleted_in_context(organization_id))', t);
  END LOOP;
END $$;

ALTER POLICY worker_delete_undeclared ON service_dependencies TO nexus_worker
  USING ((NOT declared) OR public.org_deleted_in_context(organization_id));

SET LOCAL ROLE nexus_partitioner;
ALTER POLICY purge_deleted_org_only ON error_events USING (public.org_deleted_in_context(organization_id));
ALTER POLICY purge_deleted_org_only ON ingest_requests USING (public.org_deleted_in_context(organization_id));
ALTER POLICY purge_deleted_org_only ON log_records USING (public.org_deleted_in_context(organization_id));
ALTER POLICY purge_deleted_org_only ON metric_points USING (public.org_deleted_in_context(organization_id));
RESET ROLE;

-- 5. incident_events append-only trigger: DELETE allowed only for the current tenant's rows once the organization is soft-deleted. SECURITY DEFINER so it
-- can read organizations whichever role deletes (the check itself is tenant-bound); UPDATE and TRUNCATE stay forbidden.
CREATE OR REPLACE FUNCTION public.incident_events_immutable() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF OLD.organization_id = nullif(pg_catalog.current_setting('app.org_id', true), '')::uuid
       AND EXISTS (SELECT 1 FROM public.organizations AS o WHERE o.id = OLD.organization_id AND o.deleted_at IS NOT NULL) THEN
      RETURN OLD;
    END IF;
  END IF;
  RAISE EXCEPTION 'incident_events is append-only' USING ERRCODE = '42501';
END $$;
ALTER FUNCTION public.incident_events_immutable() OWNER TO nexus_definer;
REVOKE ALL ON FUNCTION public.incident_events_immutable() FROM PUBLIC;

-- 6. Candidate listing: unchanged (0015, definer-based, already independent of the member_read policy).

-- Rollback note: a NEW migration drops the three functions and purge_stamp_definer, restores the 0015 policies and trigger function, and REVOKEs the definer UPDATE.
