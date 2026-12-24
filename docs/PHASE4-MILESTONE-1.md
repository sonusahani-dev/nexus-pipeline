# Phase 4, milestone 1: Failure Lab foundation (plan, acceptance and result)

Date: 19 November 2026. Authorization: owner decision of 19 November 2026 (Phase 3 closed with follow-ups; Phase 4 authorized; stop after the first milestone). Nothing is committed or pushed. Existing `nexus` database untouched; both baseline databases retained and not used by this milestone.

## 1. Sources read and dependency check

Read: PRD Phase 4 and section 17.5, plan task 4.0 and Part B B4a/B4b (scenarios, label and dataset format, metrics), skill `nexus-failure-lab`, `docs/AI-GOVERNANCE.md` section 9, `docs/PHASE4-READINESS-REVIEW.md`, `tools/failure-lab-capture/**` layout, `@nexus/shared` envelope, rule and fingerprint exports.

| Dependency of the first milestone | Phase 3 status | Verified how |
|---|---|---|
| Envelope contract (exception, log, metric, deployment) | implemented (3.2, 3.12, 3.14, 3.15) | generated envelopes validated against `EventEnvelopeSchema`, `normalizeEvent`, `scrubEvent` from `@nexus/shared` in the tests |
| Rule condition types and parameter validators | implemented (3.8, 3.16) | lab rules R1 to R6 validated with `validateRuleParams`, `validateSchedule` |
| Fingerprint v1 (grouping of generated errors) | unchanged | scenario 1 and 3 tests assert one fingerprint per scenario with the real `fingerprint()` |
| Server-side scrubbing | implemented (3.2) | planted fake Bearer token is redacted by `scrubEvent` |
| Product HTTP APIs (rules, keys, incidents, deliveries) | implemented | NOT needed by this milestone (no network, no database); they are the dependency of milestone 2 |

Unresolved owner decisions this milestone depends on: none. Decisions respected: email-only notification expectations, no SSRF change, no loopback webhook scoring, D1 to D9 untouched, fingerprint v1 and labels of the corpus untouched.

## 2. Why this milestone first

It is the only Phase 4 slice with no runtime dependency (no database, no services, no network), so it cannot touch `nexus` or the baseline databases, and everything later builds on it: the runner needs specs, labels, the dataset format, the safety guards and the deterministic generators. Labels and specs are written before any run, as the skill requires.

## 3. Scope

In: package `apps/failure-lab` (workspace member, plain ESM, one workspace dependency); five scenario specs and four negative specs with hand-written labels; lab rule set R1 to R6; validators; seeded PRNG; deterministic generators with noise levels L0 to L2; dataset v1 writer/reader/CLI; safety guards; tests; README.
Out (later milestones): runner and product API binding, demo services with real faults, `observed.json`/scoring/baselines, compound scenarios C1/C2 and the reopen variant, load profile.

## 4. Acceptance criteria and result

| Criterion | Evidence (test in `apps/failure-lab/test/`) | Result |
|---|---|---|
| Every spec has every field of the skill's table; invalid or incomplete specs are rejected | `foundation.test.mjs`: 9 specs valid; each required field removal fails | pass |
| Labels independent of NEXUS output (no output-style field names, no row ids); email-only notifications | `foundation.test.mjs` label tests | pass |
| Lab rules cannot drift from the product contract | R1 to R6 pass the real shared validators | pass |
| Same scenario, seed and noise give byte-identical signals; other seed or noise differs | `signals-dataset.test.mjs` hash tests for all 9 scenarios x 3 levels | pass |
| Every generated envelope is valid under the real wire schema and acceptance normalization | all scenarios x seeds {0,1,42} x L0..L2 against `EventEnvelopeSchema`; `normalizeEvent` for seed 13 | pass |
| Scenario signals make the labels achievable (thresholds reachable, faulty service silent in scenario 2, silent outage has no exceptions, deployment order and releases) | five scenario tests | pass |
| Negatives are quiet at every noise level (no error-severity exception, no failed deployment, thresholds not crossed) | negative scenarios test | pass |
| Noise behaves as specified (duplicates share event ids, late/skew/dropped counted, adversarial text only in labeled logs, one planted fake secret that the scrubber redacts) | noise and integration tests | pass |
| Dataset v1 round trip, hash verification, tamper and overwrite refusal, CLI reproducibility | dataset and CLI tests | pass |
| Safety guards (loopback/allow-list targets, no production, `lab-` organizations, fault endpoint token and loopback) | foundation safety tests | pass |

Command: `node --test` in `apps/failure-lab` (also `pnpm --filter @nexus/failure-lab test`): 22 tests, 22 pass, 0 fail (first run). Exact figures and the other checks are in the milestone report.

## 5. Next milestone (proposal, not started)

Milestone 2: the runner against an isolated database: lab organization and rules through the product API, replay of a dataset with re-timing, settle detection, collection of observed results into `observed.json`, expected-versus-actual comparison for scenario 3 (elevated 500s) as the first end-to-end scenario, with the E2E identity guard pattern (`NEXUS_E2E_EXPECT_DB`) reused. Needs owner authorization and an isolated database; email-only notification expectations.
