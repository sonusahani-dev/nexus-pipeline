# NEXUS Architecture

- **Status:** Approved baseline v1.2 (owner, 17 November 2026), **amended after technical validation** (S-1, S-2 tier 1, S-3, S-5, S-7 spike level, S-8 executed and passing; S-6 partial and **not passed**; U-3 undecided). Items marked (assumption) or (open) remain unverified. Pending: S-4, PgBouncer, `pg_partman`, OTLP tier 2, assembled-system load testing, partition-owner split verification, retry jitter mapping, pg-boss heartbeat.
- **Phase 3 sync (19 November 2026, task 3.19):** sections 3, 4.1, 6, 7, 10 and 12 were updated to describe what Phase 3 built (evidence: `docs/phase3-evidence/`; route and contract delta: `docs/PHASE3-API-CONTRACT-CHANGES.md`). Statements that could not be verified against code are marked **(unverified)**. The Phase 3 integration gates (3.18) had no evidence file when this sync was written; the S-4 evidence (3.4) exists but the owner decision (3.4a) is not recorded.
- **Date:** 17 November 2026
- **Companions:** `nexus-prd.md`, `adr/ADR-001` to `ADR-007`, `DATABASE.md`, `SDK-SPEC.md`, `AI-GOVERNANCE.md`, `SECURITY.md`, `REVIEW-RESOLUTION.md`

This document describes **how** NEXUS is built. The PRD describes **what** and **why**; ADRs record **why a decision was made and what it costs**. Where this document and an ADR disagree, the ADR wins and this document must be corrected. Items marked **(assumption)** or **(open)** are not decided; they are tracked in `REVIEW-RESOLUTION.md`.

## 1. Purpose and scope

NEXUS is a portfolio-grade, product-shaped AI production-incident intelligence platform (ADR-007). This document covers runtime topology, module structure, data flows, rule and incident mechanics, error grouping, capacity, API conventions, observability, deployment sketch, failure modes and testing architecture. It does not specify exact database columns (`DATABASE.md`), the SDK wire contract (`SDK-SPEC.md`), AI governance (`AI-GOVERNANCE.md`) or threat model (`SECURITY.md`).

## 2. System context

```mermaid
flowchart LR
  subgraph Customer["Customer environment"]
    APP[Node.js application]
    SDK["@nexus-monitor/node (thin SDK)"]
    OTEL[Any OpenTelemetry exporter]
    CI[CI/CD pipeline]
    APP --- SDK
  end
  SDK -- "HTTPS /api/v1/ingest/events" --> API
  OTEL -- "OTLP/HTTP /api/v1/otlp/v1/*" --> API
  CI -- "deployment events" --> API
  subgraph NEXUS
    WEB[Next.js web app]
    API[API: NestJS HTTP entrypoint]
    WRK[Workers: NestJS worker entrypoint]
    PG[(PostgreSQL)]
    API --- PG
    WRK --- PG
  end
  USER[Engineer browser] --> WEB --> API
  WRK -- "synthesis call (redacted evidence pack)" --> LLM[LLM provider]
  WRK -- "email / webhook" --> NOTIF[Notification targets]
  WRK -. "Phase 6" .-> GH[GitHub / Slack]
```

Trust boundaries: (1) public internet to API, (2) tenant to tenant (inside one database), (3) NEXUS to LLM provider, (4) NEXUS to customer-controlled webhook URLs (SSRF boundary).

## 3. Deployables and runtime topology

| Deployable | Entrypoint | Scales on | Notes |
|---|---|---|---|
| `web` | Next.js server | Request count | No database access; calls API |
| `api` | `apps/api/src/main.ts` | Request rate | HTTP: dashboard API, ingestion, OTLP |
| `worker` | `apps/api/src/worker.ts` | Queue depth/lag | Same image as `api`; pools chosen by `WORKER_QUEUES` |
| PostgreSQL | managed | vertical first | OLTP, queue (pg-boss), telemetry |

Worker pools (one image, selected by configuration):

| Pool | Queues | Concurrency (proposed) | Isolation purpose |
|---|---|---|---|
| `ingest` | `process-ingest-request` | high | Highest priority; must not be starved |
| `rules` | `evaluate-rules`, `rule-fast-path` | medium | Detection |
| `notify` | `deliver-notification` | medium | Outbound I/O with timeouts |
| `ai` | `run-investigation` | low (1-2) | Slow, externally dependent, memory-heavy |
| `maintenance` | partition provisioning and retention (`nexus_maint` pool), reconciliation, sweepers (tenant ids from the id-only tenant-listing function, ADR-003 3.7, called as `nexus_worker`; no `BYPASSRLS` role exists) | 1 | Also runs pg-boss supervision/maintenance with an explicit `maintenanceIntervalSeconds` (ADR-004 3.9); the partition job uses its own pool and credentials (ADR-003 3.1) |

**As built (Phase 3):** pool selection by `WORKER_QUEUES` is **not implemented** (no such variable exists in `apps/api/src`). `apps/api/src/worker.ts` composes one `WorkerModule` (6.1) and a single worker process consumes every registered queue and runs every periodic task; the pool table above is the intended split, not current behavior. Queue definitions (retry limit, backoff, expiry, polling, concurrency) are the static table in `apps/api/src/modules/platform/job-queues.ts`; the ingest queue keeps its own definition in `queue.ts`.

Local development: `docker-compose.yml` with PostgreSQL only (Phase 1). All pools may run in one worker process locally. Toolchain: **pnpm 12.21.0 workspaces, Node.js >= 22.12 (validated with 24.16.0), PostgreSQL 16 or 17** (ADR-001).

## 4. Module structure

