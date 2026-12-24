# NEXUS --- AI Production Incident Intelligence Platform

**Product Requirements Document (PRD)**\
**Version:** 1.2 (amended after technical validation; supersedes 1.1 and 1.0)\
**Date:** 17 November 2026\
**Status:** Baseline approved by the owner (17 November 2026) and amended after technical validation: spikes S-1, S-2 (tier 1), S-3, S-5, S-7 (spike level) and S-8 executed with passing results; **S-6 partial and not passed**; S-4 not executed; U-3 (LLM provider/model) undecided\
**Product type:** B2B multi-tenant SaaS, portfolio-grade and product-shaped\
**Architecture direction:** Modular monolith with a separate worker entrypoint, PostgreSQL-backed durable queue

The original v1.0 is preserved at `docs/archive/nexus-prd-v1.0.original.md`.

------------------------------------------------------------------------

## 0. Revision notes (v1.0 to v1.1)

This revision resolves the 12 review findings. The complete mapping, with the location of each resolution, is in `docs/REVIEW-RESOLUTION.md`. Summary of the substantive changes:

| # | Change |
|---|---|
| 1 | Roadmap re-estimated to 20-26 weeks and reorganized into 7 phases (section 12) |
| 2 | Priorities reconciled: deployment events, basic metrics, unified rules and email/webhook notifications are P0 (section 3) |
| 3 | Durable acceptance, transactional enqueue, retries, idempotency, replay defined (section 4.3, ADR-004) |
| 4 | Error grouping restricted to Node.js with a normative fingerprint algorithm and a test corpus (section 4.4, ARCHITECTURE section 8) |
| 5 | Drizzle plus RLS with transaction-local tenant context, including workers (ADR-002, ADR-003) |
| 6 | Project, environment and organization are derived from the ingestion credential, never the payload (section 4.3) |
| 7 | OTLP/HTTP scope in tiers plus a thin Node SDK (section 4.3, ADR-005, SDK-SPEC) |
| 8 | Evidence-pack-first AI with server-side validation, provider abstraction and budgets (section 4.6, ADR-006, AI-GOVERNANCE) |
| 9 | Canonical event envelope and typed payloads and tables replace the generic `events` table (ADR-005, DATABASE) |
| 10 | Throughput targets, tenant quotas, clock-skew policy and tenant-aware URLs (section 8, ADR-004) |
| 11 | Minimal repository: `apps/web`, `apps/api`, `packages/database`, `packages/shared`, `docs`, plus `packages/sdk-node` (accepted, section 16, ADR-001) |
| 12 | Explicit portfolio-grade positioning (section 1.5, ADR-007) |

Items still undecided are listed in `docs/REVIEW-RESOLUTION.md` (spikes, open decisions U-1 to U-13, assumptions A-1 to A-13). Technical decisions that depend on a spike that has not been executed are unverified and must not be treated as proven.

### 0.1 v1.2 amendment (17 November 2026, after technical validation)

Owner-approved decisions and validated findings (evidence: `docs/technical-validation/`):

| Topic | v1.2 |
|---|---|
| U-5 queue | **pg-boss accepted** as the primary PostgreSQL-backed job processing solution; the custom inbox poller is a documented fallback behind the `IngestQueue` port (ADR-004) |
| U-11 / U-13 | `packages/sdk-node` is in the initial workspace; the `apps/` layout is accepted; the empty `backend/` and `frontend/` folders are removed (ADR-001) |
| Package manager and toolchain | **pnpm workspaces**; Node.js >= 22.12 (validated with 24.16.0); pnpm 12.21.0 (pinned via `packageManager`); PostgreSQL 16 or 17 (both validated) |
| Module boundaries | `dependency-cruiser` with a config generated from the ADR-001 matrix, `err` reporter in CI (S-8) |
| Tenant isolation corrections | dedicated `NOLOGIN` definer role for the pre-tenant key lookup; no `BYPASSRLS` or table ownership for general maintenance roles; partition DDL via the `nexus_maint`/`nexus_partitioner` split (**proposal, pending a repository test**) (ADR-003) |
| Partition retention | `DETACH PARTITION ... CONCURRENTLY` with `lock_timeout`, bounded retries and `FINALIZE` recovery; blocking `DROP` is not the normal strategy (ADR-002) |
| pg-boss configuration | explicit `maintenanceIntervalSeconds`, `burstWhenBatchFull`, owner-run schema install, monitoring and recovery runbook; measured numbers are a **baseline, not guaranteed throughput** (ADR-004 3.9) |
| SDK/OTLP | `in_app` requires a line number; `rootDir` defaults to `process.cwd()`; `Content-Length` validated before reading and `Connection: close` on early rejections; pinned `opentelemetry-proto` with generated decoders (ADR-005, SDK-SPEC) |
| AI | `chars/3.5` removed as a production token-estimation strategy; provider-specific token counting; token budgets, call limits, cost limits and model pricing are separate controls validated together per model; **provider and model remain undecided until S-6 is completed with a real provider** (ADR-006, AI-GOVERNANCE) |
| Phase 1 scope | the walking skeleton includes **minimal error grouping (fingerprint v1)** and a dev-only Errors dashboard; the **real-error corpus remains a Phase 3 gate** (section 12) |

**Still pending (explicitly not verified):** S-4 (log search indexing), PgBouncer, `pg_partman`, OTLP tier 2, assembled-system load testing, the partition-owner split, retry jitter mapping, pg-boss `heartbeatSeconds`, S-6/U-3, the S-7 real-error corpus (Phase 3 gate).

------------------------------------------------------------------------

## 1. Product Overview

### 1.1 Product vision

NEXUS is an AI-powered production incident intelligence platform that helps engineering teams detect, investigate, understand, and resolve production incidents.

It collects application errors, logs, metrics, deployment events, and (in a later phase) trace metadata from multiple services. It correlates this information and uses an **evidence-pack-first** AI investigation workflow to propose probable root causes with traceable evidence and recommend next steps for human decision.

**Product promise:** Detect. Investigate. Understand. Resolve.

### 1.2 Problem statement

Modern applications run across multiple services, databases, cloud environments, and distributed infrastructure. When a production incident occurs, engineers often need to:

-   Inspect multiple monitoring tools.
-   Search large volumes of application logs.
-   Identify the failing service or dependency.
-   Investigate recent deployments and code changes.
-   Correlate errors, metrics, and traces.
-   Coordinate incident response across teams.
-   Document the root cause and resolution.

This fragmented process consumes engineering time and can delay recovery. NEXUS centralizes incident investigation and reduces the manual effort required to understand production failures.

### 1.3 Product objectives

  -----------------------------------------------------------------------
  Objective                           Expected outcome
  ----------------------------------- -----------------------------------
  Incident detection                  Detect abnormal application
                                      behavior using configurable rules

  Root cause analysis                 Propose probable causes with linked,
                                      verifiable evidence

  Log intelligence                    Search and correlate application
                                      logs

  Deployment correlation              Connect incidents to recent
                                      releases

  AI investigation                    Automate repeatable evidence
                                      gathering and synthesis

  Resolution assistance               Recommend investigation and
                                      corrective steps for human approval

  Team collaboration                  Centralize incident communication
                                      and ownership

  Reliability analytics               Measure incident and service
                                      reliability trends (post-MVP)
  -----------------------------------------------------------------------

These are product goals, not guaranteed performance claims. Actual quality and impact must be measured through testing and evaluation.

### 1.4 Product principles

1.  Evidence before conclusions.
2.  Human approval for consequential actions.
3.  Tenant isolation by design, proven by tests.
4.  Asynchronous processing for telemetry; acknowledgement means durable.
5.  Observable, recoverable background workflows.
6.  Clear separation between facts, hypotheses, and recommendations.
7.  Secure handling of customer telemetry and credentials.
8.  Identity and tenancy come from verified credentials, never from client-supplied fields.
9.  Targets are validated by measurement; no unmeasured claim is presented as a result.

