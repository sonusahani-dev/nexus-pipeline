# ADR-002: Database, ORM, and Data Conventions

- **Status:** Approved baseline (owner, 17 November 2026). **Amended 17 November 2026 after technical validation** (S-3 and S-5 executed and passing on PostgreSQL 16.16 and 17.12). Still pending: `pg_partman` (not evaluated; managed-service availability unverified), PgBouncer/driver compatibility, partition-owner split verification (ADR-003 3.1), S-4 (log search indexing), assembled-system load testing, managed-service choice.
- **Date:** 17 November 2026
- **Related:** ADR-003, ADR-004, `DATABASE.md`
- **Resolves review items:** #5 (Drizzle part), #9 (partitioning part), #10 (data limits part)

## 1. Context and problem

NEXUS stores relational data (organizations, incidents, rules) and high-volume append-mostly telemetry (errors, logs, metrics). It needs transactional consistency between state changes and queue publication (ADR-004), row-level tenant isolation (ADR-003), time-based retention, and a toolchain a single developer can operate. The ORM choice affects how transactions, RLS context, partitions and raw SQL are expressed.

## 2. Alternatives considered

### 2.1 Database

| Option | Verdict |
|---|---|
| **PostgreSQL** | **Chosen.** Relational integrity, RLS, partitioning, JSONB, `SKIP LOCKED` queues, mature managed offering. |
| PostgreSQL + ClickHouse from day one | Rejected for MVP. Adds a second datastore, ingestion pipeline and operational surface before volume is demonstrated. Revisit via spike S-4 and the trigger in ADR-001. |
| MongoDB/DynamoDB | Rejected. Weak fit for relational incident data and RLS. |

### 2.2 ORM / query layer

| Option | Pros | Cons | Verdict |
|---|---|---|---|
| Prisma | Mature DX, typed client | Query engine binary; RLS requires per-transaction client extension patterns; no native modeling of partitions/policies/roles; pooled-connection tenant context is awkward | Rejected |
| **Drizzle** | SQL-close, explicit transactions, typed queries, no engine binary, raw SQL escape hatch is first-class | Younger, faster-changing API; migrations tool cannot manage partitions, roles, policies fully; fewer high-level conveniences | **Chosen** |
| Kysely | Excellent typed builder | No schema/migration story included; more assembly | Rejected (reasonable fallback) |
| TypeORM | Familiar with NestJS | Decorator/entity model fights explicit tenant transactions; weaker type safety | Rejected |
| Raw `pg` only | Total control | No type safety, high boilerplate | Rejected |

## 3. Decision

1. **PostgreSQL 16 or newer** (17 preferred if available on the chosen managed service; verify in Phase 7 planning).
2. **Drizzle ORM** with `drizzle-kit` for generated schema migrations, plus **hand-written SQL migrations** for everything Drizzle cannot express: roles and grants, RLS enablement/policies (unless the pinned Drizzle version supports them declaratively; see spike S-3), `SECURITY DEFINER` functions, partitioned tables and partition maintenance.
3. All tenant data access goes through `withTenant(orgId, fn)` from `packages/database` (ADR-003). No repository accepts a bare pool.
4. **Conventions** (details in `DATABASE.md`):
   - Primary keys: UUIDv7 generated in the application (time-ordered, index-friendly). Revisit native `uuidv7()` when the managed service supports it.
   - Timestamps: `timestamptz`, always UTC.
   - Enumerations: `text` with `CHECK` constraints (cheaper to evolve than native enum types).
   - `jsonb` only for variable payloads whose shape is validated by a Zod schema at the boundary.
   - Every tenant table has a direct `organization_id` column (denormalized) and composite foreign keys including it.
   - Soft delete only for organizations and projects; telemetry is deleted by retention.
5. **Partitioning from day one** for the four high-volume tables (`error_events`, `log_records`, `metric_points`, and later `spans`), plus the `ingest_requests` inbox (partitioned by `received_at`), range-partitioned per day. Retention removes whole partitions, never `DELETE`. **The validated approach (S-5) is an in-application, idempotent maintenance job**; `pg_partman` was not evaluated (pending, managed-service availability unverified). Conventions, all validated on PostgreSQL 16 and 17:
   - **Provisioning:** partition bounds use **explicit `+00` offsets** and the database `timezone` is set to `UTC` (bare date literals follow the session TimeZone and silently misroute rows). **No DEFAULT partition** (rows pile up there and the missing partition can no longer be created). Pre-provision **at least today+2**; alert when partitions-ahead < 2 (the ADR-004 clock-skew window needs yesterday, today and tomorrow). One transaction per partition; attachment is verified through `pg_inherits` (**not** `CREATE TABLE IF NOT EXISTS ... PARTITION OF`, which silently skips a same-named stray table). An advisory lock makes the job single-runner. Each new partition gets RLS enabled and forced plus the tenant policy and no runtime grants (ADR-003 3.3).
   - **Retention (normal strategy):** `ALTER TABLE parent DETACH PARTITION child CONCURRENTLY` **in autocommit (never inside a transaction block)**, with `lock_timeout` set and **bounded retries with backoff**; then `DROP TABLE` of the detached table. A cancelled or timed-out detach leaves the partition **detach-pending**; recovery is `ALTER TABLE parent DETACH PARTITION child FINALIZE` followed by `DROP`, and the job must scan for detach-pending partitions on every run. **A blocking `DROP TABLE` of an attached partition is not the normal strategy**: measured on PG16 and PG17, with one long reader holding a lock on the old partition, a plain `DROP` queued behind it and stalled concurrent inserts for the whole wait (max insert latency about 1,990 ms, bounded only by `lock_timeout`), whereas `DETACH ... CONCURRENTLY` kept inserts at about 8-9 ms. These are spike measurements, not production guarantees.
   - **Querying:** every telemetry query carries a time predicate (bounded window) so partitions are pruned (24 h window: 1 partition at 31, 90 and 365 partitions; with no predicate, planning 365 partitions took 19-26 ms in the spike).
   - **Ownership and DDL privileges:** partition DDL needs ownership of the parent (or membership in its owner role); `BYPASSRLS` confers no DDL rights. The role split is in ADR-003 3.1.
