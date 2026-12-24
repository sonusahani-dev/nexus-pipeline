# Ingest admission control (Phase 2, workstream C)

Implements ADR-004 section 3.6 for `POST /api/v1/ingest/events`. Code: `apps/api/src/modules/ingest/` (`admission.service.ts`, `token-buckets.ts`, `quota-limits.ts`, `usage-meter.ts`, `admission.config.ts`, `ingest-health.controller.ts`). Principle (ADR-004): **admission is rejected before acknowledgement; acknowledged data is never dropped to relieve pressure.** A 202 is still returned only after the inbox + idempotency + queue transaction commits.

## Pipeline (order matters: cheapest and most privileged first)

| # | Step | Rejection |
|---|---|---|
| 0 | Per-client-IP gates, before authentication (failed-auth budget, request bucket; see Per-IP protection) | 429 `ip_rate_limited` |
| 1 | Authenticate the project key (unchanged, `ApiKeyService`) | 401 `unauthorized` (counted; counts against the IP failed-auth budget) |
| 2 | In-flight cap per instance (default 64) | 503 `overloaded` |
| 3 | DB pool pressure (waiting clients > 10) | 503 `overloaded` |
| 4 | Cheap checks: content-type, Idempotency-Key format | 415 / 400 |
| 5 | Queue high-water mark (hysteresis, cached depth) | 429 `queue_overloaded` |
| 6 | Per-credential request gate (token bucket, 20 req/s, burst 100) | 429 `rate_limited` |
| 7 | Read body (declared size checked first), gunzip, parse, validate shape, scope check | 4xx as before |
| 8 | Event buckets, atomic: project (50 ev/s, burst 200) AND organization (200 ev/s, burst 800); cost = declared event count | 429 `rate_limited` |
| 9 | Monthly quota check-and-reserve (default 5,000,000 events per organization) | 429 `quota_exceeded` |
| 10 | Durable accept (transaction) | 503 `service_unavailable` + `Retry-After: 5` (unchanged) |

After step 10 the reservation is settled to the number of events actually stored (duplicates and per-event validation rejections store fewer); if the request fails after step 9 the reservation is released, so a 503 never consumes quota. Rate-limit tokens are not refunded.

The monthly quota is checked after the body is parsed (not before) so `events_rejected` is exact; the request gate (6) is what protects the body-reading path from floods. A declared-but-unsent oversized body is answered 429 without being read (tested).

## Defaults and configuration

All values are read from `process.env` by `admission.config.ts` (invalid or non-positive values fall back to the default; a typo never disables a protection). Tests override the whole object through the `ADMISSION_CONFIG` provider.

| Env var | Default | Meaning |
|---|---|---|
| `NEXUS_INGEST_PROJECT_EPS` / `_PROJECT_BURST` | 50 / 200 | per-project bucket, events/s and capacity |
| `NEXUS_INGEST_ORG_EPS` / `_ORG_BURST` | 200 / 800 | per-organization bucket |
| `NEXUS_INGEST_REQUESTS_PER_SECOND` / `_REQUEST_BURST` | 20 / 100 | per-credential request gate |
| `NEXUS_INGEST_IP_REQUESTS_PER_SECOND` / `_IP_BURST` | 200 / 400 | pre-authentication per-client-IP request bucket |
| `NEXUS_INGEST_IP_AUTH_FAILURES` / `_IP_AUTH_WINDOW_MS` | 30 / 60000 | failed authentications per IP per window |
| `NEXUS_INGEST_IP_MAX_ENTRIES` | 50000 | tracked-IP registry cap (sweep, then LRU) |
| `NEXUS_INGEST_MAX_BUCKETS` | 10000 | bucket registry cap (idle refilled buckets are swept losslessly every 30 s, then LRU eviction) |
| `NEXUS_INGEST_LIMITS_CACHE_MS` | 45000 | `quotas` table cache (5 s retry after a failed read, fail-open to defaults) |
| `NEXUS_INGEST_DEFAULT_MONTHLY_EVENTS` | 5000000 | monthly cap per organization without a quotas row |
| `NEXUS_INGEST_USAGE_FLUSH_MS` / `_USAGE_REFRESH_MS` | 2000 / 5000 | usage counter flush interval; month-total cache refresh |
| `NEXUS_INGEST_MAX_IN_FLIGHT` | 64 | concurrent ingest requests per instance |
| `NEXUS_INGEST_POOL_WAITING_THRESHOLD` | 10 | waiting pg clients (DB pool max is 20) above which new requests get 503 |
| `NEXUS_INGEST_QUEUE_HIGH_WATER` / `_LOW_WATER` | 5000 / 2500 | shed at depth >= high, resume at depth <= low |
| `NEXUS_INGEST_QUEUE_DEPTH_CACHE_MS` | 1500 | queue depth cache |
| `NEXUS_INGEST_METRICS_TOKEN` | unset | bearer token for `/health/ingest` (see Monitoring) |