### 1.5 Positioning (portfolio-grade, product-shaped)

NEXUS initially exists to demonstrate production-level engineering through working code and reproducible evidence:

-   Real application telemetry ingestion.
-   Reliable asynchronous event processing.
-   Multi-tenant architecture and security.
-   Error grouping and incident management.
-   Evidence-backed AI root-cause investigation.
-   Failure simulation and automated evaluation.
-   Operational observability and recovery.

It does **not** attempt to compete with Sentry, Datadog, or incident.io at this stage. When a trade-off is needed, depth and proof (tests, failure lab, evaluation, runbooks) win over breadth (integrations, protocol coverage, UI polish). Rationale and consequences: ADR-007.

------------------------------------------------------------------------

## 2. Target Users and Personas

### 2.1 Engineering Manager

**Responsibilities:** Application reliability, incident management, team performance.

**Needs:** Incident overview, ownership, SLA metrics, team activity, reports.

### 2.2 Backend Engineer

**Responsibilities:** Investigate application failures, API errors, and database issues.

**Needs:** Logs, stack traces, metrics, deployment context, root-cause evidence.

### 2.3 DevOps / Site Reliability Engineer

**Responsibilities:** Infrastructure, deployments, monitoring, and service reliability.

**Needs:** Metrics, deployment correlation, alert routing.

### 2.4 CTO / Technical Lead

**Responsibilities:** Engineering infrastructure and reliability oversight.

**Needs:** Reliability trends, incident frequency, MTTR, service health, reports.

------------------------------------------------------------------------

## 3. Scope and Release Priorities

Priority definitions:

-   **P0:** Required for the MVP (public technical demo).
-   **P1:** Important follow-up capability.
-   **P2:** Future or advanced capability.

  -----------------------------------------------------------------------------
  Module                      Responsibility                       Priority
  --------------------------- ------------------------------------ ------------
  Organization management     Multi-tenant organizations and       P0
                              membership

  Authentication and RBAC     Email/password sessions, server-side P0
                              role enforcement

  Project and service         Projects, environments, services,    P0
  management                  credential lifecycle

  Event ingestion             SDK envelope intake, durable         P0
                              acceptance, async processing

  OTLP/HTTP receiver, tier 1  Logs and metrics (gauge, delta sum)  P0

  Error monitoring            Node.js exception capture, grouping, P0
                              regression

  Metrics (basic)             Gauge and delta-counter points,      P0
                              threshold rules, simple time series

  Deployment events           Register releases/deployments via    P0
                              API or CI; commit sha metadata

  Rules and notifications     Unified rule model; email and        P0
                              webhook notifications

  Incident management         Create, correlate and manage         P0
                              incidents

  Log explorer (basic)        Structured and text search,          P0
                              time-bounded, polling refresh

  AI investigation            Evidence-pack-first analysis         P0

  Failure lab and evaluation  Reproducible scenarios, labeled      P0
                              dataset, baselines

  GitHub integration          Commit comparison, deployment        P1
                              context from repositories

  Slack notifications         Slack channel                        P1

  OTLP/HTTP receiver, tier 2  Spans, exception mapping, histogram  P1
                              count/sum

  Reliability analytics       MTTR/MTTD, frequency, deployment     P1
                              failure rate dashboards

  Saved log queries,          Convenience features                 P1
  incident merging, Google
  OAuth

  Trace UI, metric query      Deep observability workflows         P2
  language, histograms

  Live log streaming          WebSocket tail                       P2

  Escalation policies, quiet  Enterprise SRE workflows             P2
  hours, SSO, MFA

  Automated PR creation       Patch sandbox and approved PRs       P2
  -----------------------------------------------------------------------------

### 3.1 Out of scope for the initial release

-   Autonomous production deployments.
-   Autonomous merging of pull requests; automated PR creation (P2).
-   Replacing a full-featured metrics or tracing backend.
-   Guaranteed automatic root-cause identification.
-   Supporting every telemetry protocol, language SDK and cloud provider (initial: Node.js, OTLP/HTTP, AWS).
-   Source-map resolution and non-Node stack formats for error grouping.
-   Competing feature parity with commercial incident platforms.

------------------------------------------------------------------------

## 4. Functional Requirements

### 4.1 Authentication and Organization Management

Users must be able to register, authenticate, create organizations, and invite team members.

**Requirements**

-   Email/password authentication (argon2id); Google OAuth is P1.
-   Email verification and password reset (single-use hashed expiring tokens).
-   Secure server-side sessions with idle and absolute expiry; logout and revoke-all.
-   Organization creation; organization selection through the tenant-aware URL (`/orgs/{orgId}/...`); switching UI polish is P1.
-   Team invitations and membership management.
-   User profile and account settings.
-   Audit logs for sensitive actions.

**Roles**

  -----------------------------------------------------------------------
  Role                                Permissions
  ----------------------------------- -----------------------------------
  Owner                               Full organization access, billing
                                      and ownership controls

  Admin                               Manage members, projects, rules,
                                      channels, integrations, settings

  Engineer                            Investigate and manage incidents
                                      (organization-wide in the MVP;
                                      per-project assignment is P1)

  Viewer                              Read-only access
  -----------------------------------------------------------------------

The full permission matrix is in `docs/SECURITY.md` section 4.

**Acceptance criteria**

-   Every protected API checks the authenticated user and organization membership.
-   A user cannot access another organization's data by changing an identifier; a cross-organization resource returns 404.
-   Role permissions are enforced on the server, not only in the UI, and verified by a generated route-by-role test matrix.
-   Invitation tokens are single-use, hashed and expire.
-   Sensitive actions create audit records.
-   Database tenant isolation (RLS) is verified by tests that run as a non-owner role (ADR-003).

### 4.2 Project and Service Management

Users can create projects and register applications for monitoring.

**Requirements**

-   Create, update, archive, and list projects.
-   Support Development, Staging, and Production environments per project.
-   **Ingestion credentials (API keys) are bound to a project and environment.** Create, rotate with a 24-hour overlap, and revoke; the secret is shown once and only its hash is stored.
-   Services are registered automatically from telemetry (cap of 50 per project) or manually; configure ownership and metadata.
-   Configure monitoring thresholds through rules (section 4.9).
-   View service health and recent activity.

**Example project**

  Service              Technology   Environment   Example status
  -------------------- ------------ ------------- ----------------
  User Service         Node.js      Production    Healthy
  Payment API          Node.js      Production    Degraded
  Customer Dashboard   Next.js      Production    Healthy

Statuses are **derived** from telemetry, open incidents and configured thresholds at query time (never hardcoded or stored labels).

### 4.3 Event Ingestion Engine

This is a critical infrastructure component. NEXUS accepts telemetry through authenticated ingestion APIs. Detailed decisions: ADR-004 (durability, queue, idempotency, limits), ADR-005 (envelope, OTLP, SDK). Wire contract: `docs/SDK-SPEC.md`.

**Supported event categories**

  ----------------------------------------------------------------------
  Event type          Storage            Phase
  ------------------- ------------------ -------------------------------
  Application         `error_events`,    1 (stored and grouped; corpus
  exceptions          `error_groups`     gate in 3)

  Application logs    `log_records`      3

  Metrics (gauge,     `metric_points`    3
  delta sum)

  Deployment events   `deployments`      3

  Trace spans         `spans`            6 (tier 2, P1)

  Custom events       Not stored         P2
  ----------------------------------------------------------------------

**Endpoints**

-   `POST /api/v1/ingest/events` (SDK envelope batches; all SDK event types).
-   OTLP/HTTP base `/api/v1/otlp` (standard paths `/v1/logs`, `/v1/metrics`, `/v1/traces`). Tier 1 (logs; gauge and delta-sum metrics) in Phase 3; tier 2 in Phase 6. gRPC is not supported.
-   The v1.0 endpoints `/ingest/logs` and `/ingest/traces` are removed.

