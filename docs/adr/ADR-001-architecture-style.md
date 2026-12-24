# ADR-001: Architecture Style and Repository Structure

- **Status:** Approved baseline (owner, 17 November 2026). **Amended 17 November 2026 after technical validation** (S-8 boundary tooling, U-10 tooling part, U-11, U-13 and the package manager are resolved). Still pending: dependency-cruiser behavior with TypeScript/NestJS path aliases in the real workspace; Turborepo question (not adopted). Cross-ADR pending items: S-4, PgBouncer, `pg_partman`, OTLP tier 2, assembled-system load testing, S-6/U-3, partition-owner split verification, retry jitter mapping, pg-boss heartbeat.
- **Date:** 17 November 2026. **Amended 18 November 2026 (owner decision 5, Phase 3 planning):** explicit `logs`, `deployments` and `metrics` modules; matrix and `tools/boundaries/matrix.json` updated together (`pnpm boundaries` passes).
- **Related:** ADR-002, ADR-004, ADR-007, `ARCHITECTURE.md`, `docs/PHASE3-IMPLEMENTATION-PLAN.md`
- **Resolves review items:** #11 (simplify repository), part of #12

## 1. Context and problem

NEXUS has several workloads with very different shapes:

- A latency-sensitive, write-heavy ingestion path.
- Bursty asynchronous processing (grouping, rule evaluation).
- Read-heavy dashboard queries.
- Slow, expensive, externally dependent AI investigations.

The project is built by one developer, is portfolio-grade, and must demonstrate sound boundaries and operability without drowning in distributed-system overhead. The original PRD already chose a modular monolith with workers but also listed six packages and an `infrastructure/` tree up front, which contradicts its own "avoid empty packages" advice.

We need to decide (a) the deployment/architecture style and (b) the initial repository layout.

## 2. Alternatives considered

| Option | Summary | Verdict |
|---|---|---|
| A. Microservices | Separate ingest, incident, AI, notification services, each with its own deployment | Rejected. Operational cost (service discovery, distributed tracing, cross-service transactions, N pipelines) exceeds any benefit for one developer and one team. |
| B. Single-process monolith | API, background jobs and AI in one process | Rejected. AI jobs and queue consumers would compete with request handling for CPU/memory and connections; no independent scaling or crash isolation. |
| C. Modular monolith + separate worker entrypoint | One codebase and one image, started as `api` (HTTP) or `worker` (queue consumers) | **Chosen.** |
| D. Serverless functions per capability | Lambda per route/consumer | Rejected. Cold starts on ingest, awkward Postgres connection management, harder local reproduction, harder failure-lab. |

## 3. Decision

1. **Modular monolith** in NestJS with **two entrypoints** in `apps/api`: `src/main.ts` (HTTP) and `src/worker.ts` (queue consumers, no public HTTP listener except a health/metrics port).
2. Both entrypoints build into **one container image** and run as different commands, so they are always version-aligned and deployed together.
3. Workers run as **named worker pools** selected by configuration (`WORKER_QUEUES=ingest,rules` etc.), so AI jobs can never starve ingestion processing. Initially one process may run all pools locally; in deployment `ingest` and `ai` run as separate tasks.
4. Module boundaries are enforced **mechanically** (lint rule, see section 5), not by convention.
5. **Next.js is a pure frontend.** It calls the NestJS API through a same-origin path (`/api/*` rewrite in dev, path-based routing on the load balancer in production). No business logic or database access in Next.js.
6. **Repository structure** (minimal):

```text
nexus/
├── apps/
│   ├── web/        # Next.js dashboard
│   └── api/        # NestJS: src/main.ts (HTTP) + src/worker.ts (workers)
├── packages/
│   ├── database/   # Drizzle schema, migrations, withTenant(), role/RLS SQL
│   ├── shared/     # Zod schemas (event envelope, API DTOs), fingerprint algorithm, constants
│   └── sdk-node/   # @nexus-monitor/node (zero runtime dependencies)
├── docs/           # PRD, ARCHITECTURE, ADRs, DATABASE, SDK-SPEC, AI-GOVERNANCE, SECURITY
├── docker-compose.yml   # added in Phase 1 (Postgres only)
├── pnpm-workspace.yaml
└── README.md
```

