---
name: nexus-test-matrix
description: Use when writing, reviewing or planning tests for NEXUS, or before claiming a feature or phase is tested. Maps the 15 mandatory PRD scenarios, the ADR-004 failure matrix, tenant-isolation and authorization matrix tests, the fingerprint corpus and the AI validator/injection suite to phases, test levels and required test infrastructure. Trigger on "test", "coverage", "isolation test", "failure test", "phase exit gate", "is this tested".
---

# NEXUS test matrix

Authoritative sources: `nexus-prd.md` sections 11 and 12 (scenarios and phase exit gates), `docs/adr/ADR-004-event-ingestion-and-queue.md` (failure matrix), `docs/ARCHITECTURE.md` sections 8.4 and 16, `docs/SECURITY.md` section 14, `docs/AI-GOVERNANCE.md` sections 7 and 9. Read the relevant section first.

## Status

The Phase 1 walking skeleton is under construction; the spikes in `spikes/` are throwaway and are **not** product tests (their scenarios are the reference to port). Performance numbers, limits and budgets are targets/proposals until measured; spike measurements are a **baseline, not guaranteed throughput**. Never write "passes" or report a measured value for something that has not been run. Spikes S-1, S-2 (tier 1), S-3, S-5, S-7 (spike level) and S-8 passed; **S-6 is partial and not passed; S-4 is not executed**. Tests that depend on a still-pending item (PgBouncer, `pg_partman`, OTLP tier 2, assembled-system load, retry jitter mapping, pg-boss heartbeat, the partition-owner split, S-4, S-6) must name the assumption and be revisited when it is documented.

## Tests required by technical validation (new)

- **Non-owner definer-function tests** (ADR-003 3.4 list): lookup with no context, direct `api_keys` select returns zero rows, owner-owned variant returns zero rows (regression guard), non-returned columns fail, `EXECUTE` denied to `PUBLIC`, cross-tenant `api_keys` writes rejected, `search_path` fixed and references schema-qualified.
- **Non-owner cross-tenant tests for the tenant-listing function** (ADR-003 3.7; as `nexus_app` / `nexus_worker`, never owner): `nexus_app` cannot execute it; `nexus_worker` gets ids only (result columns asserted, soft-deleted organizations absent); no tenant tables readable through it and direct selects without context return zero rows; the definer role has no other table/column privilege and no `BYPASSRLS`; RLS unchanged; catalog assertions (owner, fixed `search_path`, schema-qualified references, `EXECUTE` ACL); limit capped and cursor pages each id once; schema lint reports zero `BYPASSRLS` roles.
- **Planned Phase 3 families from the final planning decisions (plan section 2.4; nothing implemented):** rule environment targeting (a rule targeting staging does not fire for production events, empty targeting means all, distinct firings and incidents per environment, cross-project and cross-tenant `environment_ids` are 404, archived environment never widens scope, `metric_threshold` per environment); organization deletion (keys, invitations and sessions revoked in one transaction, cache TTL bound, purge only for deleted organizations past retention, resumable, table-coverage test for every tenant table); S-4 evidence and the owner gate before any text-search test is written; error-grouping gate 3.7a (full suite, isolation, fingerprint corpus unchanged).
- **Phase 2.1 authentication regression families D1 to D5** (status in `docs/PHASE2-SECURITY-REMEDIATION.md`): D1 client IP (25 failures from IP A do not block IP B; vouched header honored only with the shared secret; `NEXUS_TRUST_PROXY` hop rules; audit IP correct; unattributed caller gets account-level throttling only); D2 account takeover (attacker password A cannot log in after the victim verifies with B; `{token, password}` verification; newest registration invalidates older tokens; verification revokes sessions and other tokens; a register call never modifies a verified account); D3 (throttle and token checks before hashing; 50-register burst keeps concurrent hashes at most 2 and returns `503` + `Retry-After`; login stays responsive); D4 (200 parallel wrong passwords verify at most 5); D5 (hostile `next` table: tab, CR, LF, backslash, encoded, protocol-relative; GET on verify-email never consumes the token); mail (production refuses to start without a complete TLS SMTP config; no token or link in logs with a real transport; invitation failure does not roll back the invitation); session policy (role change and removal apply on the next request, no rotation on role change).
- **Authentication concurrency tests:** parallel wrong-password logins, parallel registrations for one address, parallel verifications of one token (exactly one succeeds), hash limiter saturation and recovery, throttle reservation under contention; assert counts, not timing.
- **Per-IP ingestion protection** (Phase 2.1): invalid-prefix flood from one IP gets `429` before any DB lookup (assert the lookup counter), valid keys and other IPs unaffected, IPv6 /64 aggregation, bounded memory under many IPs, spoofed forwarding headers ignored without proxy trust.
- **Partition DDL boundary** (once the ownership split exists): `nexus_app`/`nexus_worker` denied; `nexus_maint` allowed and confined to partitioned tables.
- **pg-boss crash recovery**: `kill -9` before and after the business commit, with an explicit `maintenanceIntervalSeconds`; poison to DLQ without retry; redelivery no-op; retry delay distribution (jitter claim).
- **Partition retention under lock contention**: contended `DETACH ... CONCURRENTLY` does not stall inserts, a cancelled detach is detach-pending and `FINALIZE` completes it, provisioning is idempotent, the missing-partition failure mode is atomic.
- **OTLP/ingest receiver**: malformed, truncated, compressed (invalid gzip, decompression bomb, oversized `Content-Length`), unsupported content-type/encoding, unknown fields, partial success, keep-alive reuse after an early `413`, official-exporter payloads.
- **Module-boundary lint**: generated `dependency-cruiser` config, `err` reporter, good and bad fixtures (matrix violation, deep import, circular).
- **Token counting/budget** (AI phase): provider count vs budget enforcement; per-model cost-cap consistency; no `chars/3.5`-style constant in enforcement.