**Credential-derived identity**

The project key identifies the organization, project and environment. A payload must not choose them. If `project_id`, `organization_id` or `environment` appear in a payload they are validated against the credential and mismatches are rejected. The v1.0 example payload with a `project_id` field is superseded by the contract in `docs/SDK-SPEC.md`.

**Processing requirements**

1.  Authenticate the project credential (cached lookup; revocation effective within 30 seconds).
2.  Validate payload schema, size and timestamp (limits in section 8 and ADR-004).
3.  Apply per-project rate limits and per-organization monthly quotas; apply overload admission control.
4.  Assign the effective `occurred_at` and final event identifiers (clock-skew policy applied once, at acceptance).
5.  Enforce idempotency (request-level `Idempotency-Key`, event-level `event_id`).
6.  In **one database transaction**, persist the validated batch to the durable inbox and enqueue the processing job.
7.  Return `202 Accepted` only after the commit, without waiting for downstream processing or AI.
8.  Process batches asynchronously with idempotent consumers.
9.  Store normalized typed records.
10. Trigger error grouping, rule evaluation and incident correlation.

**Reliability requirements**

-   At-least-once delivery with idempotent consumers; ordering is not guaranteed and not relied upon.
-   Bounded retries (8 attempts) with exponential backoff and jitter; dead-letter queue; poison-message handling (deterministic failures go to the DLQ immediately).
-   Transactional enqueue (outbox semantics) so state and queue cannot diverge.
-   Queue lag, queue age, DLQ depth and processing-failure metrics; backpressure with `429` and `Retry-After` **before** acknowledgement; accepted data is never dropped to relieve pressure.
-   Replay/reprocessing within the 72-hour inbox retention.
-   Payload, batch and event size limits; cardinality caps on services and metric series.
-   No secrets or unnecessary personal data in telemetry; server-side scrubbing as a second layer.

The ingestion API must not synchronously run expensive AI analysis or complex downstream workflows.

### 4.4 Error Monitoring

NEXUS groups recurring errors and provides actionable context. **Initial grouping supports Node.js (V8) stack traces only, without source maps.**

**Requirements**

-   Group errors using the documented fingerprint v1: exception type plus the top in-app frames (`path:function`, no line numbers), message excluded when frames exist, normalized message template as fallback (ARCHITECTURE section 8).
-   A group is per (project, environment, service, fingerprint); affected services are aggregated at the incident level.
-   Track first seen, last seen and lifetime occurrence count (counted from de-duplicated events).
-   Filter by project, service, environment, release, severity, and time range.
-   Display stack traces and relevant event metadata (rendered as text).
-   Support Unresolved, Resolved, and Ignored states.
-   Detect regressions: a resolved group receiving an event with `occurred_at` later than `resolved_at` plus a 60-second grace period becomes unresolved and flagged `regressed`.
-   Link error groups to incidents.
-   Algorithm changes bump `fp_version`; existing groups are not silently regrouped.

**Acceptance criteria**

-   100 percent of a corpus of at least 60 labeled cases passes (same error with different line numbers merges; different stacks split; minified stacks documented as expected-split).
-   Every grouping defect found later adds a corpus case before the fix.

### 4.5 Incident Management Engine

The incident engine turns qualifying signals into actionable incidents using configurable rules and correlation windows rather than creating an incident for every error event.

**Incident lifecycle**

"Detected" is a **rule firing** (recorded, not an incident state). Incident statuses:

1.  Triggered --- created by a rule firing or manual action.
2.  Investigating --- engineers and/or AI gather evidence.
3.  Identified --- probable causes and supporting evidence are documented.
4.  Mitigating --- corrective action is in progress.
5.  Resolved --- service is restored; resolution type and note recorded.
6.  Postmortem --- the incident report is reviewed and finalized.

Allowed transitions are validated server-side (ARCHITECTURE section 7.3).

**Requirements**

-   Automatic (rule-driven) and manual incident creation.
-   Severity: Critical, High, Medium, Low; automatic escalation only, de-escalation by a human.
-   Assignment and ownership.
-   Correlation: attach to an open incident with the same correlation key within 30 minutes; reopen a resolved incident within 60 minutes; otherwise create a new one.
-   Suppression (signals recorded, notifications muted).
-   Timeline and activity history (append-only).
-   Comments and collaboration.
-   Related error groups, services, deployments, metric series and trace ids.
-   Resolution notes and postmortem reports.
-   Reopen incidents when a regression is detected.
-   Incident merging is P1.

### 4.6 AI Investigation Engine

This is the primary product differentiator. NEXUS builds a deterministic, redacted **evidence pack** from stored telemetry and asks a model, through a provider abstraction, to synthesize findings that are then validated server-side. Decisions: ADR-006; governance: `docs/AI-GOVERNANCE.md`.

**Pipeline steps (logical components, one orchestrator)**

  Step                   Responsibility
  ---------------------- ---------------------------------------------
  Collect                Deterministic, tenant-scoped collectors for errors, logs, metrics, deployments, timeline, trace correlation
  Build pack             Rank, redact, budget, assign evidence ids, hash
  Synthesize             One structured-output model call, no tools
  Validate               Reject findings not grounded in the pack
  Persist and report     Findings, evidence links, provenance, incident summary

Triage severity is rule-based; the model never sets severity. Span-level trace analysis joins in Phase 6.

**Example investigation input**

-   Payment API returns HTTP 500.
-   Database connection timeouts increase.
-   Error rate increases after deployment `v1.4.2`.
-   Database connection pool utilization (a gauge metric) reaches 100%.

**Example output**

**Hypothesis:** Database connection pool exhaustion following the latest deployment.

**Evidence to link:** connection timeout error group; pool-utilization metric series; payment API error-count change; deployment record for `v1.4.2` with commit sha.

**Recommended investigation steps (proposals for human decision):** 1. Inspect database connection handling changes. 2. Review pool configuration. 3. Check whether connections are released on all code paths. 4. Compare the previous stable release.

**AI requirements**

-   Distinguish observed facts from hypotheses and recommendations.
-   Link every displayed factual claim and hypothesis to evidence ids that exist in that investigation's pack; verify quoted values.
-   Never invent logs, metrics, traces, commits, or deployment data (enforced by validation, not only by prompts).
-   Use structured output schemas and validate model responses; one bounded repair attempt.
-   Persist provider, model, prompt, schema and pack versions, token usage and cost.
-   Per-investigation budgets (default 24k input tokens, 4k output, 2 calls, 120 s, USD 0.25) and per-organization daily caps; cancellation and timeouts.
-   Redact sensitive data before building the pack and before any provider call.
-   Tenant-scoped collection under the job's `organization_id`; the model receives no tools and no data access.
-   Treat telemetry and repository content as untrusted input; protect against prompt injection.
-   Display a deterministic evidence-strength indicator; do not present model-reported confidence until calibrated against the evaluation dataset.
-   Graceful degradation: if the provider fails or validation removes all findings, the evidence pack summary remains available.

### 4.7 Log Explorer (basic)

**Requirements**

-   Full-text and structured-field search over a parsed query language (allowlisted fields, compiled to parameterized SQL).
-   JSON log parsing into attributes.
-   Time-range (mandatory), severity, service, environment and release filters.
-   Trace ID lookup.
-   Refresh by polling (live WebSocket streaming is P2).
-   Configurable retention (default 7 days).
-   Pagination and bounded query execution (default window 24 hours, 5-second statement timeout, 1,000-row cap).
-   Saved queries are P1.

Example query syntax:

``` text
service:payment-api
level:error
trace_id:trace_abc123
"connection timeout"
```

PostgreSQL supports the initial volumes; the indexing strategy is decided by spike S-4 and a dedicated log store (ClickHouse or OpenSearch) is evaluated only when the trigger in ADR-001 is met.

### 4.8 Deployment Tracking and GitHub Integration

**P0 (Phase 3): deployment events**

