# NEXUS Review Resolution, Open Decisions, and Risk Register

- **Status:** Documentation baseline approved by the owner (17 November 2026); skills creation approved; **architecture decisions approved and documents amended 17 November 2026 after technical validation** (PRD v1.2).
- **Spike status (17 November 2026):** S-1, S-2 (tier 1), S-3, S-5, S-7 (spike level) and S-8 **executed with passing results**; **S-6 partially executed and NOT passed** (no provider keys; U-3 undecided); **S-4 not executed**. Evidence: `docs/technical-validation/`. The accepted amendments are applied in the ADRs, PRD, DATABASE, SDK-SPEC, AI-GOVERNANCE, SECURITY, ARCHITECTURE and the eight skills.
- **Still pending (explicitly not verified):** S-4, PgBouncer, `pg_partman`, OTLP tier 2, assembled-system load testing, partition-owner split (`nexus_partitioner`/`nexus_maint`), retry jitter mapping, pg-boss `heartbeatSeconds`, S-6/U-3. **The S-7 real-error corpus (from the demo services) is a Phase 3 gate.**
- **Phase 3 sync (19 November 2026, task 3.19):** items that Phase 3 closed or changed are marked "Phase 3:" in sections 1, 3 and 6; Phase 3 items that stay open are in section 4.1. Evidence is in `docs/phase3-evidence/` (task 3.18 had no evidence file at the time of this sync, so the integration gates are recorded as **not done**; task 3.4 has evidence but the 3.4a owner decision is not recorded). Nothing below claims a Phase 3 exit.
- **Date:** 17 November 2026
- **Purpose:** map every review finding to its resolution, and track everything that is **not yet decided or verified**.

"Resolved in documents" means the design is specified and consistent across the PRD, ADRs and companion documents. It does **not** mean the design is proven; where a spike must verify it, the status says so.

## 1. Feedback resolution checklist

