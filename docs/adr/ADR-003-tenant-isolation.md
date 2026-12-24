# ADR-003: Tenant Isolation (Application Authorization + PostgreSQL RLS)

- **Status:** Approved baseline (owner, 17 November 2026). **Amended 17 November 2026 after technical validation** (S-3 executed: 23/23 on PostgreSQL 16.16 and 17.12 as non-owner roles; sections 3.1 and 3.4 corrected). Still pending: the **partition-owner split** in 3.1 (`nexus_partitioner` / `nexus_maint`) is a proposal validated only in principle (S-5 showed membership in the owner role suffices for partition DDL; the split itself was not executed and must be proven by a repository test in Phase 1/3); PgBouncer; managed-service role limits; the untested `NOLOGIN BYPASSRLS` definer alternative (not chosen).
- **Date:** 17 November 2026. **Amended 18 November 2026 (owner decision 6): id-only tenant-listing function replaces the `nexus_system` `BYPASSRLS` role; no `BYPASSRLS` role is introduced (section 3.7).**
- **Related:** ADR-002, ADR-004, ADR-006, `DATABASE.md`, `SECURITY.md`
- **Resolves review items:** #5 (RLS, transaction context, worker isolation), #6 (credential-derived identity)

## 1. Context and problem

NEXUS is multi-tenant: one organization must never read or write another's data, through the API, the ingestion path, background workers, or AI tools. A single missing `WHERE organization_id = ...` is the most likely cause of a cross-tenant leak. The PRD requires defense in depth (application authorization plus RLS) but did not define how tenant context reaches the database under connection pooling, how workers and the unauthenticated ingestion path obtain it, or which database roles may bypass it.

## 2. Alternatives considered

| Option | Isolation strength | Operational cost | Verdict |
|---|---|---|---|
| Database per tenant | Strongest | Very high (migrations ×N, connections, cost) | Rejected. Disproportionate for this project. |
| Schema per tenant | Strong | High (migrations ×N, catalog bloat, pooling) | Rejected. |
| Shared schema, application filtering only | Weak (one bug leaks) | Low | Rejected as sole mechanism. |
| Shared schema, RLS only | Strong at DB, no app-level authz | Medium | Rejected. RLS expresses tenancy, not roles/permissions. |
| **Shared schema, application authorization + RLS (fail-closed)** | Defense in depth | Medium | **Chosen.** |

## 3. Decision

### 3.1 Database roles

| Role | Used by | Attributes |
|---|---|---|
| `nexus_owner` | Migrations only | Owns objects; not used at runtime. Tables use `FORCE ROW LEVEL SECURITY` so even the owner is subject to policies when used accidentally. |
| `nexus_app` | API runtime | `NOLOGIN` inheritance via login role; no `BYPASSRLS`; not table owner; DML grants only on needed tables. |
| `nexus_worker` | Worker runtime | Same restrictions as `nexus_app`; different grants where narrower. |
| ~~`nexus_system`~~ | **Withdrawn (18 November 2026, owner decision 6).** It was planned as a `BYPASSRLS` role for tenant-id enumeration and was never created (`docker/initdb/01-roles.sh` has no such role). Tenant enumeration for sweepers is done by the id-only `SECURITY DEFINER` function in section 3.7. **No `BYPASSRLS` role exists or is introduced.** S-5 still stands: `BYPASSRLS` confers no DDL rights. | (none) |
| `nexus_definer` | Owns the pre-tenant API-key lookup function (3.4) | `NOLOGIN`, `NOBYPASSRLS`; `SELECT` on `api_keys` only; never used by application connections. |
| `nexus_partitioner` | Owns **only** the partitioned telemetry parent tables (proposal, see below) | `NOLOGIN`, `NOBYPASSRLS`; owns `error_events`, `log_records`, `metric_points`, `spans` (later) and `ingest_requests`; no other objects. |
| `nexus_maint` | The partition maintenance job (provisioning and retention) | `LOGIN`, `NOBYPASSRLS`, **not** a table owner itself; member of `nexus_partitioner` (INHERIT) only. Own pool and credentials; no runtime/worker use; no access to non-partitioned tables. |

