-- 0013_notification_purge (Phase 3 task 3.13; plan B3.2 retention). Same structure as 0004 (purge_ingest_idempotency): ONE SECURITY DEFINER function
-- owned by the NOLOGIN, NOBYPASSRLS role nexus_definer purges delivery rows older than the 30-day hard floor, in SKIP LOCKED batches.
-- Also adds notification_stale_deliveries(): id-only crash-recovery listing (a delivery stuck in queued/sending/retrying whose job vanished). Forward-only.

-- nexus_definer: key columns + the timestamps, DELETE, and UPDATE on ONE column only (SELECT ... FOR UPDATE SKIP LOCKED requires an UPDATE privilege on
-- at least one column; the function never updates anything and the policy below makes any update impossible).
GRANT SELECT (id, organization_id, state, created_at, updated_at, next_attempt_at) ON notification_deliveries TO nexus_definer;
GRANT UPDATE (created_at) ON notification_deliveries TO nexus_definer;
GRANT DELETE ON notification_deliveries TO nexus_definer;

-- Policies visible to the definer only. Purge: rows already past the 30-day floor (defense in depth below the function). Recovery: active states only.
CREATE POLICY purge_definer_select ON notification_deliveries FOR SELECT TO nexus_definer USING (created_at < now() - interval '30 days');
CREATE POLICY purge_definer_update ON notification_deliveries FOR UPDATE TO nexus_definer USING (created_at < now() - interval '30 days') WITH CHECK (false);
CREATE POLICY purge_definer_delete ON notification_deliveries FOR DELETE TO nexus_definer USING (created_at < now() - interval '30 days');
CREATE POLICY stale_definer_select ON notification_deliveries FOR SELECT TO nexus_definer USING (state IN ('queued', 'sending', 'retrying'));

CREATE FUNCTION public.purge_notification_deliveries(p_cutoff timestamptz, p_batch integer)
RETURNS integer
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
SET lock_timeout = '2s'
AS $$
DECLARE
  v_cutoff timestamptz;
  v_deleted integer;
BEGIN
  IF p_cutoff IS NULL OR p_batch IS NULL OR p_batch < 1 OR p_batch > 50000 THEN
    RAISE EXCEPTION 'purge_notification_deliveries: p_batch must be 1..50000 and p_cutoff not null' USING ERRCODE = '22023';
  END IF;
  -- Hard floor (also enforced by the policies): never purge anything younger than 30 days, whatever the caller passes.
  v_cutoff := least(p_cutoff, now() - interval '30 days');
  WITH doomed AS (
    SELECT t.id
    FROM public.notification_deliveries AS t
    WHERE t.created_at < v_cutoff
    ORDER BY t.created_at
    LIMIT p_batch
    FOR UPDATE SKIP LOCKED
  )
  DELETE FROM public.notification_deliveries AS d USING doomed WHERE d.id = doomed.id;
  GET DIAGNOSTICS v_deleted = ROW_COUNT;
  RETURN v_deleted;
END
$$;
ALTER FUNCTION public.purge_notification_deliveries(timestamptz, integer) OWNER TO nexus_definer;
REVOKE ALL ON FUNCTION public.purge_notification_deliveries(timestamptz, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.purge_notification_deliveries(timestamptz, integer) TO nexus_worker;   -- not nexus_app

-- Crash recovery: ids only (no payload, no channel data), active states only, bounded.
CREATE FUNCTION public.notification_stale_deliveries(p_limit integer DEFAULT 200)
RETURNS TABLE (organization_id uuid, delivery_id uuid)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
  SELECT d.organization_id, d.id
  FROM public.notification_deliveries AS d
  WHERE (d.state = 'sending' AND d.updated_at < now() - interval '90 seconds')
     OR (d.state IN ('queued', 'retrying') AND coalesce(d.next_attempt_at, d.created_at) < now() - interval '3 minutes')
  ORDER BY d.updated_at
  LIMIT least(greatest(coalesce(p_limit, 200), 1), 1000)
$$;
ALTER FUNCTION public.notification_stale_deliveries(integer) OWNER TO nexus_definer;
REVOKE ALL ON FUNCTION public.notification_stale_deliveries(integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.notification_stale_deliveries(integer) TO nexus_worker;

-- Rollback note: a NEW migration drops both functions and the four policies, then REVOKEs the grants above from nexus_definer.