## Test infrastructure rules (binding)

1. **Real PostgreSQL** in a container for isolation, queue, idempotency, retention and partition tests. No database mocks for these.
2. **Tenant-isolation tests run as `nexus_app` and `nexus_worker`**, never as owner or superuser; the test setup asserts the connected role and fails otherwise (an owner/superuser silently bypasses RLS).
3. **Schema-lint test:** every table with an `organization_id` column has RLS enabled, forced and a policy; no runtime role has `BYPASSRLS`; partitions carry policies and have no runtime grants.
4. **Route-by-role matrix:** generated from the route table; every route x {Owner, Admin, Engineer, Viewer, other-org user, anonymous}. The completeness test fails if a controller route has no row, so **each task that introduces routes adds its own route-table rows** (a foundations task with no new routes scaffolds none). One guard permission per route row.
4a. **RBAC consistency test (decided 18 November 2026):** parses `docs/SECURITY.md` section 4.1 and asserts the documented permission/role mapping equals `ROLE_PERMISSIONS` in `packages/shared/src/rbac.ts` (every permission in exactly one row, no role holding a permission the doc omits, heading count equal to `PERMISSIONS.length`). This replaces any hard-coded SECURITY.md claim; do not hard-code the permission count in other tests or documents. Resource-level rules (R1 to R20 in `docs/PHASE3-RBAC-PROPOSAL.md` section 5) are not covered by the generated matrix and need dedicated tests (for example `incident.moderate` comment deletion, ids-only `GET /rules/:id/channels`, no channel secret in any response).
5. **Fault injection harness:** kill worker, drop DB connection, delay or fail the provider, return 429/503 from the server for SDK tests.
6. **Contract tests:** SDK-produced envelopes validate against `packages/shared` Zod schemas.
7. Deterministic time and randomness (injected clock/RNG) for backoff, rules, lateness and clock-skew tests.
8. AI tests use `FakeProvider`; real-provider runs are manual/scheduled with a budget cap and are never required for CI to pass.

## Mandatory scenario matrix (PRD section 11.1)

