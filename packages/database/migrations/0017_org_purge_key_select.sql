-- 0017_org_purge_key_select (Phase 3 task 3.17, second corrective follow-up; 0015 and 0016 were already applied and are not edited). Forward-only.
-- A batched `DELETE ... WHERE (id) IN (SELECT id ... WHERE organization_id = $1 LIMIT n)` needs SELECT on the columns it names, and three tenant tables had
-- no worker SELECT at all (the worker never read them): api_keys, invitations, organization_members. Grant the KEY COLUMNS ONLY: no secret hash, token hash,
-- e-mail address or role becomes readable by the worker. The tenant_isolation policy still confines every statement to the current tenant, and the
-- restrictive purge_deleted_org_only DELETE policy of 0015/0016 still limits DELETE to a soft-deleted organization.
GRANT SELECT (id, organization_id) ON api_keys TO nexus_worker;
GRANT SELECT (id, organization_id) ON invitations TO nexus_worker;
GRANT SELECT (id, organization_id) ON organization_members TO nexus_worker;
-- Rollback note: REVOKE the three column grants in a NEW migration.
