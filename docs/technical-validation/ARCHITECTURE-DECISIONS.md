# Architecture Decisions After Technical Validation

- **Date:** 17 November 2026
- **Status update (17 November 2026, later the same day):** the owner reviewed this report and **accepted the proposals below**; they were **applied** to the ADRs, PRD (v1.2), DATABASE, SDK-SPEC, AI-GOVERNANCE, SECURITY, ARCHITECTURE, REVIEW-RESOLUTION and the eight skills. Accepted: U-5 (pg-boss primary, custom poller fallback), U-11, U-13, pnpm (Node >= 22.12, pnpm 12.21.0, PostgreSQL 16/17), the ADR-001/002/003/004/005/006 amendments in section 4 (ADR-003 maintenance ownership applied as the `nexus_maint`/`nexus_partitioner` split, **a proposal whose ownership split is still unverified**). **Not accepted or still open:** U-3 (provider/model undecided), S-6 not passed, S-4, PgBouncer, `pg_partman`, OTLP tier 2, assembled-system load testing, the S-7 real-error corpus (Phase 3 gate). **The body below is the historical record as written at the time**; read the amended documents for the current text.
- **Original status (historical):** Findings and **proposed** amendments awaiting owner review. **No ADR, PRD, architecture, database, SDK, security or skill document had been changed** by that task (only a one-sentence spike-status line in `docs/REVIEW-RESOLUTION.md`, and these reports). "Resolved" below means "supported by executable evidence", not "ADR amended".
- Evidence: `spikes/` (code and per-spike `results/*.json`) and the per-spike reports in this directory.

## 1. Outcome by spike

| Spike | Status | Tests | One-line result |
|---|---|---|---|
| S-3 Drizzle + RLS | **PASS** | 23/23 (PG17), 23/23 (PG16) + overhead | Mechanism works under pooling; **ADR-003 3.4 as written does not work** with `FORCE` RLS |
| S-1 pg-boss | **PASS** | pg-boss 17/17 and custom 12/12, on PG17 and PG16 | Transactional enqueue works with Drizzle; pg-boss recommended with config requirements; both candidates pass |
| S-5 partitions | **PASS** | 23/23 on PG17 and PG16 | In-app maintenance works; **`nexus_system` cannot do partition DDL**; retention must use `DETACH ... CONCURRENTLY` |
| S-2 OTLP | **PASS (tier 1)** | 27/27 | Official exporters (JSON and protobuf, gzip) decode and map; tier 2 not tested |
| S-7 fingerprint | **PASS (spike level)** | 12/12; 71-event corpus (65 real) | v1 implementable; **self-authored corpus, real-error corpus still required**; limitations documented |
| S-6 LLM provider | **PARTIAL, NOT PASSED** | 21/21 pipeline, 11/11 mock adapters, 2 live skipped | **No real provider call possible (no keys); U-3 open** |
| S-8 module boundaries (added) | **PASS** | 8/8 | dependency-cruiser enforces the ADR-001 matrix; two tooling gotchas |

### S-8 summary (module-boundary lint; reported here because it has no separate file)

`dependency-cruiser` 18.7.2, config **generated from the ADR-001 matrix** (`s8-boundaries/matrix.json` to `.dependency-cruiser.cjs`, 14 rules for 12 modules). A project containing every matrix-allowed import (32 imports through public indexes) passes. Rejected as required: a matrix violation (`ingest` to `incidents`), the direct call the matrix says must go through domain-event jobs (`rules` to `notifications`), a deep import into an allowed module (`rules` to `errors/internal/...`; the same module via its public index passes), and a circular dependency. A module may import its own internals. **Gotchas:** (1) the `json` reporter exits **0 even with violations**; CI must use the `err` reporter (exit 1, verified) or read `summary.error`; (2) Windows absolute paths defeat the `/modules/` regexes, so run from the repo root with relative paths. **Not verified:** TypeScript/NestJS path aliases and `eslint-plugin-boundaries`.

## 2. Is the proposed architecture technically viable?

**Yes, with amendments.** The mechanisms the architecture depends on were each proven on real PostgreSQL 16 and 17 with non-owner roles: fail-closed RLS with transaction-local tenant context over Drizzle; atomic business-write + job enqueue (and its failure modes: rollback, crash before/after commit, duplicate delivery, poison, retries); daily partitions with safe retention; OTLP decoding with official exporters; fingerprinting; and mechanical module-boundary enforcement. No spike falsified a core decision.

What the evidence does **not** show: end-to-end behavior of the assembled system at the 200 events/s target (components were measured separately, locally), any PgBouncer/managed-service behavior, `pg_partman`, tier-2 OTLP, real-world fingerprint accuracy, and anything about an LLM provider.

## 3. Is NEXUS ready for the walking skeleton (Phase 1)?

