---
name: nexus-ingestion
description: Use when building or changing NEXUS telemetry intake and processing - the ingestion API (/api/v1/ingest/events), the OTLP/HTTP receiver, credential authentication, validation, quotas and backpressure, the durable inbox and queue, worker handlers, retries, dead-letter handling, idempotency, clock-skew policy, error grouping, and rule fast-path jobs. Trigger on "ingest", "OTLP", "queue", "worker", "pg-boss", "idempotency", "DLQ", "retry", "backpressure", "fingerprint", "inbox".
---

# NEXUS ingestion and processing

Authoritative sources: `docs/adr/ADR-004-event-ingestion-and-queue.md`, `docs/adr/ADR-005-telemetry-and-sdk.md`, `docs/SDK-SPEC.md` (wire contract), `docs/ARCHITECTURE.md` sections 5, 6, 8, `docs/DATABASE.md` section 6. Read the relevant section first; this is a working checklist.

## Validation status (as of 17 November 2026)

**Decided and validated (evidence in `docs/technical-validation/`):**

- **U-5: pg-boss is the primary queue** (S-1 passed on PostgreSQL 16.16 and 17.12, pg-boss 12.38.2). Transactional enqueue inside a Drizzle transaction works through a `send(..., { db })` adapter (**validated for `send` only**); the **custom inbox poller is the documented fallback** behind the `IngestQueue` port (it passed the same scenarios). Keep code behind the port.
- **S-2 passed for OTLP tier 1** (logs; gauge and delta-sum metrics; JSON and protobuf; gzip) using decoders generated from a pinned `opentelemetry-proto` (the vendored spike file is not the production approach). **S-5 passed** for the in-app partition job (provisioning and `DETACH ... CONCURRENTLY` retention). **S-7 passed at spike level.**
- Spike numbers (throughput, latency, recovery times) are a **baseline, not guaranteed production throughput**.

**Still pending (do not treat as proven):** PgBouncer, `pg_partman`, OTLP tier 2 (spans, exception mapping, histograms, cumulative sums), assembled-system load testing, retry jitter mapping (only a fixed delay was tested), pg-boss `heartbeatSeconds`, multi-instance behavior, adapter paths beyond `send`, S-4, U-2 (per-instance rate limits), the **Phase 3 real-error fingerprint corpus**, and the `nexus_maint`/`nexus_partitioner` ownership split. Numeric limits and targets are proposals (A-8, A-9) until measured.

## Phase 3 decisions that affect ingestion (18 November 2026)

