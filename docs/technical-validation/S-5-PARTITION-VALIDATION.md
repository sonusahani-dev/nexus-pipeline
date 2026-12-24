# S-5: PostgreSQL Partition Maintenance Validation

**Status: PASS** for an in-application maintenance job on PostgreSQL 16 and 17. **`pg_partman` was not evaluated.** Several ADR statements need amending (maintenance-role privileges, retention method).

## Objective

Validate daily partition creation, future provisioning, missing-partition behavior, retention and removal, indexing, maintenance failure and recovery, and PG version compatibility.

## Environment

PostgreSQL 17.12 and 16.16, `pg` 8.23.1, Node v24.16.0. Code: `spikes/s5-partitions/` (`partitions.mjs` is the maintenance module).

## Implementation approach

- Parent `error_events`, `PARTITION BY RANGE (occurred_at)`, `PRIMARY KEY (occurred_at, id)`, unique dedup index `(organization_id, project_id, event_id, occurred_at)`, org-leading time index, RLS enabled and forced with the tenant policy; runtime role has `SELECT, INSERT` on the parent only.
- `ensurePartitions`: one transaction **per partition** (DDL is transactional), checks `pg_inherits` rather than `IF NOT EXISTS`, creates the partition with **explicit `+00` bounds**, enables and forces RLS, adds the policy; returns `{created, failed}`.
- Monitoring helpers: `listPartitions`, `lintPartitions` (RLS enabled + forced + policy on every partition), `partitionsAhead`.
- Roles: `s5_owner` (owns, runs maintenance), `s5_app` (runtime), `s5_maint` (non-owner), `s5_system` (`BYPASSRLS`, non-owner).

## Test cases and results (23 tests; **23/23 pass on PG17 and 23/23 on PG16**)

| Area | Case | Result |
|---|---|---|
| Provisioning | today-7 to today+7 created; re-run is a no-op; lint clean; partitions-ahead = 7 | pass |
| Indexing | parent indexes (pk, dedup unique, org-leading) propagate to new partitions automatically | pass |
| Routing | rows land in the right UTC day partition incl. exact boundaries | pass |
| **Missing partition** | insert fails with `23514` ("no partition of relation ... found for row"); a **multi-row batch is atomic** (nothing inserted) | pass: the ingest worker would see a poison failure, so pre-provisioning and alerting are mandatory |
| Clock policy | for every minute-of-day, events inside ADR-004's `[-24 h, +5 min]` window need only yesterday/today/tomorrow | pass: provisioning today+2 ahead makes a missing partition impossible for in-policy events |
| DEFAULT partition | rows pile into it and the missing partition can then **no longer be created** (`23514`, "default partition") | pass (confirms: do not use a DEFAULT partition) |
| **UTC trap** | bare `'2026-12-01'` bounds follow the **session TimeZone**: a row late on UTC Dec 1 has no partition, and a Nov 30 row is **misrouted** into the "Dec 1" partition (control); `ensurePartitions` under a non-UTC session still routes correctly | pass |
| Dedup | `ON CONFLICT DO NOTHING` dedups identical `(org,project,event_id,occurred_at)`; the same `event_id` at a different `occurred_at` is **not** caught | pass (confirms A-3 limitation) |
| **Privileges** | partition creation denied to the runtime role, to a non-owner maintenance role **and to the `BYPASSRLS` system role** (`42501`); allowed to the owner or a member of the owner role | pass |
| Runtime isolation | runtime role cannot select from, drop or attach partitions | pass |
| Lint | a partition created without RLS is flagged | pass |
| **IF NOT EXISTS hazard** | `CREATE TABLE IF NOT EXISTS ... PARTITION OF` **silently skips** when a same-named non-partition table exists (control); `ensurePartitions` reports `42P07`, continues, and a re-run after cleanup creates it | pass |
| Overlap | overlapping bounds rejected (`42P17`), nothing left behind | pass |
| Concurrency | with a pg advisory lock the second run skips; **without** it (PG17 run) one run failed all 10 with `42P07` while the other created all 10: still consistent | pass |
| Monitoring | `partitionsAhead` drops to 0 when provisioning stops, recovers after a run | pass |
| **Retention under live inserts** | see table below | pass |
| Planning | bounded window prunes to 1 partition at 31/90/365 partitions; unbounded plans all of them | pass |
| Bulk insert | 200k rows: partitioned vs plain 0.99x (PG17) / 1.03x (PG16) in this run; 1.27x in an earlier PG17 run | pass |