7. **`packages/sdk-node` (`@nexus-monitor/node`) is in the initial workspace (U-11, accepted 17 November 2026).** It is an independently installable and publishable artifact with a different dependency policy (zero runtime dependencies), so it cannot live inside `shared`. Evidence (S-7): the shared corpus tests need both the SDK-side V8 stack parser and path normalization and the server-side fingerprint algorithm, so the SDK package is a dev dependency of the fingerprint/corpus tests (otherwise the parser would be duplicated and could drift).
8. **The `apps/` layout is accepted (U-13, 17 November 2026).** The previously empty `backend/` and `frontend/` folders are removed; there was no content or history to migrate.
9. **Package manager: pnpm workspaces (U-10, accepted 17 November 2026).** Required toolchain, recorded here and pinned in the repository: **Node.js >= 22.12** (pg-boss 12 requirement; validated with 24.16.0), **pnpm 12.21.0** (pinned via the root `package.json` `packageManager` field; the validated version), **PostgreSQL 16 or 17** (both validated by the spikes; ADR-002 requires 16 or newer). Turborepo is not adopted until build times justify it.
10. **Module-boundary enforcement: `dependency-cruiser` (S-8 evidence).** The configuration is **generated from the module matrix** in section 5 (the matrix is the single source of truth), enforces "public index only" imports and forbids circular dependencies, and runs in CI with the **`err` reporter** (the `json` reporter exits 0 even when violations exist) from the repository root with **relative paths** (absolute Windows paths defeat the `/modules/` rules). TypeScript/NestJS path-alias handling was not exercised in the spike and must be verified in the real workspace (pending).
11. **Packages are added only on a trigger** (table below). Everything else starts as a folder inside `apps/api/src/modules/`.
### 3.1 Future package triggers

| Candidate | Created only when | Until then |
|---|---|---|
| `packages/ai-engine` | A second consumer (e.g., failure-lab evaluator CLI) needs it, or a compile/dependency boundary is required | `apps/api/src/modules/ai` |
| `packages/telemetry` | NEXUS self-telemetry setup is needed by more than one app | Inline in `apps/api/src/platform` |
| `packages/validation` | Never planned; Zod schemas live in `shared` | `packages/shared` |
| `apps/failure-lab` | Phase 4 starts (complete Failure Lab application and evaluation framework) | Not created. The Phase 3 demo-service corpus capture (owner decision 4, 18 November 2026) lives in `tools/failure-lab-capture/` as plain capture scripts and fixtures, not as an app |
| `examples/` (demo services) | Phase 1 needs a real sample app (one service); the three-service demo grows in Phase 4 | Not created; Phase 3 capture services live under `tools/failure-lab-capture/` |
| `infrastructure/` (IaC) | Phase 7 | Not created |
| Search/log store extraction | Spike S-4 shows log query p95 above 1 s at target volume, or storage cost is unacceptable | PostgreSQL |

### 3.2 Extraction triggers (when to split a deployable)

- **Ingest as its own service:** ingest p95 is degraded by dashboard load despite isolated connection pools and statement timeouts, or ingest needs an independent release cadence.
- **AI worker as its own service:** AI job memory/CPU contends with other workers on the same task, or it needs a different network egress policy.
- **Any module as a service:** only with a measured scaling or ownership reason, written as a new ADR.

## 4. Reasons

- One developer, one deploy unit: lowest operational overhead while still showing separation of concerns.
- Separate worker entrypoint gives crash and scaling isolation for the workloads that matter, without a second codebase.
- Mechanical boundary enforcement is what makes later extraction cheap; without it a modular monolith decays into a big ball of mud.
- Keeping Next.js free of backend logic avoids two places to implement authorization.

## 5. Module map and dependency rules

Modules live in `apps/api/src/modules/<name>/`. Each exposes a public `index.ts` (service interfaces and domain-event types); deep imports into another module are forbidden.