Defined in ADR-001 section 5 (module map and allowed-dependency matrix). Summary: `platform`, `identity`, `tenancy`, `catalog`, `ingest`, `telemetry`, `errors`, `logs`, `metrics`, `deployments`, `rules`, `incidents`, `notifications`, `ai`, `integrations` (`logs`, `metrics` and `deployments` are explicit modules since the 18 November 2026 amendment; `telemetry` dispatches to their public write interfaces). Module public APIs are service interfaces and domain-event types; cross-module reactions run as queue jobs. Lint-enforced boundaries (`dependency-cruiser`, config generated from the ADR-001 matrix, `err` reporter in CI) are a Phase 1 deliverable.

### 4.1 Phase 3 modules as built

All modules live in `apps/api/src/modules/`. Feature modules use a worker-safe split: a controller-free module (providers, job handlers, writers; loaded by both entrypoints) and a separate `*ApiModule` or `*ReadModule` carrying controllers, which needs `DB_APP` and is loaded by `AppModule` only. The worker composition therefore never needs HTTP guards.

| Module | What it contains | Notes |
|---|---|---|
| `rules` | Rules CRUD; dry run `POST /rules/:id/test` (read-only transaction, 5 s statement timeout, 10 per minute per organization, per-process limiter); evaluators (`error-count`, `metric`, a `deployment_failed` stub that reports `deployment_evaluation_unavailable` in the dry run); fast-path helpers and the `rule-fast-path` handler; scheduled evaluation (`RuleSweeper` every 30 s, `evaluate-rules` handler); `org-deletion` participant `rules`; `CHANNEL_EXISTENCE` port | The worker owns `rule_state`; the API role may only DELETE it (migration 0009) so a changed rule restarts from `ok` |
| `incidents` | Lifecycle engine `process-rule-firing`; `incident-core` (the only code that writes `incidents.status`, using the shared `TRANSITIONS` table); 15 lifecycle routes; `rule-notify` and `incident-domain-event` producers | Per-(project, environment) `pg_advisory_xact_lock`, unique `origin_dedup_key` and a per-incident `version` give idempotent creation and optimistic concurrency |
| `incidents/dependencies` | Declarations, graph API, inference jobs (`infer-service-dependencies`, `prune-service-dependencies`), public reader `effectiveDependencies` | Sources: `peer.service` attribute (directed) and trace co-occurrence (undirected). Effective edge = active AND (declared OR (observed_count >= 3 AND last observation within 7 days)) |
| `incidents/correlation` | Deterministic correlator `correlator_version=1` (C1 same trace over C2 one-hop effective dependency; no AI; time proximity never attaches), `attachSubject`, handlers `correlate-error-group`, `correlation-sweep`, `link-deployment`, link endpoints | Runs inside the incident-engine transaction for error-group firings; the 60 s `correlation-sweep-tick` covers groups that fire no rule. No producer of `correlate-error-group` exists (handler is idempotent and ready) |
| `errors` | Group status API `PATCH /errors/:id`; regression flip (once per resolve cycle, 60 s grace); `first_seen_release` / `last_seen_release`; `ErrorEvidenceReader` | The fast-path producer hook lives in `TelemetryService.storeErrorEvents`, in the same tenant transaction as the group write |
| `logs` | `LogWriter` (kind `log`), `GET /logs`, `GET /logs/:id`, query DSL, HMAC-bound keyset cursor, 7 day retention | No text search and no `message` index (S-4 gate open): text terms parse but are rejected with `text_search_unavailable`. No histogram route |
| `metrics` | `MetricWriter` (kind `metric`), series identity, 500-series per-project cap (writer plus database trigger), `GET /metrics/series`, `GET /metrics/query`, public `MetricsReader.aggregate` (used by the `metric_threshold` evaluator), 30 day retention | Gauge and delta sum only; no PromQL; no arithmetic between series |
| `deployments` | `DeploymentWriter` (kind `deployment`), CI adapter `POST /ingest/deployments`, read API (`/deployments`, `/deployments/:id`, `/deployments/:id/impact`, `/releases`), `DeploymentCorrelator` (`suspects`, `introducedBy`), impact computation | Append-only table; "association by time and release, not causation" |
| `notifications` | Channels (webhook, email) and per-rule links, SSRF-validated webhook sender, HMAC signer, delivery state machine (`deliver-notification`), routing consumers of `rule-notify` and `incident-domain-event`, stuck-delivery recovery, delivery purge, `rotate-channel-keys` job, `org-deletion` participant `channels` | Ciphertext is write-only for the API role; only the worker decrypts |
| `ingest/otlp` | OTLP/HTTP receiver for logs and metrics (protobuf and JSON), hand-written bounded decoder, mapper (A-10), response writer | Decision record: `docs/OTLP-DECODER-DECISION.md` (`protobufjs` is not used) |
| `tenancy/purge` | `purge-organization` handler, per-table steps (29), finder, config | **Disabled unless `NEXUS_ORG_PURGE_RETENTION_DAYS` is set.** The retention duration is an open owner decision (3.17a) |
| `platform` additions | `crypto.ts` (AES-256-GCM envelope with key ring), `org-gate.ts` (`DeletedOrgGate`), `job-queues.ts`, `jobs.ts` (`JobHandlerRegistry`, `PeriodicTask`, `PgBossJobSender` with transactional send), `poison.ts` (`PoisonError`), mail kinds `incident_notification` and `channel_test` | The worker runner drains jobs of soft-deleted organizations before any handler except `purge-organization`; the gate fails open on its own error (logged) |