**Yes, conditionally**, once the owner (a) reviews and accepts the proposed amendments in section 4 (at minimum the ADR-003 3.4 function ownership, the ADR-003/ADR-002 maintenance-role and retention changes, and the ADR-004 pg-boss configuration requirements), (b) answers the cheap open decisions (section 5), and (c) accepts that **S-6 does not block Phases 1-4** (AI work starts in Phase 5; the provider decision becomes a gate at the start of Phase 5). The walking skeleton itself touches only mechanisms validated here (ingest to durable inbox to worker to PostgreSQL, tenant context, queue).

## 4. Proposed ADR/document amendments (NOT applied)

### ADR-001 (architecture style and repository)

- Record `dependency-cruiser` (config generated from the module matrix, `err` reporter in CI, relative paths) as the module-boundary tool, noting TypeScript/NestJS alias handling is unverified.
- Resolve U-13 and U-11 per the owner's decision (see `REPOSITORY-AUDIT.md`; recommendations: `apps/` layout; keep `packages/sdk-node`).
- Note the monorepo package manager decision (pnpm is not installed on the machine).

### ADR-002 (database and ORM)

- Confirm: declarative policies are possible in Drizzle (`pgPolicy`, `.enableRLS()`), but **`FORCE ROW LEVEL SECURITY`, roles, grants, functions and partitions are hand-written SQL** (strengthens item 2).
- Item 5 (partitions): **retention uses `DETACH PARTITION ... CONCURRENTLY` (autocommit, with `lock_timeout`) then `DROP`, with a `FINALIZE` recovery path**; plain `DROP` stalled inserts for the whole lock wait (about 2 s, bounded only by `lock_timeout`) while a long reader was active. Explicit `+00` bounds and database `timezone = UTC`; **no DEFAULT partition**; pre-provision at least today+2, alert when partitions-ahead < 2; verify attachment via `pg_inherits`; advisory lock for single-runner maintenance; mandatory time predicate on all queries (365 partitions without one plan in 19-26 ms).
- State that `pg_partman` was not evaluated and managed-service availability is unverified; in-app maintenance is the validated path.

### ADR-003 (tenant isolation)

- **3.4 (must change):** a `SECURITY DEFINER` lookup owned by `nexus_owner` returns **no rows** under `FORCE` RLS. Proposed: function owned by a `NOLOGIN`, `NOBYPASSRLS` role (`nexus_definer`) with `SELECT` on `api_keys` and a role-specific `FOR SELECT TO nexus_definer USING (true)` policy; `nexus_owner` is made a member of that role to reassign ownership without a superuser, which (verified) also lets the owner role read `api_keys` rows (migration role only). The untested alternative is a `NOLOGIN BYPASSRLS` definer role (the schema-lint "no runtime `BYPASSRLS`" rule would exempt non-login roles).
- **3.1 (must change):** `nexus_system` (`BYPASSRLS`) **cannot create or drop partitions**: DDL requires ownership of the parent (or membership in the owner role). Decide: maintenance as a member of the owner role, or as `nexus_owner` from deploy/maintenance tooling. `BYPASSRLS` does not confer DDL rights.
- 3.2: add that a non-UUID org id fails with `22P02` (fail-closed but noisy): validate before entering `withTenant`. Measured cost: about 0.7-0.8 ms mean for the extra `set_config` round trip (local); no measurable predicate overhead; the `(SELECT ...)` wrapper's benefit is not demonstrated at this scale.
- Confirm 3.3 (partition policies and no direct grants), composite FKs, org-scoped uniques (each with a negative control that demonstrates the leak).

### ADR-004 (ingestion and queue)

- **U-5:** record pg-boss as the decision (evidence in `S-1-PGBOSS-VALIDATION.md`), behind the `IngestQueue` port, with required configuration: runtime `migrate:false, createSchema:false`; owner-run schema install and queue creation at deploy time; **supervision enabled with a deliberately set `maintenanceIntervalSeconds`** (the default is hours, so crashed-worker jobs are not recovered otherwise); `burstWhenBatchFull` on the ingest queue (default polling capped end-to-end throughput at about 79 jobs/s in the test); retry/backoff/jitter mapped to pg-boss options and verified (only a fixed 1 s delay was tested).
- 3.3: crash-recovery time is about `expireInSeconds` + the maintenance interval; the proposed 120 s expiry therefore implies roughly 2.5 minutes. `heartbeatSeconds` (faster dead-worker detection) is untested.
- 3.6: the cached overload flag needs a bounded direct SQL query or lowered pg-boss stats intervals (default 60 s); untested.
- The Drizzle-to-pg-boss adapter is validated for `send` only.
- Inbox partitioning, idempotency table and 72 h retention are consistent with S-5.

### ADR-005 (telemetry and SDK)

