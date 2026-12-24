# ADR-004: Event Ingestion, Durable Acceptance, and Queueing

- **Status:** Approved baseline (owner, 17 November 2026). **Amended 17 November 2026 after technical validation.** **U-5 decided: pg-boss is the primary PostgreSQL-backed job processing solution; the custom inbox poller is a documented fallback behind the `IngestQueue` port** (S-1: pg-boss 17/17 and custom poller 12/12 on PostgreSQL 16.16 and 17.12). Still pending: PgBouncer behavior, pg-boss `heartbeatSeconds`, retry jitter mapping (only a fixed 1 s delay was tested), multi-instance behavior, pg-boss adapter paths other than `send`, `LISTEN/NOTIFY`, queue-table bloat, assembled-system load testing, U-2, U-7.
- **Date:** 17 November 2026
- **Related:** ADR-002, ADR-003, ADR-005, `ARCHITECTURE.md`, `SDK-SPEC.md`, `DATABASE.md`
- **Resolves review items:** #3 (durable acceptance, outbox, retries, idempotency, recovery), #6 (credential-derived identity), #9 (envelope part), #10 (throughput, quotas, clock skew)

## 1. Context and problem

The PRD states two requirements that were in tension with the originally proposed Redis/BullMQ queue:

- "Acknowledged events must not be silently lost" (mandatory test 3), and
- "Publish accepted events to a durable queue, then return 202".

Redis is not durable by default, and publishing to Redis after writing to Postgres is a dual write that can lose or duplicate work. The PRD also left open how idempotency works, what "delivery semantics" are, how overload is handled without Redis-based rate limiting, and how a project's identity is established.

## 2. Alternatives considered

| Option | Durability of 202 | Complexity | Verdict |
|---|---|---|---|
| Redis + BullMQ | Only with AOF `always`/`everysec` (loss window) and still a dual write | Extra service | Rejected for MVP (no demonstrated need; weak fit with "acknowledged = durable"). |
| Kafka/Kinesis/SQS | Strong | New infra, new failure modes, cloud lock-in | Rejected for MVP. Kept as the documented **scale path** behind a queue port. |
| Postgres `LISTEN/NOTIFY` only | NOTIFY is not durable | Low | Rejected. May be used later only as a wake-up hint, never as the queue. |
| Custom inbox table polled with `FOR UPDATE SKIP LOCKED` | Strong (same transaction) | More code (retries, DLQ, scheduling) | **Documented fallback** (passed every S-1 scenario; kept behind the `IngestQueue` port). |
| **Durable inbox table + `pg-boss` jobs enqueued in the same transaction** | Strong | Low-medium | **Chosen (U-5, accepted 17 November 2026; S-1 passed).** |

## 3. Decision

### 3.1 Acceptance is a database commit

1. The ingestion API authenticates the credential (section 3.4), validates the request, applies admission control (section 3.6), then in **one transaction**:
   - inserts one row in `ingest_requests` containing the validated, normalized batch (`payload jsonb`, byte size, event count, idempotency key, server `received_at`, credential ids), and
   - enqueues one `pg-boss` job `process-ingest-request` referencing that row id and `organization_id` (job payload contains **ids only**).