Superuser and `BYPASSRLS` roles are never used by application code paths. There is no `BYPASSRLS` role at all (the schema-lint test asserts it); tenant-id enumeration uses the narrow definer function in section 3.7.

**Partition maintenance ownership (corrected).** Partition DDL (`CREATE TABLE ... PARTITION OF`, `DETACH PARTITION`, `DROP` of a detached partition) requires **ownership of the parent table or membership in its owner role**; `BYPASSRLS` is irrelevant (S-5, verified for `s5_app`, a non-owner maintenance role and a `BYPASSRLS` system role: all denied; allowed for the owner and for a role granted membership in the owner role). General maintenance roles must **not** be given `BYPASSRLS` or ownership of tables. The decision is therefore a narrow split: migrations run as `nexus_owner`, which creates the partitioned parents and then runs `ALTER TABLE ... OWNER TO nexus_partitioner`; `nexus_partitioner` owns only those parents; the maintenance job connects as `nexus_maint`, a login role whose only privilege beyond connecting is membership in `nexus_partitioner`. Runtime roles (`nexus_app`, `nexus_worker`) keep DML grants only and cannot attach, detach or drop. **Status: proposal.** S-5 validated that owner-role membership is sufficient for partition DDL; it did **not** execute this exact ownership split, so a repository test (as `nexus_maint`: provisioning, concurrent detach, finalize, drop succeed; as `nexus_app` and `nexus_worker`: all DDL denied (`nexus_system` was withdrawn and is not tested); `nexus_maint` cannot read or write non-partitioned tenant tables) is a Phase 1/3 gate. Note that `nexus_partitioner` ownership of a `FORCE ROW LEVEL SECURITY` table does not exempt `nexus_maint` from policies on data access.

### 3.2 Tenant context

- Every tenant-scoped database operation runs inside a transaction opened by `withTenant(orgId, fn)`:

```ts
// packages/database (illustrative contract)
withTenant(orgId, async (tx) => { /* all queries use tx */ })
// implementation, first statement of the transaction:
//   SELECT set_config('app.org_id', $1, true)   -- true = transaction-local
```

- This is the parameter-safe equivalent of `SET LOCAL app.org_id = '...'`. Literal `SET LOCAL` does not accept bind parameters, so `set_config(..., true)` is used to avoid string-built SQL. Semantics are identical: the value lasts until `COMMIT`/`ROLLBACK`, so it is safe under PgBouncer transaction pooling and cannot leak to the next borrower of a connection.
- A second transaction-local setting `app.user_id` is set for user-centric queries ("my organizations", membership lookup) via `withUser(userId, fn)`.
- **Validate before entering the transaction:** a non-UUID org id (for example a malformed value) fails every query in the transaction with `22P02` (fail-closed but noisy). `withTenant` must validate the id as a UUID first; the org id is always bound as a parameter, never interpolated (S-3 verified injection attempts only produce `22P02`).
- **Measured overhead (baseline, not a guarantee):** in the local spike (PostgreSQL 16/17, Docker, 100,000 rows) the extra `set_config` round trip cost about 0.7-0.8 ms mean per transaction; the RLS predicate itself was not distinguishable from noise and the org-leading index was used under RLS. Numbers must be re-measured under the real workload.
- Session-level `SET` is forbidden (lint and code-review rule).
- Repositories accept only a transaction handle produced by `withTenant`/`withUser`/`withSystem`; the raw pool is not exported from `packages/database`.

### 3.3 Policies (fail closed)

Template applied to every tenant table:

```sql
ALTER TABLE <t> ENABLE ROW LEVEL SECURITY;
ALTER TABLE <t> FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON <t>
  USING       (organization_id = (SELECT nullif(current_setting('app.org_id', true), '')::uuid))
  WITH CHECK  (organization_id = (SELECT nullif(current_setting('app.org_id', true), '')::uuid));
```