-   Receive deployment events (`started`, `succeeded`, `failed`, `rolled_back`) with release, optional commit sha, repository, previous release and URL through the ingestion API (for example from CI).
-   Store release history; link incidents to deployments in a relevant time window; expose deployments as AI evidence.
-   A `deployment_failed` rule condition.

**P1 (Phase 6): GitHub integration**

-   Connect GitHub repositories using least-privilege permissions and short-lived scoped tokens.
-   Store commit references; compare commits between releases; inspect relevant pull requests.

**P2 (not in MVP): reviewable patches and PRs**

AI-generated patches in an isolated sandbox, a reviewable diff, explicit approval bound to that diff, PR creation with a scoped token, existing CI, human merge. No direct production deployment or automatic merge is ever permitted in this PRD's scope. A separate addendum is required before implementation.

### 4.9 Rules, Alerts and Notifications (unified)

Detection rules and alert rules are **one model** (ARCHITECTURE section 7). A rule has a condition and actions (`open_incident`, `notify`). An alert is a notification emitted by a rule or by an incident event.

**Condition types (MVP):** error count threshold, new error group, error regression, metric threshold (gauge or delta-sum aggregate over a window), deployment failed. Log-count conditions are P1.

**Requirements**

-   Rules with evaluation windows (interval at least 30 seconds), severity, correlation scope, cooldown and hysteresis.
-   Evaluation with 120 seconds of allowed lateness; scheduled evaluation plus a fast path for new groups and regressions.
-   Notification routing by project, service and severity (ownership routing is P1).
-   Email and generic webhook channels (P0); Slack (P1).
-   Webhooks: SSRF-protected, HMAC-signed with timestamp, delivery id for deduplication.
-   Alert deduplication through correlation and cooldown.
-   Notification delivery history, retry status, bounded retries, dead state.
-   Escalation policies and quiet hours are P2.

### 4.10 Analytics and Reliability Dashboard (P1, post-MVP)

An overview dashboard (service health derived, active incidents) is part of Phase 3. The reliability analytics screen is P1.

**Core metrics**

  -----------------------------------------------------------------------
  Metric                              Definition
  ----------------------------------- -----------------------------------
  Total Incidents                     Incidents created in selected
                                      period

  Error Rate                          Failed requests divided by total
                                      requests, only where request totals
                                      are sent as metrics

  MTTR                                Mean time from incident creation to
                                      resolution (excluding
                                      `false_positive` resolutions)

  MTTD                                Mean time from first qualifying
                                      event `occurred_at` to rule firing
                                      time

  Service Availability                Availability measured against
                                      defined service checks or SLOs
                                      (requires configured checks; absent
                                      otherwise)

  Incident Frequency                  Incidents over time

  Deployment Failure Rate             Failed deployments divided by total
                                      deployments

  Error Trends                        Error occurrence over time
  -----------------------------------------------------------------------

Metrics must have documented definitions, measurement windows, and explicit handling for missing data (display "no data", never zero).

------------------------------------------------------------------------

## 5. System Architecture

Authoritative documents: `docs/ARCHITECTURE.md` and ADR-001 to ADR-007. This section is a summary.

### 5.1 Architecture decision

A **modular monolith** in NestJS with two entrypoints in `apps/api`: an HTTP server and a worker (queue consumers). One container image, run with different commands; worker pools (`ingest`, `rules`, `notify`, `ai`, `maintenance`) selectable by configuration. Module boundaries are lint-enforced. Services are extracted only on measured triggers (ADR-001).

### 5.2 High-level architecture

``` text
                 CUSTOMER APPLICATIONS
                          |
         NEXUS NODE SDK  /  OTLP/HTTP EXPORTERS  /  CI
                          |
                          v
                  INGESTION API (credential -> tenant)
                          |
                 VALIDATE / LIMIT / ADMIT
                          |
          one transaction: INBOX ROW + QUEUE JOB   --> 202
                          |
                          v
                POSTGRESQL-BACKED QUEUE (pg-boss*)
                          |
                          v
                   INGEST WORKERS (tenant tx)
                          |
        +-----------------+------------------+
        |                 |                  |
        v                 v                  v
     ERRORS/GROUPS      LOGS            METRICS/DEPLOYS
        |                 |                  |
        +-----------------+------------------+
                          |
                          v
              RULES (unified) / CORRELATION
                          |
                          v
                   INCIDENT SERVICE ---> NOTIFICATIONS
                          |
                          v
        AI: COLLECT -> PACK -> SYNTHESIZE -> VALIDATE
                          |
                          v
                EVIDENCE-BACKED FINDINGS
                          |
                          v
                 HUMAN APPROVAL WORKFLOW
```

\* pg-boss accepted (U-5, S-1 passed); the custom inbox poller is the documented fallback behind the `IngestQueue` port (ADR-004).

### 5.3 Technology stack (revised)

  -----------------------------------------------------------------------
  Layer                               Technology
  ----------------------------------- -----------------------------------
  Frontend                            Next.js, React, TypeScript

  UI                                  Tailwind CSS, shadcn/ui

  Backend                             Node.js, NestJS (HTTP and worker
                                      entrypoints)

  API                                 REST (polling for status; no
                                      WebSockets in the MVP)

  Runtime / package manager           Node.js >= 22.12 (validated with
                                      24.16.0); pnpm 12.21.0 workspaces

  Database                            PostgreSQL 16 or 17 (both
                                      validated)

  ORM / migrations                    Drizzle plus hand-written SQL
                                      migrations (roles, RLS, partitions)

  Tenant isolation                    Application authorization plus
                                      PostgreSQL RLS, transaction-local
                                      context

  Queue                               PostgreSQL-backed pg-boss (accepted;
                                      custom inbox poller as fallback);
                                      Redis excluded from the MVP

  Telemetry intake                    OTLP/HTTP plus thin Node SDK

  AI                                  Provider abstraction; default
                                      provider and model **undecided
                                      (U-3) until S-6 completes with a
                                      real provider**

  Log storage                         PostgreSQL (partitioned);
                                      ClickHouse/OpenSearch only on
                                      trigger

  Object storage                      Not in the MVP

  Authentication                      Server-side sessions; library vs
                                      custom open (U-1)

  Infrastructure                      Docker and AWS (details in Phase 7)

  CI/CD                               GitHub Actions

  NEXUS's own monitoring              OpenTelemetry plus cloud monitoring
                                      (must not depend on NEXUS itself)
  -----------------------------------------------------------------------

### 5.4 Architecture requirements

-   Keep ingestion, event processing, incidents, rules and AI orchestration logically separated (module boundaries enforced by lint).
-   Use asynchronous jobs for expensive work.
-   Make all consumers idempotent; do not rely on ordering.
-   Apply timeouts and bounded retries to external calls.
-   Use transactional enqueue (outbox semantics) wherever database state and queue publication must remain consistent.
-   Expose health, readiness and liveness checks.
-   Ensure graceful shutdown and worker draining.
-   Keep secrets outside source control.
-   Define connection-pool, resource and AI budget limits.
-   Document, for every technology choice, what it does **not** solve (ADR "does not solve" sections).

------------------------------------------------------------------------

## 6. Database Design

Authoritative document: `docs/DATABASE.md` (logical design, assumptions listed). Summary of changes from v1.0:

  Table group             Tables
  ----------------------- --------------------------------------------------
  Identity and tenancy    users, user_sessions, auth_tokens, organizations, organization_members, invitations, audit_logs
  Catalog                 projects, environments, services, api_keys, quotas, usage_counters
  Ingestion               ingest_requests (inbox, partitioned), ingest_idempotency
  Telemetry (typed)       error_events, error_groups, log_records, metric_series, metric_points, deployments (spans and commits in Phase 6)
  Rules and incidents     rules, rule_state, rule_firings, incidents, incident_signals, incident_timeline, incident_comments
  Notifications           notification_channels, notifications
  AI                      ai_investigations, ai_evidence, ai_findings, ai_finding_evidence, ai_recommendations, ai_usage
  Integrations            integrations (Phase 6)