Telemetry dispatch: `telemetry/register-writers.ts` registers the `log`, `metric` and `deployment` writers at module init, so those event types are **enabled** in every process that loads `TelemetryModule` (API and worker). `process-request.ts` dispatches each stored event by `eventType` through the `EventWriterRegistry`; an unknown type, or a type with no registered writer, is a poison event.

## 5. Data flow: ingestion to incident

```mermaid
sequenceDiagram
  participant S as SDK / OTLP exporter
  participant A as API (ingest module)
  participant DB as PostgreSQL
  participant Q as pg-boss (same DB)
  participant W as Worker (ingest pool)
  participant R as Rules / Incident modules

  S->>A: POST batch (Bearer key, Idempotency-Key)
  A->>A: authenticate key (cached), validate, admission control
  A->>DB: BEGIN; insert ingest_requests; enqueue job; COMMIT
  A-->>S: 202 {request_id, accepted, rejected[]}
  Q->>W: process-ingest-request {id, organization_id}
  W->>DB: BEGIN (withTenant)
  W->>DB: insert typed rows ON CONFLICT DO NOTHING
  W->>DB: upsert error_groups from newly inserted rows only
  W->>Q: enqueue fast-path jobs (same transaction)
  W->>DB: set processed_at; COMMIT
  Q->>R: rule fast-path / scheduled evaluation
  R->>DB: rule_firings, incidents, incident_events, incident_links, notification_deliveries
```

Key properties (details in ADR-004): acceptance equals commit; at-least-once with idempotent consumers; no ordering assumptions; request is the queue unit; replay from `ingest_requests` within 72 hours.

## 6. Queues and background jobs

Queues as defined in code (`platform/job-queues.ts`; every queue has a `<name>-dlq` where a `PoisonError` goes on its first failure; "retry/expiry" are `retryLimit` / `expireInSeconds`, backoff is exponential, pg-boss jitter is not proven, ADR-004 3.3):

| Queue | Producer | Trigger | Consumer | Retry / expiry | Idempotency |
|---|---|---|---|---|---|
| `process-ingest-request` | ingest API (same tx) | Each accepted request | telemetry `process-request` | Phase 1 definition (`queue.ts`) | `processed_at` check plus `ON CONFLICT` inserts |
| `rule-fast-path` | `TelemetryService.storeErrorEvents` (new group, regression flip) and `DeploymentWriter` (new `failed` deployment), same tx | Newly inserted group, flip, failed deployment | `rules` `RuleFastPathHandler` | 5 / 60 s | Structural (group inserted once, conditional flip once per cycle) plus `rule_firings` UNIQUE `(org, rule, dedup_key)`; `singletonKey` set but not a uniqueness guarantee |
| `evaluate-rules` | `RuleSweeper` (periodic, 30 s) | One job per organization with scheduled rules, `singletonKey eval:{org}`, `singletonSeconds 30` | `EvaluateRulesHandler` | 2 / 60 s | `rule_state` row lock, firing dedup key `{env}:sched:{floor(tick/cooldown)}` |
| `process-rule-firing` | fast-path and evaluate handlers (same tx, only when the firing row was inserted) | A new `rule_firings` row | incident engine | 8 / 120 s | `incidents_origin_uq`, event `dedup_key`, unique links, advisory lock |
| `correlate-error-group` | none (handler only) | n/a | correlation | 5 / 60 s | Idempotent; skips groups already active in an open incident |
| `correlation-sweep` | periodic `correlation-sweep-tick` (60 s), `singletonKey cs:{org}` | Organizations from `list_rule_tenants()` | correlation | 2 / 120 s | Bounded to 200 groups per run |
| `infer-service-dependencies` | periodic `infer-service-dependencies-sweep` (5 min) | Organizations from `list_dependency_tenants()` | dependencies | 2 / 120 s | Per-edge watermark, `pg_try_advisory_xact_lock` per (org, project) |
| `prune-service-dependencies` | periodic `prune-service-dependencies-sweep` (hourly, 23 h singleton window) | Same tenant listing | dependencies | 2 / 120 s | Batched delete of stale observed-only edges |
| `rule-notify` | incident engine (same tx), only when `actions.notify` is an object | A firing | `notifications` routing | 8 / 120 s | `singletonKey rn:{firingId}`, delivery `UNIQUE (org, channel, dedup_key)` |
| `incident-domain-event` | incident engine (same tx), only for notifiable event kinds | created, reopened, severity raised to critical/high, resolved, assigned | `notifications` routing | 8 / 120 s | `singletonKey ide:{eventId}`, delivery dedup key |
| `deliver-notification` | routing (same tx as the delivery row), re-enqueued with delay for retries | Delivery row created | `notifications` deliver handler | **0** (own state machine, max 7 attempts) / 45 s | Row lock `FOR UPDATE SKIP LOCKED`, compare-and-set on `(state, attempts)`, delivery id as `X-Nexus-Delivery-Id` |
| `rotate-channel-keys` | none (job only, no CLI trigger) | Operator-enqueued | notifications maintenance | 1 / 300 s | Re-seals ciphertext under the current key id |
| `link-deployment` | `DeploymentWriter` (same tx) for new `failed`, `rolled_back`, `succeeded` deployments | New deployment row | correlation | 5 / 60 s | `singletonKey ld:{org}:{deploymentId}`, unique link, tombstones respected |
| `purge-organization` | periodic `org-purge-sweeper` (5 min) | Soft-deleted organizations past retention (**disabled when `NEXUS_ORG_PURGE_RETENTION_DAYS` is unset**) | tenancy purge | 5 / 300 s | Resumable batches, per-organization advisory lock, stamp last |
| `run-investigation` | not built (Phase 5) | n/a | n/a | n/a | One active investigation per incident (partial unique index, planned) |