- If `app.org_id` is unset, the expression is `NULL` and **no rows match** (fail closed), for reads and writes.
- The `(SELECT ...)` wrapper lets the planner evaluate the setting once per statement instead of per row.
- Exceptions (documented in `DATABASE.md`): `users`, `auth_tokens`, `user_sessions` (global identity data, accessed only by the `identity` module), and `organization_members` / `organizations` whose policies also allow `app.user_id` matches (so a user can list their organizations before choosing one).
- **Partitioned tables:** policies are defined on the parent and also enabled on each partition at creation time, and direct privileges on partitions are not granted to runtime roles, because queries addressed to a partition directly would otherwise bypass the parent's policy.

### 3.4 Unauthenticated ingestion path

Ingestion authenticates a project key before any tenant is known, so the lookup cannot run under a tenant context. **Corrected design (S-3, verified):**

- **Why the earlier design failed:** a `SECURITY DEFINER` function **owned by `nexus_owner`** returns **zero rows** because `api_keys` has `FORCE ROW LEVEL SECURITY` and no policy matches the owner when no tenant context is set. This was reproduced as a non-owner caller (`nexus_app`).
- **Definer role:** a dedicated `NOLOGIN`, `NOBYPASSRLS` role `nexus_definer` owns the function. It has **`SELECT` on `api_keys` only** (grant restricted to the columns the function reads where practical) and no other privilege on any other object.
- **Narrow policy:** `CREATE POLICY auth_lookup_definer ON api_keys FOR SELECT TO nexus_definer USING (true)`. It is role-specific and `SELECT`-only, so it does not widen access for any other role; the standard `tenant_isolation` policy still applies to everyone else.
- **Function hardening:** `SECURITY DEFINER`; a **fixed, safe `search_path`** (`pg_catalog, public`, or empty with every reference schema-qualified); **all object references schema-qualified** (for example `public.api_keys`); `LANGUAGE sql` with a single parameterized lookup by key prefix; returns only the **minimal columns** (`key_id`, `organization_id`, `project_id`, `secret_hash`, `status`; environment id and the quota snapshot are added the same way, nothing else); `REVOKE ALL ON FUNCTION ... FROM PUBLIC`; `GRANT EXECUTE` only to `nexus_app` and `nexus_worker`.
- **Explicit privilege boundaries:** callers have **no direct `SELECT` on `api_keys` outside tenant context** (without context a direct query returns zero rows; verified); `nexus_definer` has no login, no `BYPASSRLS`, and no privilege besides the `SELECT` above; the function cannot be used to read other columns (a query naming a non-returned column fails with `42703`; verified).
- **Verified side effect:** to hand function ownership to `nexus_definer` without a superuser, `nexus_owner` must be a member of `nexus_definer`; because policies apply to members of the named role, the **owner role then also sees `api_keys` rows via this policy** (migration role only; not used at runtime). Accepted and documented.
- **Alternative not chosen (untested):** a `NOLOGIN BYPASSRLS` definer role. It would avoid the policy but would add a `BYPASSRLS` role and require the schema-lint rule "no runtime role has `BYPASSRLS`" to exempt non-login roles; not evaluated.
- After a successful lookup, all writes use `withTenant(org_id)` with the identifiers returned (never from the payload).

**Required tests (non-owner roles, in the repository):** (1) as `nexus_app`, the lookup returns exactly the key's row for a valid prefix and nothing for an unknown prefix, with no tenant context set; (2) as `nexus_app` and `nexus_worker`, a direct `SELECT` on `api_keys` without context returns zero rows; (3) the owner-owned-function variant returns zero rows (regression guard for the original defect); (4) a query for any column outside the function's return list fails; (5) `EXECUTE` is denied to roles other than `nexus_app`/`nexus_worker` (including `PUBLIC`); (6) cross-tenant: with context A, key rows of tenant B stay invisible through direct queries, and `INSERT`/`UPDATE` of `api_keys` rows with `organization_id = B` is rejected (`42501`); (7) the function's `search_path` is fixed and every referenced object is schema-qualified (catalog assertion); (8) the schema-lint test passes with `nexus_definer` present.

### 3.5 Workers