- **Metrics scope (approved small workstream, migration 0014, `metrics` module; `docs/PHASE3-IMPLEMENTATION-PLAN.md` section 6):** tier-1 gauge and delta-sum only (OTLP `/v1/metrics` and SDK `metric` events), partitioned/retention-managed `metric_points` with FORCE RLS, bounded queries (range, step, series, points), aggregations avg/min/max/sum/rate over fixed steps, series cap 500 per project, `metric_threshold` rules only. **Non-goals:** PromQL, histograms/summaries/exponential histograms beyond the tier-1 rejection, arbitrary label cardinality, long-term rollups, dashboard builder, alert-on-derived-queries. Migration sequence: 0005 auth pending credential (Phase 2.1), 0006-0009 Part A, 0010-0013 Part B, 0014 metrics.
- **Per-IP gates (Phase 2.1, decided; status in `docs/PHASE2-SECURITY-REMEDIATION.md`):** before authentication, a per-IP token bucket and a failed-authentication budget (bounded memory, IPv6 aggregated to /64, `NEXUS_INGEST_IP_*`); `429` + `Retry-After` before any key lookup; successful authentication does not consume the IP budget. The address comes from `platform/client-ip.ts` (`req.clientIp`, never `req.ip`).
- **Logs/OTLP decoder rule:** request decoders are **generated at build time (`pbjs`) from a pinned `opentelemetry-proto`**; the vendored spike file is not production. `protobufjs` is approved only if genuinely required (owner decisions 7 and FD-10) and is **NOT installed yet**: it is added only when the OTLP logs decoder implementation task actually starts (plan task 3.3a), after alternatives were evaluated, pinned exactly at that time (registry latest seen 8.8.1, published 11 October 2026; re-check then; at least two weeks old), only in the package that needs it (generation tooling dev-only), reason documented; **no other new dependency**. One shared OTLP receiver shell serves logs and metrics.
- **Deployment recording is ingestion only (owner decision, 18 November 2026, plan FD-12):** deployments arrive through the credential-scoped `deployment` event type on `/ingest/events` (and the thin CI adapter that goes through the identical accept path with a project credential). There is no human-session manual deployment route and no `deployment.record` permission; only `deployment.read` exists for reading. Revisit only with an explicit PRD-grounded requirement.
- **Typed dispatch:** `telemetry` calls the owning modules' public write interfaces (`logs`, `metrics`, `deployments`); no module writes a table it does not own. Log storage, the ingestion write interface, retention and the read/search API stay in `logs`; `telemetry` only dispatches (plan FD-3). **No `rules -> deployments` import** (FD-2): a failed deployment reaches rules only through the `rule-fast-path` job (kind `deployment_failed`) and incidents through `link-deployment`; an import edge needs an explicit ADR-001 amendment.
- **Log search is a decision gate (plan FD-4):** ingestion, structured filters and bounded scans with a mandatory time range ship; text search and any `message` index are blocked until spike S-4 evidence is reviewed and the owner decides (task 3.4a). Do not write `pg_trgm`, GIN or `tsvector` as decided.
- **Error grouping changes are ordered (plan FD-5):** `error-grouping.service.ts` is edited twice in separate reviewed steps: Part A lifecycle (0006, status endpoint) first and verified (gate 3.7a: full suite, isolation, fingerprint corpus unchanged), then Part B release columns (0011). Never combine them.
- **Shared-IP trade-off preserved (plan FD-8):** an address over its failed-auth budget is rejected even with a valid key for up to 60 s; do not "fix" it by skipping the budget for valid keys. SDK troubleshooting and monitoring requirements: `docs/INGEST-ADMISSION.md`.

## pg-boss configuration (ADR-004 3.9)

- Schema installed and queues created by `nexus_owner` in the deploy step; runtime starts with **`migrate: false`, `createSchema: false`** under non-owner roles with no DDL privilege.
- **Set `maintenanceIntervalSeconds` explicitly** (default is hours: without it, jobs held by a killed worker are not recovered); supervision on; `expireInSeconds` per queue. Recovery time is about `expireInSeconds` + the maintenance interval.
- **`burstWhenBatchFull: true`** on the ingest queue (default polling capped the spike at about 79 jobs/s versus about 237-263 with burst).
- Retry options `retryLimit`, `retryDelay`, `retryBackoff`, `retryDelayMax`; poison messages use `perJobResults` `deadletter` (no retries); dead-letter queue per queue; concurrency via `localConcurrency`/`batchSize` within the pool budgets (`ARCHITECTURE` 9).
- Monitoring: queue depth and oldest ready age from a **bounded direct SQL query** (stats cache defaults to 60 s), DLQ depth, expired/failed counts, maintenance-liveness alert. Runbook in ADR-004 3.9.

## Non-negotiable invariants

1. **Acceptance is a database commit.** One transaction writes the validated, normalized batch to the durable inbox (`ingest_requests`) and enqueues the processing job. `202` is returned only after `COMMIT`. `synchronous_commit` stays on.
2. **Identity comes from the credential.** Key format `nxs_<env>_<prefix>_<secret>`, bound to (project, environment); only prefix and secret hash stored; constant-time compare. The payload cannot choose `organization_id`, `project_id` or `environment`: matching values are ignored, mismatches reject with `403 credential_scope_mismatch`. `service` is an untrusted label (cap 50 per project).
3. **At-least-once, idempotent consumers, no ordering assumptions.** Use `occurred_at` for time logic, never processing order.
4. **The queue unit is the request (batch), not the event.** Job payloads carry ids and `organization_id` only.
5. **Never ack-then-drop.** Overload is rejected before acknowledgement with `429` + jittered `Retry-After` (`503` if the database is unavailable). Acknowledged data is never discarded to relieve pressure.
6. No expensive or AI work in the ingestion request path.
7. Effective `occurred_at` and final `event_id` are assigned once at acceptance and stored in the inbox payload so redeliveries are deterministic.