Other periodic work (not queues): `recover-notification-deliveries` (60 s, re-enqueues stuck deliveries from a definer function), `purge-notification-deliveries` (hourly), partition provisioning and retention (every 10 min, `nexus_maint` pool, now covering `error_events`, `ingest_requests`, `log_records`, `metric_points`), idempotency-key purge and expired identity data purge (every 15 min).

Jobs carry ids and `organization_id`, never telemetry content (exceptions: `deliver-notification` rows store the exact signed payload in `notification_deliveries.payload`, ids and short labels only, not in the job). Handlers begin with `withTenant` (ADR-003). Job payloads are validated on receipt with strict schemas; a malformed payload or an organization with no visible rows is a `PoisonError` (dead-letter on first failure) or a quiet no-op as documented per handler.

### 6.1 Worker composition

`WorkerModule` imports `JobsModule`, `WorkerMailModule`, `ErrorsModule`, `TelemetryModule`, `LogsModule`, `MetricsModule`, `DeploymentsModule`, `RulesModule`, `IncidentsModule` (which loads `DependencyJobsModule` and `CorrelationJobsModule`), `NotificationsModule` and `OrgPurgeModule`. Feature modules register handlers and periodic tasks in the `JobHandlerRegistry`; `WorkerService.start` then calls `boss.work` for each registered handler (`perJobResults: true`) and a `setInterval` per periodic task (never overlapping within one process; tasks must be safe on several workers). Before every handler (and before the ingest consumer) the runner asks `DeletedOrgGate`; jobs of soft-deleted organizations are completed without running the handler, except `purge-organization`. Connections: `nexus_worker` pool (max 10), `nexus_maint` pool (max 2), pg-boss (max 6). `WorkerMailModule` (global) binds `MAILER` in the worker with the same transport selection as the API, so email channel deliveries can run there (the 3.13 evidence note that the worker had no mailer is superseded by this module; end-to-end delivery through a real SMTP provider is **(unverified)**).

## 7. Rules, alerts, incident lifecycle and correlation

### 7.1 One rule model

The PRD's separate "incident rules" (P0) and "alert rules" (P1) are a single mechanism. A **rule** has a condition and one or more actions.

| Field (conceptual) | Notes |
|---|---|
| `condition_type` | Enumerated, see below |
| `params` | Validated JSON per condition type (Zod), versioned |
| `window_seconds`, `eval_interval_seconds` | Evaluation window; interval ≥ 30 s |
| `severity` | Critical/High/Medium/Low for incidents opened by this rule |
| `correlation_scope` | `rule`, `service` (default) or `project` |
| `cooldown_seconds` | Minimum time between repeated signals while firing (default 300) |
| `actions` | `open_incident` and/or `notify` (channels) |
| `enabled`, scoping (project, optional service, optional target environments; no environments = all environments of the project) | A rule belongs to a project (owner decision 18 November 2026, plan FD-1) |

Condition types:

| Condition | Phase | Notes |
|---|---|---|
| `error_count_threshold` | 3 | Error events (optionally by service, group, severity) ≥ N in window |
| `new_error_group` | 3 | Fast-path; fires when a group is created |
| `error_regression` | 3 | Fast-path; fires when a resolved group reoccurs |
| `metric_threshold` | 3 | Gauge or delta-sum aggregate (avg/max/min/sum) crosses threshold with minimum points in window |
| `deployment_failed` | 3 | Deployment event with status `failed` |
| `log_count_threshold` (log DSL) | P1 | Not in MVP |

`error_rate` (failed/total requests) is available only where request-total metrics are sent; it is expressed as a `metric_threshold` over a customer-defined ratio metric, not computed implicitly.

An **alert** is a notification emitted by a rule (`notify` action) or by incident events (e.g., Critical incident created). There is no separate alert entity or engine.

### 7.2 Evaluation

- **Scheduled path:** a maintenance sweeper (the id-only tenant-listing definer function of ADR-003 3.7; there is no system role) enqueues one `evaluate-rules` job per organization every 30 s with a singleton key to prevent overlap. The handler runs under `withTenant`, evaluates each enabled rule's window **per matching environment** using `occurred_at` with 120 s of allowed lateness, and updates `rule_state` (one row per rule x environment; firing dedup keys include the environment id).
- **Fast path:** `new_error_group` and `error_regression` jobs are enqueued by the ingest worker (`TelemetryService.storeErrorEvents`) in the same transaction as the group change; `deployment_failed` is enqueued by the deployment writer for a newly inserted `failed` deployment. The `rule-fast-path` handler re-validates scope from the rows (never from the payload), applies service and environment targeting, inserts the `rule_firings` row (dedup key `{env}:new_error_group:{group}`, `{env}:regression:{group}:{regressed_at ms}`, `{env}:deployment_failed:{id}`), updates `rule_state` and enqueues `process-rule-firing`.
- **Scheduled evaluation details (as built):** a tick at most 120 s behind the clock is evaluated at the tick, later ticks use the current time (past windows are never replayed); per (rule, environment) the handler locks the `rule_state` row, evaluates inside a savepoint (a failing rule is counted and retried next tick, others proceed) and applies the state machine; bounded to 500 pairs and 20 s per job. A `metric_threshold` with no data or fewer than `min_points` points gives no verdict (only `last_evaluated_at` changes). A flap back into `firing` within the same cooldown bucket is suppressed by the dedup key (documented design consequence). A `rule_state` row older than `rules.updated_at` is treated as fresh `ok`.
- **Hysteresis:** a rule moves `ok → firing` when its condition is true; it returns to `ok` after the condition is false for 2 consecutive evaluations. While `firing`, repeated signals are recorded at most once per `cooldown_seconds`.
- **No auto-resolve in the MVP:** a cleared condition adds a timeline note; resolution is a human action.

