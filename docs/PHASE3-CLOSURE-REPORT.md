# NEXUS Phase 3 Closure Report

Date: 19 November 2026. Status: **CLOSED — ACCEPTED WITH DOCUMENTED FOLLOW-UPS** (owner decision of 19 November 2026, section 19; originally written as "implementation complete locally, awaiting owner review"). Nothing is committed or pushed (the repository has no commits; everything is untracked, as before). Phase 4 was authorized after closure; its first milestone is reported separately.

Test counts below are from a fresh run made at closure (see section 10), not historical numbers.

## 1. Executive summary

All approved Phase 3 tasks (3.0 to 3.19, excluding the blocked 3.14a and Phase 4's 4.0) are implemented in one coordinated cycle: rules, incidents, correlation, service dependencies, deployments, logs (structured), metrics, OTLP/HTTP receiver, notifications (webhook with SSRF protection and signing, email), scheduled evaluation, the organization purge mechanism (disabled until the owner decides retention), the SDK additions, and the web pages for each.

Fresh closure verification: `pnpm build`, `pnpm typecheck` and `pnpm boundaries` are clean (214 modules, no violations). `pnpm test` passed in every package (2,217 tests: api 1,297, shared 350, database 281, web 225, sdk-node 64). The real-process E2E passed 63/63.

Four things need the owner (section 15): the S-4 log text-search decision, the org-deletion retention decision (with audit-log retention and PII erasure), the corpus labeling review, and the external-user readiness checklist. Log text search stays disabled and the purge stays off until those are decided.

The DoD review result is **PASS WITH FOLLOW-UPS** (section 16).

## 2. Every task and final status

| Task | Status | Evidence |
|---|---|---|
| 3.0 Phase 2.1 gate | done (approved earlier) | `PHASE2-SECURITY-REMEDIATION.md` |
| 3.0a external-user readiness checklist | open, owner-gated | section 15 |
| 3.0b org-deletion immediate revocation | done, approved earlier | plan record |
| 3.1 RBAC and permissions | done (reviewed earlier) | plan record |
| 3.2 envelope and typed dispatch + JWT follow-up | done (reviewed earlier) | plan record |
| 3.3 OTLP receiver shell | implemented | `phase3-evidence/3.3.md` |
| 3.3a decoder decision | decided: hand-written decoder, no protobufjs | `OTLP-DECODER-DECISION.md` |
| 3.4 S-4 log-search spike | completed (evidence only) | `technical-validation/S-4-LOG-SEARCH-VALIDATION.md`, `3.4.md` |
| 3.4a S-4 decision | **open (owner)** | section 15 |
| 3.5 corpus capture | implemented; owner labeling review open | `3.5.md` |
| 3.6 error-group lifecycle (0006) | done (reviewed earlier) | plan record |
| 3.7 status API, regression, fast path | implemented | `3.7.md` |
| 3.7a grouping verification gate | evidence recorded; owner sign-off pending | `3.7.md` |
| 3.8 rules CRUD, dry run, UI | implemented | `3.8.md` |
| 3.9 incidents engine, API, UI (0007) | implemented | `3.9.md`, `3.9-ui.md` |
| 3.10 service dependencies (0008) | implemented | `3.10.md` |
| 3.11 correlation, link-deployment consumer | implemented | `3.11.md`, `3.followups.md` |
| 3.12 deployments (0011) | implemented | `3.12.md`, `3.followups.md` |
| 3.13 notifications (0012, 0013) | implemented | `3.13.md` |
| 3.14 logs, structured filters (0010) | implemented | `3.14.md` |
| 3.14a log text search | **not started, blocked by 3.4a** | none |
| 3.15 metrics (0014) | implemented | `3.15.md` |
| 3.16 scheduled evaluation | implemented | `3.16.md` |
| 3.17 org purge mechanism (0015 to 0017) | implemented, **disabled unless configured** | `3.17.md` |
| 3.17a retention decision | **open (owner)** | section 15 |
| 3.18 integration and gates | implemented; scenario 3 partial, scenario 14 awaits owner review | `3.18-e2e.md`, `3.18-gates.md`, `PHASE3-FAILURE-MATRIX.md` |
| 3.19 exit review and doc sync | done | this report |
| 4.0 Phase 4 | not started | n/a |

## 3. Files and modules

New backend modules under `apps/api/src/modules/`: `rules` (+ `scheduler`, `evaluators`), `incidents` (+ `dependencies`, `correlation`), `logs`, `metrics`, `deployments`, `notifications`, `tenancy/purge`, `ingest/otlp`, plus platform additions `jobs.ts`, `job-queues.ts`, `poison.ts`, `crypto.ts`, `org-gate.ts`. Composition files: `rules-api`, `incidents-api`, `notifications-api`, and the API-only read modules (logs, metrics, deployments, dependencies), `worker-mail.module.ts`. Shared: `packages/shared/src/{rules,incidents}.ts`, `scrub.ts`, `events.ts`. SDK: `deploy.ts`. Web: rules, incidents, logs, metrics, deployments, services, channels pages and components. Tools: `tools/failure-lab-capture`, `tools/e2e/phase3.mjs`, `tools/load-smoke/run.mjs`, `spikes/s4-log-search`. Per-task file lists are in `docs/phase3-evidence/*.md`.

## 4. Migrations and order

0001 to 0005 (Phases 1 to 2), then: 0006 error-group lifecycle and rules (+ `0006_..._fix_schedule_check` corrective file), 0007 incidents, 0008 service dependencies, 0009 `rule_state` DELETE grant for `nexus_app`, 0010 log records, 0011 deployments, 0012 notifications, 0013 notification purge, 0014 metrics, 0015 org purge, 0016 org purge definer functions (corrects a defect in 0015), 0017 org purge key select. The ledger with dependencies is in `docs/DATABASE.md` section 7.1.

Deviations: 0009 was reserved by the plan for index follow-ups and is the `rule_state` grant instead; 0015 to 0017 were not in the plan's sequence; 0014 was edited once after it was applied to the dev database (a recorded deviation of the metrics workstream); 0015 was found defective after being applied locally and fixed forward by 0016/0017 (no migration history was rewritten). 0015 to 0017 could be squashed only before any shared database applies them.

## 5. Architecture and decisions

Modular monolith unchanged; PostgreSQL plus pg-boss only; no new queue technology. Generic job framework (`JOB_QUEUES`, `JobHandlerRegistry`, `JobSender` enqueue inside the caller's tenant transaction, DLQ per queue, worker registers all handlers and periodic tasks). Decisions applied: FD-1 rules per project with optional environments; FD-2 no rules to deployments import (hint validation against catalog tables under RLS); FD-3 logs in the logs module; FD-4 no log text search chosen (disabled); FD-5 grouping changes kept separate; FD-6 org deletion = immediate revocation plus a purge mechanism that is off until retention is decided; FD-10 no protobufjs. Canonical `deployment_failed` payload: Part A, scope hints validated under RLS. Correlation windows: trace 15 min, dependency 10 min one hop, reopen 60 min. Metrics series cap 500 per project. See `docs/ARCHITECTURE.md` sections 4.1 and 6 (updated).

## 6. API and SDK contract changes

All new and changed routes, permissions, error codes, shared schema and SDK changes: `docs/PHASE3-API-CONTRACT-CHANGES.md`. Notable: `release`/`previous_release` now 128, `repository` 256, `url` 2048 on the wire; all four event types (exception, log, metric, deployment) are enabled; `GET /orgs/:orgId/releases`; channel and rule-channel routes; OTLP/HTTP route. No unapproved permission names were introduced (24 permissions in `packages/shared/src/rbac.ts`, matrix approved earlier).

## 7. Security and tenant-isolation evidence

- Isolation: `security-matrix` generated 803 cells over 73 org-scoped routes; `rbac-matrix`; a new route-exemption gate pins all unguarded routes to 13 documented routes; schema-lint gate (7 tests): `organization_id` NOT NULL, FORCE RLS and a tenant-bound policy on every tenant table, no PUBLIC grants, no `BYPASSRLS` role, composite FKs between tenant tables (one documented exception, `incident_counters`).
- Trusted tenant identity: tenant comes from the path/credential/job payload verified under RLS, never from request bodies.
- Org deletion: API-key revocation is immediate with cache tombstones; required participants `api_keys`, `rules`, `channels`; every worker handler is gated against soft-deleted organizations (`platform/org-gate.ts`); the purge deletes under the tenant's RLS as `nexus_worker` (restrictive DELETE policies pass only for the current soft-deleted tenant; raw deletes on a live org delete 0 rows on every table); `audit_logs` is preserved (owner decision).
- Secrets: webhook secrets and configs are AES-GCM ciphertext with a keyring (`NEXUS_ENCRYPTION_KEYS`; production refuses to start without it); ciphertext is write-only for `nexus_app`; secrets appear once; JWT/credential scrubbing covers whitespace-header JWTs; E2E asserts no links or tokens in the production API log.
- SSRF: 122 tests in `notifications-ssrf`; loopback webhook URLs are refused at save time.
- Bounded adversarial inputs: OTLP size caps and gzip-bomb test, DSL limits, series caps, JWT parse-failure cap.
- Incident transition permissions are enforced server-side (E2E: viewer 403, engineer and owner allowed).
- Migration fresh-install and upgrade-path tests (15) prove FORCE RLS on all 31 tenant tables at both starting points.

## 8. Queue and worker reliability evidence

`queue-recovery-dlq` (7 tests, real pg-boss, real handlers, 13 queue families): a transient failure is retried exactly `retryLimit + 1` times then lands in the DLQ with an identical payload; malformed and unknown-tenant payloads dead-letter without retry; a poison job does not block a healthy one; a job left active by a crashed worker is recovered after expiry and handled once. Idempotency under concurrency is covered per family (e.g. 10 concurrent evaluators on one tick produce one firing; 5 concurrent identical ingests produce one event). Notifications: retry up to 7 attempts with jittered backoff and Retry-After, permanent on 4xx/SSRF, stuck-delivery recovery. The failure matrix with one row per new queue is `docs/PHASE3-FAILURE-MATRIX.md`. Tick jobs now carry retention (300 s to 3600 s) so tick backlogs cannot grow without bound (new jobs only; see section 14).

## 9. AI governance evidence

No AI or LLM code was added in Phase 3 (ADR-006 work stays out). No LLM database access exists; no autonomous production action exists. The only outward side effects are rule-attached notifications, which are explicit user configuration and carry no model output. Nothing here contradicts `docs/AI-GOVERNANCE.md`.

## 10. Test counts (run at closure, BEFORE the final `platform/authz.ts` change; superseded by the fresh baseline in section 17; kept as history)

| Package | Files | Tests | Result |
|---|---|---|---|
| apps/api | 70 | 1,297 | pass |
| packages/shared | 6 | 350 | pass |
| packages/database (real PostgreSQL; includes migration fresh-install 7 and upgrade-path 8, schema-lint 7) | 15 | 281 | pass |
| apps/web | 16 | 225 | pass |
| packages/sdk-node | 6 | 64 | pass |
| **Total** | 113 | **2,217** | pass |

Additional runs: real-process E2E (`pnpm e2e`) 63/63 checks (25 of them Phase 3). After the full run I changed one line in `platform/authz.ts` (session IP now taken from `req.clientIp`, see section 16); I re-ran `identity`, `security-matrix` and `rbac-matrix` (130 passed) and `tsc`, but did not repeat the full suite. The load-smoke numbers come from the 3.18 gates agent's three runs (not re-run at closure).

## 11. Typecheck and lint

`pnpm typecheck`: exit 0, no TS errors. `pnpm boundaries`: no dependency violations (214 modules, 798 dependencies cruised, `err` reporter).

## 12. Real E2E

`tools/e2e/run.mjs` plus `tools/e2e/phase3.mjs` start real API and worker processes and use real HTTP with real emailed verification links (no auth bypass): signup/login for owner, engineer and viewer; role-denied creates (403); rule fires and one incident opens; notification delivered over real SMTP with STARTTLS+AUTH; deployment visible and linked; viewer cannot transition an incident; logs and metrics via `/ingest/events` and OTLP/HTTP JSON; second tenant gets 404 on every read; org delete returns 204 and the next ingest with that org's key returns 401; the deleted org's queued jobs all reach a terminal state with none failed. Closure run: 63/63 passed, jobs for the deleted org 24, failed 0. A real webhook receiver is not used by design (loopback is refused by the SSRF policy); delivery was verified over the email channel. Load smoke (`tools/load-smoke/run.mjs`, 2,000 mixed events, 8 clients, real processes, throwaway DB dropped afterwards): about 930 to 960 events/s, p95 154 to 166 ms, queue drain about 10.5 s, no 5xx, accepted equals stored (limits were raised for the run; one laptop; a smoke test, not the Phase 7 load test).

## 13. Failed tests and resolutions during the cycle

- `rules-schema`/`incidents` expectations broke after 0007 FK and 0009 grant: assertions updated (catalog grant check; 23503 for unknown incident).
- Logs enabled: `ingest.test.ts` expected `log` unsupported (now `span`); JWT scrub log test rewritten.
- Schema tests asserting "no DELETE for nexus_worker" updated deliberately after 3.17 (worker holds DELETE only through the restrictive policy).
- `identity.test` production config needed an encryption keyring (3.13); `rules-api` expected the disabled metric reason (now `metric_no_data`); `notifications-deliver` crash-recovery test was hidden by 200+ leftover stale rows in the shared dev DB (now closes other tenants' stale rows per tenant under RLS).
- Product bug found by E2E: the worker could not boot (`WorkerMailModule` lacked `CONFIG`): fixed.
- `rules-scheduler-sweep` flake (events seeded relative to now, tick on a 30 s grid): test fixed.
- Intermittent: `otlp` decompression-bomb test failed once with `fetch failed` in a combined run and passed on reruns (looks like a Windows loopback reset race); it passed in the closure run. Earlier agents also saw an intermittent Nest "can't resolve Reflector" under Git Bash; PowerShell runs were clean.
- S-4 spike's long transaction made some partition tests fail while it ran; resolved once it finished (the closure run is clean).

## 14. Known limitations and deferred risks

- Scenario 3 (worker crash) is partly proven: crash is simulated by job expiry and rollback; no test SIGKILLs a real worker mid-batch.
- Scenario 11: a late or clamped metric point is clamped but not flagged in storage (`metric_points` has no flags column); proven for exception, log and deployment.
- Scenario 14: Two figures, always quoted together: **gated tier 144 of 156 events (92.3 percent)**, 50 labeled groups, 50 distinct fingerprints, 0 over-merge, 0 over-split (the 12 events marked known limitation are excluded from it); and **collision-free 127 of 156 events (81.4 percent)**, where 29 events take part in at least one disagreeing pair (limitation side 12, partner side 13, card-declined gated side 4) and the full corpus shows 26 over-merge and 8 over-split pairs. Both sides of every collision are documented (`docs/phase3-evidence/3.18-gates.md`, checklist reviewer notes). Labels are implementer-assigned: only the 20-event sample (seed 20261118, reproduced exactly in the 3.5 follow-up) is submitted for owner review, and **the remaining 136 labels have not received independent review**. Fingerprint v1 is unchanged; a non-implemented v2 proposal is in `docs/FINGERPRINT-V2-PROPOSAL.md`; decisions D1 to D9 are pending (`docs/TASK3.5-OWNER-REVIEW.md` section 15, `docs/PHASE3-FINAL-CLOSURE-REVIEW.md` section 6). The PRD gate is fully met only after the owner review.
- SDK still slices `release`/`previous_release` to 200 and `repository` to 500; the server now rejects values over 128/128/256 instead of truncating.
- Dev DB holds about 40,000 stale `evaluate-rules` and 5,000 `correlation-sweep` tick rows in `created` state from tests that ran sweepers without consumers; they expire by themselves on 2 December 2026. Not deleted. Queue-level retention would need an owner-run `pnpm queue:install` step.
- `WORKER_QUEUES` pool selection is documented but not implemented: one worker consumes all queues. Per-organization webhook concurrency is per worker process.
- Real email provider delivery is unverified (E2E uses a local SMTP relay). Incident-page Notifications tab and `GET /notification-deliveries` are not built; `rotate-channel-keys` has only the job, no CLI trigger.
- pg-boss job rows of a purged organization are not scanned or deleted; per-tenant purge of very large telemetry tables is batch-bounded but unmeasured under load.
- `GET /errors/:id` incident marker and a `correlate-error-group` producer remain open (correlation runs from the engine and the sweep).
- Logs and metrics quota columns are deferred; `series_cardinality_exceeded` is not surfaced to clients.
- No browser-level UI test of the incident evidence page (component and action unit tests only). The "new since deploy" badge in the errors UI was left out.
- Not measured: PgBouncer, `pg_partman`, production-like load, official OpenTelemetry exporter payloads, LEAKPROOF workaround for S-4.
- `docs/PHASE3-IMPLEMENTATION-PLAN.md` section bodies still carry planning-time wording ("not started") outside the status column and header; the status column and header are current.

## 15. Owner decisions still required

1. **3.4a, log text search (S-4):** the evidence shows forced RLS prevents the planner from using a `message` GIN index (neither trigram nor tsvector), so with RLS on no candidate meets the common-term p95 at 1M rows (no index 1,226 ms; trigram 1,914 ms; tsvector 104 ms common but timeouts on rare and 7-day terms at 5M). Options for the owner to weigh: keep text search disabled, a LEAKPROOF-based approach (needs superuser and verification), or a different index placement. No recommendation was made in the spike.
2. **3.17a, org-deletion retention duration** (the mechanism is off until `NEXUS_ORG_PURGE_RETENTION_DAYS` is set; 1 to 3650 days; "purge immediately" is not possible without changing the floor), **audit-log retention for deleted organizations** (currently preserved, tombstone row stays), tombstone PII (name and slug retained), restore (none exists), legal/PII erasure (actor ids and IPs in `audit_logs`), backups.
3. **Corpus labeling review** (20-event sample, `review-checklist.md`): scenario 14 gate depends on it. Decisions D1 to D9 of `docs/TASK3.5-OWNER-REVIEW.md` section 15 are all **pending**; none is approved. The remaining 136 labels have not been independently reviewed. Follow-up documents: `docs/TASK3.5-OWNER-REVIEW.md` (sections 11 to 16), `docs/FINGERPRINT-V2-PROPOSAL.md` (not implemented), `docs/PHASE3-FINAL-CLOSURE-REVIEW.md`, `docs/PHASE4-READINESS-REVIEW.md`.
4. **3.0a external-user readiness checklist** (email delivery, bounce plan, SPF/DKIM/DMARC, monitoring, runbook).
5. Whether the engine should prefer an already-active incident for a group (would change a 3.9 test), and whether tick producers should skip stale ticks beyond retention.
6. Sign-off of the 3.7a grouping verification gate.

## 16. Phase 4 readiness and blockers, and DoD result

**DoD review (nexus-dod-review): PASS WITH FOLLOW-UPS.**
Verified (evidence): tenant isolation matrices and schema-lint (section 7); RLS forced on all 31 tenant tables on fresh install and upgrade; no `BYPASSRLS` role (migration mentions are comments only); no new queue technology, no `protobufjs`, no Redis or Kafka dependency (checked in `package.json` files); module boundaries clean; SSRF protection and signing for webhooks; audit rows for privileged actions (e.g. `org.data_purged`); server-side RBAC; failure matrix per new queue; docs synced (`ARCHITECTURE`, `DATABASE`, `SDK-SPEC`, `SECURITY`, `REVIEW-RESOLUTION`, ADR-004 addendum, ADR-005 supersession note, API contract doc).
Red-flag finding fixed during the review: `platform/authz.ts` passed `req.ip` as the session's recorded IP; it now prefers the vouched `req.clientIp` (it was metadata only, not a throttle input).
Not verified: real email provider, production-like load, PgBouncer, `pg_partman`, S-6/U-3 (still partial), OTLP tier 2, a real-process SIGKILL test, the corpus owner review.
Pending spikes or decisions relied on: S-4 (evidence done, decision open, text search disabled), retention (purge disabled).

**Phase 4 readiness:** the Phase 3 code is ready for owner review. Blockers before starting Phase 4 (task 4.0): owner review and approval of this report; items 1 to 4 in section 15 are not technical blockers for Phase 4 itself but 3.14a stays blocked on item 1. Phase 4 has not been started. No commit or push was made.


---

## 17. Fresh verification baseline after the final `authz.ts` change (19 November 2026)

Phase 4 has NOT started. Nothing was committed or pushed. D1 to D9 remain pending. The section 10 counts above are the pre-`authz.ts` history; this section is the fresh baseline, with one **deviation that invalidates the isolation of the E2E result** (17.5).

### 17.1 Isolated database

- Name: `nexus_final_baseline_5016983e43`, created in the existing PostgreSQL container through the superuser with the load-smoke pattern: owner `nexus_owner`, `template0`, UTF8, timezone UTC, `REVOKE ALL FROM PUBLIC`, `CONNECT` for the four runtime roles, `USAGE`/`CREATE` on schema `public` for the definer/partitioner roles. No role was created, altered or dropped. The database is kept (no `DROP DATABASE` was run).
- `SELECT current_database()` through each of the four role URLs (owner, app, worker, maint) returned exactly `nexus_final_baseline_5016983e43` before migrations and before queue installation.
- `pnpm db:migrate` (exit 0): all 18 migration files (0001 to 0017, including the 0006 corrective file) applied, "already applied: []" (fresh database). `pnpm queue:install` (exit 0): pg-boss schema installed, queues ensured, runtime grants applied. Both ran with the four `DATABASE_URL_*` variables set in the process environment to the new database; the existing `nexus` database was not migrated.

### 17.2 Command results (each command's output was saved separately)

| Command | Exit code | Result |
|---|---|---|
| `pnpm build` | 0 | pass (42 s) |
| `pnpm typecheck` | 0 | no TS errors (24 s) |
| `pnpm boundaries` | 0 | no dependency violations (214 modules, 798 dependencies cruised) |
| `pnpm test` (first run, concurrency 1) | **1** | web 225/225 passed; `packages/database` 280 passed, **1 failed**; pnpm stopped, so shared, sdk-node and api were not run by this command |
| per-package runs afterwards (same isolated database) | all 0 | shared 350/350 (6 files); sdk-node 64/64 (6 files); api 1,297/1,297 (70 files, 595 s) |
| `packages/database` rerun (after the api run) | 0 | 281/281 (15 files) |
| `pnpm e2e` | 0 | 63/63 checks, **but NOT isolated, see 17.5** |

### 17.3 The one failure and its cause (preserved, not hidden)

First `pnpm test` run: `packages/database/test/log-records-partitions.test.ts` "PARTITIONED_TABLES includes log_records ..." failed with `no partition of relation "log_records" found for row` (inserting a row dated 2026-11-18 22:05 UTC). Cause: the database package's `test/global-setup.ts` provisions partitions only for `error_events` and `ingest_requests`, whereas the api package's global-setup provisions all `PARTITIONED_TABLES` (`log_records`, `metric_points` as well). In the long-lived dev database those partitions already existed; in a fresh database they exist only after the api tests (or the worker's partition maintenance) have run. It is a test-infrastructure ordering dependency, not a product defect, and it is NOT fixed (no code was changed). After the api suite had provisioned the partitions, the database package was re-run once and passed 281/281; this is a rerun, not a first-time pass. Recommended follow-up (needs authorization): provision all `PARTITIONED_TABLES` in the database package's global-setup.

### 17.4 Totals (isolated database, with the rerun above)

| Package | Files | Tests | Result |
|---|---|---|---|
| apps/api | 70 | 1,297 | pass |
| packages/shared | 6 | 350 | pass |
| packages/database | 15 | 281 | pass on the rerun (first run 280/281) |
| apps/web | 16 | 225 | pass |
| packages/sdk-node | 6 | 64 | pass |
| **Total** | 113 | **2,217** | same total as before the `authz.ts` change |

### 17.5 Deviation: the E2E run was not isolated

`tools/e2e/run.mjs` parses the repository `.env` itself and spreads it into the environment of the processes it spawns (`...dotenv`, lines 156 to 194), after the inherited process environment, so the API, worker and its checks used the database URLs of `.env`, i.e. the existing development database `nexus`, not `nexus_final_baseline_5016983e43`. This was not noticed before the run (the isolation check covered the environment of the launching shell only). The E2E therefore ran against `nexus` and wrote to it, contrary to the instruction that no process may resolve to `nexus`. The 63/63 result is a valid functional result of the system but is NOT a valid isolated baseline. Nothing was done to undo it (no cleanup, no row deletion).

Read-only row counts of `nexus` before and after (taken with the superuser before the isolated database was created and after all runs):

| Table | Before | After | Change |
|---|---|---|---|
| organizations | 17,770 | 17,774 | +4 |
| users | 29,482 | 29,491 | +9 |
| projects | 18,426 | 18,430 | +4 |
| ingest_requests | 9,272 | 9,294 | +22 |
| error_events | 231,024 | 231,046 | +22 |
| error_groups | 11,855 | 11,862 | +7 |
| log_records | 11,776 | 11,779 | +3 |
| metric_points | 4,473 | 4,476 | +3 |
| deployments | 1,141 | 1,142 | +1 |
| rules | 12,036 | 12,037 | +1 |
| rule_firings | 4,014 | 4,015 | +1 |
| incidents | 2,583 | 2,584 | +1 |
| incident_events | 3,920 | 3,924 | +4 |
| notification_channels | 868 | 869 | +1 |
| notification_deliveries | 844 | 847 | +3 |
| audit_logs | 6,391 | 6,418 | +27 |
| api_keys | 18,100 | 18,106 | +6 |
| pgboss.job (created / completed / failed) | 42,487 / 26,837 / 728 | 37,952 / 27,794 / 728 | created −4,535, completed +957 |
| pgboss.job total | 70,052 | 66,474 | −3,578 |

Assessment: the small positive deltas match the E2E scenario exactly (one rule, one rule firing, one incident, one deployment, three log records, one channel, new organizations/users/keys) and are the expected effect of running the E2E against `nexus`. The pg-boss change is also from that run: the E2E started a real worker against `nexus`, which consumed about 957 of the stale `created` tick jobs and whose pg-boss maintenance deleted about 4,535 expired jobs (the stale-tick backlog noted earlier). No other unexpected change was seen, but counts alone cannot prove that no other write happened. The existing `nexus` database was not modified to make counts match.

### 17.6 Status and what is needed

- Isolated results (build, typecheck, boundaries, api, shared, sdk-node, web, database after rerun) are fresh and passing; the one first-run failure is explained in 17.3.
- A valid isolated E2E result is still missing. Re-running it requires either an owner-authorized one-line fix to `tools/e2e/run.mjs` so explicitly provided `DATABASE_URL_*` environment variables take precedence over `.env` (test tooling only, no product code), or another method the owner prefers. Not done: this section was written under the instruction to stop when any process resolved to `nexus`.
- The baseline database `nexus_final_baseline_5016983e43` is retained. Phase 4 has not started.


---

## 18. Test-infrastructure isolation fixes and valid isolated E2E (19 November 2026)

Phase 4 has NOT started. Nothing was committed or pushed. D1 to D9 remain pending. Only test tooling and test-infrastructure files were changed; no product code, migration, fingerprint behavior, label, event behavior or SSRF validation was touched. No database role was created, altered or dropped. No database was dropped; no row was cleaned, reset, truncated or deleted.

### 18.1 Changed files (exact)

| File | Change |
|---|---|
| `tools/e2e/run.mjs` | database environment precedence, single resolved configuration, required `NEXUS_E2E_EXPECT_DB`, preflight URL check, runner identity check, per-process guard injection and verification waits, `createRequire` import, header usage text |
| `tools/e2e/db-identity-guard.cjs` | new: runtime database identity guard preloaded into spawned processes |
| `packages/database/test/partition-setup.ts` | new: `provisionTestPartitions` iterating the whole `PARTITIONED_TABLES` registry (today - 3 to today + 4) |
| `packages/database/test/global-setup.ts` | now migrates and calls `provisionTestPartitions` (no hard-coded table list, no dependency on the api package) |
| `packages/database/test/global-setup-partitions.test.ts` | new: 5 regression tests on a fresh temporary database |
| `docs/PHASE3-CLOSURE-REPORT.md` | this section |

### 18.2 Environment precedence and runtime identity guards (how it works)

1. Precedence: `tools/e2e/run.mjs` reads the repository `.env` only as a fallback. For every key present in `.env`, a variable explicitly set in the process environment wins; every `DATABASE_URL_*` set in the process environment is used even if `.env` lacks it. The resolved set (`dotenv` in the script) is computed once and is the single source passed to every spawned API and worker process and to the Phase 3 section (which used `dotenv.DATABASE_URL_OWNER` for its own query).
2. Required expectation: `NEXUS_E2E_EXPECT_DB` must name the database the run uses; otherwise the runner refuses to start ("refuses to guess"). Before anything is spawned, all four resolved URLs must name exactly that database or the run aborts.
3. Inside each spawned API and worker process (`api`, `worker`, `api-limits`, `api-ipgate`; the boot-refusal checks get the static part only): `tools/e2e/db-identity-guard.cjs` is preloaded with `NODE_OPTIONS=--require`. It (a) checks that all four `DATABASE_URL_*` of that process name the expected database, else exits 86; (b) wraps `pg.Client.prototype.connect` so any pg client connecting to another database exits 86; (c) opens one real connection per role (owner, app, worker, maint), asks the server `SELECT current_database()`, compares it with the expected name and writes `identity-<label>.json`. The runner waits for each report, records a check per process and aborts the whole run on any mismatch. The runner itself also asks `current_database()` through the owner URL. The web process (no database access) does not receive the guard.
4. Limit: the pg wrapper covers the `pg` module instance the application resolves; a separately bundled copy of `pg` would not be wrapped, but the process-environment check (a) and the real `current_database()` queries (c) do not depend on it.

Guard negative tests (executed, no database connection made): runner with `NEXUS_E2E_EXPECT_DB=nexus` while the URLs name the isolated database: exit 1, refused before anything started ("resolves to database nexus_final_baseline_5016983e43 but NEXUS_E2E_EXPECT_DB is nexus"); runner without `NEXUS_E2E_EXPECT_DB`: exit 1 ("required"); the guard preloaded alone with an expected name different from the URLs: exit 86 with a clear message, application code never ran.

### 18.3 Fix 2 evidence: database package on a fresh database

A second empty database, `nexus_final_baseline_1bb99467e7`, was created with the same documented pattern (roles untouched; `current_database()` verified through all four role URLs). Database package run once with the four URLs pointing at it (the package's own global setup applied the migrations and provisioned partitions; nothing was pre-provisioned):

- `pnpm --filter @nexus/database test`: exit 0, **16 files, 286 tests passed** on the first run, including `log-records-partitions.test.ts` (10 tests; the test that failed in section 17.3) and the new `global-setup-partitions.test.ts` (5 tests: a fresh migrated database has no partitions; `provisionTestPartitions` creates today - 3 to today + 4 for every table of `PARTITIONED_TABLES` with RLS enabled, forced and a policy; second call is idempotent; today's partition exists for `log_records` and `metric_points`; global setup uses the helper and no hard-coded table list).
- `tsc --noEmit` for `packages/database`: exit 0.

The original failure output of section 17.3 is preserved (`b-test.log` of the first baseline run); it is not reinterpreted.

### 18.4 Valid isolated E2E (second E2E run, separate from the earlier invalid one)

Command: `NEXUS_E2E_EXPECT_DB=nexus_final_baseline_5016983e43 node tools/e2e/run.mjs` with the four `DATABASE_URL_*` set in the process environment to that database (migrations 0001 to 0017 and `queue:install` had been applied to it earlier, section 17.1; `openssl` on PATH).

- Exit code 0; **69 of 69 checks passed** (the earlier 63 scenario checks unchanged, plus 6 new identity checks). Phase 3 counts of this run: 1 incident, 1 rule firing, 2 deliveries, 1 deployment, 3 logs, 2 metric series, 26 jobs of the deleted organization, 0 failed, 0 pending periodic ticks.
- Identity verified from every spawned process: `api` (pid 30212), `worker` (pid 29792), `api-limits` (pid 7960), `api-ipgate` (pid 19544) each reported `current_database() = nexus_final_baseline_5016983e43` through owner, app, worker and maint; the runner connection reported the same.
- The previous run (section 17.5; 63 of 63) is NOT isolated: it ran against `nexus` and is kept only as a record of the deviation and of the unwanted side effects. This new run is the valid isolated E2E result. The previous 63/63 result must not be cited as isolated.

### 18.5 `nexus` was not accessed by the new verification runs

Neither the fresh-database package run nor the isolated E2E, nor the guard negative tests, connected to `nexus`: the URLs of every process named the isolated databases, the in-process guards would have exited 86 otherwise, and no command in this step queried `nexus`. A planned re-count of `nexus` was intentionally not executed (it was blocked, and this step's rule is never to connect to `nexus`). Consequently there is no new before/after comparison for `nexus`; the only measured side effects on `nexus` are those of the earlier invalid run (section 17.5), which were not reversed or repaired.

### 18.6 Remaining

- The full-suite results of section 17 (api 1,297; shared 350; sdk-node 64; web 225; database 281, now 286 with the new tests) remain valid for the isolated database; the database package count after Fix 2 is 286 (16 files).
- Not re-run in this step: `pnpm build`, root `pnpm typecheck`, `pnpm boundaries`, api, shared, sdk-node and web tests (no product code changed since section 17; only test tooling files changed). The e2e/guard tooling is not covered by an automated test beyond the E2E run itself and the three negative checks above.
- Databases kept: `nexus_final_baseline_5016983e43` (full baseline) and `nexus_final_baseline_1bb99467e7` (fresh-package proof).
- Phase 4 has not started; awaiting authorization.


---

## 19. Formal Phase 3 closure (owner authorization of 19 November 2026)

**Phase 3 status: CLOSED — ACCEPTED WITH DOCUMENTED FOLLOW-UPS.** Recorded on the owner's explicit instruction. Phase 4 is authorized (separate milestone report). Nothing is committed or pushed. The retained isolated databases are `nexus_final_baseline_5016983e43` (full baseline) and `nexus_final_baseline_1bb99467e7` (fresh-package proof); neither is to be dropped. The existing `nexus` database was not modified in this step.

### 19.1 Final verification record (what was and was not run)

- Test tooling changes (exact files, section 18.1): `tools/e2e/run.mjs` (database environment precedence, single resolved configuration, required `NEXUS_E2E_EXPECT_DB`, preflight check, runner identity check, guard injection), `tools/e2e/db-identity-guard.cjs` (new), `packages/database/test/partition-setup.ts` (new), `packages/database/test/global-setup.ts`, `packages/database/test/global-setup-partitions.test.ts` (new, 5 tests).
- Database package on a fresh database (`nexus_final_baseline_1bb99467e7`): first run, exit 0, **16 files, 286 tests passed**, including the previously failing `log-records-partitions.test.ts`.
- Valid isolated E2E against `nexus_final_baseline_5016983e43`: exit 0, **69 of 69 checks passed** (the 63 earlier scenario checks plus 6 identity checks).
- Process-level database identity: the guard inside each spawned process verified `current_database() = nexus_final_baseline_5016983e43` through owner, app, worker and maint for `api` (pid 30212), `worker` (pid 29792), `api-limits` (pid 7960) and `api-ipgate` (pid 19544); the runner connection reported the same.
- Negative guard tests (no database connection made): runner with `NEXUS_E2E_EXPECT_DB=nexus` while the URLs name the isolated database: exit 1, refused before anything started; runner without `NEXUS_E2E_EXPECT_DB`: exit 1; the guard preloaded with an expected name different from the URLs: exit 86.
- **Old invalid vs new valid E2E:** the earlier 63/63 run (section 17.5) ran against `nexus` and is NOT an isolated result; it is kept only as a record of the deviation. The 69/69 run above is the valid isolated E2E.
- **No fresh `nexus` before/after comparison was available in this step** (the verification runs never connected to `nexus`; a re-count was blocked and not performed). Only the side effects of the earlier invalid run are measured (section 17.5), and they were not reversed.
- **Not rerun after the latest tooling changes:** `pnpm build`, root `pnpm typecheck`, `pnpm boundaries`, and the api, shared, sdk-node and web test suites. Their last results (section 17.2 and 17.4: api 1,297; shared 350; sdk-node 64; web 225; database 281 on the baseline database) predate the tooling changes; only tooling and test-infrastructure files changed in between (no product code). The entire root verification suite was NOT rerun after those changes.

### 19.2 Resolved since the previous status

- Test-infrastructure issue "database package setup depended on the api package's partition provisioning on a fresh database": **resolved** (section 18.3).
- Test-infrastructure issue "E2E runner let `.env` override explicit database settings and had no runtime identity check": **resolved** (section 18.2, 18.4).
- The first-run `log_records` partition failure of section 17.3 is therefore resolved, not pending.

### 19.3 Documented follow-ups (all remain explicit; none is silently closed)

| Follow-up | State |
|---|---|
| Review of the remaining 136 fingerprint labels (outside the 20-event sample) | open; implementer-assigned labels |
| Owner sign-off on the 20-event sample (`review-checklist.md`) | open; checklist boxes and signature untouched |
| Worker termination/recovery test (real kill of a worker process mid-batch) | open (crash recovery is proven by job expiry, rollback and DLQ tests only) |
| External-user readiness checklist (3.0a) | open |
| Organization retention, audit-log retention, PII erasure, restore, backups (3.17a) | open; purge disabled until decided |
| Log-search S-4 decision (3.4a) | open; text search disabled |
| Owner decisions D1 to D9 (`docs/TASK3.5-OWNER-REVIEW.md` section 15) | **pending; none approved** |
| Other open items listed in section 14 and 15 of this report (3.7a sign-off, active-incident preference, tick staleness policy, SDK slice-length mismatch, real email provider, incident-page notifications tab, and so on) | open |
| Loopback webhook scoring in the lab; any non-production SSRF switch | excluded for the first Phase 4 baseline; needs separate approval |

No owner decision was approved on the owner's behalf.