## Workflow: ingestion endpoint

1. Authenticate (cached lookup, TTL 30 s, includes negative results; revocation lag is documented and tested).
2. Enforce limits: compressed body ≤ 1 MiB, decompressed ≤ 5 MiB (gzip inflated with a hard output cap), ≤ 100 events per request, ≤ 64 KiB per event, attribute/frame/message bounds from `SDK-SPEC` 2.4. **Validate `Content-Length` before reading the body** (`413` immediately), cap the streamed body, and send **`Connection: close` on early 4xx/413 responses** (S-2: a reused keep-alive connection after an early 413 failed with `ECONNRESET`). Unsupported content-type/encoding `415`; malformed or truncated payloads `400`, never `500`.
3. Validate with the Zod schemas in `packages/shared`; per-event failures go to the `rejected` list, whole-request failures use `400/413/415/422`.
4. Apply per-project token bucket (50 events/s, burst 200), per-org monthly quota (5M events), cached overload flag (oldest ready job > 120 s or unprocessed inbox bytes > 512 MiB; clear below 60 s / 256 MiB).
5. Apply the clock-skew policy (`ADR-004` 3.7): accept within [-24 h, +5 min], clamp future with `clock_skew_clamped`, reject older than 24 h per event, flag `late` beyond 120 s.
6. Idempotency: `Idempotency-Key` recorded in `ingest_idempotency` with `ON CONFLICT DO NOTHING`; repeat returns the original `request_id`. If absent (OTLP), derive `sha256(body)`.
7. In one tenant transaction: insert inbox row, enqueue job. Return `202 {request_id, accepted, rejected[]}` with `X-Request-Id` and `X-Nexus-Server-Time`.

## Workflow: `process-ingest-request` handler

1. `withTenant(job.organization_id)`; load the inbox row; **return immediately if `processed_at` is set**.
2. Insert typed rows (`error_events`, `log_records`, `metric_points`, `deployments`) with `ON CONFLICT DO NOTHING`.
3. **From Phase 1:** fingerprint (v1, `ARCHITECTURE` section 8) and upsert `error_groups` using **only rows actually inserted** (`RETURNING`), one aggregated delta per group per batch, groups locked in sorted id order; set `group_id` on the event in the same transaction.
4. Enqueue downstream jobs (rule fast path for `new_error_group` / `regression`) in the same transaction.
5. Set `processed_at`; commit.

Retry policy: ≤ 8 attempts, backoff 5 s ×2 capped at 10 min (jitter: the pg-boss backoff formula versus "full jitter" is **unverified**; assert the real delay distribution in a test before calling it jitter); deterministic failures (schema, tenant mismatch, invariant breach) go to the DLQ on first failure; DLQ retained 30 days with alert on depth > 0; `reprocess` re-enqueues inbox rows within the 72-hour retention. Graceful shutdown: stop fetching, drain within a timeout.

## Event types, acceptance and dispatch (task 3.2)

- `normalizeEvent` (`packages/shared/src/events.ts`) validates by `event_type` (`exception`, `log`, `metric`, `deployment`); missing type is `schema_invalid`, unknown type (for example `span`) is `unsupported_event_type`.
- **Acceptance rule:** a recognized type is accepted only while an `EventWriter` is registered for it (`telemetry/event-writer-registry.ts`); otherwise that event alone is rejected `unsupported_event_type` ("recognized but not enabled on this server yet"). Never accept an event no writer can store. Today only `exception` has a writer; log, metric and deployment follow in tasks 3.14, 3.15, 3.12.
- **Scrub at acceptance:** `scrubEvent` runs on every type before the inbox insert (best effort; JWTs detected structurally, not by `eyJ` prefix; `redacted` flag; emails and IPs are not redacted in storage). Never persist an unscrubbed event.
- **Stored-event compatibility:** a stored event without `eventType` (persisted before 3.2) is an exception (`storedEventType`); an unknown `eventType` is corrupt.
- **Typed dispatch:** `TelemetryService.dispatch` writes inside the tenant transaction in fixed order: exception, log, metric, deployment. No registered writer for a stored type, or a corrupt stored event, throws `PoisonError` (deterministic: DLQ on first failure, no retry).