The generic `events` table is replaced by typed tables; `alert_rules` is replaced by `rules`; `incident_events` is replaced by `incident_signals`.

### 6.1 Database rules

-   Every tenant-owned record has a direct `organization_id`, composite foreign keys, and an RLS policy that fails closed.
-   UUIDv7 identifiers generated in the application; timestamps in UTC.
-   Indexes lead with `organization_id` for tenant, project, service, time and status filters.
-   Runtime roles are never owner or `BYPASSRLS`; a separate maintenance role has narrowly scoped use.
-   Referential integrity through constraints; high-volume tables partitioned daily from the start; retention by dropping partitions.
-   Encrypt integration credentials and other secrets; never store raw API keys.
-   Avoid storing unnecessary personal or sensitive data in telemetry; server-side scrubbing at normalization.

------------------------------------------------------------------------

## 7. API Design

All APIs are versioned under `/api/v1`. Authenticated product APIs are **tenant-aware**: `/api/v1/orgs/{orgId}/...`. Ingestion APIs derive tenancy from the credential. Conventions (problem+json errors, cursor pagination, idempotency keys, request ids) are in `docs/ARCHITECTURE.md` section 10. **Endpoint listings below are illustrative groupings; exact contracts are produced as OpenAPI during implementation.**

### 7.1 Authentication

  Method      Endpoint                  Purpose
  ----------- ------------------------- -----------------------
  POST        `/auth/register`          Register
  POST        `/auth/login`             Login
  POST        `/auth/logout`            Logout
  POST        `/auth/verify-email`      Verify email
  POST        `/auth/forgot-password`   Request password reset
  POST        `/auth/reset-password`    Complete password reset

(Sessions are server-side cookies; there is no refresh-token endpoint unless a later decision introduces tokens.)

### 7.2 Endpoint groups (all under `/orgs/{orgId}` unless noted)

  Group                      Examples (illustrative)
  -------------------------- ------------------------------------------------------
  Projects and services      `POST/GET /projects`, `GET/PATCH /projects/{id}`, services and environments under a project, API key create/rotate/revoke
  Telemetry reads            `GET /errors`, `GET /errors/{id}`, `PATCH /errors/{id}` (status), `GET /logs` (query DSL), `GET /metrics/series`, `GET /deployments`
  Rules and notifications    `GET/POST/PATCH /rules`, `GET/POST /notification-channels`, `GET /notifications`
  Incidents                  `GET/POST /incidents`, `GET/PATCH /incidents/{id}`, assign, comments, resolve, timeline
  AI investigation           `POST /incidents/{id}/investigate`, `GET /investigations/{id}`, findings, evidence, cancel, `POST /recommendations/{id}/approve|reject`
  Integrations (Phase 6)     connect/disconnect GitHub and Slack
  Ingestion (not org-scoped) `POST /api/v1/ingest/events`, OTLP `POST /api/v1/otlp/v1/{logs|metrics|traces}`

**API standards**

-   Validate request and response schemas (Zod in `packages/shared`).
-   Consistent `application/problem+json` error envelope with stable `code` and `request_id`.
-   Cursor pagination on list endpoints.
-   Enforce authorization and tenant ownership; cross-organization ids return 404.
-   Idempotency keys for retryable writes.
-   Request ids and structured audit logging.
-   OpenAPI documentation generated from the code.
-   Rate limits on authenticated and ingestion endpoints.

------------------------------------------------------------------------

## 8. Non-Functional Requirements

These are **targets** to be validated through load tests, security review and operational exercises. Failing a target is a finding, not a reason to delete it. Detailed definitions: ADR-004 sections 3.6-3.8.

  -----------------------------------------------------------------------
  Category                            Initial requirement
  ----------------------------------- -----------------------------------
  Reference environment               1 API (2 vCPU), 1 worker (2 vCPU),
                                      PostgreSQL 4 vCPU / 16 GB
                                      (assumption A-9)

  Sustained ingestion                 200 events/s (batches of about 20)

  Burst                               1,000 events/s for 60 s; backlog
                                      drains within 5 minutes

  Ingest ack latency                  p95 ≤ 100 ms, p99 ≤ 250 ms at the
                                      sustained rate

  Processing lag                      p95 ≤ 10 s, p99 ≤ 60 s at the
                                      sustained rate

  Worker capacity                     ≥ 500 events/s per worker instance

  Dashboard reads                     p95 ≤ 300 ms under the sustained
                                      load

  Request limits                      Body ≤ 1 MiB compressed (5 MiB
                                      decompressed); ≤ 100 events per
                                      request; ≤ 64 KiB per event

  Tenant quotas (defaults)            Per project 50 events/s sustained,
                                      burst 200; per organization 5M
                                      events per UTC month; service cap
                                      50 and metric-series cap 500 per
                                      project

  Clock-skew policy                   Accept `occurred_at` from 24 h
                                      before to 5 min after receipt;
                                      clamp future values; reject older
                                      than 24 h; flag late (> 120 s);
                                      rules use 120 s lateness

  Availability objective              99.5 percent monthly for the demo
                                      deployment (SLI: non-5xx responses
                                      to valid ingestion and API
                                      requests); 99.9 percent is a
                                      production aspiration requiring
                                      multi-AZ and on-call, out of MVP
                                      scope

  Security                            Encryption in transit and at rest;
                                      tenant-aware RBAC plus RLS

  Reliability                         Bounded retries, DLQ, idempotency,
                                      durable acceptance

  Observability                       Structured logs, metrics, traces
                                      for NEXUS itself, independent of
                                      NEXUS

  Data retention                      Defaults: inbox 72 h, errors 30 d,
                                      logs 7 d, metrics 30 d;
                                      configurable per organization (P1)

  Backup and recovery                 Automated backups, tested restore;
                                      proposed RPO ≤ 15 min and RTO ≤ 2 h,
                                      validated in Phase 7

  Auditability                        Track sensitive user and system
                                      actions
  -----------------------------------------------------------------------

The 200 events/s figure is a **capacity target for load tests**, not continuous demo traffic (storage implications: `docs/DATABASE.md` section 10).

### 8.1 Security requirements

Authoritative document: `docs/SECURITY.md`. Highlights:

-   Prevent cross-tenant data access (application authorization plus fail-closed RLS).
-   Store only hashed ingestion keys; reveal secrets only at creation; rotation and revocation.
-   Encrypt OAuth/integration credentials and webhook secrets.
-   Validate all incoming payloads; protect against SQL injection, XSS, CSRF and broken access control.
-   Apply rate limits and payload-size limits.
-   SSRF protections for webhooks and any URL-fetching feature.
-   Redact secrets and personal data (SDK, server normalization, AI pack).
-   Sign outbound webhooks; verify inbound webhooks; protect against replay.
-   Use short-lived, scoped GitHub tokens (Phase 6).
-   Maintain audit trails for sensitive actions and approvals.
-   Dependency and container vulnerability scanning.

### 8.2 AI safety and governance

Authoritative document: `docs/AI-GOVERNANCE.md`.

-   Telemetry, logs, source code and repository content are untrusted input.
-   Retrieved content must never override system policy or authorization rules.
-   The model has no tools and no data access in the MVP; deterministic collectors enforce tenant scope independently of model instructions.
-   No production mutation without explicit human authorization.
-   Store evidence references, packs, model and prompt versions, usage and approval decisions.
-   Provide cancellation, timeout and cost controls.

------------------------------------------------------------------------

## 9. UI/UX Requirements

### 9.1 Design direction

-   Dark-first developer dashboard.
-   Neutral dark backgrounds and clear typography.
-   Compact, information-dense tables.
-   Clear status colors with accessible contrast.
-   Minimal, purposeful animation.
-   No gradients, glassmorphism, neon styling, or decorative AI visuals.
-   Responsive desktop and tablet layouts.
-   Consistent loading, empty, error, and permission-denied states.
-   Telemetry and AI text always rendered as plain text.

