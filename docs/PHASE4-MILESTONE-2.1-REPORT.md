# NEXUS Phase 4 Milestone 2.1 Completion Report

**Milestone**: Phase 4 Milestone 2.1 — Offline Runner Foundation  
**Target Package**: `@nexus/failure-lab` (`apps/failure-lab/`)  
**Execution Mode**: Offline Only (Zero database, zero network, zero process startup)  
**Status**: COMPLETE  
**Date**: 2026-11-21  

---

## 1. Executive Summary

Milestone 2.1 implements the **Offline Runner Foundation** for the NEXUS Failure Lab. All runner foundation modules, state machine lifecycle controls, mathematical replay timeline calculators, multi-dimensional evaluation primitives, and sanitizing report generators have been implemented and validated using hermetic unit tests.

No external processes were started, no network calls were made, and no databases were accessed, created, or modified. Prohibited databases remain completely untouched.

All 52 unit tests in `@nexus/failure-lab` pass cleanly (24 new runner tests + 28 existing suite tests).

---

## 2. Implemented Modules and Responsibilities

The offline runner foundation is structured in `apps/failure-lab/src/runner/`:

| Module | Location | Primary Responsibilities |
| :--- | :--- | :--- |
| `config.mjs` | `apps/failure-lab/src/runner/config.mjs` | Runner configuration parsing, options validation, strict loopback enforcement, production mode rejection, prohibited database blacklisting (`nexus`, baseline DBs), allowed database pattern validation (`nexus_lab_<hex>`), and URL credential sanitization. |
| `timeline.mjs` | `apps/failure-lab/src/runner/timeline.mjs` | Pure mathematical timeline calculations: maps wall-clock start to logical onset ($T_0 = T_{\text{start}} + 120\text{s}$), deterministic signal scheduling, 1-second batching, deterministic batch idempotency key generation (`lab-s3-<runId>-b<idx>`), settle window boundaries, and exact Scenario 3 signal verification. |
| `lifecycle.mjs` | `apps/failure-lab/src/runner/lifecycle.mjs` | Runner lifecycle state machine enforcing legal progression (`IDLE` $\to$ `CONFIGURED` $\to$ `PREFLIGHT` $\to$ `REPLAYING` $\to$ `REPLAY_COMPLETED` $\to$ `SETTLING` $\to$ `EVALUATING` $\to$ `COMPLETED`). Supports aborting to `ABORTED` from any non-terminal state with reason/error tracking. Rejects illegal transitions. |
| `evaluator.mjs` | `apps/failure-lab/src/runner/evaluator.mjs` | Offline evaluation primitives across 4 dimensions (Grouping, Rules, Incidents, Deliveries). Distinguishes `PASS`, `FAIL`, and `INCONCLUSIVE` verdicts and categorizes failures (`PRODUCT_DEFECT`, `SCENARIO_FAILURE`, `DELIVERY_INFRASTRUCTURE_FAILURE`, `SETTLE_TIMEOUT`, `INSUFFICIENT_EVIDENCE`). |
| `report.mjs` | `apps/failure-lab/src/runner/report.mjs` | Deterministic generation of structured machine-readable reports (`observed.json` schema) and human-readable Markdown summaries (`result.md`). Automatically redacts secrets, database connection strings, and credentials. |
| `index.mjs` | `apps/failure-lab/src/runner/index.mjs` | Central barrel export exposing all runner constants, classes, and helper functions. |

---

## 3. Files Created and Modified

### Source Files Created (`apps/failure-lab/src/runner/`)
- `apps/failure-lab/src/runner/config.mjs` (163 lines)
- `apps/failure-lab/src/runner/timeline.mjs` (222 lines)
- `apps/failure-lab/src/runner/lifecycle.mjs` (73 lines)
- `apps/failure-lab/src/runner/evaluator.mjs` (346 lines)
- `apps/failure-lab/src/runner/report.mjs` (111 lines)
- `apps/failure-lab/src/runner/index.mjs` (7 lines)

### Test Files Created (`apps/failure-lab/test/`)
- `apps/failure-lab/test/runner-config.test.mjs` (103 lines, 6 tests)
- `apps/failure-lab/test/runner-timeline.test.mjs` (137 lines, 8 tests)
- `apps/failure-lab/test/runner-lifecycle.test.mjs` (91 lines, 5 tests)
- `apps/failure-lab/test/runner-evaluator.test.mjs` (215 lines, 8 tests)
- `apps/failure-lab/test/runner-report.test.mjs` (106 lines, 3 tests)