2. **202 Accepted is returned only after `COMMIT`.** `synchronous_commit` must stay `on` (a deployment check asserts it). "Acknowledged" therefore means durable in Postgres WAL, with the durability level of the chosen database configuration (multi-AZ synchronous replication is a Phase 7 decision, U-7).
3. The **unit of queueing is the request (batch), not the event.** At the target rate the queue handles tens of jobs per second, not hundreds of events per second, avoiding per-event job churn and table bloat in the queue tables.
4. Enqueueing in the same transaction as the inbox insert means the **transactional outbox pattern is satisfied by pg-boss itself** (the job row and business row commit atomically). **S-1 proved this with Drizzle:** pg-boss accepts `send(name, data, { db })` where `db.executeSql(text, values)` is backed by the Drizzle transaction (an adapter converts pg-boss's `$n` placeholders into a Drizzle `sql` object and runs it with `tx.execute`). Verified: commit makes row and job visible together, rollback removes both, an uncommitted enqueue is never delivered, and (control) enqueueing **without** the `db` option leaves an orphan job after rollback. **The adapter is validated for `send` only**; other pg-boss paths that may issue multi-statement queries (for example `bam`) were not exercised. The `IngestQueue` port keeps the **custom inbox poller fallback** a drop-in alternative: workers claim `ingest_requests`-linked rows with `FOR UPDATE SKIP LOCKED` (`attempts`, `next_attempt_at`, `locked_until`, `status` columns), with lease-based crash recovery; it also passed every S-1 scenario (about 100 lines; scheduling, singleton and cleanup would have to be built).

### 3.2 Delivery semantics

- **At-least-once delivery, idempotent consumers.** Exactly-once is not claimed.
- Ordering is **not guaranteed**. Consumers must not depend on event order; computations use `occurred_at` (e.g., `first_seen = min(occurred_at)`), never processing order.
- The `process-ingest-request` handler runs in a single tenant transaction that:
  1. loads the `ingest_requests` row and returns immediately if `processed_at` is set (replay no-op);
  2. inserts typed rows (`error_events`, `log_records`, `metric_points`, `deployments`) with `ON CONFLICT DO NOTHING`;
  3. (from **Phase 1**, the walking skeleton includes minimal grouping; the real-error corpus gate remains Phase 3) computes error fingerprints (v1, `ARCHITECTURE.md` section 8) and upserts `error_groups` **using only rows actually inserted** (via `RETURNING`), aggregating one delta per group per batch (count, `max(last_seen)`, `min(first_seen)`) with groups locked in sorted id order to avoid deadlocks;
  4. enqueues downstream jobs (rule fast-path for `new_error_group`/`regression`, etc.) **in the same transaction**;
  5. sets `processed_at`.
- If the transaction commits but the queue acknowledgement fails, the job is redelivered and step 1 makes it a no-op (verified in S-1 for both pg-boss and the custom poller, including `kill -9` after the business commit).
- **Idempotent consumers are mandatory**: the `processed_at` check plus `ON CONFLICT DO NOTHING` inserts make redelivery safe. pg-boss's `transactional: true` workers (handler writes and job completion in one transaction; verified) are an optional strengthening, not a substitute for idempotency.

### 3.3 Retries, poison messages, dead letters

| Aspect | Policy (proposed defaults) |
|---|---|
| Retries | Up to 8 attempts, exponential backoff starting at 5 s, factor 2, capped at 10 min. Mapped to pg-boss `retryLimit: 8`, `retryDelay: 5`, `retryBackoff: true`, `retryDelayMax: 600`. **Whether pg-boss's backoff formula matches "full jitter" is unverified** (S-1 only tested a fixed 1 s `retryDelay`: gaps about 1.0-1.5 s); a repository test must assert the real delay distribution before the policy is called jitter |
| Visibility/expiry | Job expiry (`expireInSeconds`, e.g., 120 s per batch) so a crashed worker's job becomes retryable; recovery additionally depends on the maintenance interval (section 3.9) |
| Poison | Deterministic failures (schema violation after acceptance, tenant mismatch, invariant breach) are not retried: they go to the DLQ on first failure |
| Dead-letter queue | After max attempts or poison. Retained 30 days. Metric and alert on DLQ depth > 0 |
| Replay | A `reprocess` command re-enqueues `ingest_requests` by id or time range (only within `ingest_requests` retention, 72 hours). Idempotent because of section 3.2 |
| Worker shutdown | Graceful: stop fetching, finish in-flight jobs within a timeout, then exit; unfinished jobs expire and retry |

### 3.4 Identity comes from the credential, never the payload

- Credential: `Authorization: Bearer nxs_<env>_<prefix>_<secret>`. Server stores `prefix` and a hash of the secret (SHA-256; the secret is high-entropy random, so a slow password hash adds cost without benefit). Comparison is constant-time.
- A key is bound to **(project, environment)** (assumption A-1). From it the server derives `organization_id`, `project_id`, `environment_id`. The payload cannot choose them.
- If a payload includes `project_id`, `organization_id` or `environment`, it is validated against the credential: mismatch rejects the request with `403 credential_scope_mismatch` (catches misconfiguration); equal values are accepted and ignored.
- `service` is an untrusted label inside the project. Services are auto-registered up to a per-project cap (default 50); beyond the cap the event is rejected as `service_cardinality_exceeded`.
- API-key lookup is cached in-process (default TTL 30 s, including negative results). **Revocation takes effect within the TTL**; this lag is documented and tested.

### 3.5 Idempotency

Two layers:

1. **Request level.** `Idempotency-Key` header (max 128 chars). Recorded in a small `ingest_idempotency` table keyed by `(project_id, idempotency_key)` (retained 72 hours; kept separate from the partitioned inbox so uniqueness does not need the partition key). The insert uses `ON CONFLICT DO NOTHING`. A repeat request returns the original `202` and `request_id` without a second insert. If the header is absent (e.g., OTLP exporters), the server derives the key as `sha256(body bytes)`; OTLP retries resend identical bodies, so this catches them.
2. **Event level (defense in depth).** `event_id` (client UUID; for OTLP, derived deterministically from content hash plus position) with a per-partition unique index `(organization_id, project_id, event_id, occurred_at)`.

**Known limitation (documented, accepted):** because partitioned tables require the partition key in unique indexes (ADR-002), event-level uniqueness holds only for rows with the same `occurred_at`. `occurred_at` is assigned **once, at acceptance time** (section 4.1) and stored in the inbox payload, so worker redeliveries are deterministic and fully deduplicated. A client retry **without** an `Idempotency-Key` whose timestamp was clamped for clock skew could produce a duplicate row. The SDK always sends an idempotency key, and the OTLP path derives one, so the residual risk is limited to custom clients.

### 3.6 Admission control, quotas, and backpressure

Without Redis, limits are enforced in-process and in Postgres:

| Control | Mechanism | Limitation |
|---|---|---|
| Per-project rate | In-memory token bucket per API instance: 50 events/s sustained, burst 200 | With N API instances the effective limit is up to N times higher. Acceptable for MVP (single API instance in demo). Distributed limiting is open decision U-2. |
| Per-org monthly quota | Counter incremented per accepted request in a small `usage_counters` table (batched flush), cached by the API; default 5,000,000 events per UTC month | Slightly eventually consistent; may overshoot by one flush interval. |
| Request limits | Compressed body ≤ 1 MiB; decompressed ≤ 5 MiB (zip-bomb guard); ≤ 100 events/request; ≤ 64 KiB/event | Hard rejects. **`Content-Length` is validated before the body is read** (reject with `413` immediately), the streamed body is capped at the limit, gzip is inflated with a hard output cap, and early 4xx/413 responses send **`Connection: close`** (S-2 found that an early 413 left a keep-alive connection that the next request reused and failed with `ECONNRESET`). |
| Global admission | A background task refreshes a cached overload flag every 1-2 s from queue state (oldest ready job age, unprocessed `ingest_requests` bytes). Flag set when oldest ready job > 120 s or unprocessed bytes > 512 MiB; cleared below 60 s / 256 MiB | Not per request query; intentionally cheap. **The signal source must be a bounded direct SQL query (or lowered pg-boss stats intervals)**: pg-boss queue stats are cached on 60 s defaults (`monitorIntervalSeconds`), too stale for a 1-2 s flag. Untested in S-1. |

Overload behavior: `429` (rate/quota/overload) with `Retry-After` (jittered), `503` when the database is unavailable. SDKs and OTLP exporters retry these. Monthly quota exhaustion returns `429` with error code `quota_exceeded` and a `Retry-After` pointing at the next period; the SDK stops retrying that batch and counts it as dropped. **Acknowledged data is never dropped to relieve pressure; admission is rejected before acknowledgement.**

### 3.7 Clock-skew and lateness policy

Server `received_at` is always recorded. For `occurred_at` (client time):

| Condition | Behavior |
|---|---|
| `received_at − 24 h ≤ ts ≤ received_at + 5 min` | Accepted as given |
| `ts > received_at + 5 min` | Clamped to `received_at`; event flagged `clock_skew_clamped` |
| `ts < received_at − 24 h` | That event is rejected (`timestamp_too_old`) in the response's `rejected` list |
| `received_at − ts > 120 s` | Flagged `late` (stored and counted; see rule lateness below) |

Rule evaluation uses `occurred_at` windows with **120 s of allowed lateness**. Events later than that are still stored and shown but may not retroactively change an already-evaluated firing. Every ingestion response carries `X-Nexus-Server-Time` so SDKs can detect and log (once) large local clock offsets.

### 3.8 Throughput targets (validate in Phase 7 and baseline in Phase 4)

Reference environment (assumption A-9): 1 API instance (2 vCPU), 1 worker instance (2 vCPU), PostgreSQL with 4 vCPU / 16 GB.

| Target | Value |
|---|---|
| Sustained ingestion | 200 events/s (batches of ~20) |
| Burst | 1,000 events/s for 60 s |
| Ingest ack latency | p95 ≤ 100 ms, p99 ≤ 250 ms at sustained rate |
| Processing lag (accepted → processed) | p95 ≤ 10 s, p99 ≤ 60 s at sustained rate |
| Worker capacity | ≥ 500 events/s per worker instance (exception events) |
| Drain after burst | Backlog from a 60 s, 1,000 events/s burst drains within 5 minutes |
| Dashboard reads during load | p95 ≤ 300 ms at sustained rate |

These are **targets, not claims**. Failing a target is a finding to investigate, not a reason to delete the target.

### 3.9 Validated pg-boss configuration and operations

Baseline from S-1 (pg-boss 12.38.2, PostgreSQL 16.16 and 17.12, Node 24.16.0, local Docker, one machine). **Spike measurements are a baseline, not guaranteed production throughput.**

**Installation and runtime roles**

- The `pgboss` schema is installed and queues are created by `nexus_owner` in the **deploy step** (pg-boss's own migrations live outside Drizzle). Runtime processes start pg-boss with **`migrate: false`, `createSchema: false`** under non-owner roles with **no DDL privilege** (`has_schema_privilege('pgboss','CREATE')` false); S-1 verified that sending, working, supervising and maintenance all run in that mode. Runtime roles need `USAGE` on schema `pgboss`, DML on its tables, `USAGE` on its sequences and `EXECUTE` on its functions (a queue created later needed no extra grants: parent-table privileges sufficed).
- pg-boss tables are not tenant-isolated; payloads carry ids only (ADR-003 3.5).

**Required settings (ingest queue and worker)**

| Setting | Value / rule | Evidence |
|---|---|---|
| `maintenanceIntervalSeconds` | **Set explicitly** (for example 30 s in production; 2 s in tests). The **default is hours**: with only `superviseIntervalSeconds: 1`, a job left `active` by a killed worker was **not recovered during a 25 s observation**; recovery ran only once `maintenanceIntervalSeconds: 2` was set | S-1: recovery about 6.6-6.7 s with `expireInSeconds: 5` and a 2 s maintenance interval |
| `supervise` | `true` in at least one worker process; also set `superviseIntervalSeconds` and `monitorIntervalSeconds` deliberately | S-1 |
| `expireInSeconds` | Per queue, longer than the worst-case batch handling time (proposed 120 s) | S-1 |
| Recovery behavior | Expected recovery time for a crashed worker is **about `expireInSeconds` + the maintenance interval** (about 2.5 minutes with 120 s and 30 s). The queue option **`heartbeatSeconds`** (faster dead-worker detection) exists but was **not tested** | S-1 |
| `burstWhenBatchFull` | **`true`** on the ingest queue. With default polling workers sleep a full poll interval between batches: **78.7-78.8 jobs/s** end to end in the spike versus **about 237-263 jobs/s** with burst (custom poller 235-240) for the same handler | S-1 |
| `pollingIntervalSeconds` | 0.5 s minimum; observed p95 pickup latency about 1.0-1.1 s at 20 jobs/s (custom poller about 0.5 s) | S-1 |
| Retry/backoff | `retryLimit`, `retryDelay`, `retryBackoff`, `retryDelayMax` as in 3.3; jitter mapping unverified | S-1 (fixed delay only) |
| Dead letter | queue option `deadLetter: '<queue>_dlq'`; poison messages use `perJobResults` with status `deadletter` for an immediate DLQ move with **no retries** | S-1 |
| Concurrency limits | `localConcurrency` and `batchSize` per pool, bounded by the pool budgets in `ARCHITECTURE.md` section 9 (worker pool size caps real parallelism); the `ai` pool stays at 1-2 | S-1 (2 workers x concurrency 2 x batch 10) |
| `useListenNotify` | left off (default); polling only. **Untested** | - |

**Operational monitoring (metrics and alerts)**

- Queue depth and **oldest ready job age** per queue, from a **bounded direct SQL query** on the pg-boss job table (or lowered stats intervals), not from the 60 s default stats cache.
- **Dead-letter queue depth** (alert on > 0), failed and expired job counts, retry counts, active-job age.
- **Maintenance liveness:** alert if no maintenance pass has run within a multiple of `maintenanceIntervalSeconds` (jobs held by dead workers would otherwise stay `active` indefinitely).
- Table bloat and autovacuum lag on the pg-boss job table (untested at volume).

**Operational recovery (runbook outline)**

1. *DLQ inspection and replay:* inspect dead-lettered payloads (ids only), fix the cause, then `reprocess` by re-enqueueing from `ingest_requests` (available for **72 hours**); idempotent consumers make replay safe.
2. *Stuck `active` jobs:* verify maintenance is running; jobs return to retry after `expireInSeconds` plus the maintenance interval; never edit job rows by hand without recording it.
3. *Maintenance not running:* restart a supervising worker; the backlog is processed after recovery.
4. *Queue unavailable (database down):* ingestion returns `503`; nothing is acknowledged.
5. *Fallback activation:* switching to the custom inbox poller means swapping the `IngestQueue` implementation; the handler and the inbox are unchanged.

## 4. Failure matrix (each row maps to a mandatory test)

| Failure | Expected behavior |
|---|---|
| API crashes before commit | No 202 was sent; client retries with the same idempotency key; no duplicate |
| API crashes after commit, before response | Client retries; idempotency key returns the original request; no duplicate |
| Worker `kill -9` mid-batch | Transaction rolls back; job expires and is retried; event appears exactly once |
| Worker commits, then dies before queue ack | Redelivery sees `processed_at`; no-op |
| Postgres unavailable | Ingest returns 503 (not 202); SDK retries with backoff |
| Poison batch | DLQ on first failure; other batches unaffected |
| Queue backlog / overload | New requests receive 429 with `Retry-After`; accepted data continues to drain |
| Duplicate submission | Request-level dedup; event-level dedup as backup |
| Revoked key | Rejected within the cache TTL (≤ 30 s) |
| Clock skew (future/past timestamps) | Clamped/rejected per section 3.7 |

### 4.1 `occurred_at` assignment

The ingestion API assigns the **effective** `occurred_at` (applying section 3.7) and the final `event_id` **before** writing the inbox row, so the stored batch is immutable input for workers and replays.

## 5. Reasons

- A single transaction is the strongest and simplest durability story available without adding infrastructure.
- Batch-granular jobs keep Postgres queue overhead proportional to request rate.
- Storing the validated batch in the inbox enables replay, bounded debugging, and decouples ingestion from schema evolution of typed tables.
- A queue port (`IngestQueue`) keeps a Kafka/SQS scale path open without committing to it.

## 6. Consequences and trade-offs

- Ingest and processing compete with dashboards for the same Postgres. Mitigations: separate pools with fixed budgets, statement timeouts, admission control, batch-granular jobs, and a read replica or log-store extraction as later options.
- The inbox plus typed tables **doubles the stored bytes** for up to 72 hours (inbox retention is dropped by partition, not row deletes).
- Queue-table churn requires autovacuum tuning and monitoring (bloat, oldest-job age).
- In-process rate limiting is approximate across instances.
- pg-boss adds its own schema and migration lifecycle outside Drizzle.

### What this decision does not solve

- Choosing Postgres as the queue does not provide automatic backpressure, poison handling or replay; those are built explicitly in sections 3.3 and 3.6.
- Transactional enqueue prevents loss between database state and queue, but not bugs inside handlers; idempotency and tests are still required.
- It does not provide ordering, exactly-once effects on external systems (webhooks/email are at-least-once and carry a delivery id), or horizontal scale beyond a single Postgres.
- Admission control protects the platform, not the customer's data: while NEXUS returns 429, the customer's SDK buffer is the only copy (SDK buffer is bounded; see `SDK-SPEC.md`).

## 7. Risks and unresolved questions

- **S-1 (resolved, pass):** transactional enqueue with Drizzle and pg-boss proven; U-5 decided (pg-boss). pg-boss 12.38.2 requires Node >= 22.12 and PostgreSQL >= 13 per its package documentation (PostgreSQL 13 itself untested; this project requires 16 or 17).
- **Pending verification:** PgBouncer behavior (pg-boss uses transaction-scoped advisory locks and `LISTEN/NOTIFY` is off by default, so compatibility is plausible but untested); `heartbeatSeconds`; retry jitter mapping; multi-instance behavior; adapter paths beyond `send`; queue-table bloat at volume; assembled-system load testing at the targets.
- **U-2:** distributed rate limiting if more than one API instance is ever deployed.
- **U-7:** single-AZ vs multi-AZ database (affects what "durable" means operationally).
- Hot-row contention on `error_groups` for a single popular fingerprint is mitigated by per-batch aggregation; confirm in the load test.
- `usage_counters` write amplification; confirm batching works at target rate.

## Amendment 17 November 2026 (technical validation)

- **U-5 decided:** pg-boss primary, custom inbox poller documented fallback behind `IngestQueue`.
- Section 3.1: transactional enqueue through a Drizzle-backed `db` adapter validated for `send`; control proves why it matters.
- Section 3.2: grouping (fingerprint v1) now runs in the Phase 1 handler; idempotent consumer contract restated.
- Section 3.3: retry options mapped to pg-boss; jitter claim marked unverified; expiry plus maintenance interval determine recovery time.
- Section 3.6: `Content-Length` validation before reading and `Connection: close` on early rejections (S-2); overload signal needs a bounded direct SQL source.
- **New section 3.9:** validated pg-boss configuration, measured baseline, monitoring and recovery runbook.
- Evidence: `docs/technical-validation/S-1-PGBOSS-VALIDATION.md`, `S-2-OTLP-VALIDATION.md`, `S-5-PARTITION-VALIDATION.md`.

## Addendum 19 November 2026 (Phase 3 failure matrix, task 3.18)

Dated addendum; nothing above is changed. The failure matrix of section 4 is extended to every queue added in Phase 3 (rule-fast-path, evaluate-rules, process-rule-firing, correlate-error-group, correlation-sweep, infer-service-dependencies, prune-service-dependencies, incident-domain-event, rule-notify, deliver-notification, rotate-channel-keys, link-deployment, purge-organization) and re-lists the ingest rows with their test references in `docs/PHASE3-FAILURE-MATRIX.md`. Periodic tick jobs now carry per-job `retentionSeconds` and `deleteAfterSeconds` so that an unconsumed tick backlog is bounded (`gate-tick-retention.test.ts`); queue-level retention remains the pg-boss default and is an owner-run `queue:install` decision (see `docs/phase3-evidence/3.18-gates.md`).
