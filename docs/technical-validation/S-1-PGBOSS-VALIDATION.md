# S-1: Drizzle + pg-boss Validation (and comparison with the custom inbox poller)

**Status: PASS.** pg-boss can enqueue inside a Drizzle transaction and passed every scenario; the documented custom inbox poller also passed every scenario. **Evidence supports pg-boss as the default (U-5), with configuration requirements listed below.** The decision still needs owner acceptance.

## Objective

Validate transactional enqueue with Drizzle, atomicity and rollback, worker processing, retries, dead-lettering, duplicate delivery with idempotent handling, crash recovery, and compare with the custom `FOR UPDATE SKIP LOCKED` poller (ADR-004 3.1 fallback). Recommend only on evidence.

## Environment

PostgreSQL 17.12 and 16.16, Node v24.16.0, `pg-boss` **12.38.2** (requires Node >= 22.12 and PostgreSQL >= 13 per its package/README; PG13 itself was not tested), `drizzle-orm` 0.45.4, `pg` 8.23.1. Code: `spikes/s1-queue/`.

## Implementation approach

- Roles: `s1_owner` (installs the pg-boss schema and creates queues, deploy-time), `s1_app` (producer), `s1_worker` (consumer). Both runtime roles are non-owner, `NOBYPASSRLS`, and have **no DDL privilege** (`has_schema_privilege('pgboss','CREATE')` is false). pg-boss is started at runtime with `migrate:false, createSchema:false`.
- Business tables (`ingest_requests`, `events`, `side_effects`) have `FORCE` RLS and the tenant policy.
- **Drizzle adapter:** pg-boss accepts `send(name, data, { db })` where `db` implements `IDatabase.executeSql(text, values)`. The adapter converts pg-boss's `$n` placeholders into a Drizzle `sql` object and runs it with `tx.execute`, so the job insert is part of the **same Drizzle transaction** as the business rows (`bossDbFromTx(tx)`).
- Idempotent handler (`processRequest`): `withTenant`, return `noop` if `processed_at` is set, `INSERT ... ON CONFLICT DO NOTHING` for typed rows, set `processed_at`.
- Custom poller (`custom-inbox.mjs`, about 100 lines): table `inbox_jobs` (status, attempts, `next_attempt_at`, `locked_until`), claim with `FOR UPDATE SKIP LOCKED`, lease-based recovery, bounded retries with exponential backoff, `dead` status as DLQ.

## Test cases and results

| Case | pg-boss | Custom |
|---|---|---|
| Runtime roles are non-owner, no DDL | pass | pass |
| Atomic commit (row + job commit together) | pass | pass (single insert) |
| Rollback removes **both** business row and job | pass | pass |
| **Control:** enqueue **without** the `db` option leaves an orphan job after rollback | confirmed (why transactional enqueue matters) | n/a |
| Uncommitted enqueue is not delivered until COMMIT (worker polling meanwhile) | pass | pass |
| Worker under RLS as non-owner: idempotent handler, rows inserted once | pass | pass |
| Retry then dead-letter: 1 + `retryLimit` attempts, payload lands in DLQ | pass (attempts [0,1,2], gaps about 1.0-1.5 s) | pass (attempts [1,2,3], backoff gaps 1.1 s / 2.1 s) |
| Poison (foreign tenant row): straight to DLQ, **no retry** | pass (`perJobResults` + `deadletter`) | pass (immediate `dead`) |
| Duplicate delivery (commit, then fail before ack): redelivery is a no-op, exactly one set of rows | pass | pass |
| Transactional worker (`transactional: true`): writes and completion commit together; throw rolls both back and retries | pass | pass (completion in the same transaction, hand-written) |
| Drizzle inside a transactional pg-boss worker (via `drizzle-orm/pg-proxy`) | pass | n/a |
| **Crash recovery**, `kill -9` before commit | pass: recovered in about 6.6-6.7 s, rows exactly once | pass: 5.3 s |
| **Crash recovery**, `kill -9` after business commit, before ack | pass: redelivery is a no-op, rows exactly once | pass |
| Competing workers claim disjoint jobs (200 jobs, 4x2 workers) | (relies on pg-boss `SKIP LOCKED`; not separately asserted) | pass: each handled exactly once |
| Queue created later is usable without re-granting | pass (parent-table privileges suffice) | n/a |

**Totals:** pg-boss 17/17 on PG17 and 17/17 on PG16; custom 12/12 on PG17 and 12/12 on PG16.

### Performance (3,000 batch jobs, 8 concurrent producers each doing "insert request + enqueue" in one Drizzle transaction; 2 workers x concurrency 2 x batch 10)

| | PG17 | PG16 |
|---|---|---|
| pg-boss, **default polling**: end-to-end jobs/s | **78.8** | **78.7** |
| pg-boss, `burstWhenBatchFull: true`: end-to-end jobs/s | 263.2 | 237.2 |
| custom poller: end-to-end jobs/s | 240.0 | 235.1 |
| pg-boss enqueue jobs/s (producers racing the workers) | 465 | 499 |
| custom enqueue jobs/s (not comparable: workers were already competing) | 287 | 276 |
| pickup latency at 20 jobs/s for 15 s: pg-boss p50 / p95 / p99 (ms) | 834 / 1092 / 1109 | 942 / 1019 / 1027 |
| pickup latency at 20 jobs/s: custom p50 / p95 / p99 (ms) | 259 / 529 / 531 | 240 / 520 / 522 |