6. **Migrations:** forward-only, expand/contract for breaking changes, each migration reviewed for lock level. Migrations run as `nexus_owner` in a separate deploy step, never at API/worker startup.
7. **Connection management:** fixed pool sizes per entrypoint; no session-level state (`SET` without `LOCAL`); avoid named prepared statements so PgBouncer transaction pooling remains an option (verify with the driver in Phase 1).
8. **Statement and lock timeouts** per role (`statement_timeout`, `lock_timeout`, `idle_in_transaction_session_timeout`) so a bad dashboard query or stuck transaction cannot starve ingestion.

## 4. Reasons

- Postgres lets one engine serve relational state, the queue (ADR-004) and modest-volume telemetry, which keeps the failure story small and reproducible locally with one container.
- Drizzle keeps SQL visible, which matters because the project's differentiators (RLS, partitions, transactional enqueue, `ON CONFLICT` idempotency) are SQL-level features that a heavier ORM would hide or fight.
- Daily partitions make retention cheap and avoid `DELETE` bloat; adding partitioning later to a populated table is a painful migration, so it is decided now.

## 5. Consequences and trade-offs

- **Partitioned-table uniqueness limit:** a unique index on a partitioned table must include the partition key. Event de-duplication therefore cannot be a global `UNIQUE (project_id, event_id)`. See ADR-004 section 3.5 for how idempotency is achieved despite this.
- **Foreign keys to partitioned tables** are constrained; rows in `incident_signals`/`ai_evidence` that reference telemetry rows carry soft references (no FK) plus a snapshot (see `DATABASE.md`).
- Drizzle's schema file cannot be the only source of truth: **`FORCE ROW LEVEL SECURITY`, roles, grants, functions and partitions are hand-written SQL migrations**. S-3 verified that `drizzle-orm` 0.45.4 / `drizzle-kit` 0.31.11 can declare policies (`pgPolicy`, `.enableRLS()` generate `ENABLE ROW LEVEL SECURITY` and `CREATE POLICY ... USING ... WITH CHECK`), but `FORCE` is not emitted and partitions, roles and functions are outside what is generated. Reviewers must read both.
- Drizzle version churn: pin exact versions; upgrade deliberately.
- Per-day partitions at low volume create many tiny partitions; acceptable (small retention windows), but planner overhead must be measured.

### What this decision does not solve

- Postgres does not make the queue, logs and OLTP workloads independent: they share CPU, IO, WAL and connections. Isolation relies on pool budgets, timeouts, admission control (ADR-004) and, later, a read replica or log-store extraction.
- Drizzle's typing does not enforce tenant scoping. Only `withTenant` plus RLS and tests do (ADR-003).

## 6. Risks and unresolved questions

- **S-3 (resolved, pass):** `withTenant` over `db.transaction` works; tests run as non-owner roles; extra `set_config` round trip about 0.7-0.8 ms mean in the local spike (baseline, not a guarantee).
- **S-5 (resolved, pass for the in-app job):** `pg_partman` and managed-service availability remain **pending**.
- PostgreSQL 16 or 17 (both validated); managed-service choice (RDS vs Aurora) deferred to Phase 7; local development uses a pinned Postgres Docker image matching the target major version.
- PgBouncer / driver compatibility (named prepared statements) is **pending**; S-4 (log search indexing) is **pending**.
- Table and index growth assumptions (`DATABASE.md` section 10) are estimates until Phase 4 baselines exist.

## Amendment 17 November 2026 (technical validation)

- Item 5 expanded with the validated provisioning conventions and the **`DETACH PARTITION ... CONCURRENTLY` + `lock_timeout` + retries + `FINALIZE` recovery** retention strategy; blocking `DROP` is no longer the normal strategy.
- Item 3 / consequences: declarative policies are possible but `FORCE`, roles, grants, functions and partitions stay hand-written SQL.
- Evidence: `docs/technical-validation/S-3-RLS-VALIDATION.md`, `S-5-PARTITION-VALIDATION.md` (23/23 on PG16 and PG17).
- Pending: `pg_partman`, PgBouncer, S-4, partition-owner split verification (ADR-003), assembled-system load testing.