Per-tenant overrides: the `quotas` table (read as the tenant, cached). The **project row** (`project_id` set) sets that project's bucket (`events_per_second`, `burst`) and an optional project monthly cap; the **organization row** (`project_id` NULL) sets the organization bucket and the organization monthly cap. Missing columns fall back to the defaults above; if only `events_per_second` is given, burst defaults to 4x it (50 -> 200 as in ADR-004). Rows are written by the operator (nexus_owner); `nexus_app` has SELECT only.

## Per-IP protection (before authentication)

The credential route has two cheap, in-memory per-client-IP gates that run BEFORE `authenticate()` (a rejection never touches the key cache or the database, and closes the connection like every early rejection). The address is `req.clientIp` (platform/client-ip.ts): with `NEXUS_TRUST_PROXY=0` it is the socket address and a spoofed `X-Forwarded-For` is ignored; with N trusted hops Express honors N entries. SDK callers carry no proxy secret, so the dashboard proxy header is not part of this path. When `req.clientIpSource` is `unattributed` (or the address is not a valid IP) NO IP gate applies and nothing is recorded: an address that cannot be attributed must not be throttled (it would be shared by everyone).

1. **Failed-authentication budget**: at most `NEXUS_INGEST_IP_AUTH_FAILURES` (30) failed authentications (`authenticate()` answering 401) per address per fixed window of `NEXUS_INGEST_IP_AUTH_WINDOW_MS` (60 s). Beyond that the address gets `429 ip_rate_limited` with `Retry-After` = seconds until the window that holds its first failure ends (jittered upward by the usual 0..50%). Blocked attempts do not extend the window, so the penalty is at most 60 s. Successful authentications never consume it.
2. **Request bucket**: a token bucket per address for ALL requests: `NEXUS_INGEST_IP_REQUESTS_PER_SECOND` (200) sustained, `NEXUS_INGEST_IP_BURST` (400). Over it: `429 ip_rate_limited`, `Retry-After` = real refill time (jittered upward, integer seconds >= 1).

Tradeoff (decided): while an address is over its failed-auth budget it is rejected EVEN WITH A VALID KEY. That keeps the rejection O(1) and stops key guessing from a single address, but an SDK fleet behind one NAT shares the budget: one misconfigured client with a revoked key can lock out its neighbours for up to 60 s. The budget is therefore generous (30/min) and short; the bucket defaults (200/s, burst 400 per address) are far above a normal NAT-shared fleet (the per-credential gate is 20 req/s). Both are overridable per environment.

Keying: IPv4 exact; IPv4-mapped IPv6 collapses to IPv4; other IPv6 aggregates to the /64 (a host owning a /64 cannot dodge the limit by rotating addresses). Memory: each registry holds at most `NEXUS_INGEST_IP_MAX_ENTRIES` (50000) addresses; expired/refilled entries are swept every 30 s, then least-recently-used entries are evicted (so under an address-rotation flood the oldest tracking is forgotten, not memory). The clock is the injectable `CLOCK` token. Like the other buckets these are per process (see the single-instance note).