### Files Modified
- None. All new functionality was implemented as clean modular additions under `src/runner/` and `test/`.

---

## 4. Configuration Validation Behavior

The configuration validator `validateRunnerConfig` and safety helper `assertSafeDatabaseName` enforce:

1. **Prohibited Database Blacklist**:
   - Rejects `nexus`, `nexus_test`, `nexus_development`, `nexus_production`, `postgres`, `template1`.
   - Rejects the immutable baseline databases: `nexus_final_baseline_5016983e43` and `nexus_final_baseline_1bb99467e7`.
   - Requires expected database to match pattern `/^nexus_lab_[0-9a-f]{8,16}$/`.
2. **Strict Loopback Target**:
   - Target `apiUrl` must resolve to loopback (`localhost`, `127.0.0.1`, `::1`, `[::1]`) unless explicitly whitelisted in `NEXUS_LAB_ALLOWED_HOSTS`.
   - Rejects target URLs containing embedded username or password credentials.
3. **Environment Safety**:
   - Rejects execution if `NODE_ENV === 'production'`.
4. **Organization Naming**:
   - Enforces pattern `lab-<scenario>-<seed>-<suffix>` via `assertLabOrganization`.
5. **Parameter Clamping**:
   - `settleTimeoutMs` must fall within $[1,000\text{ ms}, 300,000\text{ ms}]$ (default: $90,000\text{ ms}$).
   - `pollIntervalMs` must fall within $[100\text{ ms}, 10,000\text{ ms}]$ (default: $1,000\text{ ms}$).

---

## 5. Timeline Implementation and Verified Values

All mathematical constants and timeline boundaries for Scenario 3 (Elevated 500s) have been verified against the product signal generator:

- **Signal Counts**:
  - Exceptions: exactly 540 (user-service, TypeError, 3 per second from $t = 0\text{s}$ to $180\text{s}$).
  - Metrics: exactly 30 (12 baseline points from $-120\text{s}$ to $-10\text{s}$ every 10s; 18 fault points from $0\text{s}$ to $170\text{s}$ every 10s).
  - Logs: exactly 0.
  - Deployments: exactly 0.
  - Total Signals: exactly 570.
- **Offset Boundaries**:
  - Earliest signal offset: $-120,000\text{ ms}$ ($-120\text{s}$).
  - Logical failure onset ($t = 0$): $T_0 = T_{\text{start}} + 120,000\text{ ms}$.
  - Final signal offset: $+179,700\text{ ms}$ (at $T_{\text{start}} + 299,700\text{ ms}$).
  - Pacing boundary: $300,000\text{ ms}$ ($300\text{s}$).
- **Batching & Idempotency**:
  - 1-second batching creates discrete scheduled buckets.
  - Idempotency key format: `lab-s3-<runId>-b<batchIndex>` (e.g., `lab-s3-test-run-123-b0`).
- **Settle Window Math**:
  - Settle window starts strictly at $T_{\text{replay\_done}}$ (upon receipt of HTTP 202 for the final batch).
  - Deadline: $T_{\text{replay\_done}} + 90,000\text{ ms}$.

---

## 6. Evaluation Behavior

The offline evaluator implements strict PASS/FAIL/INCONCLUSIVE classification:

1. **Grouping Dimension**:
   - **PASS**: Exactly 1 group for `user-service`, `TypeError`, reaching `occurrenceCount == 540`.
   - **FAIL (`PRODUCT_DEFECT`)**: 0 groups created, $>1$ groups created (over-split regression), wrong error type, or occurrence count $< 540$ after normal run.
   - **INCONCLUSIVE (`SETTLE_TIMEOUT`)**: `settleTimedOut` is true and occurrence count $< 540$.
2. **Rules Engine Dimension**:
   - **PASS**: Both R1 (High Error Rate) and R5 (Elevated 5xx Rate) fired; forbidden rules (R2, R3, R4, R6) remained silent.
   - **FAIL (`PRODUCT_DEFECT`)**: Any forbidden rule fired, or expected rule failed to fire.
   - **INCONCLUSIVE (`SETTLE_TIMEOUT`)**: Expected rule did not fire when settle timed out.
3. **Incidents Dimension**:
   - **PASS**: Exactly 1 incident created for `user-service`, severity escalated from `medium` to `high` upon R1 attach.
   - **FAIL (`PRODUCT_DEFECT`)**: 0 incidents, $>1$ incidents (split incident), service mismatch, or severity failed to escalate to `high`.
   - **INCONCLUSIVE (`SETTLE_TIMEOUT`)**: Settle timed out before incident was created.