- Every job payload carries `organization_id` (and the entity ids it needs). The handler's first step is `withTenant(job.organization_id, ...)`.
- If the referenced rows are not visible under that tenant (RLS returns nothing), the job is treated as **poison**: no retry, moved to the dead-letter queue, alert raised. A job must never "search" across tenants.
- Cross-tenant sweepers (rule scheduling) call the id-only tenant-listing function (3.7) as `nexus_worker` to list tenant ids, then enqueue per-tenant jobs. They never process business data outside a tenant context. Partition retention runs as `nexus_maint` (3.1; there is no system role) and touches no tenant business rows.
- The queue tables (the `pgboss` schema) are not tenant-isolated (they are infrastructure). Their payloads contain ids only, not telemetry content, and anyone able to write queue rows is inside the database trust boundary (accepted risk, section 6).

### 3.6 Application layer

- Authentication yields the user; each request derives membership and role for the org in the URL (`/orgs/{orgId}/...`); only after a membership check is `withTenant` entered. A resource under a different org than the path returns **404**, not 403 (no existence oracle).
- RBAC is enforced in guards on the server; RLS handles tenancy, not roles.
- Unique constraints on tenant tables include `organization_id` (so a duplicate-key error cannot reveal another tenant's data).
- In-process caches (API-key cache) are keyed by credential prefix and store only the minimal lookup result; no cache may return data across org ids without the org id in the key.
- AI tools receive the `organization_id` from server-side job context and never from model output (ADR-006).

### 3.7 Id-only tenant-listing function (amendment, 18 November 2026, owner decision 6)

**Problem.** Cross-tenant sweepers (rule scheduling, correlation sweeps, retention helpers) must know which organizations have work before any tenant context exists. A `BYPASSRLS` role (the earlier `nexus_system` proposal) would add a role that can read everything.

**Decision.** Approve an id-only tenant-listing function, `list_rule_tenants()` for the rule/incident sweepers (the generic name `list_tenant_ids_for_jobs` is acceptable if a second consumer appears; each distinct purpose gets its own function so each carries only the columns it needs). Pattern (same family as `auth_lookup_api_key` and `purge_ingest_idempotency`, section 3.4):

| Property | Requirement |
|---|---|
| Owner and attributes | `SECURITY DEFINER`, owned by `nexus_definer` (`NOLOGIN`, `NOBYPASSRLS`); never owned by `nexus_owner` |
| Table access | Column-level `SELECT` on `organizations (id, deleted_at)` only, plus the function-specific columns on the tables it consults (for `list_rule_tenants()`: `rules (organization_id, enabled, deleted_at, eval_interval_seconds)` and `incidents (organization_id, status)`; nothing else) |
| Policy | A dedicated `FOR SELECT TO nexus_definer USING (true)` policy on each consulted table (role-specific and `SELECT`-only; the standard `tenant_isolation` policy still applies to everyone else) |
| `search_path` | Fixed: `SET search_path = pg_catalog, pg_temp` |
| References | Every object schema-qualified (`public.organizations`, `public.rules`, ...) |
| Privileges | `REVOKE ALL ON FUNCTION ... FROM PUBLIC`; `GRANT EXECUTE` only to the worker role that needs it (`nexus_worker`); **not** to `nexus_app` |
| Result | Tenant ids only: no names, no slugs, no counts, no tenant business columns |
| Soft-deleted tenants | Excluded (`organizations.deleted_at IS NULL`) |
| Bounded | Cursor and limit (`p_after uuid`, `p_limit int` capped server side, ordered by id); callers page and never receive an unbounded set |

**Expected side effect (as in 3.4):** because `nexus_owner` is made a member of `nexus_definer` to reassign ownership, the owner role also sees these rows through the policies (migration role only, not used at runtime).

**Mandatory non-owner cross-tenant security tests (repository tests as `nexus_app` / `nexus_worker`, never owner or superuser):**

1. `nexus_app` cannot execute the function (`42501`); `PUBLIC` and any other role cannot either.
2. `nexus_worker` gets tenant ids only: the result column list is asserted, and soft-deleted organizations are absent.
3. `nexus_worker` cannot read tenant tables through the function (it returns no other columns; a query naming one fails), and a direct `SELECT` on `rules`, `incidents` and `organizations` without tenant context returns zero rows.
4. The definer role cannot read any other table (assert `has_table_privilege` and `has_column_privilege` are false for every table and column outside the grant list) and has no `BYPASSRLS` and no login.
5. RLS is unchanged: with context A, rows of tenant B remain invisible through direct queries, and cross-tenant `INSERT`/`UPDATE` is rejected (`42501`).
6. Catalog assertions: owner is `nexus_definer`, `search_path` is exactly `pg_catalog, pg_temp`, every referenced object is schema-qualified, the `EXECUTE` ACL contains only the intended role.
7. Pagination: the limit is capped server side and the cursor returns each id exactly once across pages.
8. The schema-lint test passes with the function present and still reports zero `BYPASSRLS` roles.

**Alternatives not chosen.** A `nexus_system` `BYPASSRLS` login role (broader blast radius: it could read all business data if misused or if its credential leaked); a `NOLOGIN BYPASSRLS` definer role (adds a `BYPASSRLS` role and requires exempting non-login roles in the schema lint; still untested).

**Status.** Decided (owner decision 6). The function is created by migration 0006 (`rules` half) and replaced with `CREATE OR REPLACE` in 0007 (adds `incidents`), see `docs/PHASE3-IMPLEMENTATION-PLAN.md`. It is not implemented until those migrations and the tests above exist.

## 4. Reasons

- RLS turns "forgot a WHERE clause" from a data breach into an empty result.
- Transaction-local settings are the only RLS context mechanism that is correct under connection pooling.
- Replacing the `BYPASSRLS` enumeration role with an id-only definer function removes the only role that could read across tenants and keeps the capability explicit and auditable (3.7).
- Denormalized `organization_id` on every table makes policies trivial and fast, and composite foreign keys keep parent/child org consistent at the database level.

## 5. Consequences and trade-offs

- Every table needs the `organization_id` column, composite foreign keys (`(organization_id, parent_id)` referencing `UNIQUE (organization_id, id)` on the parent) and an index that leads with `organization_id`.
- One extra round trip per transaction for `set_config` (measured about 0.7-0.8 ms mean locally in S-3; pipelining with the first statement was not attempted).
- RLS predicates add per-row cost in principle; with leading-`organization_id` indexes the spike could not distinguish it from noise. Re-measure on the log table under the assembled-system load test (pending). The `(SELECT ...)` wrapper's benefit was **not demonstrated** at 100,000 rows (a bare `current_setting(...)` policy performed the same); it is kept because it is harmless and gives a stable plan.
- Test discipline is mandatory: RLS only protects if tests run as `nexus_app`/`nexus_worker`, never as the owner or a superuser (which would silently bypass policies).
- Debugging is harder: an empty result may mean "wrong tenant context".

### What this decision does not solve

- **Bypass roles:** superuser, `BYPASSRLS`, table owner without `FORCE`, and `SECURITY DEFINER` functions all bypass policies. No `BYPASSRLS` role exists; `SECURITY DEFINER` functions are limited to the hardened pattern (3.4, 3.7), reviewed, and covered by a schema lint test.
- **Application bugs that set the wrong org id:** if code calls `withTenant(otherOrgId)` it will happily see that tenant's data. Org id must only come from the verified membership/credential/job, never from request bodies or model output.
- **Shared infrastructure leakage:** logs, metrics labels, error messages, caches, queue payloads and AI prompts can leak across tenants even when tables cannot. Covered by separate rules in `SECURITY.md` and ADR-006.
- **Side channels** (timing, resource exhaustion by one tenant): addressed by quotas/rate limits (ADR-004), not by RLS.
- **Operator access:** anyone with database credentials can read everything. Out of scope for the portfolio MVP; noted in `SECURITY.md`.

## 6. Risks and unresolved questions

- **S-3 (resolved, pass):** declarative `pgPolicy`/`.enableRLS()` works but does not emit `FORCE`; `withTenant` ergonomics fine; non-owner test harness works; the `organizations`/`organization_members` user-context policies showed no recursion (two users, two orgs).
- **Pending verification:** the `nexus_partitioner`/`nexus_maint` ownership split (3.1); PgBouncer interaction; managed-service role limits (for example `BYPASSRLS`, role membership); policy wrapper benefit at scale; the `NOLOGIN BYPASSRLS` definer alternative.
- Risk: a future contributor adds a table without RLS. Mitigation: CI schema-lint test asserts that every table with an `organization_id` column has RLS enabled, forced and a policy, and that no runtime role has `BYPASSRLS`.
- Risk: pg-boss queue tables are outside RLS. Accepted for the MVP; revisit if payloads ever carry content.
- Phase placement: policies are authored together with each table starting in Phase 1 (retrofitting RLS onto populated tables is risky); Phase 2 completes role separation, membership-derived context, the schema-lint gate and the cross-tenant test suite. The definer-function tests above and the Phase 1 skeleton's non-owner isolation tests are written alongside the first ingestion code.

## Amendment 17 November 2026 (technical validation)

- **3.4 corrected:** dedicated `NOLOGIN` definer role, narrow `SELECT` policy and grants, fixed `search_path`, schema-qualified references, explicit `EXECUTE` boundary, required non-owner tests. The previous owner-owned design was proven not to work under `FORCE` RLS.
- **3.1 corrected:** `BYPASSRLS` does not grant DDL; `nexus_system` is limited to tenant-id enumeration; partition DDL moves to the `nexus_maint` / `nexus_partitioner` split (proposal, verification pending). No general maintenance role receives `BYPASSRLS` or table ownership.
- **3.2:** UUID validation before `withTenant`; measured overhead recorded as a baseline.
- Evidence: `docs/technical-validation/S-3-RLS-VALIDATION.md` (23/23 on PG16 and PG17), `S-5-PARTITION-VALIDATION.md`.

## Amendment 18 November 2026 (owner decision 6, Phase 3 planning)

- **3.7 added:** id-only tenant-listing function (`list_rule_tenants()`, generically `list_tenant_ids_for_jobs`) with `nexus_definer` ownership, column-level grants, role-specific policy, fixed `search_path = pg_catalog, pg_temp`, schema-qualified references, `EXECUTE` to the worker role only, ids only, soft-deleted organizations excluded, bounded result, and mandatory non-owner cross-tenant tests.
- **3.1 / 3.5 changed:** `nexus_system` (`BYPASSRLS`) withdrawn; it was never created. No `BYPASSRLS` role is introduced. The maintenance role split (`nexus_partitioner` / `nexus_maint`) is unchanged and still pending its repository test.

## Amendment 18 November 2026 (final planning decision FD-9: `nexus_system` verification record)

The lead verified, and the owner approved removal of `nexus_system` from active documentation. Verified result, verbatim: no code, configuration, migration, docker initdb, test or tool references `nexus_system` (grep over apps, packages, tools, docker, root configs, .claude excluding documentation: zero hits except documentation); remaining mentions are only in documentation, in the approved PRD line 1039 (`nexus-prd.md`, approved text left unchanged), in historical technical-validation documents and in spike files (`spikes/lib/config.mjs`, `spikes/s3-rls/*`, `spikes/s5-partitions/*`) which are preserved evidence and untouched. `docker/initdb/01-roles.sh` creates only `nexus_owner`, `nexus_app`, `nexus_worker`, `nexus_maint`, `nexus_definer`, `nexus_partitioner`. `packages/database/test/tenancy.test.ts` asserts every `nexus_*` role is non-superuser and non-`BYPASSRLS`; its test title still says "the system role does not exist yet", which is **stale wording, not changed because tests are out of scope**.

Required semantics: the only original need (tenant-id enumeration for sweepers) is met by the approved id-only `SECURITY DEFINER` function (section 3.7), and the existing maintenance paths (partition provisioning via `nexus_maint`, idempotency purge via a definer function) already work without a system role. Removal from active documentation is therefore justified. **Known documentation contradiction:** the approved PRD line 1039 still lists `nexus_system`; the owner-approved resolution is this amendment, and the PRD is not edited. The earlier amendment text above that mentions `nexus_system` limited to tenant-id enumeration is historical. A purge job for deleted organizations (plan FD-6) needs its own purpose-specific id-only function or per-payload ids, never a general system role.

