---
name: nexus-tenancy
description: Use when designing or changing anything in NEXUS that stores, queries, caches, queues or analyzes tenant-owned data - database tables and migrations, Drizzle queries, RLS policies, API handlers, worker jobs, ingestion credential lookup, AI evidence collection. Enforces organization isolation (application authorization plus fail-closed PostgreSQL RLS with transaction-local context). Trigger on "new table", "migration", "query", "repository", "worker handler", "RLS", "withTenant", "organization_id", "cross-tenant".
---

# NEXUS tenancy

Authoritative sources: `docs/adr/ADR-003-tenant-isolation.md`, `docs/DATABASE.md` (sections 1-3), `docs/SECURITY.md` (section 4), `docs/adr/ADR-002-database-and-orm.md`. Read the relevant section before acting; this skill is a working checklist, not a replacement.

## Validation status (as of 17 November 2026)

**Validated by spike S-3 and S-5 (PostgreSQL 16.16 and 17.12, non-owner roles; evidence in `docs/technical-validation/`):** `withTenant` with `set_config(..., true)` is transaction-local and safe under pooling; fail-closed RLS, cross-tenant read/write denial, composite FKs, worker context, no policy recursion in the `organizations`/`organization_members` policies; Drizzle `pgPolicy`/`.enableRLS()` generate `ENABLE` and `CREATE POLICY` but **not `FORCE`**, so `FORCE`, roles, grants, functions and partitions are hand-written SQL. Measured `set_config` overhead about 0.7-0.8 ms per transaction locally (a baseline, not a guarantee).

**Corrected by validation (ADR-003 amended):** the pre-tenant key lookup must **not** be a function owned by `nexus_owner` (returns zero rows under `FORCE` RLS); `BYPASSRLS` gives **no DDL rights**.

**Owner decision 6 (18 November 2026, ADR-003 3.7):** the planned `nexus_system` `BYPASSRLS` role is **withdrawn** (it never existed). **No `BYPASSRLS` role is introduced.** Cross-tenant sweepers list tenant ids through an id-only `SECURITY DEFINER` function (`list_rule_tenants()`, generically `list_tenant_ids_for_jobs`). Decided, not implemented until migrations 0006/0007 and the tests below exist.

**Still pending (do not treat as proven):** the **`nexus_partitioner`/`nexus_maint` ownership split** (a proposal; S-5 validated owner-role membership only; needs a repository test), PgBouncer interaction, managed-service role limits, the untested `NOLOGIN BYPASSRLS` definer alternative (not chosen). Check `docs/REVIEW-RESOLUTION.md` for current status. Do not invent outcomes.

## Non-negotiable invariants

1. Every tenant table has a direct `organization_id uuid NOT NULL`, an index that leads with it, and unique constraints that include it.
2. Parents expose `UNIQUE (organization_id, id)`; children use composite FKs `(organization_id, parent_id)`.
3. RLS is `ENABLE`d and `FORCE`d on every tenant table with the fail-closed policy from `DATABASE.md` 3.1 (missing `app.org_id` means zero rows, for reads and writes).
4. Tenant context is **transaction-local**: first statement of every tenant transaction is `SELECT set_config('app.org_id', $1, true)` inside `withTenant(orgId, fn)` (user-centric reads use `withUser`). Never session-level `SET`. Never string-built SQL for the setting.
5. Repositories accept only a transaction handle from `withTenant` / `withUser` / `withSystem`. The raw pool is not exported.
6. Runtime roles (`nexus_app`, `nexus_worker`) are neither table owner nor `BYPASSRLS`. **No role has `BYPASSRLS`** (the `nexus_system` proposal is withdrawn); tenant-id enumeration uses the id-only definer function below. **No general maintenance role gets `BYPASSRLS` or table ownership.** Partition provisioning and retention run as `nexus_maint` (login, member of `nexus_partitioner` only), where `nexus_partitioner` (`NOLOGIN`) owns **only** the partitioned telemetry parents (proposal, ownership split still to be proven by a test).
7. The organization id comes only from: verified membership for the URL org, the ingestion credential, or the job payload. Never from request bodies, query strings, or model output.
8. Cross-organization resource ids return **404**, not 403.
9. Partitioned tables: policy on the parent **and** on every partition; no runtime grants on partitions.
10. In-process caches (API-key lookup) are keyed by credential prefix and hold minimal data; any cache that could cross orgs must include the org id in its key.
11. **`SECURITY DEFINER` pre-tenant lookup pattern (ADR-003 3.4):** owned by the dedicated `NOLOGIN`, `NOBYPASSRLS` role `nexus_definer`; that role has `SELECT` on `api_keys` only plus the role-specific policy `FOR SELECT TO nexus_definer USING (true)`; **fixed safe `search_path`**, **schema-qualified references**, minimal returned columns, `EXECUTE` revoked from `PUBLIC` and granted only to `nexus_app` and `nexus_worker`. Never own it with `nexus_owner`. Known side effect: `nexus_owner` is a member of `nexus_definer` (to reassign ownership) and therefore also sees `api_keys` via the policy (migration role only). Documented in `DATABASE.md` section 2.
12. **Id-only tenant-listing function pattern (ADR-003 3.7):** `SECURITY DEFINER` owned by `nexus_definer`; column-level `SELECT` on `organizations (id, deleted_at)` plus only the function-specific columns of the tables it consults; role-specific `FOR SELECT TO nexus_definer USING (true)` policy; `SET search_path = pg_catalog, pg_temp`; schema-qualified references (`public.organizations`); `REVOKE ALL ... FROM PUBLIC` and `EXECUTE` only to `nexus_worker` (not `nexus_app`); returns **ids only** (no names, slugs, business data); excludes soft-deleted organizations; **bounded** (cursor `p_after` plus capped `p_limit`, sweepers page until empty). Each distinct purpose gets its own function with its own column grants.
13. Validate the org id as a UUID **before** `withTenant` (a non-UUID fails every query with `22P02`); always bind it as a parameter.

