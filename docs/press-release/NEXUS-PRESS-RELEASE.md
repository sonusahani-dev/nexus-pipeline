# NEXUS — AI Production Incident Intelligence Platform
### Press & GitHub Release Announcement

**Detect. Investigate. Understand. Resolve.**

---

## Overview: What NEXUS Is & What It Does

**NEXUS** is a B2B, multi-tenant **AI Production Incident Intelligence Platform** built to help engineering teams detect abnormal production behavior, correlate failures across services and releases, and investigate root causes using verifiable evidence before taking action.

Instead of forcing engineers to jump across separate log viewers, metric dashboards, error trackers, and CI/CD deployment logs during an outage, NEXUS unifies application **errors, logs, metrics, and deployment events** into a single, tenant-isolated incident lifecycle—combining deterministic correlation with an **evidence-pack-first** AI investigation workflow.

---

## How NEXUS Works

NEXUS is architected as a **modular monolith with a dedicated worker entrypoint** (NestJS API + NestJS Worker, Next.js Web UI, and PostgreSQL with `pg-boss` as a durable queue):

1. **Authenticated, Credential-Derived Ingestion**
   - Applications send exceptions and telemetry through the thin Node.js SDK (`@nexus-monitor/node` via `POST /api/v1/ingest/events`), standard **OTLP/HTTP** exporters (`/api/v1/otlp/v1/logs` and `/v1/metrics`), or CI/CD pipelines (`POST /api/v1/ingest/deployments`).
   - Organization, project, and environment identity are **derived strictly from the verified project API key**—never trusted from client-supplied payload fields.
2. **Transactional Durability (`202 Accepted` = Committed)**
   - Incoming batches are validated, checked against per-project rate limits, monthly tenant quotas, and overload admission controls, then written to `ingest_requests` and enqueued into `pg-boss` **within the same PostgreSQL transaction**.
   - Workers process events asynchronously with at-least-once semantics, idempotent database writes (`ON CONFLICT DO NOTHING`), and 72-hour replay support.
3. **Deterministic Grouping, Rules & Correlation**
   - **Error Grouping:** Node.js stack traces are normalized into deterministic fingerprints (`error_groups`), tracking `first_seen_release`, `last_seen_release`, and automatic regression detection.
   - **Rule Evaluation:** Both fast-path triggers (on new or regressed error groups) and scheduled sweeps (`RuleSweeper`) evaluate error-count and metric-threshold rules to open or update incidents safely using advisory locks and optimistic concurrency.
   - **Service & Deployment Correlation:** `correlator_version=1` links related signals by shared trace ID and one-hop inferred or declared service dependencies (`peer.service` / trace co-occurrence), while `DeploymentCorrelator` surfaces recent releases as suspect changes.
4. **Alerting & Evidence-Pack-First Investigation**
   - Incidents route notifications to SSRF-validated, HMAC-signed webhooks and email channels.
   - Redacted telemetry is assembled into structured evidence packs for investigation, keeping a strict boundary between **observed facts, hypotheses, and human-approved actions**.

---

## Key Benefits for Engineering Teams

- **Faster Incident Triage:** All signals—stack traces, surrounding logs, metric spikes, and recent deployments—are correlated into one incident timeline.
- **Zero Vendor-Lock-In Telemetry:** Supports both the lightweight `@nexus-monitor/node` SDK and standard OTLP/HTTP (protobuf and JSON).
- **Multi-Tenant Security by Design:** Enforces PostgreSQL Row-Level Security (RLS) with transaction-local tenant context (`withTenant`), server-side RBAC, encrypted channel secrets (AES-256-GCM), and pre-storage secret scrubbing.

---

## Saving Time & Reducing Investigation Complexity

During a production outage, the biggest bottleneck is **manual search and context-switching**. NEXUS reduces both operational time and query complexity through:

- **Noise Collapse via Fingerprinting:** Thousands of identical runtime exceptions collapse into a single `error_group` with occurrence counts and release metadata, so engineers inspect one root issue instead of thousands of raw events.
- **Fast-Path Rule Triggers:** Rather than polling entire tables on slow intervals, error-group writes enqueue fast-path rule checks inside the same tenant transaction for immediate detection.
- **Keyset Cursor Pagination:** Log queries use HMAC-bound keyset cursors instead of expensive `OFFSET` scans, keeping pagination predictable as log volume grows.
- **Deterministic One-Hop Correlation:** Linking errors to incidents via trace IDs and effective one-hop service dependencies eliminates manual cross-service log grepping.

---

## Improving Code Quality & Engineering Discipline

NEXUS is built to raise code quality both in the platform itself and in the teams that adopt it:

- **Enforced Module Boundaries:** CI validates module imports against the ADR-001 allowed-dependency matrix using `dependency-cruiser`, preventing accidental tight coupling and circular dependencies.
- **Release-Aware Error Tracking:** Every error group tracks `first_seen_release` and `last_seen_release`, giving developers immediate feedback on which commit or release introduced a bug or caused a regression.
- **Reproducible Failure Lab:** NEXUS includes a dedicated Failure Lab (`apps/failure-lab` and `tools/failure-lab-capture`) with seeded, hand-labeled failure scenarios and real-SDK error fixtures so detection and grouping accuracy are measured against real baselines rather than assumptions.
- **Route-by-Role Verification:** Server-side RBAC and cross-tenant isolation are verified by automated test matrices rather than UI-only checks.

---

## Keeping Production Resilient & Preventing Outages

NEXUS is designed so that **neither telemetry monitoring nor bad releases silently break production**:

- **Non-Blocking Telemetry Path:** Application services never wait on rule evaluation, correlation, or AI synthesis. Ingestion returns `202` as soon as the batch is durably committed, protecting host application latency.
- **Overload & Quota Protection:** Built-in admission control, per-project rate limits, and a 500-series-per-project metric cap prevent noisy services from exhausting shared database resources.
- **Poison-Event Isolation & Safe Partitioning:** Malformed or unsupported events are isolated as `PoisonError`s without crashing worker loops, and time-series retention uses `DETACH PARTITION ... CONCURRENTLY` with `lock_timeout` to avoid blocking live production queries.
- **Rapid Regression & Deployment Correlation:** By tying error spikes and regressions directly to recent deployment events, teams catch faulty releases early and resolve issues before they cascade into prolonged outages.

---

*Built with Node.js, TypeScript, NestJS, Next.js, PostgreSQL, pg-boss, Drizzle ORM, and OpenTelemetry.*
