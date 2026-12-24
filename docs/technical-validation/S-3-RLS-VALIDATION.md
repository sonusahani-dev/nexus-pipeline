# S-3: Drizzle + PostgreSQL RLS Validation

**Status: PASS** (the tenant-context mechanism works and is safe under pooling; **one ADR-003 statement is wrong as written and needs amending**).

## Objective

Prove that ADR-003's mechanism works with Drizzle: organization-scoped queries, transaction-local tenant context via `set_config('app.org_id', $1, true)`, fail-closed RLS, non-owner role behavior, cross-tenant read and write denial, worker context, policy recursion, and overhead. Tests as a superuser are explicitly not acceptable evidence.

## Environment

PostgreSQL 17.12 and 16.16 (Docker), Node v24.16.0, `drizzle-orm` 0.45.4, `drizzle-kit` 0.31.11 (dev, for the declarative check), `pg` 8.23.1. Code: `spikes/s3-rls/`, `spikes/lib/tenant.mjs`.

## Implementation approach

- Roles created once by a superuser during setup: `nexus_owner` (owns objects, runs migrations), `nexus_app`, `nexus_worker` (no `BYPASSRLS`), `nexus_system` (`BYPASSRLS`), `nexus_definer` (`NOLOGIN`, owns the pre-tenant lookup function).
- Schema created **by `nexus_owner`** from hand-written SQL: `ENABLE` + `FORCE ROW LEVEL SECURITY`, the policy from `DATABASE.md` 3.1, composite FKs, a partitioned table with per-partition policies, a deliberately leaky partition and a simple-FK table as negative controls.
- `withTenant(db, orgId, fn)` = `db.transaction` whose first statement is `select set_config('app.org_id', $1, true)`; `withUser` for `app.user_id`.
- All seeding and assertions go through `nexus_app` / `nexus_worker` (so `WITH CHECK` is exercised by the seed itself).

## Test cases and results

| # | Case | Result |
|---|---|---|
| 1 | Runtime roles are not superuser, not owner, not `BYPASSRLS` (asserted in the test) | pass |
| 2 | No tenant context: zero rows on all 5 tenant tables | pass |
| 3 | No context + INSERT: rejected, SQLSTATE `42501` | pass |
| 4 | Org A sees only A rows, B only B (Drizzle query builder) | pass |
| 5 | A reads B's project by its exact id: 0 rows (404 semantics) | pass |
| 6 | A's UPDATE/DELETE of B's rows: 0 rows affected, B data intact | pass |
| 7 | INSERT with `organization_id = B` under context A: `42501` | pass |
| 8 | UPDATE moving a row to org B: rejected | pass |
| 9 | Composite FK blocks a cross-tenant parent reference (`23503`); **control**: a simple FK allows it | pass (control demonstrates the leak) |
| 10 | Same project slug in two orgs allowed (org-scoped unique, no existence oracle) | pass |
| 11 | Context is transaction-local: next borrower of the SAME connection (pool max=1) sees nothing, including after rollback | pass |
| 12 | 400 interleaved tenant transactions on a 5-connection pool: no cross-tenant row ever observed | pass |
| 13 | Malformed org id (`...'; drop table projects; --`): bind parameter, fails with `22P02`, table intact | pass |
| 14 | Worker (`nexus_worker`) with job-payload org: sees only that tenant; a foreign row id is invisible (poison pattern) | pass |
| 15 | **Control:** superuser bypasses RLS (6 rows without context) | confirms superuser tests are meaningless |
| 16 | **Control:** table owner is still restricted thanks to `FORCE` | pass |
| 17 | **Control:** `nexus_system` (`BYPASSRLS`) sees all tenants | confirms it must be restricted by process, not by the database |
| 18 | Policy recursion: `organizations`/`organization_members` user-context policies: no recursion error; membership isolation holds; user context alone exposes no tenant data | pass |
| 19 | Partitioned table: parent policy governs parent queries; direct partition access denied by grants (`42501`) | pass |
| 20 | **Control:** a partition granted directly **without** its own RLS leaks across tenants | confirms ADR-003 3.3 (policy + no grants on partitions) |
| 21 | **SECURITY DEFINER lookup variant A** (function owned by `nexus_owner`, as ADR-003 3.4 specifies): returns **0 rows** without context | **ADR-003 3.4 as written does not work** |
| 22 | Side effect: because `nexus_owner` must be a member of `nexus_definer` to reassign function ownership without a superuser, the role-specific policy also applies to the owner | documented |
| 23 | **Variant B** (function owned by `NOLOGIN nexus_definer`, `SELECT` on `api_keys`, policy `FOR SELECT TO nexus_definer USING (true)`): works pre-tenant, returns only the 5 listed columns, direct table access still denied | pass |