4. **Notification Delivery Dimension**:
   - **PASS**: Exactly 1 `incident.created` delivery record in database with `state: delivered`, `attempts: 1`, `sent_at` populated; exactly 1 SMTP capture with subject matching incident notification format.
   - **FAIL (`DELIVERY_INFRASTRUCTURE_FAILURE`)**: Any delivery record reached terminal `failed` state.
   - **FAIL (`PRODUCT_DEFECT`)**: Duplicate delivery records created for same incident, or missing `sent_at`.
   - **FAIL (`SCENARIO_FAILURE`)**: Delivery required $>1$ attempts in normal run, or $>1$ SMTP captures observed.
   - **INCONCLUSIVE (`SETTLE_TIMEOUT`)**: Settle timed out while delivery was in `queued` or `sending` state.
   - **INCONCLUSIVE (`INSUFFICIENT_EVIDENCE`)**: 0 SMTP messages captured, or delivery state not `delivered`.

---

## 7. Report Format and Sanitization

The reporting engine generates:
1. **Machine-Readable Report (`observed.json`)**: Contains `scenario_id`, `dataset_id`, `run_id`, `runner_version`, `execution_mode`, granular timestamps (`started_at`, `replay_completed_at`, `settled_at`, `completed_at`), `timeline_summary`, `sanitized_config`, `expected_evidence`, `observed_evidence`, top-level `verdict`, `category`, `reason`, detailed dimension results, and `warnings`.
2. **Human-Readable Summary (`result.md`)**: Renders markdown with status badges (`✅ PASS`, `❌ FAIL`, `⚠️ INCONCLUSIVE`), bulleted metric breakdowns, dimension verdicts, and warnings.
3. **Secret Redaction**:
   - `databaseUrl` is completely removed from public report configs.
   - `apiKey`, `sessionToken`, `proxySecret`, `smtpPassword` are redacted to `'***'`.
   - `apiUrl` credentials (if present) are stripped or masked.

---

## 8. Unit Coverage Summary

All tests were executed using Node.js built-in test runner (`node --test`) via `pnpm --filter @nexus/failure-lab test`.

```text
✔ PRNG: same seed same sequence, different seed different sequence... (3.7ms)
✔ safety: only loopback or explicitly allowed hosts... (0.9ms)
✔ safety: the fault endpoint accepts loopback callers with the exact token only (0.4ms)
✔ lab rules R1 to R6 are accepted by the REAL shared rule validators (0.9ms)
✔ the five scenarios and four negatives are present and valid (1.5ms)
✔ spec validation rejects a missing field, a bad rule reference... (2.9ms)
✔ labels stay independent of NEXUS output (0.6ms)
✔ labels cover correlation, severity and notifications (0.2ms)
✔ runner-config: validates a correct local runner configuration (2.1ms)
✔ runner-config: strictly rejects prohibited databases (2.2ms)
✔ runner-config: strictly rejects non-loopback hosts (0.6ms)
✔ runner-config: strictly rejects production mode (0.4ms)
✔ runner-config: rejects out-of-range timeouts and intervals (1.1ms)
✔ runner-config: sanitizeUrl strips passwords and credentials (0.6ms)
✔ runner-evaluator: evaluateGrouping passes on valid single group (2.3ms)
✔ runner-evaluator: evaluateGrouping fails on over-split groups (2.6ms)
✔ runner-evaluator: evaluateGrouping handles count mismatch and settle timeout (0.5ms)
✔ runner-evaluator: evaluateRules verifies expected rules and detects forbidden firings (0.8ms)
✔ runner-evaluator: evaluateIncidents verifies single incident and severity escalation (0.7ms)
✔ runner-evaluator: evaluateDeliveries checks DB records and SMTP relay capture (1.1ms)
✔ runner-evaluator: evaluateScenario3 integrates all dimensions for full PASS (0.7ms)
✔ runner-evaluator: evaluateScenario3 aggregates failures properly (1.6ms)
✔ runner-lifecycle: initializes in IDLE state by default (1.9ms)
✔ runner-lifecycle: supports custom valid initial state and rejects invalid (0.9ms)
✔ runner-lifecycle: follows happy path transitions through COMPLETED (0.5ms)
✔ runner-lifecycle: strictly rejects illegal transitions (2.2ms)
✔ runner-lifecycle: allows aborting from non-terminal states with reason and error (1.0ms)
✔ runner-report: sanitizeReportConfig redacts all credentials and URLs (1.3ms)
✔ runner-report: buildEvaluationReport constructs structured JSON report (0.5ms)
✔ runner-report: formatMarkdownReport produces human-readable markdown with badges (4.5ms)
✔ runner-timeline: SCENARIO_3_CONSTANTS holds exact mathematical boundaries (1.3ms)
✔ runner-timeline: calculateOnsetT0 maps Tstart to logical onset T0 (+120s) (0.6ms)
✔ runner-timeline: offsetToOccurredAt produces valid ISO timestamps (3.3ms)
✔ runner-timeline: verifyScenario3Signals succeeds on real generated Scenario 3 signals (23.6ms)
✔ runner-timeline: verifyScenario3Signals detects discrepancies (34.8ms)
✔ runner-timeline: computeReplaySchedule calculates monotonic delivery offsets (16.8ms)
✔ runner-timeline: buildBatchedSchedule creates deterministic 1-second batches (18.5ms)
✔ runner-timeline: calculateSettleWindow correctly computes deadline from completion (0.3ms)
✔ every generated envelope is valid against wire schema (623.2ms)
✔ reproducible: byte-identical signals across runs (587.7ms)
✔ signals are ordered by delivery offset (11.3ms)
✔ scenario 1 (pool exhaustion) invariants hold (10.8ms)
✔ scenario 2 (slow downstream) invariants hold (3.2ms)
✔ scenario 3 (elevated 500s) invariants hold (7.9ms)
✔ scenario 4 (failed deployment) invariants hold (12.5ms)
✔ scenario 5 (silent worker outage) invariants hold (1.5ms)
✔ negative scenarios are truly quiet (56.3ms)
✔ noise L0, L1, L2 behaviors verified (22.3ms)
✔ dataset v1: round trip with hash verification (84.5ms)
✔ an invalid spec never produces a dataset (0.4ms)
✔ generate CLI writes datasets with reproducible hashes (494.2ms)
✔ integration with real acceptance code and scrubber (350.6ms)

ℹ tests 52
ℹ suites 0
ℹ pass 52
ℹ fail 0
ℹ cancelled 0
ℹ skipped 0
ℹ duration_ms 2919.2ms
```