Observability: `rejected.requests.ip_rate_limited` and `ipGate.{authFailures,trackedAddresses}` in `/health/ingest` (counts only, never an address).

Tests: `apps/api/test/ingest-ip.test.ts`.

### SDK-facing troubleshooting (owner decision FD-8, 18 November 2026)

The shared-IP lockout trade-off above is **preserved**: an address over its failed-authentication budget is rejected with `429 ip_rate_limited` even with a valid key, for up to 60 s (blocked attempts do not extend the window, so it clears within one window after the failures stop; with the upward jitter on `Retry-After` clients may wait somewhat longer). This section tells a customer how to recognize each rejection. **Always read the `code` of the `application/problem+json` body, not the status alone** (429 carries four different codes). Documentation only; nothing here changes behavior.

| Code (status) | `Retry-After` | What the SDK does (`packages/sdk-node/src/transport.ts`) | What the customer should do |
|---|---|---|---|
| `unauthorized` (401; 403 for scope mismatch) | none | drops the batch, **pauses delivery for 5 minutes**, warns once | the credential is wrong, revoked, rotated, or for another project or environment: check the key prefix and status in the dashboard; do not loop on it; each 401 also consumes the IP failed-auth budget |
| `ip_rate_limited` (429) | seconds until the IP bucket refills or the failed-auth window ends (at most about 60 s, plus 0..50% jitter) | retries with full-jitter backoff honoring `Retry-After` (capped at 60 s) with the same Idempotency-Key | wait; a valid key is rejected too while the address is over budget. Find the cause: another client behind the same egress address with a revoked or wrong key (look for 401s in the fleet), or a flood of requests from one address. Fix or stop that client; the block clears on its own within one window. Behind a load balancer with `NEXUS_TRUST_PROXY` unset every caller shares the balancer address and looks like one NAT: the operator must set the hop count. For a known shared egress the operator may raise `NEXUS_INGEST_IP_AUTH_FAILURES`, `NEXUS_INGEST_IP_REQUESTS_PER_SECOND` or `NEXUS_INGEST_IP_BURST` for that environment |
| `rate_limited` (429) | refill time of the exhausted bucket (credential, project or organization) | retries honoring `Retry-After` | reduce volume or sample; `RateLimit-*` headers show the bucket |
| `quota_exceeded` (429) | exact seconds to 00:00 UTC on the 1st of next month | drops the batch, no retry | monthly quota used up: reduce volume or ask the operator to raise the quota; waiting is pointless until the next month |
| `queue_overloaded` (429) | 5 s + jitter | retries | server-side backlog; nothing to change in the client; the operator checks queue depth and workers |
| `overloaded` (503) | 1-2 s + jitter | retries with backoff | in-flight cap or database pool pressure on the server; the operator checks capacity |
| `service_unavailable` (503) | 5 | retries with the same Idempotency-Key | durable accept failed; transient |

**Never rotate or regenerate keys blindly.** Rotation does not clear `ip_rate_limited`, `rate_limited`, `quota_exceeded`, `queue_overloaded` or `overloaded`, and a client still using the old key produces more 401s, which feed the same IP budget and can extend a shared-NAT lockout for neighbours. Rotate only when the key is known or suspected to be compromised. (Reference only: `docs/SDK-SPEC.md` section 5 owns the SDK retry table; it is not edited here.)

### Monitoring requirements (requirements, NOT implemented)

Today the process keeps in-memory counters exposed by `GET /api/v1/health/ingest` (see Monitoring below); there is no metrics export, no alert rule and no dashboard. Requirements, with proposed thresholds (to be measured and confirmed, not approved values):