| # | Finding | Resolution | Where | Status |
|---|---|---|---|---|
| 1 | 12-week roadmap unrealistic | Re-estimated to 20-26 weeks across 7 phases with per-phase exit gates, stated assumptions and a 25 percent overrun rule | PRD section 12; ADR-007 3.4 | Resolved in documents |
| 2 | P0/P1 contradictions (deployments, metrics, incident vs alert rules) | Deployment events, basic metrics, unified rules, email/webhook notifications moved to P0; GitHub, Slack, escalation, analytics to P1/P2; priority table with reasons | PRD section 3; ADR-007 3.2; ARCHITECTURE 7 | Resolved in documents |
| 3 | Durable acceptance, outbox, retries, idempotency, recovery undefined | 202 only after one transaction (inbox row plus enqueue); at-least-once with idempotent consumers; retry/DLQ/poison policy; two-level idempotency; replay within 72 h; failure matrix | ADR-004; PRD 4.3; ARCHITECTURE 5-6 | Resolved; **S-1 passed** (transactional enqueue with Drizzle + pg-boss proven; U-5 decided). Retry jitter mapping, PgBouncer, heartbeat, multi-instance pending |
| 4 | Error grouping scope and algorithm | Node.js (V8) only, no source maps; normative fingerprint v1; message normalization; regression rule; corpus of at least 60 cases with required categories | ARCHITECTURE 8; ADR-005 3.4; PRD 4.4 | Resolved; **S-7 passed at spike level** (algorithm implementable, limitations L1-L4/J1 documented). **Real-error corpus from the demo services is a Phase 3 gate**; grouping itself ships in Phase 1. **Phase 3 (task 3.5): corpus built, gate evidence recorded** (156 real errors, 8 families, gated set 144 events / 50 groups: 0 over-merge, 0 over-split; 12 known-limitation events documented; `docs/phase3-evidence/3.5.md`). **Still open: owner/lead review of the 20-event sample; labels are implementer-assigned; Windows and Node 24 only** |
| 5 | Drizzle, RLS, transaction context, worker isolation | `withTenant` using `set_config(..., true)` (parameter-safe `SET LOCAL`), role split, fail-closed policies, composite FKs, partition and function caveats, worker job tenancy rules, schema-lint and non-owner tests | ADR-002; ADR-003; DATABASE 2-3 | Resolved; **S-3 passed** (ADR-003 3.4 definer design and 3.1 maintenance roles corrected). Partition-owner split verification pending. **Phase 3: the split is implemented and exercised for `log_records` and `metric_points` (DDL denied to runtime roles, RLS on every partition); the 12 Phase 3 tables carry FORCE RLS with composite tenant-bound FKs; tenant-bound definer functions replaced any need for a wider worker role (migrations 0006 to 0017, `DATABASE.md` 7.1). Formal closure of the ADR-003 3.1 verification item is not recorded in this sync** |
| 6 | Project identity from credential, not payload | Credential bound to (project, environment); payload tenancy fields validated or rejected; `SECURITY DEFINER` lookup for the pre-tenant path; key cache TTL and revocation lag documented | ADR-004 3.4; ADR-003 3.4; SDK-SPEC 2.2 | Resolved in documents |
| 7 | OTLP scope and thin SDK responsibilities | OTLP/HTTP only; tier 1 (logs; gauge, delta sum) Phase 3; tier 2 Phase 6; explicit unsupported list and mappings; SDK responsibilities, non-goals and behavior | ADR-005 3.2-3.3; SDK-SPEC | Resolved; **S-2 passed for tier 1** (generated decoders from a pinned `opentelemetry-proto`). **Tier 2 pending**. **Phase 3 (tasks 3.3, 3.3a, 3.14, 3.15): OTLP logs and metrics receiver built; the generated-decoder plan is superseded by a hand-written bounded decoder (`docs/OTLP-DECODER-DECISION.md`, `protobufjs` not installed); no payloads from official exporters are in the repository tests yet** |
| 8 | Evidence-pack-first AI, validation, provider abstraction, budgets | Collect, pack, synthesize (no tools), validate, persist; evidence ids; quote verification; provider interface and `FakeProvider`; token/cost/time/daily budgets; evaluation plan | ADR-006; AI-GOVERNANCE; PRD 4.6 | Resolved in documents (token counting and budget controls amended); **S-6 NOT passed; provider choice open (U-3)** |
| 9 | Canonical envelope and typed payloads | Envelope with client-supplied vs server-assigned fields; typed payloads and tables replace generic `events`; endpoints consolidated | ADR-005 3.1; SDK-SPEC 2.2-2.3; DATABASE 6 | Resolved in documents |
| 10 | Throughput targets, quotas, clock skew, tenant-aware URLs | Targets with reference environment; per-project and per-org quotas; clamp/reject/flag skew policy with rule lateness; `/orgs/{orgId}/...` convention and 404 on cross-org | ADR-004 3.6-3.8; PRD section 8; ARCHITECTURE 10 | Resolved in documents; numbers are proposals (A-8, A-9) validated in Phases 4 and 7 |
| 11 | Simplify repository | `apps/web`, `apps/api` (worker entrypoint), `packages/database`, `packages/shared`, `docs`; single justified addition `packages/sdk-node`; per-package triggers | ADR-001 3; PRD section 16 | Resolved; **U-11, U-13 and the package manager decided** (17 November 2026) |
| 12 | Portfolio-grade positioning | Explicit positioning statement, non-goal of competing with incumbents, depth-over-breadth rule | PRD 1.5; ADR-007 3.1 | Resolved in documents |

## 2. Cross-document consistency decisions made while resolving