- 3.2: decoders **generated from a pinned `opentelemetry-proto`**; the current official transformer package has no request decoder. Receiver must reject on `Content-Length` and send `Connection: close` on early errors (a connection-reuse bug was found and fixed in the spike). Per-record rejections via `partialSuccess` with actionable messages; int64 as strings. Tier 2 remains unverified.
- 3.4 / `ARCHITECTURE.md` 8: document limitations L1-L4 and the caller-sensitivity judgment J1; the 60-case corpus requirement is met mechanically but the **real-error corpus from the demo services remains a Phase 3 gate**; the 5-frame depth is unvalidated.
- `SDK-SPEC.md` section 4: `in_app` must also require a line number (pseudo-frames such as `at async Promise.any (index 0)`); `rootDir` must default to `process.cwd()`; `AggregateError` has no frames.

### ADR-006 (AI investigation)

- 3.4: token budget enforcement needs a **provider-accurate** pre-call count (for Claude, `count_tokens`); a `chars/3.5` heuristic under-estimated on 5 of 6 content types (up to 74%). USD 0.25 per investigation is **inconsistent with 24k/4k/2 calls** for premium models (computed from documented prices): Fable 5.1 one call $0.44; Opus 5.5 two calls $0.352. Set the knobs together or make the cap per-model.
- 3.5: provider SDKs must be created with `maxRetries: 0` (verified on a mock).
- `max_tokens` on thinking-always-on models must cover reasoning (documentation-sourced, unmeasured).
- **U-3 stays open.** Provider-side structured-output acceptance of the pack schema is unverified for both providers.

### ADR-007

No amendment required. If S-1 or S-6 add work, revisit the Phase 1 and Phase 5 estimates.

### Other documents and skills (after the ADRs are decided)

`DATABASE.md` (roles incl. `nexus_definer`; `pgboss` schema and grants; maintenance role), `ARCHITECTURE.md` (section 8 limitations; maintenance and retention), `SDK-SPEC.md` (in_app, rootDir), `SECURITY.md` (definer function; maintenance role), `REVIEW-RESOLUTION.md` (spike table), and the "Pending verification" sections of `nexus-tenancy`, `nexus-ingestion`, `nexus-ai-governance`, `nexus-sdk`, `nexus-test-matrix`, `nexus-dod-review`. They currently still say no spike was executed; that is stale as of this report but was deliberately **not** edited without your review.

## 5. Open decisions: status

| ID | Status after validation |
|---|---|
| **U-5** pg-boss vs custom poller | **Evidence supports pg-boss**; owner acceptance pending. Custom poller remains a valid fallback (it passed all scenarios). |
| **U-10** module-boundary tooling | **Tool proven** (dependency-cruiser, S-8); package manager (pnpm vs npm) still open; pnpm not installed locally. |
| **U-11** `packages/sdk-node` | Recommendation: keep (shared corpus tests need SDK parser + server fingerprint). Owner decision pending. |
| **U-13** `backend/` `frontend/` vs `apps/` | Both empty; recommendation: adopt `apps/`. Owner decision pending; **not restructured**. |
| U-6 env-scoped keys | No evidence gathered; unchanged. |
| U-1, U-2, U-4, U-7, U-8, U-9, U-12 | Unaffected. |
| **U-3** provider/model | **Open**; S-6 live tests not run. |

Spikes: S-1, S-2 (tier 1), S-3, S-5, S-7 (spike level), S-8: **executed with passing results**. S-4 (log search indexing) was **not part of this task and remains unexecuted**. S-6: **partial**.

## 6. Remaining unverified (consolidated)

- Assembled-system load at 200 events/s and burst 1,000 events/s; autovacuum/bloat of queue tables; multi-instance behavior.
- PgBouncer / pooled-connection behavior for `set_config` and pg-boss; pg-boss heartbeat recovery; `LISTEN/NOTIFY`; retry jitter mapping; adapter paths other than `send`.
- `pg_partman` and managed-service (RDS/Aurora) availability and role limits.
- OTLP tier 2 (spans, exception mapping, histograms, cumulative sums), gRPC, Collector sender, exporter behavior on `429`.
- Real-world fingerprint accuracy; alternative frame depths; TypeScript/bundled/source-mapped and POSIX stacks.
- Everything provider-specific for AI (acceptance, latency, refusals, token counts, actual cost, quality).
- Log search indexing (S-4, not attempted).
- TypeScript/NestJS module-boundary linting.

## 7. Recommended next steps

1. Owner reviews this directory; decides U-5, U-11, U-13 and the package manager; accepts or edits the section 4 amendments.
2. Apply the accepted amendments to the ADRs and companion documents, then update the "Pending verification" sections of the affected skills in the same change.
3. Run the S-6 live tests with provider keys (or defer to the start of Phase 5), and schedule S-4 inside Phase 3 as planned.
4. Begin Phase 1 (walking skeleton) only after steps 1-2.