### 7.3 Incident lifecycle

"Detected" is not an incident status. It is a **rule firing**, recorded in `rule_firings`. Incident statuses:

`triggered → investigating → identified → mitigating → resolved → postmortem`

| From | Allowed to |
|---|---|
| triggered | investigating, resolved (requires resolution type) |
| investigating | identified, mitigating, resolved |
| identified | investigating, mitigating, resolved |
| mitigating | investigating, resolved |
| resolved | postmortem, investigating (reopen) |
| postmortem | terminal (new incident for recurrences) |

- Resolution requires `resolution_type` (`fixed`, `mitigated`, `false_positive`, `duplicate`, `no_action`) and a resolution note.
- Every transition writes an `incident_events` row (the timeline; the earlier design name `incident_timeline` was not used) with actor (user, rule, system or AI-run) in the same transaction, and is validated server-side. `incident_events` is append-only (no UPDATE/DELETE/TRUNCATE for any role; trigger).
- Severity can be raised automatically (max of attached signals, escalate-only) but is lowered only by a human.
- Mutations take the incident row `FOR UPDATE`, require `expected_version` (409 `version_conflict`), write one event and one audit row, and enqueue `incident-domain-event` only for notifiable kinds (created, reopened, severity raised to critical or high, resolved, assigned), all in one transaction. Only `incident-core.ts` writes `incidents.status` (the 12 allowed edges of `TRANSITIONS`; asserted by a test that scans the module).
- Triage severity proposed by the system is rule-based; AI suggestions never set severity (ADR-006).

### 7.4 Correlation

On a rule firing with `open_incident`:

1. Compute `correlation_key = project_id : environment_id : scope_value` (scope per rule).
2. If an incident with that key exists in a non-resolved, non-postmortem status and its last signal is within the **correlation window (30 min)**: attach the signal (and update the timeline).
3. Else if an incident with that key was **resolved within the reopen window (60 min)**: reopen it (status `investigating`), timeline entry "reopened by <rule>".
4. Else create a new incident in `triggered`.

As built, the engine's decision order is: (1) attach to an open incident with the same `correlation_key` whose `last_signal_at` is within 30 min; (2) reopen a resolved incident (`fixed` or `mitigated` only, resolved within 60 min; not from `postmortem`, not `false_positive`/`duplicate`/`no_action`); (3) for an error-group firing, run the deterministic correlator in the same transaction and lock (C1 same trace within 15 min over C2 one-hop effective dependency within 10 min; ties broken by highest severity then lowest incident number; evidence stores ids and timestamps only); (4) create. `incidents.origin_dedup_key` is `{ruleId}:{firing dedup key}` (the bare firing key would collide for two rules on one group). An error group has at most one active link to an open incident (`attachSubject` returns `active_elsewhere` instead of linking twice); a link removed by a human is a tombstone that no engine path re-adds. Deployments are linked by the `link-deployment` job (open incidents of the same project and environment opened within 60 min after the deployment).

Suppression: an incident may be suppressed until a time (max 24 h); signals are recorded but no notifications are sent. Incident merging is P1.

## 8. Error grouping (Node.js only)

**Normative for ADR-005.** Any change to the algorithm increments `fp_version`; existing groups keep their version and are not silently regrouped.

### 8.1 Inputs (from the SDK, already parsed)

`type` (error class name), `message`, `frames[]` ordered innermost first, each with `function`, `module` or `filename`, `lineno`, `colno`, `in_app`. SDK rules for `in_app`: **true only if the frame has a line number**, its path does not contain `node_modules/` and does not begin with `node:` (pseudo-frames such as `at async Promise.any (index 0)` and `(<anonymous>)` have no line/column and are never in-app; S-7 finding). SDK strips absolute directory prefixes relative to `rootDir` (**defaults to `process.cwd()`**), drops `file://`, converts backslashes to `/` and removes query strings.