### 9.2 Required screens

1.  Overview dashboard --- service health (derived), active incidents, key metrics.
2.  Incidents --- list, filters, severity, ownership, status.
3.  Incident details --- timeline, related signals, comments, actions.
4.  Error explorer --- grouped errors and stack traces.
5.  Log explorer --- structured search and filtering.
6.  Metrics (basic) --- series list and simple time-series chart.
7.  AI investigation --- hypotheses, evidence (openable), recommendations.
8.  Deployments --- releases and change history.
9.  Services --- registered services and health.
10. Rules and notifications --- rules, channels, delivery history.
11. Organization settings --- members, roles, projects, API keys.
12. Audit logs and integrations --- activity and connected systems (integrations in Phase 6).
13. Analytics --- reliability trends (P1).

### 9.3 Navigation

``` text
NEXUS
├── Overview
├── Monitoring
│   ├── Errors
│   ├── Logs
│   └── Metrics            (basic; Traces deferred to P2)
├── Incidents
│   ├── All Incidents
│   ├── Active
│   └── Resolved
├── AI Intelligence
│   ├── Investigations
│   └── Recommendations    (findings are shown within investigations)
├── Deployments
├── Services
├── Rules & Alerts
├── Analytics              (P1)
└── Settings
    ├── Organization
    ├── Members
    ├── API Keys
    ├── Integrations       (Phase 6)
    └── Audit Logs
```

------------------------------------------------------------------------

## 10. Core Workflows

### 10.1 Incident detection

``` mermaid
sequenceDiagram
    participant App as Customer Application
    participant API as NEXUS Ingestion API
    participant DB as PostgreSQL
    participant W as Event Worker
    participant R as Rules / Incident Engine

    App->>API: Submit batch (Bearer key, Idempotency-Key)
    API->>API: Authenticate, validate, limit
    API->>DB: BEGIN; inbox row + queue job; COMMIT
    API-->>App: 202 Accepted
    W->>DB: Claim job; store typed rows (idempotent)
    W->>DB: Group errors; enqueue rule fast path
    R->>DB: Evaluate rules; create or update incident
```

### 10.2 AI investigation

``` mermaid
sequenceDiagram
    participant E as Engineer
    participant API as NEXUS API
    participant J as Investigation Job
    participant DB as Database
    participant P as Provider (no tools)

    E->>API: Start investigation
    API-->>E: Investigation id (queued)
    J->>DB: Collect evidence (tenant-scoped, deterministic)
    J->>J: Build, redact and budget evidence pack
    J->>P: Structured synthesis call (pack as data)
    P-->>J: Findings JSON
    J->>J: Validate evidence ids and quoted values
    J->>DB: Save findings, evidence links, provenance
    E->>API: Poll status; open findings and evidence
```

Investigations run asynchronously; the UI polls for status.

------------------------------------------------------------------------

## 11. Testing Strategy

  Testing type          Coverage
  --------------------- ---------------------------------------------------
  Unit testing          Business logic, validation, fingerprinting, rule conditions, redaction, validators
  Integration testing   Real PostgreSQL, queue, workers (no database mocks)
  API testing           Endpoints, authentication, authorization (route x role matrix)
  E2E testing           Full incident workflows, SDK to incident
  Load testing          Ingestion at target rates and concurrent queries
  Security testing      OWASP risks, tenant isolation, SSRF, injection
  AI evaluation         Grounding, injection resistance, quality vs labeled dataset
  Failure testing       Worker crashes, DB loss, queue backlog, provider timeouts
  Recovery testing      Backup restoration and replay
  Contract testing      SDK envelopes against shared schemas

### 11.1 Mandatory test scenarios

1.  One organization cannot access another organization's projects, events, incidents, or AI findings.
2.  Duplicate event submissions do not create duplicate logical events or incidents.
3.  Worker failure does not silently lose acknowledged events.
4.  Invalid or revoked credentials cannot submit telemetry (revocation effective within the cache TTL).
5.  AI collection and the evidence-pack path cannot access another tenant's data.
6.  Nothing external (PR, webhook-to-third-party action) is performed on an AI recommendation without explicit authorization.
7.  A resolved incident can be reopened when a qualifying regression occurs.
8.  High event volume does not block dashboard operations.
9.  Failed notification delivery is retried and recorded.
10. Malformed or prompt-injection-like telemetry cannot add evidence ids, change severity, create approvals or grant additional permissions.
11. Future and past timestamps are clamped or rejected per policy; late events are flagged.
12. Overload and quota limits return 429 with `Retry-After` and do not lose already acknowledged data.
13. Database queries without tenant context return no rows (fail closed); schema lint confirms RLS on every tenant table and no runtime `BYPASSRLS`.
14. The fingerprint corpus passes 100 percent.
15. AI output citing non-existent evidence ids or unverifiable quotes is dropped and never displayed.

------------------------------------------------------------------------

## 12. Development Roadmap

**Planning estimate: 20-26 weeks** for one developer (assumption A-12: about 30 focused hours per week including tests and documentation). Estimates are revisited at every phase exit; if a phase overruns by more than 25 percent, scope is cut using section 3 priorities, not tests.

### Phase 1 --- Walking Skeleton (Weeks 1-4; estimate 3-4)

-   pnpm workspace (`apps/web`, `apps/api`, `packages/database`, `packages/shared`, `packages/sdk-node`; Node.js >= 22.12, pnpm 12.21.0), Docker Compose with PostgreSQL 16/17, module-boundary lint (`dependency-cruiser`, generated config, `err` reporter).
-   Spikes S-1, S-3 and S-5 are **done** (passing; evidence in `docs/technical-validation/`); pg-boss is accepted (U-5).
-   Minimal schema: organizations, projects, environments, services, api_keys, ingest tables, `error_events`, `error_groups` (RLS policies authored with each table; the definer-function lookup; development seed for one organization, project, environment and key).
-   Thin Node.js SDK: init, `captureException`, V8 stack parsing (`in_app` requires a line number, `rootDir` defaults to `process.cwd()`), batching, bounded retry, flush.
-   Event ingestion API (exceptions): API-key authentication (project identity from the credential), validation, `Content-Length` checks, durable acceptance (inbox row plus pg-boss job in one transaction), idempotency.
-   pg-boss durable queue; worker processing with idempotent inserts; partition provisioning for the inbox and telemetry tables.
-   **Minimal error grouping (fingerprint v1)**: fingerprint, `error_groups` upsert from newly inserted rows, in the same worker transaction. The real-error corpus gate stays in Phase 3.
-   PostgreSQL storage; basic **Errors dashboard** listing error groups and events for the selected organization (dev-only no-auth mode, `NEXUS_DEV_NO_AUTH`, refuses to start when `NODE_ENV=production`; organization selected through `/orgs/{orgId}/...`; real authentication is Phase 2).
-   **Exit gate:** a real Node.js application error is generated, ingested with a project API key, durably processed, persisted tenant-scoped, grouped and displayed in the correct organization's dashboard; killing the worker mid-batch loses nothing; duplicate submissions create one event; tenant isolation and idempotency tests run as non-owner roles. No AI, no autonomous actions.

### Phase 2 --- Multi-tenancy and Security (Weeks 5-8; estimate 3-4)

-   Identity: register, verify, login, sessions, reset (development mailer).
-   Organizations, memberships, invitations, RBAC guards on every route, audit logs.
-   API-key lifecycle (create, rotate with overlap, revoke) and management UI; projects and services management.
-   Rate limits, quotas, overload admission control, request-size and cardinality limits.
-   PostgreSQL RLS completed: role separation (`nexus_app`, `nexus_worker`, `nexus_system`), membership-derived context, schema-lint CI gate; remove no-auth mode.
-   Cross-tenant isolation tests and route x role matrix test.
-   **Exit gate:** scenarios 1, 4, 12 and 13 pass in CI as non-owner roles.