## Scope guards

- Phase 1 ingested **exceptions only** (and, until the later writers are registered, only exceptions are accepted; see above) and **groups them (fingerprint v1, `error_groups`)**; the walking skeleton ends at the dev-only Errors dashboard (no AI, no autonomous actions, no unnecessary integrations). Logs, metrics (`gauge`, `sum_delta`; small workstream, migration 0014), deployments and OTLP tier 1 arrive in Phase 3; spans and OTLP tier 2 in Phase 6. OTLP: HTTP only (no gRPC); cumulative sums and histograms are rejected in tier 1 via `partial_success`; decoders are generated from a pinned `opentelemetry-proto`.
- Error grouping is Node.js (V8) only, no source maps. Algorithm changes bump `fp_version`. Documented limitations L1-L4/J1 (`ARCHITECTURE` 8.2a). The **real-error corpus from the demo services is a Phase 3 gate**; the spike corpus is not evidence of production accuracy.
- **Partitions:** provision at least today+2 with explicit `+00` bounds, no DEFAULT partition, attachment verified via `pg_inherits`, advisory lock, alert when partitions-ahead < 2. **Retention uses `DETACH PARTITION ... CONCURRENTLY` (autocommit) with `lock_timeout`, bounded retries and `FINALIZE` recovery, then `DROP` of the detached table; a blocking `DROP` of an attached partition is not the normal strategy** (ADR-002).
- Metric series cap 500 per project; service cap 50 per project.

## Validation checklist

- [ ] `202` is never returned before commit; test kills the API after commit and before response, then retries with the same key.
- [ ] Worker `kill -9` mid-batch loses nothing and creates no duplicate (event appears once).
- [ ] Redelivery after commit is a no-op (`processed_at` check).
- [ ] Poison batch reaches the DLQ without blocking others.
- [ ] Revoked key is rejected within the cache TTL; scope mismatch rejected.
- [ ] Overload and quota return `429` + `Retry-After` without losing already acknowledged data.
- [ ] Clock-skew cases (future, too old, late) behave per policy.
- [ ] Handlers do not depend on event order.
- [ ] Tenancy invariants from `nexus-tenancy` hold in the handler.
- [ ] pg-boss crash recovery test passes with an explicit `maintenanceIntervalSeconds` (`kill -9` before and after the business commit).
- [ ] OTLP/ingest receiver tests: malformed, truncated protobuf, invalid gzip, decompression bomb, oversized `Content-Length`, unsupported content-type/encoding, unknown fields, partial success, and keep-alive reuse after an early `413`.
- [ ] Partition retention test under lock contention (`DETACH ... CONCURRENTLY`, cancelled detach, `FINALIZE`) and a missing-partition failure test.
- [ ] Metrics ingestion: the 501st series per project is rejected, cumulative sums and histograms get an actionable `partial_success`, every metric query is bounded, non-owner cross-tenant tests pass.
- [ ] Per-IP gates: random-prefix flood from one IP gets `429` before any DB lookup, another IP and valid keys unaffected, spoofed forwarding headers ignored without proxy trust, memory bounded.
- [ ] Anything still pending (PgBouncer, `pg_partman`, OTLP tier 2, retry jitter mapping, heartbeat, assembled load, S-4) is labelled "pending verification" in code and docs.

## Forbidden

Reading tenant ids from payloads; running AI or heavy workflows synchronously; per-event jobs; global unique indexes on partitioned tables (use the documented idempotency design); introducing Redis/BullMQ or a new queue technology without a new ADR; adding any dependency other than `protobufjs` for OTLP decoding, and adding even that before the decoder task starts, unpinned, or without the alternatives record (plan FD-10); decoding OTLP with a vendored or unpinned generated file; reading `req.ip` instead of `req.clientIp`; claiming exactly-once delivery; a blocking `DROP` of an attached partition as routine retention; relying on pg-boss's default maintenance interval; reading the body before checking `Content-Length`.
