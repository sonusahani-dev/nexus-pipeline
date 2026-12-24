# Idempotency key retention (`ingest_idempotency`)

Status: implemented in Phase 2 (workstream D). Migration `0004_idempotency_retention.sql`, job `apps/api/src/modules/telemetry/idempotency-retention.ts`, wired in `apps/api/src/worker.service.ts`, tests in `apps/api/test/idempotency-retention.test.ts`.

## 1. Decision

| Item | Value |
|---|---|
| Retention (default) | **72 h** (`INGEST_IDEMPOTENCY_RETENTION_HOURS`, unset = 72) |
| Hard floor | **72 h**. A lower, non-numeric or > 720 h value is a **startup error** of the worker (never silently clamped). The same floor is hard-coded in the database (function clamp and the definer policies), so no caller can purge a younger row |
| Cutoff | `created_at < now() - retention`; rows live between retention and retention + one purge interval (15 min) + backlog drain time |
| Job | every 15 min per worker, batches of 5,000, 50 ms pause, at most 100 batches (500k rows) per run, `statement_timeout` 30 s and `lock_timeout` 2 s per batch |

The number is derived, not assumed (sections 2 to 4). The binding constraint is the replay window of the inbox, not the client retry horizon, which is three orders of magnitude shorter.

## 2. What was inspected

### 2.1 SDK retry horizon (`packages/sdk-node/src/{transport,client}.ts`)

* One `Idempotency-Key` (`uuidv7(now)`) is generated **per batch at drain time** (`client.ts` `drainLoop`) and reused on every attempt of that batch. Time spent waiting in the in-memory queue does not age the key (the key does not exist yet), and the queue is memory-only: a process restart loses the batch, it is never re-sent with an old key. A failed batch is dropped, not re-queued, so a key is never reused in a later batch.
* `maxAttempts` = 5 (default), per-attempt timeout 5 s (`requestTimeoutMs`), retry on network error/timeout, 429 (not `quota_exceeded`) and 5xx.
* Sleep between attempts: full jitter `random * min(30 s, 1 s * 2^(n-1))` (at most 1, 2, 4, 8 s: max 15 s in total) or, when the server sends `Retry-After`, `min(Retry-After, 60 s)`.
* Circuit pause: 30 s after 5 consecutive failed batches, 5 min after 401/403. Paused batches wait in the queue and get **new** keys when sent; the pause never extends the life of an existing key.
* **Maximum time from the first send to the last possible retry of the same key** = 5 attempts x 5 s timeout + 4 sleeps x 60 s (worst case, server answering Retry-After >= 60 s) = **265 s (about 4.4 min)**. Without Retry-After: 25 s + 15 s = 40 s.
* A duplicate can additionally be delayed by the network or by the server finishing a request whose response was lost (bounded by the same 5 s timeouts, i.e. already inside the figure).

### 2.2 Server clock window (`packages/shared/src/{clock,limits}.ts`)

`applyClockPolicy` runs **once** at acceptance and the normalized batch is stored in the inbox, so `occurred_at` is assigned once per request. Events older than 24 h (`CLOCK.maxAgeMs`) relative to the receipt are rejected per event (`timestamp_too_old`); events more than 5 min in the future are clamped to the receipt time (`clock_skew_clamped`).

### 2.3 Inbox retention and replay (ADR-004 3.3, 3.5)

`ingest_requests` is partitioned by UTC day of `received_at` and dropped when the partition day is older than today - 3 (`RETENTION_DAYS.ingest_requests = 3`): a row lives between 72 h and 96 h. A `reprocess` re-enqueues the **existing** inbox row by id/time range (only possible within that window). It never goes through acceptance, so it never touches `ingest_idempotency` and cannot create a second inbox row, whatever the retention. The requirement derived from replay is therefore not "the key must exist during replay" but its mirror: the key must **not disappear before the inbox row it points to**, otherwise a duplicate of a still-replayable request would be accepted and create a second inbox row. In the duplicate path `ingest.service.ts` joins `ingest_requests` for `event_count`; a key that outlives its inbox row would answer `accepted: 0`. Retention equal to the guaranteed minimum inbox lifetime (72 h) satisfies both: the key is never purged earlier than the minimum life of the inbox row (both are anchored on the receipt) and is purged no later than about 72 h + 15 min, while the inbox row lives 72 to 96 h.

### 2.4 Guarantees and which mechanism provides them

| Mechanism | Protects against | Bound |
|---|---|---|
| `ingest_idempotency` `ON CONFLICT DO NOTHING` on `(organization_id, project_id, key)` | **client retries** of an acknowledged (or in-flight) request: returns the original `request_id` with `duplicate: true`, no second inbox row, no second queue job | retention |
| `processed_at` check + `error_events_dedup (organization_id, project_id, event_id, occurred_at)` + `ON CONFLICT DO NOTHING` | **worker redeliveries** (pg-boss at-least-once, crash recovery, replay): no duplicate events, counters not double-counted | event partition retention (30 d), independent of this table |

### 2.5 Custom clients and OTLP

* Custom clients using their own keys may retry for any duration. The documented contract is 72 h; beyond that the key is gone and the request is accepted again (section 4). Events older than 24 h at retry time are rejected anyway (2.2), so the practical window for creating a duplicate by a very late retry is 24 h from the event's `occurred_at`, not 72 h.
* OTLP exporters (no header) get `body:<sha256(body)>` keys. Standard OTLP exporters retry for about 5 min (exponential backoff, default max elapsed time 5 min), well inside 72 h. A deliberately re-sent identical body inside 72 h is deduplicated; the same body re-sent later is a new request.

