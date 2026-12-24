-- 0004_idempotency_retention: safe, bounded purge of ingest_idempotency without BYPASSRLS (workstream D, docs/IDEMPOTENCY-RETENTION.md).
-- The table is FORCE RLS by organization_id, so no runtime role can enumerate tenants or delete across them. The purge runs through ONE
-- SECURITY DEFINER function owned by the NOLOGIN role nexus_definer (same pattern as auth_lookup_api_key, ADR-003 3.4).

-- Range scan for the purge: oldest first, index-supported. Plain CREATE INDEX (small table; migrations run in a transaction).
CREATE INDEX ingest_idempotency_created_at ON ingest_idempotency (created_at);

-- Least privilege: the worker no longer deletes rows directly (0002 granted DELETE "per tenant, job pending"). The purge function replaces it.
REVOKE DELETE ON ingest_idempotency FROM nexus_worker;

-- nexus_definer: key columns + created_at for the lookup, DELETE, and UPDATE on ONE column only because SELECT ... FOR UPDATE SKIP LOCKED
-- requires an UPDATE privilege on at least one column (the function never updates anything; nothing else has access to the definer).
GRANT SELECT (organization_id, project_id, idempotency_key, created_at) ON ingest_idempotency TO nexus_definer;
GRANT UPDATE (created_at) ON ingest_idempotency TO nexus_definer;
GRANT DELETE ON ingest_idempotency TO nexus_definer;

-- The definer's policies only ever expose rows already past the 72 h hard floor (defense in depth: even a bug in the function
-- or in a caller cannot touch a key that may still be needed for client-retry de-duplication or inbox replay).
CREATE POLICY purge_definer_select ON ingest_idempotency FOR SELECT TO nexus_definer USING (created_at < now() - interval '72 hours');
CREATE POLICY purge_definer_update ON ingest_idempotency FOR UPDATE TO nexus_definer USING (created_at < now() - interval '72 hours') WITH CHECK (false);
CREATE POLICY purge_definer_delete ON ingest_idempotency FOR DELETE TO nexus_definer USING (created_at < now() - interval '72 hours');

CREATE FUNCTION public.purge_ingest_idempotency(p_cutoff timestamptz, p_batch integer)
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
    RAISE EXCEPTION 'purge_ingest_idempotency: p_batch must be 1..50000 and p_cutoff not null' USING ERRCODE = '22023';
  END IF;
  -- Hard floor (also enforced by the policies): never purge anything younger than 72 hours, whatever the caller passes.
  v_cutoff := least(p_cutoff, now() - interval '72 hours');
  -- SKIP LOCKED: concurrent purgers take disjoint batches and never wait on each other; inserts (new rows) are never touched.
  WITH doomed AS (
    SELECT t.organization_id, t.project_id, t.idempotency_key
    FROM public.ingest_idempotency AS t
    WHERE t.created_at < v_cutoff
    ORDER BY t.created_at
    LIMIT p_batch
    FOR UPDATE SKIP LOCKED
  )
  DELETE FROM public.ingest_idempotency AS d
  USING doomed
  WHERE d.organization_id = doomed.organization_id AND d.project_id = doomed.project_id AND d.idempotency_key = doomed.idempotency_key;
  GET DIAGNOSTICS v_deleted = ROW_COUNT;
  RETURN v_deleted;
END
$$;
ALTER FUNCTION public.purge_ingest_idempotency(timestamptz, integer) OWNER TO nexus_definer;
REVOKE ALL ON FUNCTION public.purge_ingest_idempotency(timestamptz, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.purge_ingest_idempotency(timestamptz, integer) TO nexus_worker;