| # | Scenario | Level | Phase gate |
|---|---|---|---|
| 1 | Org cannot access another org's projects, events, incidents, AI findings | Integration (non-owner roles) + API | 2 |
| 2 | Duplicate submissions create no duplicate events or incidents | Integration | 3 (basic event dedup from 1) |
| 3 | Worker failure does not lose acknowledged events | Fault injection | 1 |
| 4 | Invalid/revoked credentials rejected (revocation within the 30 s cache TTL) | Integration | 2 |
| 5 | AI collection/pack path cannot read another tenant's data | Integration | 5 |
| 6 | No external action on an AI recommendation without explicit authorization | Integration | 5 |
| 7 | Resolved incident reopens on qualifying regression | Integration | 3 |
| 8 | Event volume does not block dashboard reads | Load | 4 prelim, 7 final |
| 9 | Failed notification delivery is retried and recorded | Integration + fault injection | 3 |
| 10 | Prompt-injection-like telemetry cannot add evidence ids, change severity, create approvals or gain permissions | AI suite | 5 |
| 11 | Future/past timestamps clamped or rejected, late events flagged | Unit + integration | 3 |
| 12 | Overload/quota gives 429 + `Retry-After` and loses no acknowledged data | Integration + load | 2 |
| 13 | No tenant context returns zero rows; schema lint passes | Integration | 2 |
| 14 | Fingerprint corpus passes 100 percent (**real-error corpus from the demo services is the Phase 3 gate**; Phase 1 ships fingerprint v1 with its initial tests) | Unit | 3 |
| 15 | AI output with unknown evidence ids / unverifiable quotes is dropped, never displayed | Unit + AI suite | 5 |

## ADR-004 failure matrix (one test per row)

API crash before commit; API crash after commit before response (retry with same key returns the original request); worker `kill -9` mid-batch; worker commit then death before queue ack (redelivery no-op); Postgres unavailable (503, SDK retries); poison batch (DLQ on first failure, others unaffected); backlog/overload (429, accepted data drains); duplicate submission; revoked key; clock skew.

## Phase exit gates (from the PRD roadmap)

1: a real Node application error is ingested, durably processed, persisted tenant-scoped, grouped and shown in the correct organization's dashboard; scenario 3 and the duplicate test pass; non-owner isolation and idempotency tests pass (S-1, S-3, S-5 are already documented). 2: scenarios 1, 4, 12, 13. 3: scenarios 2, 3, 7, 9, 11, 14 and every failure-matrix row. 4: each failure-lab scenario has a written expected-vs-actual result and baselines recorded. 5: scenarios 5, 6, 10, 15 and 100 percent evidence-id validity on displayed findings. 7: load, failure and recovery results recorded against section 8 targets, security review done.

## Workflow: writing tests for a change

1. Identify which mandatory scenarios and failure-matrix rows the change can affect.
2. Write the failing test first at the lowest level that proves the property; use integration for anything involving the database, queue or RLS.
3. Add the negative case (other org, revoked key, malformed payload, duplicate, retry).
4. For bugs: add a regression case (fingerprint corpus case first for grouping bugs).
5. Record in the PR which scenarios were covered and which were not run.

## Validation checklist

- [ ] The test fails when the protection is removed (verify by temporarily disabling it).
- [ ] Role asserted as non-owner for isolation tests.
- [ ] Both positive and cross-tenant negative cases exist.
- [ ] No sleeps for synchronization; use polling with timeouts or injected clocks.
- [ ] Assertions never depend on event processing order.
- [ ] Load numbers reported only if actually measured, with the environment described.
- [ ] Spike-dependent assumptions are named in the test.

## Test data cleanup rule (Phase 3, task 3.6 follow-up)

Never disable or weaken `FORCE ROW LEVEL SECURITY` (or RLS, grants or policies) to clean up test data, not even temporarily and not on a development database. Use unique tenants per test and leave rows in place, or delete through the tenant context (`withTenant`, or `set_config('app.org_id', ...)` inside a transaction) with the role that owns the data. A defect demonstrated by a test must not leave rows that later block a corrective migration: assert it with `it.fails` that creates no persistent invalid state or removes it through the tenant context.