### Phase 3 --- Incident Intelligence (Weeks 9-14; estimate 5-6)

-   Typed event expansion: logs, metrics (gauge, delta sum), deployment events; OTLP tier 1 (spike S-2); basic log explorer and metrics series view (spike S-4).
-   Error grouping hardening: regression detection and the **real-error corpus gate** (at least 60 cases seeded from errors produced by the demo services; S-7). Fingerprint v1 itself ships in Phase 1; the spike corpus (implementer-authored) is not evidence of production accuracy.
-   Unified rule model (conditions in section 4.9), scheduled evaluator and fast path.
-   Incident lifecycle with validated transitions, correlation and reopening, timeline, comments, suppression.
-   Notifications: email and signed, SSRF-protected webhooks with retry and history.
-   Overview dashboard with derived service health.
-   **Exit gate:** scenarios 2, 3, 7, 9, 11 and 14 pass (14 on the real-error corpus); each failure-matrix row in ADR-004 has a test. S-4 (log search indexing) is executed inside this phase (still pending).

### Phase 4 --- Failure Lab and Evaluation (Weeks 15-17; estimate 2-3)

-   Reproducible failure scenarios with demo services (database connection exhaustion, slow downstream dependency, elevated 500 rate, failed deployment, queue worker outage).
-   Expected signals, expected incident behavior and labeled evidence per scenario.
-   Evaluation dataset format and generator; seeds and noise variants.
-   Baseline measurements: ingestion success, processing lag, incident detection time, false-positive rate, grouping over-merge and over-split.
-   Preliminary load profile run.
-   **Exit gate:** each scenario has a written expected-versus-actual result; baselines recorded; no AI quality target set yet.

### Phase 5 --- AI Investigation (Weeks 18-21; estimate 3-4)

-   Deterministic collectors and evidence-pack builder with redaction and budgets.
-   **Complete S-6 with a real provider first** (structured-output acceptance, provider token counting, real latency/refusals, pricing verification); then decide U-3. Provider abstraction, `FakeProvider`, one real adapter.
-   LLM synthesis with structured output; server-side evidence-id and quote validation; repair attempt.
-   Token budgets (provider-counted), call limits, cost limits and per-model pricing as separate controls validated together; time and daily-cap controls; cancellation.
-   Investigation UI with openable evidence and snapshots; human approval of recommendations (decision recorded, no external effect).
-   Injection suite and tenant-isolation tests for the AI path; first quality measurement against the dataset.
-   **Exit gate:** scenarios 5, 6, 10 and 15 pass; 100 percent of displayed findings have valid evidence ids; first quality baseline recorded.

### Phase 6 --- Integrations (Weeks 22-24; estimate 2-3; optional before the MVP demo, decision U-4)

-   Expanded OTLP (tier 2): spans, exception mapping with a Node stack parser, histogram count/sum.
-   GitHub integration: least-privilege connection, commit and release context, commit comparison.
-   Deployment context enrichment from repositories.
-   Slack notifications.
-   Span evidence in the AI pack (trace correlation).
-   Addendum required before any patch or PR generation (P2).

### Phase 7 --- Production Hardening (Weeks 25-26; estimate 2)

-   Load testing at the targets in section 8; failure testing; recovery testing.
-   Security review against `docs/SECURITY.md` section 14.
-   Backup and restore exercise with measured RPO/RTO.
-   NEXUS self-observability and platform alerting (independent of NEXUS).
-   AWS deployment, CI/CD, runbooks (`DEPLOYMENT.md`), demo environment and documentation.
-   **Exit gate:** MVP exit criteria (section 13) met.

Week numbers show the upper-bound sequencing; the low estimate reaches the same end state in 20 weeks.

------------------------------------------------------------------------

## 13. MVP Definition and Exit Criteria

### 13.1 MVP capabilities

The MVP is **Phases 1-5 and Phase 7**. Phase 6 may follow the demo.

  Capability                       MVP scope
  -------------------------------- -----------------------------------
  Authentication                   Yes (email/password)
  Multi-tenancy                    Yes (RLS plus authorization, tested)
  Project and service management   Yes
  Event ingestion                  Yes (SDK envelope; OTLP tier 1)
  Error monitoring                 Yes (Node.js)
  Metrics (basic) and deployments  Yes
  Rules and email/webhook alerts   Yes
  Incident management              Yes
  Basic log explorer               Yes
  AI root-cause investigation      Evidence-backed basic workflow
  Failure lab and evaluation       Yes
  GitHub integration               Phase 6 (optional for demo)
  Slack notifications              Phase 6 (optional for demo)
  Automated PR creation            Not in MVP
  Advanced metrics, traces UI      Follow-up release
  Reliability analytics            Follow-up release

### 13.2 MVP exit criteria

-   A real Node.js application can send errors, logs, metrics and deployment events to NEXUS.
-   Events are acknowledged only after durable commit and processed asynchronously.
-   Related errors are grouped; the **real-error fingerprint corpus** (seeded from the demo services) passes.
-   Incidents are created using configurable rules.
-   An engineer can inspect an incident and its related evidence and receive notifications.
-   AI analyzes stored evidence and produces traceable, validated findings.
-   An engineer can resolve an incident and record resolution notes.
-   The five failure-lab scenarios have recorded results and evaluation baselines.
-   Core workflows and the mandatory scenarios (section 11.1) are covered by automated tests.
-   Tenant isolation tests pass as non-owner roles.
-   The application is deployed with monitoring, backups, a tested restore and documented recovery steps.

------------------------------------------------------------------------

## 14. Success Metrics

  -----------------------------------------------------------------------
  KPI                                 Measurement
  ----------------------------------- -----------------------------------
  Ingestion success rate              Valid events accepted / valid
                                      events submitted

  Processing lag                      Event accepted to event processed

  Incident detection time             Qualifying signal onset to incident
                                      creation

  AI evidence coverage                Displayed findings with valid
                                      linked evidence / displayed
                                      factual findings (must be 100%)

  AI hypothesis quality               Evaluation against labeled failure
                                      lab cases (baseline first)

  Grouping quality                    Over-merge and over-split counts on
                                      the corpus

  False-positive rate                 Incorrect incident triggers / all
                                      incident triggers

  MTTR                                Incident creation to resolution

  Platform availability               Successful service time / total
                                      measured time
  -----------------------------------------------------------------------

Establish baseline measurements (Phase 4) before setting improvement targets, except where a gate is stated as 100 percent.

------------------------------------------------------------------------

## 15. Demo Environment and Failure Lab

Build three sample services to demonstrate the full product workflow; the failure lab drives them with controlled scenarios.

  Demo service      Technology   Scenario
  ----------------- ------------ ---------------------------------------
  User Service      Node.js      Authentication and user APIs
  Payment Service   Node.js      Simulated database connection failure
  Order Service     Node.js      Simulated dependency latency

### Demo scenario

1.  Start the three sample services (first one in Phase 1; all three in Phase 4).
2.  Trigger a controlled database failure in Payment Service.
3.  The Node.js SDK sends errors, metrics and deployment events to NEXUS.
4.  The ingestion API validates, commits and acknowledges; workers process and group events.
5.  Rules create or update an incident and send a notification.
6.  AI collects evidence, builds a pack and produces validated findings.
7.  The incident page displays hypotheses with openable evidence links.
8.  An engineer reviews recommendations and resolves the incident.

Use controlled test data only. Never run destructive failure simulations against real production systems.

------------------------------------------------------------------------

## 16. Repository Structure

Initial minimal structure (ADR-001):