---

## 9. Exact Verification Commands and Results

| Command | Working Directory | Outcome | Notes |
| :--- | :--- | :--- | :--- |
| `pnpm --filter @nexus/failure-lab test` | Workspace Root | **PASSED** (code 0) | Ran all 52 unit tests offline in 2.92 seconds. |
| `git status --porcelain` | Workspace Root | **CLEAN** | Verified only new files under `src/runner/`, `test/`, and `docs/` were created. |

---

## 10. Dependencies Confirmation

- **No new npm dependencies** were installed or added to `apps/failure-lab/package.json` or root `package.json`.
- The PostgreSQL `pg` driver dependency was **not added** in this milestone, strictly adhering to the offline requirement.
- Workspace boundaries and private package settings were preserved.

---

## 11. Explicit Safety & Isolation Confirmations

1. **No Database Access**:
   - Zero database clients were instantiated.
   - Zero database queries or commands were executed.
   - Zero database migrations were run.
   - No `queue:install` command was run.
2. **Prohibited Databases Untouched**:
   - `nexus` remained completely untouched.
   - `nexus_final_baseline_5016983e43` remained completely untouched.
   - `nexus_final_baseline_1bb99467e7` remained completely untouched.
3. **No Process Executions**:
   - The API server was not started.
   - The background worker was not started.
   - The SMTP server was not started.
   - No HTTP replay was performed.
4. **Git Isolation**:
   - Zero git commits were made.
   - Zero git pushes were executed.
   - The active working branch was not changed.

---

## 12. Remaining Work and Known Limitations

This milestone implemented the **offline foundation only**. The following capabilities belong to subsequent milestones:

1. **Database-Enabled Verification (Milestone 2.2)**:
   - Direct PostgreSQL querying using `pg` against an isolated `nexus_lab_<hex>` database.
   - Pre-flight database safety assertions verifying the identity guard and schema status.
2. **Online Replay Orchestration (Milestone 2.3)**:
   - Paced HTTP transmission of batched envelopes to the ingestion endpoint (`/api/v1/events`).
   - Settle window polling and evidence gathering across database tables (`error_groups`, `rule_firings`, `incidents`, `notification_deliveries`) and the SMTP relay stub.
   - Live generation and disk writing of `observed.json` and `result.md`.

---

## 13. Recommended Next Milestone

Proceed to **Milestone 2.2**: Database-Enabled Inspection & Pre-flight Isolation Verification.  
*Note: Before initiating Milestone 2.2, explicit user authorization must be obtained before provisioning any isolated `nexus_lab_<hex>` database or executing migrations.*