| Module | Owns |
|---|---|
| `platform` | Config, DB access, queue adapter, logging, health, request context (cross-cutting; may be imported by all) |
| `identity` | Users, sessions, password reset, email verification |
| `tenancy` | Organizations, memberships, invitations, RBAC, audit logs |
| `catalog` | Projects, environments, services, API keys, quotas |
| `ingest` | Credential authentication, validation, admission control, durable acceptance, OTLP receiver |
| `telemetry` | Normalization and the typed dispatch of the worker handler (`process-ingest-request`); error-event storage and queries. Log, metric and deployment storage live in their own modules and are called through their public write interfaces |
| `errors` | Fingerprinting, error groups, regression detection, the public read port used by incidents for trace/evidence queries |
| `logs` | `log_records` storage, the ingestion write interface, retention, the read/search API, log query DSL compiler, log search (owner decision FD-3: log storage and responsibilities stay here; `telemetry` only dispatches to the write interface; log text search is a pending decision gate, FD-4) |
| `metrics` | `metric_series` / `metric_points` storage (write interface), basic query and aggregation, the series reader used by rules |
| `deployments` | `deployments` storage, suspect-deployment correlator, deployment impact query |
| `rules` | Unified detection/alert rules, evaluation, firings |
| `incidents` | Incident lifecycle, correlation, timeline, comments |
| `notifications` | Channels, delivery state machine, webhook/email senders |
| `ai` | Evidence collection, packs, provider abstraction, validation, investigations |
| `integrations` | GitHub, Slack (Phase 6) |

Allowed dependencies (row may import column; amended 18 November 2026, identical to `tools/boundaries/matrix.json`):

| | platform | identity | tenancy | catalog | ingest | telemetry | errors | logs | metrics | deployments | rules | incidents | notifications | ai |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| identity | x | | | | | | | | | | | | | |
| tenancy | x | x | | | | | | | | | | | | |
| catalog | x | | x | | | | | | | | | | | |
| ingest | x | | | x | | x | | | | | | | | |
| telemetry | x | | | x | | | x | x | x | x | | | | |
| errors | x | | | x | | | | | | | | | | |
| logs | x | | | x | | | | | | | | | | |
| metrics | x | | | x | | | | | | | | | | |
| deployments | x | | | x | | | x | | | | | | | |
| rules | x | | | x | | x | x | | x | | | | | |
| incidents | x | | x | x | | | x | | | x | x | | | |
| notifications | x | | x | x | | | | | | | | x | | |
| ai | x | | | x | | x | x | | | | | x | | |

`integrations` imports only `platform` (Phase 6). The graph is acyclic (checked by `no-circular` and by the topological order platform, identity, tenancy, catalog, errors/logs/metrics, deployments, telemetry, ingest/rules, incidents, notifications/ai).

**Justification of each new or changed edge (one line each):**

- `logs -> platform, catalog`: needs config, DB access and project/environment/service resolution only; owns its table, so it needs nothing from errors or telemetry.
- `metrics -> platform, catalog`: same reasoning; series cap and service resolution come from `catalog`.
- `deployments -> platform, catalog, errors`: the impact query reads new error groups and release columns through the public port of `errors`; `errors` never imports `deployments` (it sets `first_seen_release` itself), which keeps the edge one-directional.
- `telemetry -> logs, metrics, deployments`: the worker's typed dispatch calls each owner's public write interface instead of writing tables it does not own (no shared-table writes).
- `rules -> metrics`: the `metric_threshold` evaluator reads series through the public metrics reader. `rules -> deployments` is deliberately **not** allowed. **This is a decided item, not an open one (owner decision FD-2, 18 November 2026):** there is no direct `rules -> deployments` import; deployments reach rules only through the `rule-fast-path` queue job (kind `deployment_failed`) and reach incidents through `link-deployment` (Part A contract), so no import is needed. An import edge could only be added later by an explicit amendment of this ADR.
- `incidents -> deployments`: incident creation reads suspect deployments through the public correlator and writes `incident_links` itself.
- `incidents -> errors`: traces and error evidence are read through a public reader in `errors` (not `telemetry`).
- `incidents -> notifications` and `rules -> notifications` are not allowed: both reach `notifications` only through queue jobs (`incident-domain-event`, `rule-notify`) enqueued in the same transaction as the event; `notifications -> incidents` is unchanged (it reads incident and firing types for message content).
- `ai`: unchanged for now; read access to logs, deployments and metrics evidence is added by an amendment when Phase 5 starts.