| Topic | Decision | Documents updated |
|---|---|---|
| Inbox retention vs storage | 72 hours (not 7 days); idempotency table separate from partitioned inbox because uniqueness cannot span partitions | ADR-004, DATABASE, ARCHITECTURE, PRD |
| Event-level dedup limitation | Documented: holds for identical `occurred_at`; effective timestamp fixed at acceptance; request-level idempotency is primary | ADR-004 3.5, DATABASE A-3 |
| Grouping vs Phase 1 | **Superseded 17 November 2026 (owner scope change):** the Phase 1 walking skeleton includes minimal grouping (fingerprint v1 and `error_groups`; `group_id` set in Phase 1). The real-error corpus gate (S-7) stays in Phase 3. | PRD section 12, ADR-004 3.2, ADR-005 3.4, ADR-007, DATABASE, ARCHITECTURE 8, skill `nexus-ingestion` |
| Maintenance roles | `BYPASSRLS` gives no DDL rights; no general maintenance role gets `BYPASSRLS` or ownership; partition DDL via `nexus_maint`/`nexus_partitioner` (proposal, verification pending); tenant-id enumeration later moved to the id-only definer function of ADR-003 3.7 (`nexus_system` withdrawn on 18 November 2026 and never created) | ADR-003 3.1, DATABASE 2, SECURITY 9 |
| Token estimation | `chars/3.5` removed as a production strategy; provider-specific counting; budgets, cost limits, pricing and call limits are separate controls validated per model | ADR-006 3.4/3.4a, AI-GOVERNANCE 8 |
| Toolchain | pnpm 12.21.0 workspaces; Node.js >= 22.12 (validated with 24.16.0); PostgreSQL 16 or 17 | ADR-001 3, PRD 5.3 |
| RLS timing | Policies authored with each table from Phase 1 to avoid risky retrofits; Phase 2 completes roles, membership context, schema lint and the isolation suite | ADR-003 6, PRD section 12 |
| `SET LOCAL` vs `set_config` | Same transaction-local semantics; `set_config(..., true)` chosen because `SET LOCAL` cannot take bind parameters | ADR-003 3.2 |
| Alerts vs incident rules | One `rules` model; alerts are notifications | ARCHITECTURE 7, DATABASE 7 |
| Model-reported confidence | Not displayed; deterministic evidence-strength indicator instead until calibrated | ADR-006, AI-GOVERNANCE 7 |
| Removed PRD items | `/ingest/logs`, `/ingest/traces`, `project_id` payload field, `events`/`alert_rules`/`incident_events` tables, 99.9 percent target for the demo, WebSockets for the MVP | PRD section 0 |
| Phase additions beyond the requested phase lists | Rate limits/quotas in Phase 2; typed event expansion, OTLP tier 1, rules, logs, metrics, overview in Phase 3; deployment events in Phase 3 | PRD section 12 |

## 3. Spikes (time-boxed technical verification; outcomes recorded back into ADRs)