## 3. Derivation of the number

Minimum legitimate duplicate window of an acknowledged request:

1. SDK retries: 265 s.
2. Standard OTLP exporters: about 300 s.
3. Replay and inbox coupling: the key must live at least as long as the shortest-lived inbox row, 72 h (3 x 24 h partitions; a row received at 23:59:59 UTC survives until 00:00 four days later minus one second).
4. Custom clients: contract 72 h.

`floor = max(265 s, 300 s, 72 h, 72 h) = 72 h`. Default = floor, i.e. no extra margin on the constraint. The effective margin is the purge cadence and backlog time (rows live 72 h + up to 15 min + drain time) and, on the clock side, the fact that events older than 24 h cannot be re-accepted at all (so a 72 h key is already 48 h beyond the point where event-level safety takes over). Operators can raise the value (up to 720 h) at the cost of table size: about 150 bytes/row plus the primary key and the `created_at` index; at 1,000 requests/s that is roughly 26 GB over 72 h, so raising it is a capacity decision.

## 4. What happens after a key is purged

A retry that arrives after the purge is **processed as a new request** (new `request_id`, new inbox row, new job). Duplicate events are then stopped only at the event level:

* `error_events_dedup` is unique over `(org, project, event_id, occurred_at)` because the partition key must be part of any unique index (ADR-004 3.5 / A-3). It de-duplicates when `occurred_at` is identical.
* For SDK events with a client `occurred_at` inside the window, the retried body carries the same `event_id` and `occurred_at`, so the duplicate event is dropped by the dedup index (counted in `duplicates`), but a new inbox row is created and `ingest_requests` bytes are consumed.
* The residual risk is a duplicate **event** when `occurred_at` differs between the original and the late retry: only events that were clamped (`occurred_at` more than 5 min in the future, set to the receipt time, which differs on the second receipt) or custom clients that regenerate timestamps. With the 24 h clock window, a late retry of an old event is rejected, so the exposure is limited to retries within 24 h of the original `occurred_at` that arrive after 72 h, which is impossible for the SDK (265 s horizon) and is a custom-client contract violation. Expected rate for supported clients: zero; worst case for contract-violating clients: one extra occurrence count and one extra event row per late retried clamped event.

This is asserted by test (`an expired-and-purged key is processed as NEW`).

## 5. Purge design (no BYPASSRLS)

`ingest_idempotency` is `FORCE ROW LEVEL SECURITY` by `organization_id`. A tenant-by-tenant delete would need an organization list, which no runtime role may read without context (ADR-003). Instead of widening anything, migration 0004 adds:

* `purge_ingest_idempotency(p_cutoff timestamptz, p_batch int) RETURNS int`, `SECURITY DEFINER`, owned by the NOLOGIN, NOBYPASSRLS role `nexus_definer`, `SET search_path = pg_catalog, pg_temp`, `SET lock_timeout = '2s'`, `REVOKE ALL FROM PUBLIC`, `EXECUTE` only for `nexus_worker` (`nexus_app` and `nexus_maint` cannot run it).
* Hard floor in the function: `cutoff := least(p_cutoff, now() - 72 h)`; `p_batch` must be 1..50,000. It returns only a count; it can neither read nor delete anything else.
* `nexus_definer` grants: `SELECT (organization_id, project_id, idempotency_key, created_at)`, `UPDATE (created_at)` (only because `FOR UPDATE SKIP LOCKED` requires an UPDATE privilege on at least one column; the function never updates), `DELETE`. Three policies for that role only (`SELECT`, `UPDATE` with `WITH CHECK (false)`, `DELETE`), each restricted to `created_at < now() - 72 h`. The `tenant_isolation` policy and all other roles are untouched.
* `REVOKE DELETE ON ingest_idempotency FROM nexus_worker` (0002 had granted it for a per-tenant job that this design replaces): runtime roles cannot delete outside the function.
* `CREATE INDEX ingest_idempotency_created_at (created_at)`: oldest-first range scan. The statement is a plain (blocking) `CREATE INDEX` because migrations run in a transaction and the table is small at the time of the migration; on a large production table, create it with `CREATE INDEX CONCURRENTLY` manually before applying (the migration would then fail on the existing name, so use `IF NOT EXISTS` in that case).
* Batching: `DELETE ... USING (SELECT pk FROM t WHERE created_at < cutoff ORDER BY created_at LIMIT n FOR UPDATE SKIP LOCKED)`. Concurrent purgers take disjoint batches and never wait or deadlock; ingestion inserts only create new rows (never eligible) and the lookup of a live key is a primary-key read, so neither blocks the other. Each batch is its own short transaction.

The job runs in the worker process next to partition maintenance (same interval-loop pattern, in-process overlap guard, logs `deleted/batches/cutoff`, failures logged and retried next tick). Several workers can run it simultaneously.

## 6. Operations

* Metric to watch: rows older than retention + 1 h in `ingest_idempotency` (should be near 0); a persistent backlog means the cap (500k per 15 min = about 33k rows/min) is below the ingestion rate, raise the batch size/frequency.
* `capped` runs log `(capped, continues next run)`.
* To change retention: set `INGEST_IDEMPOTENCY_RETENTION_HOURS` on workers (>= 72). Lowering below 72 is rejected at startup and in the database.