### Retention: lock behavior (insert probe every about 20 ms from a separate connection)

| Scenario | PG17 | PG16 |
|---|---|---|
| Baseline insert latency p50 (ms) | 6.1 | 6.4 |
| Uncontended `DROP TABLE` of an expired partition: drop time / max insert latency (ms) | 9.5 / 9.2 | 7.6 / 25.1 |
| **Contended `DROP`** (a long reader holds a lock on the old partition), `lock_timeout = 2 s`: result | `55P03` after 2003 ms | `55P03` after 2004 ms |
| ... max insert latency while waiting (ms) | **1994** | **1984** |
| **Contended `DETACH ... CONCURRENTLY`** (same reader), `statement_timeout = 2.5 s`: result | cancelled `57014` after 2501 ms | same (2501 ms) |
| ... max insert latency while waiting (ms) | **8.5** | **8.6** |
| After the cancelled detach | partition left **detach-pending** | same |
| Recovery | `DETACH PARTITION ... FINALIZE` then `DROP` succeeded | same |
| Uncontended `DETACH CONCURRENTLY` + `DROP`: total / max insert latency (ms) | 12.4 / 6.2 | 13.5 / 6.2 |
| `DETACH CONCURRENTLY` inside a transaction block | rejected `25001` | same |

A plain `DROP` queued behind a long reader **blocks inserts for the whole wait** (about 2 s here, bounded only by `lock_timeout`), whereas `DETACH CONCURRENTLY` does not.

### Planning time (median of 20 `EXPLAIN (ANALYZE, SUMMARY)` runs; ms)

| Partitions | Bounded 24 h window (partitions in plan) | No time predicate |
|---|---|---|
| 31 | 0.12 (1) | 0.79 (31) |
| 90 | 0.10 (1) | 2.14 (90) |
| 365 | 0.10 (1) | 18.9 (365) on PG17, 26.2 on PG16 |

## Limitations

- **`pg_partman` not tested** (not in the stock image), and **managed-service availability (RDS/Aurora) is not verified here**; only the in-app approach is validated.
- Single table shape; no multi-hour soak; one reader/one writer for lock tests; no replication/WAL effects; no weekly/monthly partitions compared.
- Retention was tested on empty-ish partitions (tens of rows), so the cost of dropping large partitions (file unlink, storage) is not measured.
- `DETACH CONCURRENTLY` when several long readers/prepared transactions are present was not explored beyond one reader.

## ADR and open-decision impact

| Item | Impact |
|---|---|
| **ADR-003 3.1 / DATABASE.md 2** | **Amend.** `nexus_system` (`BYPASSRLS`) **cannot create partitions**; DDL needs ownership of the parent (or membership in the owner role). Decide: run maintenance as a member of the owner role (which grants owner-level power), or as `nexus_owner` from the deploy/maintenance tooling. |
| **ADR-002 3 item 5** | **Amend.** Retention must use `DETACH PARTITION ... CONCURRENTLY` (autocommit) followed by `DROP`, with `lock_timeout` set, plus a `FINALIZE` recovery path. Plain `DROP` is unsafe under long readers. |
| ADR-002 | Add: explicit `+00` bounds and database `timezone = UTC`; never a DEFAULT partition; pre-provision at least today+2 (clock policy needs +1); alert when partitions-ahead < 2; verify attachment via `pg_inherits` (not `IF NOT EXISTS`); advisory lock for single-runner maintenance; mandatory time predicate on every query (planning cost at 365 partitions is 19-26 ms without it). |
| ADR-004 3.5 | Dedup limitation confirmed. |
| S-5 | **Resolved (pass)** for the in-app job; `pg_partman` question stays open. |

## Reproduce

```bash
cd spikes && npm run test:s5
SPIKE_PG_BASE=postgres://postgres:spike_super@localhost:55416 npm run test:s5
```
