# NEXUS Phase 4 — Milestone 2.3 & Phase 4 Baseline Report

**Status**: COMPLETE — ALL 9 SCENARIOS PASSED LIVE + SECURITY AUDIT PASSED  
**Target Database**: `nexus_lab_3fc08105` (`127.0.0.1:55433`, volume `nexus-lab_nexus_lab_pgdata`)  
**Date**: 2026-12-24  

---

## 1. Implemented Online Runner & CLI

- [apps/failure-lab/src/runner/online.mjs](file:///c:/Users/GCV/Desktop/xelta-event/Xelta-ai/apps/failure-lab/src/runner/online.mjs):
  - `startLabStack()`: Launches throwaway STARTTLS+AUTH SMTP stub (`tools/e2e/smtp-stub.mjs`), NestJS API (`apps/api/dist/main.js`), and Worker (`apps/api/dist/worker.js`) with `tools/e2e/db-identity-guard.cjs` preloaded in `NODE_OPTIONS` and `NEXUS_E2E_EXPECT_DB=nexus_lab_3fc08105`.
  - `setupLabTenant()`: Registers & verifies a fresh user via real SMTP verification email, creates an isolated `lab-*` organization, project, `production` API key, email channel (`min_severity: 'medium'`, `event_kinds: ['created']`), and `LAB_RULES` (`R1`–`R6`) through the real product HTTP API.
  - `replaySignals()`: Replays generated scenario signals in 1-second (scaled) buckets to `POST /api/v1/ingest/events` with deterministic `Idempotency-Key` headers and p50/p95 latency tracking.
  - `collectObservedEvidence()` & `evaluateLabScenario()`: Queries tenant-scoped `error_groups`, `rule_firings`, `incidents`, `incident_events`, and `notification_deliveries` via `app.org_id` RLS context, correlates SMTP captures, evaluates PASS/FAIL/INCONCLUSIVE, and writes `observed.json` + `result.md`.
- [apps/failure-lab/src/cli/run-online.mjs](file:///c:/Users/GCV/Desktop/xelta-event/Xelta-ai/apps/failure-lab/src/cli/run-online.mjs):
  - CLI supporting `--scenario <id>`, `--all`, and `--negatives`, writing per-scenario artifacts and [baseline-summary.json](file:///c:/Users/GCV/Desktop/xelta-event/Xelta-ai/apps/failure-lab/artifacts/online-runs/baseline-summary.json).

---

## 2. Live Scenario Results & Baseline Measurements (9/9 PASS)

| Scenario | Kind | Accepted / Total | p50 / p95 Ingest (ms) | Detection Lag (ms) | Groups | Firings | Incidents | Deliveries / SMTP | Verdict |
| :--- | :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: |
| `elevated-500s` | positive | 570 / 570 | 55 / 81 | 2283 | 1 | 2 | 1 | 1 / 1 | **PASS** |
| `db-pool-exhaustion` | positive | 558 / 558 | 44 / 90 | 1891 | 1 | 3 | 1 | 1 / 1 | **PASS** |
| `slow-downstream` | positive | 332 / 332 | 48 / 71 | 2556 | 1 | 3 | 1 | 1 / 1 | **PASS** |
| `failed-deployment` | positive | 1204 / 1204 | 45 / 65 | 1952 | 1 | 3 | 1 | 1 / 1 | **PASS** |
| `queue-worker-outage` | positive | 108 / 108 | 38 / 63 | 43540 | 0 | 1 | 1 | 1 / 1 | **PASS** |
| `baseline-quiet` | negative | 461 / 461 | 51 / 79 | — | 0 | 0 | 0 | 0 / 0 | **PASS** |
| `successful-deployment` | negative | 52 / 52 | 50 / 71 | — | 0 | 0 | 0 | 0 / 0 | **PASS** |
| `below-threshold-trickle` | negative | 50 / 50 | 50 / 73 | — | 1 | 0 | 0 | 0 / 0 | **PASS** |
| `delivery-chaos-only` | negative | 169 / 169 | 41 / 75 | — | 1 | 0 | 0 | 0 / 0 | **PASS** |

- **Ingestion Success Rate**: **100%** (3,504 / 3,504 events accepted, 0 rejected).
- **False-Positive Rate**: **0%** (0 rule firings, 0 incidents, 0 notifications across all 4 negative scenarios).
- **Grouping Over-Split / Over-Merge**: **0** across all scenarios.

---

## 3. Verification & Read-Only Security Audit

- **Offline Unit Suite**: `pnpm --filter @nexus/failure-lab test` — **82 passed, 0 failed, 0 skipped**.
- **Read-Only Security Auditor**: **PASS**
  - `db-identity-guard.cjs` preloaded on both `api` and `worker` with `NEXUS_E2E_EXPECT_DB=nexus_lab_3fc08105` verified across all 4 roles.
  - Prohibited databases (`nexus`, `nexus_final_baseline_5016983e43`, `nexus_final_baseline_1bb99467e7`), dev port `55432`, and dev volume `nexus_pgdata` were never accessed or modified.
  - Zero leaked credentials, connection strings, or API keys across all 9 `observed.json` reports.