The 78.8 jobs/s default figure is **not a Postgres limit**: each worker sleeps a full poll interval between batches unless burst is enabled (workers x concurrency x batch / (poll + processing)). With `burstWhenBatchFull` pg-boss reaches the same throughput as the custom poller. At the ADR-004 target (about 10-20 batch jobs/s) both are far below capacity, and p95 pickup latency of about 1 s sits well inside the "processing lag p95 <= 10 s" target.

## Findings that change how pg-boss must be configured

1. **Crash recovery depends on `maintenanceIntervalSeconds`, whose default is hours.** With `superviseIntervalSeconds: 1` alone, a job stuck `active` after `kill -9` was **never** recovered during a 25 s observation. Expiry ran only after `maintenanceIntervalSeconds: 2` was set (recovered about 6.7 s after the kill with `expireInSeconds: 5`). Production must set it deliberately and pair it with the job's `expireInSeconds`. The queue-level `heartbeatSeconds` option exists but was **not tested**.
2. **Default polling throttles throughput** (above). Enable `burstWhenBatchFull` (or lower the poll interval) for ingest queues.
3. **The SDK-side `db` adapter returns only the rows of the last statement.** `send` worked, but pg-boss documents that a custom `db` must return the rows of every statement for some operations (for example `bam`); those were not exercised. Treat the adapter as supporting `send`/enqueue only until the other paths are tested.
4. pg-boss runs as a **non-owner role with no DDL rights** (including supervision and maintenance) once the owner has installed the schema and created queues. Runtime roles need `USAGE` on schema `pgboss`, DML on its tables, `USAGE` on sequences, `EXECUTE` on functions (granted in the spike).
5. pg-boss tables are **not tenant-isolated**; payloads carried only ids. Consistent with ADR-003 3.5.
6. `retryBackoff` jitter semantics were **not** tested (only a fixed `retryDelay` of 1 s). ADR-004's "5 s, factor 2, full jitter, cap 10 min" must be mapped to pg-boss options and verified.

## Comparison and recommendation

| Dimension | pg-boss | Custom inbox poller |
|---|---|---|
| Correctness scenarios above | all pass | all pass |
| Code owned | adapter + config only | about 100 lines now, plus scheduling, singleton, cleanup, metrics later |
| Retries, DLQ, expiry, scheduling, singleton | built in | must be written and tested |
| Separate schema and version lifecycle outside Drizzle | **yes** (a cost) | no |
| Crash recovery out of the box | **no** (needs `maintenanceIntervalSeconds`) | yes (lease) |
| Throughput | polling-bound by default; equal with burst | equal |
| Latency at 20 jobs/s | about 0.8-0.9 s p50 | about 0.25 s p50 |
| Completion in the business transaction | optional (`transactional: true`) | trivial |

**Recommendation:** adopt **pg-boss** (U-5), behind the `IngestQueue` port so the custom poller remains a drop-in fallback, with these required settings: runtime `migrate:false, createSchema:false`; owner-run schema install and queue creation in the deploy step; supervision enabled with a tuned `maintenanceIntervalSeconds`; `burstWhenBatchFull: true` (or equivalent) on `ingest`; retries mapped and verified. If the owner prefers the smallest moving-part count and no second schema, the custom poller is a defensible alternative on this evidence; the risk of choosing it is rebuilding scheduling and maintenance features that pg-boss already provides.

## Limitations

- No PgBouncer or other pooler in the loop. pg-boss uses `pg_advisory_xact_lock` (transaction-scoped) in its source and `LISTEN/NOTIFY` is off by default (it falls back to polling when unavailable), so compatibility is plausible but **unverified**.
- Single machine, local Docker; no test with several API/worker instances on separate hosts; no sustained multi-hour run; no table-bloat or autovacuum measurement.
- PostgreSQL 13 (pg-boss's stated minimum) not tested; ADR-002 requires 16+.
- Throughput numbers include a seven-round-trip handler transaction, so they characterize this handler, not an upper bound.
- `heartbeatSeconds`, `useListenNotify`, cron scheduling, `singletonKey` and group concurrency were not exercised.

## ADR and open-decision impact

| Item | Impact |
|---|---|
| **U-5** | Evidence supports pg-boss; awaiting owner acceptance. |
| **ADR-004 3.1** | Confirm transactional enqueue (proved with Drizzle). Amend: pg-boss configuration requirements above; the adapter is `send`-only until tested further. |
| ADR-004 3.3 | Amend: map retry/backoff/jitter to pg-boss options and test; job expiry plus `maintenanceIntervalSeconds` (and possibly `heartbeatSeconds`) determine crash-recovery time (about `expireInSeconds` + maintenance interval worst case; ADR-004's 120 s expiry implies roughly 2.5 minutes). |
| ADR-004 3.6 | The overload flag reads queue state: pg-boss queue stats are cached on 60 s defaults (`monitorIntervalSeconds`); a direct bounded SQL query or lower intervals are needed for the "oldest ready job age" signal. **Not tested.** |
| DATABASE.md | Add the `pgboss` schema, its grants for runtime roles and the owner-run install step. |
| S-1 | **Resolved (pass).** |
| Open | PgBouncer, heartbeat-based recovery, retry jitter mapping, multi-instance behavior, bloat. |

## Reproduce

```bash
cd spikes && npm run test:s1     # runs pgboss.test.mjs and custom-inbox.test.mjs
SPIKE_PG_BASE=postgres://postgres:spike_super@localhost:55416 npm run test:s1
```