Both PG16 and PG17: **23/23 pass** (rerun on each). Overhead tests: 2/2 pass on each.

### Drizzle declarative policies (generation check)

`pgPolicy` and `.enableRLS()` exist in `drizzle-orm` 0.45.4. `drizzle-kit generate` produced `ALTER TABLE ... ENABLE ROW LEVEL SECURITY` and `CREATE POLICY ... AS PERMISSIVE FOR ALL TO public USING (...) WITH CHECK (...)` with the SQL expressions exactly as written, plus the composite FK and descending index. **`FORCE ROW LEVEL SECURITY` was not emitted** (0 occurrences). Partitions, roles, grants and functions are outside what was generated. Conclusion: policies can be declared in the schema, but `FORCE`, roles, partitions and functions must be hand-written SQL migrations (consistent with ADR-002).

### Performance (100,000 rows over 10 orgs, 1,500 iterations after 200 warm-up; local Docker; relative values matter)

| | PG17 mean / p95 (ms) | PG16 mean / p95 (ms) |
|---|---|---|
| Empty transaction | 1.08 / n/a | 1.23 / n/a |
| `set_config`-only transaction | 1.75 | 2.02 |
| Indexed top-50 query, no RLS, in a transaction | 2.20 / 3.63 | 2.09 / 3.15 |
| Same query, RLS + `withTenant` | 2.74 / 4.01 | 3.08 / 4.99 |
| **`set_config` overhead (extra round trip)** | **0.67** | **0.79** |
| RLS + `withTenant` minus no-RLS | 0.53 | 0.99 |

The RLS predicate itself is not distinguishable from noise: nearly all the difference is the extra `set_config` round trip. `EXPLAIN` shows the org-leading index used and an `InitPlan` for the `(SELECT ...)` wrapper. A bare `current_setting(...)` policy performed the same (0.82 vs 0.82-0.87 ms), so **the wrapper's benefit is not demonstrated at this scale**; it is harmless and keeps the plan stable.

## Limitations

- Local Docker on Windows; absolute numbers are not production numbers; no concurrency beyond a 5-10 connection pool.
- No PgBouncer in the loop (transaction-local context is correct by construction, but not exercised against a pooler).
- Ownership/role hygiene was tested with the roles listed; managed-service restrictions (for example RDS limits on `BYPASSRLS` or role membership) are not tested.
- The `organizations`/`organization_members` policies were tested with two users and two orgs only.
- The wrapper-vs-bare comparison used a query that already hits the org-leading index; a scan-heavy comparison was not run.

## ADR and open-decision impact

| Item | Impact |
|---|---|
| **ADR-003 3.4** | **Amend.** The pre-tenant lookup function cannot be owned by `nexus_owner` when `FORCE ROW LEVEL SECURITY` is on. Proposed: owned by a `NOLOGIN` role with `SELECT` on `api_keys` plus a role-specific `SELECT` policy; note the membership side effect. Alternative (not tested): a `NOLOGIN BYPASSRLS` definer role (the schema-lint "no runtime role has `BYPASSRLS`" rule must then exempt non-login roles). |
| ADR-003 3.2 | Confirmed. Add: invalid (non-UUID) org id fails with `22P02` (fail-closed but noisy): validate UUIDs before `withTenant`. |
| ADR-003 3.3 | Confirmed, including the leaky-partition control. |
| ADR-002 | Confirmed: declarative policies are possible but `FORCE`, roles, partitions and functions need SQL migrations. |
| DATABASE.md 2 | Add `nexus_definer` (`NOLOGIN`) to the role list. |
| S-3 | **Resolved (pass).** |
| Open | Wrapper-vs-bare benefit unproven; PgBouncer interaction; managed-service role limits. |

## Reproduce

```bash
cd spikes && npm run test:s3
SPIKE_PG_BASE=postgres://postgres:spike_super@localhost:55416 npm run test:s3
npx drizzle-kit generate --config=s3-rls/drizzle-declarative/drizzle.config.mjs
```
