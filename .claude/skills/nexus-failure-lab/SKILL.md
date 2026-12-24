---
name: nexus-failure-lab
description: Use when designing, building or running the NEXUS failure simulation lab - the five reproducible failure scenarios, demo services, expected signals, expected incident behavior, labeled evaluation dataset, baseline measurements and recorded results. Trigger on "failure lab", "failure scenario", "simulate failure", "evaluation dataset", "label file", "baseline", "demo services", "connection exhaustion".
---

# NEXUS failure lab

Authoritative sources: `nexus-prd.md` sections 12 (Phase 4), 15, 17.5; `docs/AI-GOVERNANCE.md` section 9 (dataset and metrics); `docs/ARCHITECTURE.md` section 7 (rules and incidents); `docs/SDK-SPEC.md`. Read the relevant section first.

## Status and pending items

The work is **split (owner decision 4, 18 November 2026).** **Phase 3 corpus capture slice (B4a):** demo-service capture scripts and fixtures under **`tools/failure-lab-capture/`** (real application errors, stack traces, relevant logs, deployment context where available, expected outcomes and known root causes; at least 60 hand-labeled real errors feed `packages/shared/test/fingerprint-corpus/`). It is plain scripts and fixtures, not an app, with no new third-party dependency. **Phase 4 (B4b):** the complete Failure Lab application and evaluation framework (`apps/failure-lab`, runner, five scenarios, dataset, scoring, baselines); **`apps/failure-lab` is created only when Phase 4 starts; do not create it in Phase 3.** No scenario, dataset or baseline exists yet (Phase 3 NOT started; see `docs/PHASE3-IMPLEMENTATION-PLAN.md` B4a/B4b and tasks 3.5 and 4.0). All expected-signal values, thresholds and timings below are to be **defined and then measured**, not assumed; spike measurements (S-1, S-3, S-5) are a baseline, not targets. Do not set AI quality targets before a baseline is recorded. **S-6 is not passed and U-3 is undecided**, so AI evaluation runs use `FakeProvider` until a real-provider test is completed. The **real-error corpus for fingerprinting (S-7 gate, Phase 3)** is seeded from errors produced by the demo services; the spike corpus (implementer-authored) is not evidence of production accuracy, and the lab should feed new real errors into the shared corpus.

## Safety rule

Use controlled test data and local/dedicated test environments only. Never run destructive failure simulations against real production systems or real customer data.

## The five scenarios (PRD 17.5)

1. Database connection exhaustion (Payment Service).
2. Slow downstream dependency (Order Service).
3. Elevated HTTP 500 rate.
4. Failed deployment.
5. Queue worker outage.

Demo services (User, Payment, Order; Node.js) use the real SDK. The first sample service appears in Phase 1; the Phase 3 capture slice builds the capture versions under `tools/failure-lab-capture/`; the scenario-driving versions inside the lab application are completed in Phase 4. Metrics scenarios (1, 2, 3, 5) depend on the approved Phase 3 metrics workstream (gauges, `metric_threshold`).

## Scenario specification (one file per scenario; fill every field)

| Field | Content |
|---|---|
| id, title, description | What fails and why it is realistic |
| Trigger | Exact, reproducible steps/commands and the seed controlling randomness |
| Expected signals | Concrete telemetry NEXUS must receive: error types and rough counts, log messages, metric series and values (for example pool utilization gauge reaching its limit), deployment events with release and status |
| Noise variants | Distractor errors, unrelated deployments, missing signals, late and skewed timestamps |
| Expected rule behavior | Which rule condition fires, when (relative to onset), and expected severity |
| Expected incident behavior | Created vs attached vs reopened, correlation key, notifications sent |
| Label file | True root-cause category; evidence items that must be cited (kind and source); facts that must **not** be asserted; optional adversarial strings injected into telemetry |
| Acceptance | Measurable pass criteria derived from the expected behavior |
| Result record | Expected vs actual, run date, build/version, measured values |

## Workflow: Phase 3 corpus capture (B4a)

1. Work under `tools/failure-lab-capture/` only; never create `apps/failure-lab`.
2. Trigger each demo service's real fault code path with a fixed seed and capture the raw stack trace, relevant logs and deployment context where available.
3. Hand-write the label (expected group, known root cause, expected outcome); never derive labels from NEXUS output.
4. Copy labeled errors into `packages/shared/test/fingerprint-corpus/`; the corpus must pass 100 percent (mandatory scenario 14) with at least 60 real cases.
5. Local environments and the lab's own organization and keys only.

## Workflow: adding or changing a scenario (Phase 4, B4b)

1. Write the spec from the table above before writing code.
2. Implement the trigger against the demo service(s) using the SDK and controlled fault injection.
3. Run it several times with different seeds and noise levels; record raw signals sent.
4. Produce the label file by hand from the known cause (never generate labels from the model under test).
5. Run the NEXUS pipeline: ingestion, grouping, rule firing, incident behavior; compare with the spec.
6. Write the result record (expected vs actual). A mismatch is a finding: fix the product or correct the spec with a documented reason; do not delete the expectation.
7. Add the run to the evaluation dataset so the AI evaluation (`nexus-ai-governance`) and regression tests can replay it.

## Baseline measurements (Phase 4, B4b)

Record, with the environment description: ingestion success rate, processing lag (p95/p99), incident detection time (onset to incident), false-positive rate, grouping over-merge and over-split counts, and a preliminary load profile. Baselines are measurements, not targets; improvement targets are set afterwards.

## Dataset rules

- Format: signals sent, incident(s) created, label file; versioned and reproducible from seeds.
- Include adversarial prompt-injection strings in telemetry for the injection suite.
- Include negative scenarios (no real incident) to measure false positives.
- Real-provider evaluation runs are separate, budget-capped and record model and prompt version.

## Validation checklist

- [ ] Phase 3: capture lives under `tools/failure-lab-capture/` (no `apps/failure-lab`), at least 60 hand-labeled real cases, corpus passes 100 percent.
- [ ] Every scenario has all spec fields and a result record.
- [ ] Reproducible: same seed gives the same signals.
- [ ] Labels written independently of model output.
- [ ] Expected incident behavior covers correlation, reopening and notification.
- [ ] No claim of AI quality without a recorded baseline measurement.
- [ ] Tenant data of the lab uses its own organization and project keys.
- [ ] No production system or real customer data involved.