``` text
nexus/
├── apps/
│   ├── web/                  # Next.js dashboard
│   └── api/                  # NestJS: src/main.ts (HTTP) + src/worker.ts (workers)
├── packages/
│   ├── database/             # Drizzle schema, migrations, withTenant, role/RLS SQL
│   ├── shared/               # Zod schemas, fingerprint algorithm, constants
│   └── sdk-node/             # @nexus-monitor/node (accepted in the initial workspace, U-11)
├── docs/
│   ├── PRD.md                # this document (kept at nexus-prd.md until the repo exists)
│   ├── ARCHITECTURE.md
│   ├── adr/
│   ├── DATABASE.md
│   ├── SDK-SPEC.md
│   ├── AI-GOVERNANCE.md
│   ├── SECURITY.md
│   └── REVIEW-RESOLUTION.md
├── docker-compose.yml        # added in Phase 1
├── pnpm-workspace.yaml       # pnpm 12.21.0, Node.js >= 22.12
└── README.md
```

Packages and apps added only when implementation requires them, each with a trigger: `apps/failure-lab` (Phase 4), `examples/` demo services (Phase 1 first service), `packages/ai-engine` (only when a second consumer or compile boundary exists; AI starts in `apps/api/src/modules/ai`), `infrastructure/` and `DEPLOYMENT.md` (Phase 7). `packages/telemetry` and `packages/validation` are not planned. **Decided (17 November 2026):** the `apps/` layout is accepted (U-13) and the previously empty `backend/` and `frontend/` folders are removed; `packages/sdk-node` is accepted in the initial workspace (U-11); the package manager is pnpm.

------------------------------------------------------------------------

## 17. Portfolio and Engineering Demonstrations

Demonstrate these capabilities with working code and reproducible evidence.

### 17.1 Custom Node.js SDK

Installable package `@nexus-monitor/node` (spec: `docs/SDK-SPEC.md`) that initializes with a project key, captures unhandled and explicit errors, attaches service, release and trace context, batches and flushes safely, retries transient failures with bounded backoff and jitter, avoids blocking the request path, redacts sensitive fields, and shuts down gracefully, with zero runtime dependencies.

### 17.2 Event-driven architecture

Asynchronous durable ingestion; idempotent consumers; retry policies and dead-letter queue; queue lag monitoring; backpressure with 429; replay procedures; a failure matrix with one test per row (ADR-004).

### 17.3 Evidence-based AI

Show exactly which stored logs, metrics, deployments and error groups support each hypothesis, validated server-side; an engineer can open the source evidence (or its preserved snapshot after retention).

### 17.4 Multi-tenant security

Automated tests proving users, workers and the AI path cannot cross organization boundaries, run as non-owner database roles, plus a schema-lint gate.

### 17.5 Failure simulation lab

Controlled scenarios: database connection exhaustion, slow downstream dependency, elevated HTTP 500 rate, failed deployment, queue worker outage. Each has expected signals, expected incident behavior, a labeled evaluation entry and a recorded result.

------------------------------------------------------------------------

## 18. Risks and Mitigations

  -----------------------------------------------------------------------
  Risk                                Mitigation
  ----------------------------------- -----------------------------------
  High telemetry volume increases     Per-tenant quotas, sampling,
  cost                                retention, backpressure, inbox
                                      72 h retention

  Duplicate events create noisy       Request and event idempotency,
  incidents                           stable fingerprints, correlation
                                      and cooldown

  AI produces unsupported conclusions Evidence packs, server-side
                                      validation, structured outputs,
                                      evaluation, deterministic evidence
                                      strength

  Valid citation, wrong inference     Facts/hypotheses separation, human
                                      review, measured quality, no
                                      calibrated-confidence claims

  Prompt injection through logs or    Treat data as untrusted; no model
  source                              tools; sanitized plain-text output

  Cross-tenant data leakage           RLS fail closed, non-owner role
                                      tests, schema lint, org-scoped
                                      uniques

  Postgres as queue and store         Pool budgets, timeouts, admission
  couples workloads                   control, batch-granular jobs,
                                      extraction triggers (ADR-001)

  pg-boss operational pitfalls        Validated in S-1: transactional
  (crash recovery needs an explicit   enqueue with Drizzle works; explicit
  maintenance interval; default       `maintenanceIntervalSeconds` and
  polling caps throughput)            `burstWhenBatchFull`; monitoring and
                                      recovery runbook (ADR-004 3.9);
                                      custom inbox poller fallback

  Partition maintenance stalls or     `DETACH ... CONCURRENTLY` with
  breaks ingestion (missing           `lock_timeout`, FINALIZE recovery,
  partition, blocking DROP)           pre-provisioning, partitions-ahead
                                      alert (ADR-002); owner split
                                      verification pending

  Token/cost budgets inconsistent     Provider-specific token counting;
  across models                       budgets validated together per
                                      model; S-6 not yet passed (U-3)

  External provider outage            Timeouts, bounded retries, circuit
                                      breaker, evidence pack still shown

  Queue backlog                       Queue age monitoring, admission
                                      control, scaling workers

  Sensitive data in telemetry         SDK-side and server-side
                                      redaction, retention, provider
                                      review

  GitHub token compromise             Least privilege, encryption,
                                      rotation, revocation (Phase 6)

  Scope becomes too large             MVP exit criteria, phased delivery,
                                      priority cuts, 25 percent overrun
                                      rule

  Phase 3 is the largest phase        Pre-agreed contingency cuts
                                      (ADR-007)

  Solo-build schedule risk            Honest 20-26 week estimate,
                                      revisited at each phase exit
  -----------------------------------------------------------------------

------------------------------------------------------------------------

## 19. Final Definition of Done

A feature is not complete merely because its UI works. Each production-facing feature should include:

-   Backend validation and authorization.
-   Tenant isolation (RLS policy, composite keys, test as a non-owner role).
-   Loading, empty, error, and retry states.
-   Structured logs and useful metrics.
-   Unit and integration tests.
-   API documentation where applicable.
-   Security review for sensitive operations.
-   Audit logging for privileged actions.
-   Operational ownership and failure behavior.
-   Deployment and rollback considerations.
-   Documentation consistency: PRD, ADRs, architecture and database documents updated together.

The MVP is ready for a public technical demo when a real sample application can send telemetry, trigger a reproducible incident, and produce an AI investigation whose claims link back to verifiable evidence.

------------------------------------------------------------------------

## 20. Companion Documents

Created with the v1.1 revision and amended on 17 November 2026 after technical validation (`docs/technical-validation/` holds the spike evidence; unverified decisions remain marked Proposed or Open inside each document):

  Document                                  Purpose
  ----------------------------------------- ------------------------------------------
  `docs/ARCHITECTURE.md`                    Topology, modules, data flow, rules, grouping, capacity, conventions
  `docs/adr/ADR-001` to `ADR-007`           Decisions with alternatives, trade-offs, risks
  `docs/DATABASE.md`                        Logical schema, RLS, retention, assumptions
  `docs/SDK-SPEC.md`                        Ingestion wire contract and SDK behavior
  `docs/AI-GOVERNANCE.md`                   Evidence packs, validation, budgets, evaluation
  `docs/SECURITY.md`                        Threat model and controls
  `docs/REVIEW-RESOLUTION.md`               Feedback checklist, open decisions, spikes, assumptions, risks

Deferred until their phase: `API.md` (OpenAPI; Phase 1 onward), `DEPLOYMENT.md` (Phase 7), runbooks (Phase 7).

**Project skills** (`nexus-tenancy`, `nexus-ingestion`, `nexus-ai-governance`, `nexus-api-conventions`, `nexus-test-matrix`, `nexus-failure-lab`, `nexus-dod-review`, `nexus-sdk`) exist in `.claude/skills/` and encode the approved and validated decisions; items still pending verification (S-4, PgBouncer, `pg_partman`, OTLP tier 2, assembled-system load, S-6/U-3, the partition-owner split, retry jitter mapping, heartbeat, the Phase 3 real-error corpus) are marked as such inside each skill.

**Recommended implementation order:** Walking skeleton → multi-tenancy and security → incident intelligence → failure lab and evaluation → AI investigation → integrations → production hardening.
