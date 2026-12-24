# Phase 3 failure matrix (ADR-004 section 4, extended)

Date: 19 November 2026. Task 3.18 (QA, part 2). Referenced from ADR-004 (dated addendum at the end of that file); ADR-004 section 4 itself is unchanged and stays the normative table for the ingest rows, which are repeated in section 1 with their test references.

Every row names the failure, the behavior the code guarantees, and the test that proves it (file, then test title or a stable fragment of it). All files are under `apps/api/test` unless a path is given. Tests run on real PostgreSQL 17 and real pg-boss 12; none uses a database mock. Counts of the last run are in `docs/phase3-evidence/3.18-gates.md`.

## 0. Rows that apply to EVERY queue

pg-boss options come from `JOB_QUEUES` (`apps/api/src/modules/platform/job-queues.ts`): retry limit, exponential backoff, `expireInSeconds`, a `<queue>-dlq` dead-letter queue. These rows are proved once per family by `queue-recovery-dlq.test.ts` (13 families: every queue with a registered handler, with the family's real options on a throwaway queue pair; the real `WorkerService.runHandler`).

| Failure | Expected behavior | Test |
|---|---|---|
| Transient failure (database or dependency unavailable inside the handler) | Handler invoked exactly `retryLimit + 1` times (deliver-notification: once), original job `failed` with `retry_count = retryLimit`, exactly one DLQ copy with identical payload, no further invocations afterwards (no retry storm) | `queue-recovery-dlq.test.ts` "all families (concurrently): attempts == retryLimit + 1 ..." |
| Poison payload (malformed, missing ids) through the REAL handler | One invocation, `retry_count 0`, DLQ copy with payload intact; a healthy job queued behind it is not blocked | same file: "a malformed payload ... never retried, and dead-lettered", "a poison job does not block a healthy job" |
| Well-formed payload of an unknown tenant | One invocation, never retried; completed no-op or dead-lettered with payload (deterministic) | same file: "a well-formed payload for an unknown tenant ..." |
| Worker crash (`kill -9` equivalent: job stays `active` past expiry) | `supervise` expires it, it is retried and handled exactly once by a live worker, never duplicated; deliver-notification (retryLimit 0 by design) dead-letters the expired job with its payload and zero handler runs | same file: "all families: an expired active job (killed worker) is retried and handled exactly once ..." |
| Installed queue differs from the code | Installed options and DLQ equal `JOB_QUEUES` | same file: "every family named by the plan has a registered handler and an installed queue + DLQ matching JOB_QUEUES" |
| Queue policy drift | deliver-notification never retries at queue level; every other family retries at least twice | same file: "the real per-queue policy table ..." |
| Job of an organization that is soft-deleted and awaiting purge | Runner drains it (handler not run, job completed); live tenants and the purge job itself still run | `org-purge.test.ts` "worker runner: a soft-deleted organization awaiting purge has its jobs DRAINED ..." |
| After purge, every real handler for the purged tenant | No-op or PoisonError: nothing resurrected, nothing sent | `org-purge.test.ts` "after the purge every real handler is a no-op or PoisonError ..." |
| Redelivery after commit (all families) | No second effect | per queue below |
| Stale or unbounded periodic tick backlog | Ticks carry per-job `retentionSeconds` (300 to 3600) and `deleteAfterSeconds` 3600: unprocessed ticks are deleted by maintenance, finished ticks removed after an hour | `gate-tick-retention.test.ts` (4 tests) |

## 1. Ingest (`process-ingest-request`, ADR-004 section 4, Phase 1 to 2)

| Failure | Expected behavior | Test |
|---|---|---|
| API crashes before commit | No 202; client retries with the same key; no duplicate | `ingest.test.ts` "queue outage (infrastructure error) -> 503 + Retry-After, and neither the inbox row nor the idempotency key survive"; "a non-infrastructure failure after the inbox insert is a 500 ..., still fully rolled back" |
| API crashes after commit, before response | Retry with the same key returns the original request, no duplicate | `ingest.test.ts` "request-level idempotency: the same Idempotency-Key returns the original request id; one inbox row and one job"; `gate-scenario-02-duplicates.test.ts` (same key) |
| Worker killed mid-batch | Transaction rolls back; job expires and is retried; event appears exactly once | `worker.test.ts` "crash before commit leaves nothing; a later delivery processes it exactly once", "a job stuck active after a worker crash is recovered and processed exactly once (expiry + maintenance)" |
| Worker commits, dies before queue ack | Redelivery sees `processed_at`; no-op | `worker.test.ts` "redelivery is a no-op: second run changes nothing" |
| PostgreSQL unavailable | 503 + Retry-After (not 202); process keeps serving | `ingest.test.ts` "database unavailable -> 503 problem+json with Retry-After and the process keeps serving" |
| Poison batch | DLQ on first failure, others unaffected | `worker.test.ts` "poison job goes to the DLQ on its first failure (no retries) and does not block other jobs" |
| Backlog or overload | 429 `queue_overloaded` + Retry-After, resumes below the low-water mark, accepted data intact; in-flight cap and pool pressure 503 | `ingest-safety.test.ts` "queue high-water -> 429 queue_overloaded ...", "in-flight cap -> 503 overloaded ...", "DB pool pressure -> 503 ..." |
| Duplicate submission | Request-level dedup; event-level dedup as backup (all four event types) | `ingest.test.ts` idempotency tests; `worker.test.ts` "event-level dedup: the same event_id arriving in a different request is stored once"; `gate-scenario-02-duplicates.test.ts` |
| Revoked key | Rejected within the cache TTL (30 s) | `ingest.test.ts` "revoked and expired keys are rejected; revocation takes effect within the cache TTL (30 s), proven with an injected clock" |
| Clock skew | Clamped or rejected per ADR-004 3.7 | `ingest.test.ts` "rejects individual events ... clamps future timestamps and flags late ones"; `packages/shared/test/envelope-clock.test.ts`; `gate-scenario-11-clock.test.ts` (persisted by every real writer) |
| Typed writer missing or throwing | No writer for a present kind is poison and writes nothing; a throwing writer after another succeeded rolls everything back, redelivery exactly once | `event-dispatch.test.ts` "no writer for a present kind is poison and writes NOTHING", "a throwing writer after the exception writer succeeded rolls back everything (retryable) ..." |

## 2. New Phase 3 queues

Each queue row set also inherits section 0.

### rule-fast-path (task 3.7)

| Failure | Expected behavior | Test |
|---|---|---|
| Redelivery or duplicate job | One firing (FD-1 dedup key), one `process-rule-firing` job | `rules-fast-path.test.ts` "dedup: the same job twice gives one firing and one process-rule-firing job" |
| Malformed payload, group of another tenant, non-UUID organization | PoisonError, nothing written, dead-letter on first failure | same file: "poison cases" (3 tests), "registers itself ... dead-letters its PoisonError on the first failure" |
| Failure after the ingest write | The flip and the fast-path job commit or roll back together (transactional enqueue) | `errors-status-regression.test.ts` "transactional enqueue: a failing sender aborts the whole request ...", "crash after the writers (before commit) rolls back the flip AND the job ..." |
| Regression cycle replayed | One firing per cycle (`regressed_at` in the key) | `rules-fast-path.test.ts` "error_regression: one firing per regression cycle ..." |

### evaluate-rules (task 3.16)

| Failure | Expected behavior | Test |
|---|---|---|
| Same tick delivered twice | One firing, one job, identical state | `rules-scheduler-handler.test.ts` "the same tick delivered twice (redelivery) changes nothing" |
| 10 concurrent handlers, same or different ticks in one cooldown bucket | One firing and one job | same file: "10 concurrent handlers ..." (2 tests) |
| Sender fails while writing | Whole job rolls back (firing, state, jobs); a later delivery succeeds once | same file: "an unexpected error while writing (the job sender fails) aborts the job and rolls EVERYTHING back ..." |
| One rule throws (bad SQL, bad aggregation) | Isolated: logged by id only, others still evaluated, retried next tick | same file: "one rule failing in SQL ... does not abort the others", "an evaluator exception ... is isolated too" |
| Late tick (over 120 s) | Evaluated with the current window, never replayed | same file: "a tick later than RULE_LATENESS_S is evaluated with the CURRENT window ..." |
| Deleted organization, malformed payload | Quiet no-op; PoisonError for malformed | same file: "a deleted organization ...", "malformed payloads ..." |
| Work bound | `maxPairs` / `maxMs` bound one job; remainder is taken by the next | same file: "maxPairs bounds one job ...", "maxMs bounds the evaluation loop ..." |
| Sweeper overlap or cap | Singleton per organization per 30 s slot; capped and paged | `rules-scheduler-sweep.test.ts` "singleton ...", "pages through every tenant with a cursor ..." |
| Stale tick backlog (no consumer) | Bounded by per-job retention (see section 0) | `gate-tick-retention.test.ts` |

### process-rule-firing (task 3.9)

| Failure | Expected behavior | Test |
|---|---|---|
| Same firing delivered 10 times concurrently, or in shuffled random order | One incident, one timeline event, one domain-event job, one rule-notify job | `incidents-engine.test.ts` "the same firing delivered 10 times concurrently ...", "property: random firings ..." |
| Concurrent distinct firings, same correlation key | 1 incident, the rest attach (advisory lock) | same file: "advisory lock: 20 concurrent distinct firings ..." |
| Failure after the incident was written | Everything rolls back (incident, events, links, audit, counter, jobs); retry succeeds once | same file: "a failure after the incident was written rolls EVERYTHING back ..." |
| Missing firing, firing of another tenant, environment of another project | PoisonError, nothing created | same file: three poison tests |
| Duplicate submission end to end | One firing, one incident | `gate-scenario-02-duplicates.test.ts` |
| Regression of a resolved incident | Reopen only when eligible; otherwise a new incident | `gate-scenario-07-reopen.test.ts` |

### correlate-error-group and correlation-sweep (task 3.11)

| Failure | Expected behavior | Test |
|---|---|---|
| 10 concurrent jobs for one group, redelivery | One link; redelivery no-op (`already_linked`) | `correlation-db.test.ts` "10 concurrent jobs for the same group produce exactly one link; redelivery is a no-op" |
| Two groups of one trace in different workers | Same incident (project advisory lock), no split | same file: "two groups of one trace processed concurrently ... no split incidents" |
| Malformed payload, extra fields, group of another tenant | PoisonError, nothing written | same file: "poison cases ..." |
| Failure after the link was written | Rolls back (no link, no event) | same file: "rollback: a failure after the link was written leaves no link, no event" |
| Sweep overload | Bounded (200 groups per run); one job per organization per 60 s slot; no-op without open incidents | same file: "is bounded: 230 ungrouped recent groups are considered 200 per run", "the tick enqueues one job per organization ... the real queue keeps ONE job per key", "is a no-op ..." |
| Removed link | Never re-added | same file: "a removed link is never re-added ..." |
| Stale tick backlog | Bounded by per-job retention | `gate-tick-retention.test.ts` |

### infer-service-dependencies and prune-service-dependencies (task 3.10)

| Failure | Expected behavior | Test |
|---|---|---|
| Replay of the same window | No row changes (100 replays); overlapping later window counts only what is new | `dependencies-inference.test.ts` "replaying the same window 100 times changes no row ...", "a later, overlapping window counts only what is new ..." |
| Parallel jobs for one project, or API inserting the same declared edge concurrently | One row per edge, counters equal a single run, no lost write | same file: "parallel jobs for one project ...", "concurrent runs where the API inserts the same declared edge ..." |
| Invalid payload, unknown or foreign organization, foreign project | PoisonError (dead-letter, no retry); no foreign events visible | same file: "handler: invalid payloads and unknown/foreign organizations are PoisonError ...", "a job whose payload names another project of the SAME organization cannot see foreign project events" |
| Event flood or huge data | Bounded (10,000 events in one minute = one observation; 20,000 events within bounded time; window clamped to 24 h) | same file: "a flood of 10,000 events ...", "large synthetic data ...", "the window is clamped ..." |
| Prune | Deletes only undeclared rows older than 30 days | same file: "prune deletes undeclared rows older than 30 days and keeps declared, recent and dismissed-recent rows"; DB policy `worker_delete_undeclared` (RESTRICTIVE) in `packages/database/test/service-dependencies-schema.test.ts` |
| Sweeps | One job per eligible organization (singleton key) | same file: "sweeps enqueue one job per eligible organization ..." |

### incident-domain-event and rule-notify (tasks 3.9, 3.13)

| Failure | Expected behavior | Test |
|---|---|---|
| Redelivery of an incident event or rule-notify job | One delivery per attached channel; three redeliveries change nothing | `notifications-pipeline.test.ts` "creates ONE delivery per attached channel ... three redeliveries change nothing" |
| Rollback | Neither delivery rows nor jobs (job enqueued in the same transaction) | same file: "a rollback leaves neither delivery rows nor jobs" |
| Malformed payload, cross-tenant firing, rule mismatch, missing incident | PoisonError, dead-letter on first failure | same file: "poison: malformed payload, a firing that is not visible in the payload organization ..." |
| Suppressed incident, disabled or deleted channel | Recorded as suppressed or `channel_disabled`; no job; deleted channel ignored | same file: "suppressed: rows are recorded as suppressed and NO job exists ..."; `notifications-routing.test.ts` "suppressed incidents record suppressed rows ..." |
| Tenant A event reaching tenant B channel | Never | `notifications-routing.test.ts` "isolation: tenant A incident events never create a delivery on tenant B channels ..." |
| Poison does not block | Healthy job behind it settles | `queue-recovery-dlq.test.ts` "a poison job does not block a healthy job ..." (incident-domain-event) |

### deliver-notification (task 3.13; PRD scenario 9)

| Failure | Expected behavior | Test |
|---|---|---|
| Receiver down or 5xx | Retried with the documented schedule (30 s, 1, 2, 4, 8, 16 min, cap 1 h, jittered), each attempt recorded; delivered on recovery | `notifications-deliver.test.ts` "503, 503, 200: three attempts ...", "receiver down (connection refused) twice, then up ...", "the backoff schedule follows the plan ..." |
| Always failing | Failed after exactly 7 attempts; failure recorded as code and status only; channel failure counter moves once | same file: "always 500: failed after exactly 7 attempts ..." |
| Permanent responses | 400, 410, 302 permanent after one attempt; 408 and 429 retried, `Retry-After` honored | same file: "400 is permanent after ONE attempt ...", "408 and 429 are retried ..." |
| Two handlers race on one delivery | Sent exactly once | same file: "two handlers racing on one delivery send exactly once" |
| Worker died between claim and send (`sending`) | Found by the stale listing, re-enqueued, delivered; a fresh `sending` row is left alone | same file: "a delivery stuck in sending ... is found by the stale listing ..." |
| SSRF at send time, key or AAD mismatch | Permanent failure with a generic code, nothing sent | same file: "SSRF and crypto at send time" (2 tests) |
| Channel unhealthy | 10 consecutive failures auto-disable the channel (audit entry); later events record `skipped: channel_disabled`; a success resets the counter | same file: "channel health and routing after failures" |
| Per-channel rate limit | Jobs rescheduled without consuming an attempt | same file: "per-channel rate limit ..." |
| Poison (malformed, unknown id, another tenant) | Dead-letter on the first failure, nothing sent | same file: "poison: malformed payload, an unknown delivery id and a delivery of ANOTHER tenant ..." |
| Error body leaks internals | Only code and status are stored | same file: "a 5xx with a body that names internals records only the code and the status" |
| Email: no recipients, dev mailer in production | Permanent `no_recipients` / `email_provider_not_configured` | same file: "email channel through the DevMailer" |

### rotate-channel-keys (task 3.13)

| Failure | Expected behavior | Test |
|---|---|---|
| Rerun, mixed key ids, rows that cannot be opened | Re-encrypts only rows whose key id differs; idempotent; reports rows it cannot open | `notifications-crypto.test.ts` "rotate-channel-keys re-encrypts rows whose key id differs, is idempotent, and reports rows it cannot open" |
| Wrong key, unknown key id, tampered blob, wrong AAD | Authentication fails, no key material or plaintext in errors | same file: crypto tests (4) |
| Production without a valid keyring | The application refuses to start | same file: "the keyring provider (loaded by both the API and the worker composition) makes a production application REFUSE TO START ..." |
| Retry limit | `retryLimit 1`, `expireInSeconds 300`; transient and poison paths | `queue-recovery-dlq.test.ts` (section 0) |

### link-deployment (task 3.12)

| Failure | Expected behavior | Test |
|---|---|---|
| Duplicate, forced replay, same event id in a new request | Exactly one job per new finished deployment, nothing more | `deployments-link-producer.test.ts` "a duplicate redelivery, a forced replay and the same event id in a new request enqueue nothing more" |
| Deployment row rollback | Row and job roll back together; retry produces one of each | same file: "is atomic with the deployment row ..." |
| Re-run of the consumer | Idempotent; tombstoned links stay removed; wrong environment or outside window not linked | same file: "the handler is registered on the link-deployment queue; ... idempotent on re-run", "respects a tombstone ..."; `correlation-db.test.ts` "links the deployment to open incidents opened in [occurredAt, occurredAt + 60 min] ... idempotently", "poison: malformed payloads, an environment that is not of the project ..." |

### purge-organization (task 3.17)

| Failure | Expected behavior | Test |
|---|---|---|
| Rerun | A second and third run purge nothing | `org-purge.test.ts` "is idempotent: a second and third run purge nothing and change nothing" |
| Crash between batches, failing step, time budget | Resumable; organization never stamped early; partial outcome continues next run | same file: "is resumable ...", "a failing step retries ... never stamps the organization early ...", "a time budget stops the job early ..." |
| Live organization, retention not elapsed, unknown organization, malformed payload | PoisonError, data intact; the database also refuses the DELETEs for the worker | same file: "live organization: PoisonError, data intact, and the DATABASE refuses the DELETEs for the worker anyway", "retention not elapsed, unknown organization, malformed payloads ..." |
| Other tenants and audit rows | Untouched; audit rows and a tombstone kept | same file: "runs as nexus_worker, empties every tenant table of org A, leaves org B byte-for-byte untouched, keeps audit rows and a tombstone"; `org-purge-coverage.test.ts` (every tenant table covered) |

## 3. Limits of this matrix

- Worker crash is simulated through job expiry plus `boss.supervise` (the maintenance step a live worker runs), and through transaction rollback tests. No test sends SIGKILL to a separate worker process mid-batch. Recovery after a real `kill -9` is therefore proved as far as pg-boss semantics go, not by killing a process; see the load-smoke notes in `docs/phase3-evidence/3.18-gates.md`.
- Retry jitter: the pg-boss backoff is not claimed to be full jitter (ADR-004 3.3 still open); tests assert attempt counts and bounds, not a distribution (deliver-notification applies its own explicit jitter and tests its bounds).
- PgBouncer, multi-instance workers and long-running load stay Phase 7 items.