## Workflow: adding or changing a table

1. Decide ownership module (`docs/adr/ADR-001` module map). Another module reads it only through the owner's service.
2. Write the migration: columns, composite FKs, org-leading indexes, org-scoped uniques, `ENABLE` + `FORCE` RLS, policy, grants for `nexus_app` / `nexus_worker` only. High-volume time-series tables: daily partitions by `occurred_at`, policies on partitions, retention by partition drop (see `ADR-002`, `DATABASE.md` section 6).
3. Update `docs/DATABASE.md` in the same change. Record any new field as an assumption if the PRD/ADRs do not define it.
3a. **Register the table with the organization purge** (plan FD-6: a per-table purge step, or an explicit retention-only marker for partitioned telemetry); organization deletion revokes access immediately and deletes data asynchronously (retention duration is a pending owner decision; nothing of this is implemented).
3b. **Rules scope (plan FD-1):** rules belong to a project; optional environment targeting lives in `rule_environments` with composite FKs `(organization_id, rule_id, project_id)` and `(organization_id, environment_id, project_id)`; empty means all environments of the project; a cross-project or cross-tenant environment id is 404.
4. Add or extend the tenant-isolation test and confirm the schema-lint test passes.

## Workflow: API handler

1. Authenticate user, resolve membership and role for `{orgId}` in the path, enforce RBAC in a guard.
2. Only then enter `withTenant(orgId, ...)`.
3. Validate the child resource belongs to the path org (RLS does it; still return 404 on miss).
4. Write the audit record in the same transaction for privileged actions.

## Workflow: worker handler

1. Parse the job payload with Zod; it contains ids and `organization_id`, never telemetry content.
2. First step: `withTenant(job.organization_id, ...)`.
3. If referenced rows are invisible under that tenant, treat as **poison**: no retry, to the dead-letter queue, raise an alert. Never search across tenants.
4. Cross-tenant sweepers call the id-only tenant-listing function (as `nexus_worker`, paged) to enumerate ids, then enqueue per-tenant jobs; they never process business data outside `withTenant`.

## Workflow: ingestion credential path

Credential lookup happens before the tenant is known, through the `SECURITY DEFINER` function `auth_lookup_api_key(prefix)`; after success all writes use `withTenant(org_id)`. Details: `nexus-ingestion` skill and `ADR-004` 3.4.

## Validation checklist (all must be true before declaring done)

- [ ] New tables have RLS enabled, forced, and a policy; schema-lint test passes.
- [ ] No query runs outside a `withTenant`/`withUser`/`withSystem` transaction.
- [ ] Tests ran as `nexus_app` / `nexus_worker`, not owner or superuser (assert the role in test setup).
- [ ] Definer-function tests exist and pass as non-owner roles (valid and unknown prefix with no context; direct `api_keys` select returns zero rows; owner-owned variant returns zero rows; non-returned columns fail; `EXECUTE` denied to `PUBLIC`; cross-tenant `api_keys` writes rejected; `search_path` fixed and references schema-qualified).
- [ ] Partition DDL boundary tests exist: `nexus_app`, `nexus_worker` denied; `nexus_maint` succeeds on partitions and cannot touch non-partitioned tenant tables.
- [ ] **Tenant-listing function tests exist and pass as non-owner roles (ADR-003 3.7):** `nexus_app` cannot execute it; `nexus_worker` receives ids only (result columns asserted, soft-deleted organizations absent); no tenant table is readable through it and direct selects without context return zero rows; the definer role has no privilege on any other table or column and no `BYPASSRLS`; RLS unchanged (cross-tenant read/write still denied); catalog assertions (owner `nexus_definer`, `search_path` exactly `pg_catalog, pg_temp`, schema-qualified references, `EXECUTE` ACL); limit capped and cursor returns each id once; schema lint reports zero `BYPASSRLS` roles.
- [ ] The org id is a validated UUID before `withTenant`.
- [ ] A test proves: no context returns zero rows; org A cannot read or write org B; cross-org id returns 404.
- [ ] Worker handler has a tenant-mismatch (poison) test.
- [ ] Unique constraints include `organization_id`.
- [ ] No cache, log line, metric label, queue payload or AI prompt carries another tenant's data.
- [ ] If the change relies on a spike outcome, it is marked "pending verification" in the code comment and docs.

## Forbidden

- `BYPASSRLS` or owner connections in runtime paths; **granting `BYPASSRLS` or table ownership to a general maintenance role**; **a definer function owned by `nexus_owner`**; session-level `SET app.org_id`; trusting `organization_id`/`project_id` from a payload; adding a table without RLS; introducing any `BYPASSRLS` role (including `nexus_system` or a `NOLOGIN BYPASSRLS` definer); a tenant-listing function that returns anything beyond ids, is unbounded, includes soft-deleted tenants, or is executable by `nexus_app`/`PUBLIC`; creating new packages or abstractions to "wrap" tenancy beyond `packages/database` helpers.