Cross-module reactions happen through **domain events delivered as queue jobs** (see ADR-004), not direct calls, wherever the reaction is not part of the same transaction boundary. Enforcement tool: `dependency-cruiser` with a config generated from this matrix (decision 10; `eslint-plugin-boundaries` was not evaluated).

## 6. Consequences and trade-offs

- All modules share one PostgreSQL database: one failure domain, one schema-evolution pipeline, and a shared connection budget. Mitigation: per-entrypoint connection pools with fixed sizes (ARCHITECTURE section 9).
- Modules own their tables; other modules read them only through the owning module's service or an explicitly documented read model. This is a convention backed by lint for code imports, but **cannot be enforced at the SQL level**. Reviewers must check it.
- Worker pools in one image mean a bad deploy affects all pools; rolling deploys and health checks mitigate.
- Choosing not to create packages up front means some folder moves later; accepted as cheaper than premature abstraction.

### What this decision does not solve

- A modular monolith does not give fault isolation inside a process: a memory leak in an AI job can crash a worker that is also running other pools if pools are co-located. Pool separation in deployment is the mitigation.
- Boundary rules do not prevent a shared-database coupling (two modules writing the same table). Table ownership must be reviewed.

## 7. Risks and unresolved questions

- **U-10 (resolved):** pnpm workspaces; boundary tooling proven by S-8. Remaining: TypeScript/NestJS alias handling in the real workspace (pending verification) and keeping the generated config in sync with the matrix in CI.
- **U-11 (resolved):** `packages/sdk-node` accepted. **U-13 (resolved):** `apps/` layout accepted.
- The boundary lint must be wired into CI in Phase 1 with at least one failing-example test (the S-8 fixtures are the reference).
- Risk: the worker's NestJS application-context bootstrap can accidentally load HTTP-only modules; keep module imports explicit per entrypoint.

## Amendment 17 November 2026 (technical validation)

- U-10 tooling, U-11, U-13 and the package manager are decided (decisions 7-10 above).
- Evidence: `docs/technical-validation/ARCHITECTURE-DECISIONS.md` (S-8 section), `S-7-FINGERPRINT-VALIDATION.md` (SDK parser plus server fingerprint share a corpus), `REPOSITORY-AUDIT.md` (empty `backend/`/`frontend/`; pnpm not preinstalled).
- Pending: dependency-cruiser with TypeScript/NestJS path aliases; `eslint-plugin-boundaries` not evaluated.

## Amendment 18 November 2026 (owner decision 5, Phase 3 planning)

- **Approved:** explicit `logs` and `deployments` modules, plus a `metrics` module (the approved small Phase 3 metrics workstream needs its own table owner). Section 5 and `tools/boundaries/matrix.json` were changed together; `pnpm boundaries` reports no violations (the new module directories do not exist yet, so the rules are exercised when the modules are created).
- **Decided design points:** `telemetry` dispatches to the owning modules' public write interfaces; `incidents` reads traces through a public reader in `errors` and talks to `notifications` only through queue jobs; `rules` has no edge to `deployments`.
- **Final planning decisions (18 November 2026, `docs/PHASE3-IMPLEMENTATION-PLAN.md` section 2.4):** FD-2 the queue-based boundary between rules and deployments (queue jobs `rule-fast-path` and `link-deployment`) is the approved design, not an open item; FD-3 `log_records` storage, its write interface, retention and read/search API stay in `logs` (no log storage moves into `telemetry`); FD-4 the log-search architecture stays an explicit decision gate after spike S-4 (the extraction trigger in section 4 is unchanged).
- **Package triggers (3.1):** `apps/failure-lab` stays a Phase 4 deliverable; the Phase 3 corpus capture uses `tools/failure-lab-capture/` (plain scripts and fixtures, no app).