| Signal | Requirement | Proposed threshold |
|---|---|---|
| Rejections per reason | counter per reason (`rate_limited`, `quota_exceeded`, `overloaded`, `queue_overloaded`, `unauthorized`, `ip_rate_limited`), exported per instance with a rate per minute | warn when `unauthorized` is above 30 per minute for 5 minutes |
| `ip_rate_limited` rate | rate and number of distinct blocked addresses (counts only, never addresses) | warn when above 0 for 5 minutes; page when above 10 per minute for 10 minutes |
| Failed-auth budget saturation | number of tracked addresses at or above 80% of `NEXUS_INGEST_IP_AUTH_FAILURES` in the current window | warn at 1 address for 5 minutes |
| Tracked-address cardinality vs cap | `ipGate.trackedAddresses` against `NEXUS_INGEST_IP_MAX_ENTRIES` (50000), plus an eviction counter | warn at 80% of the cap; page at the cap (LRU eviction means an address-rotation flood is underway) |
| Queue depth vs water marks | `queue.depth` against `highWater` and `lowWater`, plus time spent in the `overloaded` state | warn at 80% of high water; page when `overloaded` is true for more than 2 minutes |
| In-flight cap | `inFlight` against `NEXUS_INGEST_MAX_IN_FLIGHT` (64) and the `overloaded` 503 rate | warn at 80% for 1 minute |
| Usage flush | `usageFlush.lastError` and `pendingRows` | warn when `lastError` is set or `pendingRows` keeps growing |
| Health endpoint fields | keep the existing fields (`accepted`, `rejected.<reason>`, `ipGate.{authFailures,trackedAddresses}`, `queue.{depth,overloaded,highWater,lowWater,lastError}`, `inFlight`, `buckets`, `usageFlush`); add an `ipGate` eviction counter and the count of addresses over budget; aggregate only, no identifiers; access rules unchanged | |
| SDK-side counters | the SDK keeps counters of dropped batches and events by reason (`unauthorized`, `quota_exceeded`, `retry_exhausted`, `invalid`, `queue_full`, `paused`) and reports them (the synthetic `nexus.sdk.dropped` event promised in `docs/SDK-SPEC.md`, or a stats accessor); customers can then tell a rejected credential from a throttled one without server access | requirement for the SDK work in Phase 3 (task 3.2 and the SDK log API), not implemented |

## Single-instance approximation (ADR-004 U-2)

Buckets, the in-flight counter, queue state and the usage estimate live in process memory. With N API instances: the rate limits are effectively up to N times higher; the monthly quota estimate is shared only through the database, refreshed every `usageRefreshMs` (5 s) and written every `usageFlushIntervalMs` (2 s), so the total can overshoot by roughly (instances x admitted rate x ~7 s). On ONE instance the quota check-and-reserve is a single synchronous step, so racing requests cannot both pass a limit with room for one: overshoot is below the events of the last admitted request (< 100). Tested: 30 parallel 1-event requests against a 7-event quota admit exactly 7; 12 parallel 10-event requests against 25 admit 30 (25 + 9 bound). A hard crash loses at most one flush interval of usage-counter increments (never event data); a graceful shutdown flushes in `beforeApplicationShutdown` (before the DB pool closes). A failed flush keeps the data and retries.

## Response semantics

Errors are `application/problem+json` with `code`. Early rejections close the connection (ProblemFilter).

| Status / code | Retry-After | SDK/exporter action |
|---|---|---|
| 429 `rate_limited` | real refill time (deficit / rate), rounded up, plus 0..50% jitter, integer seconds >= 1 | retry with the same Idempotency-Key, honoring Retry-After |
| 429 `ip_rate_limited` | seconds until the IP bucket refills or the failed-auth window ends (jittered upward by 0..50%) | retry with backoff honoring Retry-After; fix the credential if 401s preceded it |
| 429 `queue_overloaded` | 5 s + jitter | same |
| 429 `quota_exceeded` | **exact** seconds to 00:00 UTC on the 1st of next month (not capped, not jittered) | **stop retrying, drop the batch**; do not sleep for days |
| 503 `overloaded` | 1-2 s + jitter | retry with backoff |
| 503 `service_unavailable` | 5 | retry with the same Idempotency-Key |

Note (task 3.2): admission is event-type agnostic. Per-event type handling happens after admission, in the `202` body: a recognized type with no registered writer (today `log`, `metric`, `deployment`) is rejected per event with `unsupported_event_type`, not with a request-level error. See `SDK-SPEC.md` section 2.3.1.