| ID | Question | Status (17 November 2026) | Evidence | Remaining |
|---|---|---|---|---|
| S-1 | Transactional pg-boss enqueue with Drizzle; retry/expiry/DLQ; throughput | **Passed** (pg-boss 17/17, custom poller 12/12, PG16 and PG17) | `technical-validation/S-1-PGBOSS-VALIDATION.md` | PgBouncer, heartbeat, retry jitter mapping, multi-instance, adapter beyond `send`, bloat, assembled load |
| S-2 | OTLP decoding and mapping | **Passed for tier 1** (27/27, official exporters, JSON/protobuf/gzip) | `S-2-OTLP-VALIDATION.md` | **Tier 2** (spans, exception mapping, histograms, cumulative sums), gRPC, Collector, exporter retry on `429` |
| S-3 | Drizzle + RLS, `withTenant`, non-owner roles | **Passed** (23/23, PG16 and PG17) | `S-3-RLS-VALIDATION.md` | PgBouncer, managed-service role limits, partition-owner split |
| S-4 | Log search indexing (tsvector GIN vs trigram vs bounded scan) | **Executed, evidence complete, NO decision** (task 3.4, `S-4-LOG-SEARCH-VALIDATION.md`, 1M and 5M rows, T0/T1/T2). Headline: with the planned FORCE RLS the planner did not use a `message` GIN index for ILIKE or tsvector `@@` (non-LEAKPROOF operators), so no candidate passes every threshold row with RLS on; with RLS off the GIN candidates answer in single-digit to tens of ms; T0 bounded scan 0.5 to 1.2 s per 24 h at 1M. Limits: laptop, shared machine, no superuser LEAKPROOF workaround tried. Gate 3.4a (owner decision) not taken. **Phase 3 shipped logs without text search**: structured filters only, bare text terms rejected with `text_search_unavailable`, no `message` index, no histogram route | - | Owner decision (FD-4, 3.4a) with the RLS finding in view, then task 3.14a |
| S-5 | Partition provisioning and retention | **Passed for the in-app job** (23/23, PG16 and PG17) | `S-5-PARTITION-VALIDATION.md` | **`pg_partman` and managed-service availability not evaluated**, partition-owner split |
| S-6 | Default LLM provider/model | **Partial, NOT passed** (pipeline 21/21 and mock adapters 11/11; 2 live tests skipped, no keys) | `S-6-LLM-VALIDATION.md` | Real-provider run: structured-output acceptance, provider token counts, latency/refusals, pricing; **U-3 stays open** |
| S-7 | Fingerprint v1 and corpus | **Passed at spike level** (12/12; 71 events, 65 real, self-authored). **Phase 3:** real-error corpus captured (task 3.5, 156 events, gated tier 144 of 156 events (92.3 percent, 50 groups, 0 over-merge, 0 over-split; agreement with implementer labels only); full corpus 127 of 156 events collision-free (81.4 percent), 26 over-merge pairs and 8 over-split pairs; the full corpus is NOT 100 percent accurate; 5 documented limitation findings F1 to F5; the 136 labels outside the 20-event sample have not received independent review) | `S-7-FINGERPRINT-VALIDATION.md`, `phase3-evidence/3.5.md` | Owner/lead review of the 20-event sample (open); frame depth; POSIX/TS/bundled stacks |
| S-8 | Module-boundary lint (added) | **Passed** (8/8) | `ARCHITECTURE-DECISIONS.md` | TypeScript/NestJS path aliases in the real workspace |

## 4. Open decisions

| ID | Decision | Default if unanswered | Needed by |
|---|---|---|---|
| U-1 | Authentication: thin custom implementation vs a library (for example Better Auth or Auth.js) | **DECIDED and implemented (Phase 2, ADR-008): thin custom layer on `node:crypto` (scrypt, hashed opaque sessions, Postgres throttling). The Phase 1 no-auth bypass was removed.** | Done |
| U-2 | Distributed rate limiting if more than one API instance is deployed | Single API instance for the MVP; in-process limits documented as approximate. **Phase 2 shipped in-memory buckets and quotas (INGEST-ADMISSION.md); still open for more than one instance** | Phase 7 |
| U-3 | Default LLM provider and model (PRD named OpenAI; Anthropic is equally feasible behind the abstraction) | **OPEN (owner, 17 November 2026): undecided until S-6 completes with a real provider** | Phase 5 start |
| U-4 | Demo before or after Phase 6 | After Phase 7; Phase 6 follows | Phase 6 planning |
| U-5 | pg-boss vs custom inbox poller | **DECIDED (owner, 17 November 2026): pg-boss primary; custom inbox poller documented fallback behind `IngestQueue`** (S-1 evidence) | Done |
| U-6 | Confirm API keys are bound to (project, environment) (A-1) | Environment-bound (implemented as such in the Phase 1 skeleton unless the owner objects) | Phase 1 start |
| U-7 | Cloud topology: single-AZ vs multi-AZ database, region | Single-AZ for the demo, documented risk | Phase 7 |
| U-8 | Retention and storage budget defaults (A-4) | As in DATABASE section 9 | Phase 3 |
| U-9 | Transactional email provider and sending domain | Local mail catcher in development; AWS SES in deployment | Phase 2 |
| U-10 | Monorepo tooling and module-boundary lint | **DECIDED (17 November 2026): pnpm 12.21.0 workspaces (Node.js >= 22.12, validated with 24.16.0; PostgreSQL 16/17); `dependency-cruiser` with a generated config (S-8). Pending: TypeScript/NestJS alias handling in the real workspace** | Done |
| U-11 | `packages/sdk-node` in the initial workspace | **DECIDED (accepted, 17 November 2026)** | Done |
| U-12 | Same-origin API access via rewrites/path routing; client data-fetching library | Same-origin; library chosen in Phase 1 | Phase 1 |
| U-13 | Existing empty `backend/` and `frontend/` folders vs `apps/api` and `apps/web` naming | **DECIDED (accepted, 17 November 2026): `apps/` layout; the empty folders are removed** | Done |