**Phase placement:** minimal grouping (this section's algorithm and the group upsert) ships in the **Phase 1** walking skeleton; the corpus in 8.4 and its real-error seeding remain a **Phase 3 gate**.

### 8.2 Fingerprint v1

1. If the event carries an explicit `fingerprint[]` override, the group key uses those strings verbatim with `fp_version = "custom"`.
2. Otherwise build a canonical string from the following lines joined by `\n`:
   - `v1`
   - `type` (default `Error` if absent)
   - Frame lines: take up to the first **5 in-app frames**; if there are none, the first **3 frames** of any kind; each line is `normalized_path:normalized_function`. **Line and column numbers are excluded** (they change with every edit).
   - If there are no frames at all, one line with the **normalized message template** (below).
3. `fingerprint = sha256(canonical string)` (hex).
4. The **group key** is `(project_id, environment_id, service_id, fingerprint)` (assumption A-13: groups are per service; "affected services" is aggregated at the incident level).

Function-name normalization: strip leading `async `, `new `, `Object.`, `Module.`, `Function.`; strip trailing ` [as alias]`; empty, `<anonymous>` or `?` becomes `<anonymous>`; truncate at 120 characters.

Message template normalization (used for the no-frames fallback and for log clustering, shared with AI collectors): replace UUIDs with `<uuid>`, ISO-8601 timestamps with `<ts>`, hex strings of 8 or more characters with `<hex>`, IPv4/IPv6 with `<ip>`, emails with `<email>`, URLs reduced to scheme+host+path with query removed, quoted strings with `<str>`, and any remaining digit runs with `<n>`; collapse whitespace; truncate to 200 characters.

When frames are present the **message is deliberately excluded**, so `Database connection timeout after 5000ms` and `...after 3000ms` group together (the message of the latest event is displayed).

### 8.2a Documented limitations of v1 (S-7; asserted in tests so this stays true)

- **L1:** errors with no in-app frames (for example `ECONNREFUSED` from `node:net`) from different callers share one fingerprint (over-merge).
- **L2:** two anonymous callbacks inside the same enclosing function share a fingerprint (over-merge).
- **L3:** if `rootDir` is unset, absolute paths differ per deployment (over-split; hence the `process.cwd()` default).
- **L4:** minified or bundled stacks with identical short function names from different bugs share a fingerprint (unsupported by design).
- **J1:** the same throw site reached from a different caller gets a different fingerprint (up to 5 in-app frames are used, so callers count). This is a product judgment; **the 5-frame depth is unvalidated** (alternatives were not measured).
- `AggregateError` from `Promise.any` has no frames and groups by message template only.

### 8.3 Group state and regression

States: `unresolved`, `resolved`, `ignored`. A `resolved` group becomes `unresolved` with a `regressed` flag when an event with `occurred_at > resolved_at + 60 s` arrives (the grace period absorbs in-flight and late events). `regression` fires the fast-path rule hook and may reopen a linked incident (section 7.4). Counters (`occurrence_count`, `first_seen`, `last_seen`) are authoritative lifetime values updated only from newly inserted events (ADR-004); a reconciliation job verifies recent windows only, since raw events expire.

### 8.4 Test corpus (required before Phase 3 exit)

A versioned corpus of at least **60 labeled cases** (`packages/shared/test/fingerprint-corpus/`, JSON inputs with `expected_group` labels). Required categories:

- Same error, different line/column numbers (must merge).
- Same stack, different messages and numbers (must merge).
- Same message, different stacks (must split).
- Windows vs POSIX paths; ESM `file://` URLs; `ts-node` and CommonJS frames; `node:` internal frames.
- Async stack traces; promise rejections; `cause` chains; `AggregateError`.
- Anonymous functions, class methods, `Object.` prefixed frames.
- Frames dominated by `node_modules` (fallback to top 3 frames).
- Truncated stacks (default 10 frames); recursion.
- Thrown non-Error values (strings, objects) and missing stacks (message-template fallback).
- Minified or bundled stacks (documented as expected-poor; expectation recorded as "split").

Acceptance: 100 percent of corpus cases match their labels; every grouping bug found later adds a case first. Metrics reported: over-merge count and over-split count. **Corpus seeds must come from real errors produced by the demo services (Phase 3 gate).** The S-7 spike corpus (71 events, 65 real, generated from real Node errors but **written by the implementer**) proved the mechanism and the v1 behavior (gated cases 100 percent; documented limitations above) but is **not** evidence of production grouping accuracy. The shared corpus runs through both the SDK parser (`packages/sdk-node`) and the server fingerprint (`packages/shared`).

**Real-error corpus (task 3.5, 18 November 2026; evidence `docs/phase3-evidence/3.5.md`).** `tools/failure-lab-capture/` ran 7 demo services and produced 156 real errors in 8 families, captured through `NexusClient.captureException` into `packages/shared/test/fingerprint-corpus/`. Fingerprint v1 was **not changed**. Gated set (144 events, 50 labeled groups): 155 true-positive pairs, 0 over-merge, 0 over-split (100 percent agreement with the implementer-assigned labels). The 12 remaining events are documented known limitations F1 to F5 (promise without `await`, frameless undici `fetch failed`, line numbers ignored, shared `Timeout._onTimeout` name, caller-sensitive over-split); including them the full set shows 26 over-merge and 8 over-split pairs. Caveats: labels were written by the implementer; the owner/lead review of the 20-event sample in `review-checklist.md` is **open**; captured on Windows with Node 24 only; no compiled, bundled or source-mapped stacks. 100 percent here means agreement with these labels on these code paths, not production accuracy. Both corpus figures apply together: gated tier 144 of 156 events (92.3 percent) and collision-free 127 of 156 events (81.4 percent; 29 events take part in a disagreeing pair; 26 over-merge and 8 over-split pairs in the full set; both sides of each collision are documented in `docs/phase3-evidence/3.18-gates.md`). The remaining 136 labels (everything outside the 20-event sample) have not received independent review, and decisions D1 to D9 of `docs/TASK3.5-OWNER-REVIEW.md` are pending. A non-implemented fingerprint v2 proposal is in `docs/FINGERPRINT-V2-PROPOSAL.md`.

## 9. Capacity, connection budget, and resource limits

Targets and limits are defined in ADR-004 sections 3.6-3.8. Reference environment (assumption A-9): API 2 vCPU, worker 2 vCPU, PostgreSQL 4 vCPU / 16 GB.

Proposed connection budget (against `max_connections` of 100; adjust to the real service):

| Consumer | Pool size |
|---|---|
| API (`nexus_app`) | 20 |
| Worker `ingest` + `rules` + `notify` (`nexus_worker`) | 25 |
| Worker `ai` | 5 |
| pg-boss internal | 10 |
| `nexus_maint` (partition provisioning and retention) | 1 |
| Migration/ad hoc | 2 |
| Headroom | ≥ 20 |

Resource limits: container CPU/memory limits per deployable; AI jobs limited by concurrency, token and wall-clock budgets (ADR-006); log queries limited by mandatory time range (default ≤ 24 h), `statement_timeout` of 5 s and result limit of 1,000 rows.

## 10. API conventions

Full contracts (`API.md`/OpenAPI) are deferred; the following conventions are proposed and binding for any endpoint design.

- **Versioning:** `/api/v1`.
- **Tenant-aware URLs:** `/api/v1/orgs/{orgId}/...` for all authenticated product APIs (examples, illustrative: `/orgs/{orgId}/projects`, `/orgs/{orgId}/incidents/{incidentId}/timeline`). The org in the path is verified against the caller's membership before any data access; the database tenant context is derived from it. A child resource under a different org returns **404**.
- **Ingestion APIs are not org-scoped in the URL:** `/api/v1/ingest/events` and `/api/v1/otlp/v1/{logs|metrics|traces}` derive tenancy from the project key.
- **Errors:** `application/problem+json` (RFC 9457 shape) with extension members `code` (stable machine-readable) and `request_id`.
- **Pagination:** cursor-based (`limit` default 50, max 200, opaque `cursor`); no unbounded lists.
- **Idempotency:** `Idempotency-Key` supported on retry-prone `POST`s (ingestion; incident creation; comments).
- **Validation:** request and response schemas in `packages/shared` (Zod); OpenAPI generated from the NestJS code (assumption).
- **Request correlation:** `X-Request-Id` accepted or generated, logged on every line, returned in responses.
- **Rate limits:** per credential/user, with `RateLimit-*` or `Retry-After` headers.
- **Audit:** privileged actions write `audit_logs` in the same transaction.
- **Removed from PRD v1.0:** `/ingest/logs`, `/ingest/traces` (folded into `/ingest/events` and OTLP), and `project_id` as a payload field.
- **OTLP receiver (ADR-005 3.2, implemented in Phase 3, tasks 3.3/3.3a):** `POST /api/v1/otlp/v1/logs` and `/api/v1/otlp/v1/metrics`, Bearer project key checked **before** any decode. The protobuf decoder is a **hand-written, bounded decoder for the exact message subset** (OTLP/JSON is supported too); `protobufjs` is not installed and the earlier "generated from a pinned `opentelemetry-proto`" plan is **superseded** by `docs/OTLP-DECODER-DECISION.md`. `Content-Length` is validated before reading, bodies are capped at 1 MiB compressed / 5 MiB decompressed (gzip bomb guard), and early 4xx responses send `Connection: close`. Limits per request: 1000 log records or 2000 data points (413 beyond), 100 resources. Admission is the same `AdmissionService` as `/ingest/events` but per chunk of 100 events. Responses are OTLP-style (`200 {}` or `partialSuccess` with `rejectedLogRecords` / `rejectedDataPoints`) in the request's encoding. Tier 1 only: logs, gauge and delta-sum metrics; cumulative sums, histograms, exponential histograms and summaries are rejected per data point with actionable messages; **tier 2 (spans etc.) is not built**. Verification used an independent test encoder and hand-computed hex; **payloads captured from official OpenTelemetry exporters are not yet part of the tests (unverified against real exporters in this repository)**.

## 11. Web application and authentication flow

- Next.js (App Router) + TypeScript + Tailwind + shadcn/ui. Server components forward the session cookie to the API; no direct database access.
- Same-origin API access (rewrite in development, load-balancer path routing in production), so no CORS surface and simple cookie handling.
- Session: opaque random token, hashed in `user_sessions`, delivered in an `HttpOnly; Secure; SameSite=Lax` cookie; rotation on login and privilege change; absolute and idle expiry (`SECURITY.md` section 3). CSRF protection for state-changing requests (`SECURITY.md`).
- Authentication is real since Phase 2 (ADR-008, resolves U-1): thin custom layer, session cookie `nexus_session` (development) or `__Host-nexus_session` (production), per-session CSRF header, role matrix in `packages/shared/src/rbac.ts`. The Phase 1 development-only no-auth mode (`NEXUS_DEV_NO_AUTH`) **was removed**; the variable is a startup error when `NODE_ENV=production`, and the dashboard API serves nothing without a session. Limitations at the end of Phase 2 (single-instance in-memory rate limits U-2, DevMailer, trust proxy, 30 s key-revocation window) are listed in `SECURITY.md` 4.3; admission control in `INGEST-ADMISSION.md`.
- Dashboard data refresh uses polling in the MVP (no WebSockets); investigation status is polled.
- Client data-fetching library: (open, minor) choose in Phase 1.

## 12. Log query DSL

Queries are parsed into an **AST over an allowlist of fields**, then compiled to parameterized SQL; users never supply SQL fragments.

```text
service:payment-api level:error trace_id:trace_abc123 "connection timeout"
```

Rules: field names allowlisted (`service`, `level`, `release`, `trace_id`, `span_id`, `logger`, and `attr.<key>` equality terms; `environment` and `project` are request parameters, not DSL fields); a time range (`from` and `to`) is mandatory (max window enforced, `window_too_large`); results are paginated by `(occurred_at, id)` keyset with an HMAC cursor bound to the filter set (a different filter replays as `invalid_cursor`) and a chain cap of 1000 rows. Limits: 512 characters, 8 terms, 3 attribute terms, 256-character values. All values are bind parameters (asserted by an SQL snapshot test). A statement timeout of 5 s yields 422 `query_too_expensive`. **Implemented (task 3.14):** the structured predicates only. A bare word or `"phrase"` term parses but is rejected with 400 `text_search_unavailable`: the search index strategy (tsvector GIN vs trigram vs bounded scan) is **not decided**, it is the explicit owner decision gate after spike S-4 (plan FD-4). S-4 evidence is complete (`docs/technical-validation/S-4-LOG-SEARCH-VALIDATION.md`, task 3.4, no recommendation): its headline finding is that with the planned FORCE RLS tenant policy the planner did not use a `message` GIN index for `ILIKE` (pg_trgm) or `to_tsvector @@` in any measured query, because the operators are not LEAKPROOF; a bounded scan (T0) measured about 0.5 to 1.2 s per 24 h at 1M rows. The owner decision (3.4a) is not recorded. `log_records` has btree indexes only.

## 13. Observability of NEXUS itself

- **Logs:** structured JSON (`request_id`, `org_id`, `job_id`, `trace_id`), secrets redacted.
- **Queue monitoring source:** queue depth and oldest-ready-job age come from a **bounded direct SQL query** on the pg-boss job table (pg-boss stats are cached on 60 s defaults); see ADR-004 3.9 for the operational recovery runbook.
- **Metrics (minimum set):** `ingest_requests_total{result}`, `ingest_rejected_total{reason}`, `ingest_ack_duration_seconds`, `queue_depth{queue}`, `queue_oldest_job_age_seconds{queue}`, `processing_lag_seconds`, `dlq_depth`, `job_duration_seconds{job}`, `job_failures_total{job}`, `job_expired_total{queue}`, `queue_maintenance_last_run_age_seconds` (alert when pg-boss maintenance has not run: jobs of dead workers would stay `active`), `partitions_ahead{table}` (alert when < 2), `partition_detach_pending{table}`, `partition_maintenance_failures_total`, `db_pool_in_use{pool}`, `db_pool_waiters{pool}`, `rls_context_missing_total`, `ai_investigation_cost_usd`, `ai_validation_dropped_findings_total`, `notification_delivery_total{result}`.
- **Traces:** OpenTelemetry in API and worker, propagated through job payloads (trace context in job metadata).
- **Alerts and dashboards** for NEXUS must **not depend on NEXUS** (a platform that monitors itself fails silently when it is down). Use the cloud provider's monitoring or a separate Prometheus-compatible stack (Phase 7).
- **Health:** `/health/live`, `/health/ready` (database reachable, migrations at expected version, queue reachable), graceful shutdown with worker draining.

## 14. Deployment topology (sketch; detail deferred to Phase 7 and `DEPLOYMENT.md`)

AWS (assumption, open U-7): ALB with path routing (`/api` to API, `/` to web), ECS Fargate services `web`, `api`, `worker-ingest`, `worker-ai`, `worker-maintenance`, RDS PostgreSQL (single-AZ or multi-AZ, undecided) with automated backups and point-in-time recovery, Secrets Manager for credentials, CloudWatch for platform alerting, GitHub Actions for CI/CD. S3 is not needed until exports or patch artifacts exist and is therefore not part of the MVP. Documented RPO/RTO targets and a tested restore drill are Phase 7 deliverables (proposed targets: RPO ≤ 15 min, RTO ≤ 2 h; to be validated against the actual service capabilities).

## 15. Failure modes (platform-level)

| Failure | Detection | Behavior |
|---|---|---|
| Database down | Readiness fails; ingest errors | Ingest 503, SDKs retry; workers pause; no data lost (never acked) |
| Worker pool down | `queue_oldest_job_age_seconds`, lag alert | Backlog grows; at threshold, new ingest gets 429; resumes after drain |
| LLM provider outage | Circuit breaker, failures metric | Investigation fails cleanly; evidence pack still viewable |
| Notification target down | Delivery state machine | Retries with backoff, recorded; dead after max attempts |
| Poison job | DLQ depth > 0 | Isolated; other work continues; manual review |
| Bad deploy | Health/readiness | Rolling deploy halts; rollback to previous image (no destructive migrations) |
| Cross-tenant context missing | `rls_context_missing_total`, empty results | Fail closed; alert |

## 16. Testing architecture

- Real PostgreSQL in tests (container); **no database mocks** for isolation, queue and idempotency tests.
- Tenant-isolation tests run as `nexus_app` and `nexus_worker`, never as owner or superuser, and include a **schema lint**: every table with `organization_id` has RLS enabled, forced, and a policy; no runtime role has `BYPASSRLS` (non-login definer roles are accounted for explicitly). They include the definer-function tests of ADR-003 3.4 and, once the partition-owner split exists, the DDL boundary tests of ADR-003 3.1.
- Queue and storage tests required by the validation: pg-boss crash recovery (`kill -9` before and after the business commit, with an explicit `maintenanceIntervalSeconds`), poison to DLQ without retry, redelivery no-op, retry delay distribution (jitter claim), partition retention under lock contention (`DETACH ... CONCURRENTLY`, cancelled detach, `FINALIZE`), partition provisioning idempotency and the missing-partition failure mode, OTLP receiver malformed/truncated/compressed/oversized/unsupported payloads, and the module-boundary lint (generated config, `err` reporter).
- Mandatory scenario matrix (PRD section 11.1) is implemented as named tests; each failure-matrix row in ADR-004 has a test using a fault-injection harness (kill worker, drop DB connection, delay provider).
- Contract tests: SDK-produced envelopes validate against `packages/shared` schemas.
- Fingerprint corpus test (section 8.4); AI validator and injection suite with `FakeProvider`; load tests with a documented profile (Phase 7).
- CI runs lint (including module boundaries), unit, integration (with Postgres), and schema-lint on every PR; load and evaluation runs are scheduled or manual.

## 17. Decision index and open items

ADRs: 001 style and repository, 002 database and ORM, 003 tenant isolation, 004 ingestion and queue, 005 telemetry and SDK, 006 AI investigation, 007 scope and positioning. Open decisions, spikes and assumptions: `REVIEW-RESOLUTION.md` (sections 3-5).