`RateLimit-Limit`, `RateLimit-Remaining`, `RateLimit-Reset` (IETF draft semantics for a token bucket) and `RateLimit-Policy: <burst>;w=<seconds to refill burst>` are sent on 202 and on `rate_limited` responses, describing the most constrained of the project/organization buckets: Limit = bucket capacity in events, Remaining = tokens left (0 on rejection), Reset = seconds until full. `quota_exceeded` also sends `RateLimit-Remaining: 0` and `RateLimit-Reset` = seconds to the next month.

### SDK check (`packages/sdk-node/src/transport.ts`)
Verified, no change needed: retries 429 (except `quota_exceeded`) and 5xx with full-jitter backoff; honors `Retry-After` (seconds) capped at 60 s (`client.test.ts` "honors Retry-After ... capped at 60 s"); `quota_exceeded` drops the batch after one request (`client.test.ts` "does NOT retry non-retryable responses"). Consequence for authors of other clients: cap sleeps (for example 60 s) rather than trusting a server value, and treat `quota_exceeded` as terminal for the batch.

## Monitoring

`GET /api/v1/health/ingest` returns aggregate JSON only (no organization/project/key identifiers): `accepted.{requests,events}`, `rejected.{requests,events}.<reason>` for `rate_limited|quota_exceeded|overloaded|queue_overloaded|unauthorized|ip_rate_limited`, `ipGate.{authFailures,trackedAddresses}`, `queue.{depth,overloaded,highWater,lowWater,lastError}`, `inFlight`, `buckets`, `usageFlush.{lastAt,lastError,lastErrorAt,pendingRows}`. Counters are per process since start. Access: if `NEXUS_INGEST_METRICS_TOKEN` is set a matching `Authorization: Bearer` is required; with no token it is open in development/test and **404 when `NODE_ENV=production`** (disabled rather than public). Load shedding logs one warning per reason per 30 s.

`IngestQueue.depth()` (additive, optional on the port in `platform/queue.ts`) counts `pgboss.job` rows in `created`/`retry` for `process-ingest-request` with a bounded `LIMIT 100001` query, cached 1.5 s. If it fails the guard fails open (keeps the last state) and logs. The backlog in `ingest_requests` is not queried separately (cheaper signal chosen).

## Verification evidence

`apps/api/test/ingest-safety.test.ts`: 20 tests, all passing (about 11 s, real HTTP + PostgreSQL, fake clock, small injected limits). Together with `ingest.test.ts` (22) and `worker.test.ts` (13): 55 passed. Covered: per-project limit, headers and Retry-After bounds, refill; cost by event count; quotas-table override (project wins, burst derivation); org limit shared across two projects with another organization unaffected; atomic multi-bucket take; request gate answering 429 for a declared 5 MB body that is never sent (not 413); quota exhaustion, exact Retry-After, `events_rejected`, shutdown flush, persistence across restart, next-month reset, per-project cap, concurrent bound, release on 503; 50 parallel requests admit exactly the burst (10) with one inbox row per 202; queue high/low-water hysteresis with cache window and fail-open; in-flight cap; pool pressure; infrastructure 503 + `Retry-After: 5` unchanged; revoked key and missing key never create admission state; aggregate-only health output; bucket memory bound.

An unplanned finding during development: with the default pool-pressure threshold (10 waiting) a burst of 50 truly parallel requests against a 20-connection pool is correctly shed with 503 `overloaded`; test configs raise the threshold where that is not the subject.

## Not covered / follow-ups
- Unauthenticated floods: the per-IP gates (Phase 2.1, see Per-IP protection) cover a single address; distributed floods still belong at the reverse proxy or WAF.
- Multi-instance limiting (U-2) and a load test of the assembled system (ADR-004 pending items) remain open.
- No migration was needed for admission control (`quotas` and `usage_counters` from 0003 suffice). Migration `0005` was later taken by the auth pending credential (Phase 2.1), not by this workstream.