### 4.1 Phase 3 items opened or still open (19 November 2026 sync; none is decided by this document)

| ID | Item | Status | Owner / needed by |
|---|---|---|---|
| P3-1 | **Organization purge retention duration (task 3.17a, FD-6)**; also restore, audit-log retention for deleted organizations (`audit_logs` is preserved and the organization row stays as a tombstone), tombstone PII (name, slug), legal/PII erasure, backups | Mechanism built and **disabled** unless `NEXUS_ORG_PURGE_RETENTION_DAYS` (1..3650, no default) is set. "Purge immediately" would need the database floor changed | Owner |
| P3-2 | S-4 decision gate (3.4a, FD-4); histogram route; task 3.14a | Evidence done (3.4), decision not recorded (see S-4 row) | Owner decides after evidence |
| P3-3 | Owner/lead review of the 20-event sample in `packages/shared/test/fingerprint-corpus/review-checklist.md` | Open | Lead/owner |
| P3-4 | `GET /errors/:groupId` incident marker (`incident:{id,number,status}`, plan A3.5) and a producer for `correlate-error-group` | Not built; `errors` may not import `incidents` (module boundary). `activeIncidentOfGroup` is exported for whoever wires it | Lead (design decision) |
| P3-5 | Prefer an already-active incident for a group (A3 "correlation prefers X") instead of a second incident carrying only the firing link | Not built: a 3.9 engine test asserts the opposite; small change in `process-rule-firing.ts` plus that test | Lead |
| P3-6 | SDK slices release/previous_release at 200 and repository at 500; server limits are 128/128/256 | Open mismatch (`SDK-SPEC.md` section 3) | Lead / SDK owner |
| P3-7 | "New since deploy" badge in the errors UI; deployment link card shows "a service of this incident" instead of the service name | Not built | Web |
| P3-8 | Quota columns for logs and metrics (`quotas.monthly_logs`, `usage_counters.logs_accepted`, `monthly_metric_points`, `metric_points_accepted`) | Deferred; admission counts every event type against the shared event buckets and monthly events quota | Lead |
| P3-9 | `series_cardinality_exceeded` surfacing (counted and logged at write time only; not in the worker `processed` result, no metric, no audit) | Open | Lead |
| P3-10 | Email channel delivery through a real mail provider; `rotate-channel-keys` has no CLI trigger; per-organization webhook concurrency is per worker process | Unverified / open | Lead |
| P3-11 | `WORKER_QUEUES` pool selection (`ARCHITECTURE.md` section 3) is not implemented: one worker process consumes everything | Open (documentation now says so) | Lead |
| P3-12 | Real OTLP exporter captures (3.3 known gap) and tier 2 | Open | Phase 6 / lead |
| P3-13 | Load, latency and `kill -9` crash tests promised by several acceptance lists (incident visibility p95 3 s, list p95 for 1,000 deployments, ingest throughput, real worker process crash) | Not measured; covered by transaction-level rollback and redelivery tests | Phase 4 / 7 |

## 5. Assumptions register

| ID | Assumption | Defined in |
|---|---|---|
| A-1 | Keys bound to (project, environment); environment from credential | ADR-004 3.4; DATABASE 11 |
| A-2 | UUIDv7 generated in the application | ADR-002; DATABASE 11 |
| A-3 | Effective `occurred_at`/`event_id` fixed at acceptance; event-level dedup limited to identical `occurred_at` | ADR-004 3.5 |
| A-4 | Retention defaults: inbox 72 h, errors 30 d, logs 7 d, metrics 30 d | DATABASE 9, 11 |
| A-5 | `organization_id` denormalized onto every tenant table | ADR-003; DATABASE 11 |
| A-6 | Engineers have organization-wide permissions in the MVP | SECURITY 4; DATABASE 11 |
| A-7 | "Detected" is a rule firing, not an incident status | ARCHITECTURE 7.3 |
| A-8 | Numeric limits and defaults (payload sizes, quotas, rates, budgets) are proposals | ADR-004; SDK-SPEC 2; ADR-006 |
| A-9 | Reference environment (API 2 vCPU, worker 2 vCPU, PostgreSQL 4 vCPU / 16 GB) and storage-size estimates | ADR-004 3.8; DATABASE 10 |
| A-10 | OTLP-to-envelope mappings (`service.version` to release, severity mapping, ignored `deployment.environment`) | ADR-005 3.2 |
| A-11 | Email via a transactional provider with a local mail catcher in development; no inbound email | SECURITY 3 (to be confirmed in Phase 2) |
| A-12 | Solo developer, about 30 focused hours per week, no external blockers | ADR-007 3.4 |
| A-13 | Error groups are per service (not per project) | ARCHITECTURE 8.2; DATABASE 6.3 |

## 6. Remaining risks

| Risk | Impact | Mitigation / owner |
|---|---|---|
| pg-boss operational pitfalls in production (default `maintenanceIntervalSeconds` is hours so crashed-worker jobs are not recovered; default polling caps throughput; adapter validated for `send` only) | Stuck jobs, low throughput | Explicit configuration and monitoring (ADR-004 3.9); recovery test in the repo; custom poller fallback behind `IngestQueue` |
| Partition maintenance ownership split (`nexus_maint`/`nexus_partitioner`) is unproven | DDL boundary could fail or be too broad | Repository test as `nexus_maint`/`nexus_app`/`nexus_worker` (ADR-003 3.1; `nexus_system` was withdrawn); fallback: owner-role membership via deploy tooling |
| Blocking partition `DROP` or a missing partition stalls or breaks ingestion | Ingestion stalls (about 2 s per blocked drop in the spike) or poison batches | `DETACH ... CONCURRENTLY` + `lock_timeout` + `FINALIZE`, pre-provisioning at least today+2, partitions-ahead alert (ADR-002) |
| Token/cost budgets inconsistent per model; no real-provider evidence (S-6 not passed) | AI runs refused or truncated; wrong provider choice | Provider-specific counting, per-model validation, complete S-6 before U-3 (ADR-006) |
| Untested infrastructure paths: PgBouncer, `pg_partman`, OTLP tier 2, assembled-system load, S-4 | Surprises late in the project | Scheduled in Phases 3, 4, 6, 7; remain listed as pending |
| Postgres as queue, OLTP and telemetry store shares resources | Ingest bursts degrade dashboards | Pool budgets, timeouts, admission control, extraction triggers; load tests in Phase 4 and 7 |
| In-process rate limiting is approximate with more than one API instance | Limits exceeded | Single instance for MVP; U-2 (see SECURITY 4.3 for the other Phase 2 limitations: DevMailer, trust proxy, per-IP unauthenticated gate, 30 s revocation window, verify-link scanners) |
| Event-level dedup limitation (A-3) | Rare duplicates from custom clients that omit idempotency keys and send skewed timestamps | SDK always sends keys; OTLP derives keys; documented |
| Phase 3 scope (largest phase) | Schedule slip | Contingency cuts in ADR-007; 25 percent overrun rule. **Phase 3: tasks 3.1 to 3.17 have evidence (3.18 does not); the cut that actually happened is logs without text search** |
| Corrective-migration noise and forward-only rule (Phase 3) | Four corrective migrations (0006 fix, 0009, 0016, 0017) and one recorded edit of an applied file (0014, dev database only) | Documented in `DATABASE.md` 7.1; a squash is possible only before a shared database applied them |
| Org purge deletes through partition parents per tenant (Phase 3) | A very large tenant is batch-bounded but not instant; pg-boss job rows of a purged organization are not scanned or deleted | Load-test note in `phase3-evidence/3.17.md`; gate fails open and caches a live verdict 5 s |
| Fingerprint quality on real-world errors | Over-merge or over-split noise in incidents | **Real-error corpus from the demo services is a Phase 3 gate**; **Phase 3: captured (156 real errors) and gated tier 144 of 156 events (92.3 percent) agrees with implementer-assigned labels (0 over-merge, 0 over-split) while the full corpus is 127 of 156 collision-free (81.4 percent) with 26 over-merge and 8 over-split pairs; the 136 labels outside the sample are not independently reviewed; the five known limitations F1 to F5 (promise without `await`, frameless `fetch failed`, line numbers ignored, `Timeout._onTimeout`, caller-sensitive over-split) remain real over-merge or over-split sources in production**; owner review of the sample open (P3-3); documented limitations L1-L4/J1; version bump policy |
| RLS correctness depends on tests running as the right role | False confidence if tests run as owner | Schema-lint gate; role assertions in test setup |
| Valid citation is not a correct inference | Misleading AI conclusions | Evaluation, facts-vs-hypotheses UI, human review, no confidence claims |
| Pattern-based redaction misses secrets | Secret reaches storage or provider | Layered redaction, customer guidance, provider review |
| Provider data handling unreviewed | Compliance exposure with real data | Review before any real customer data (AI-GOVERNANCE 5) |
| Storage growth at the target rate | Cost and disk exhaustion | Capacity target is a load-test profile, quotas, retention, partition drops (DATABASE 10) |
| Solo-developer schedule | Timeline risk | Honest estimate, revisit at phase exits |
| Version drift of fast-moving libraries (Drizzle, pg-boss, Next.js, NestJS) | Breakage | Pin exact versions; deliberate upgrades |

## 7. Documents delivered in this revision

`nexus-prd.md` (v1.2), `docs/ARCHITECTURE.md`, `docs/adr/ADR-001` to `ADR-007` (amended 17 November 2026), `docs/DATABASE.md`, `docs/SDK-SPEC.md`, `docs/AI-GOVERNANCE.md`, `docs/SECURITY.md`, this file, `docs/technical-validation/` (spike reports), and the preserved original `docs/archive/nexus-prd-v1.0.original.md`. Eight project skills exist in `.claude/skills/` (`nexus-tenancy`, `nexus-ingestion`, `nexus-ai-governance`, `nexus-api-conventions`, `nexus-test-matrix`, `nexus-failure-lab`, `nexus-dod-review`, `nexus-sdk`); each carries the current validated status and its remaining pending items.

## 8. Next implementation task

(Phase 3 sync note, 19 November 2026: items 1 and 2 below are long done; Phases 1 and 2 are complete and Phase 3 tasks 3.1 to 3.17 are implemented with evidence; 3.4a (owner decision) and 3.18 are not done. The next steps are the Phase 3 gates and the open items in section 4.1. The list below is kept as the original 17 November record.)


1. (Done 17 November 2026) The cheap open decisions U-10, U-11, U-13 and the package manager are decided; spikes S-1, S-2 (tier 1), S-3, S-5, S-7 (spike level) and S-8 passed.
2. Build the Phase 1 walking skeleton (PRD section 12): Node SDK to ingestion API (project API key) to the pg-boss durable queue to the worker to tenant-scoped persistence to error grouping (fingerprint v1) to the dev-only Errors dashboard, with non-owner isolation and idempotency tests.
3. Keep the pending list (S-4, PgBouncer, `pg_partman`, OTLP tier 2, assembled-system load, partition-owner split, retry jitter mapping, heartbeat, S-6/U-3, the Phase 3 real-error corpus) visible; when any item is executed, update its ADR, this file, and the affected skills together.
