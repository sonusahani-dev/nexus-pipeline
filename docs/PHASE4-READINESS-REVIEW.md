# Phase 4 readiness review

Date: 19 November 2026. Type: read-only assessment; nothing in Phase 4 was started. Sources read: PRD Phase 4 section (`nexus-prd.md`, "Phase 4 --- Failure Lab and Evaluation"), `docs/PHASE3-IMPLEMENTATION-PLAN.md` (task 4.0, Part B section B4a/B4b, FD-1 to FD-12), `.claude/skills/nexus-failure-lab`, Phase 3 evidence files and the code locations named below. No tests were run for this review; statements about behavior come from the documents and from reading code, and say so.

## 1. Recommendation: READY WITH EXPLICIT FOLLOW-UPS

Phase 4 (task 4.0, B4b: `apps/failure-lab` application, runner, five scenarios, dataset, scoring, baselines) can begin safely once the owner (a) approves the Phase 3 closure, (b) authorizes the full-suite rerun after the `authz.ts` change, and (c) decides the one new item found here (lab webhook receiver, section 4). No open Phase 3 owner decision blocks starting; three of them affect how trustworthy the baselines are (section 5).

Evidence: every Phase 3 feature that B4b depends on is implemented and, per the closure report, tested (task table statuses and `docs/phase3-evidence/*.md`); the dependency list B4.9 maps to done tasks (section 2); no security or tenancy defect is open (section 6).

## 2. Dependencies of Phase 4 on Phase 3

| Phase 4 need (plan B4.9 and scenario table) | Phase 3 task | State per closure report |
|---|---|---|
| Logs ingestion and structured read API | 3.14 | implemented; text search disabled (3.4a open) |
| Deployments (record, correlation, impact; scenario 4) | 3.12, follow-ups | implemented |
| Channels, deliveries, signed webhooks (expected notifications) | 3.13 | implemented; no real email provider (SMTP relay and DevMailer only) |
| Metrics and `metric_threshold` (scenarios 1, 2, 3, 5: gauges) | 3.15, 3.16 | implemented |
| Rules, incidents, correlation, reopening (scenarios 1-5, 4b, C1, C2) | 3.8 to 3.11 | implemented |
| `service_dependencies` for the scenario 2 stretch | 3.10 | implemented (inference-based; stretch only) |
| SDK log, metric and deployment APIs for the demo services | 3.sdk | implemented (`captureLog`, metric, `recordDeployment`); SDK still slices `release` to 200 while the server limit is 128 (use short releases) |
| Fingerprint corpus (60 real cases, scenario 14) | 3.5 | 156 events captured; owner review of the 20-event sample open |
| Test-only SSRF seam so the lab's loopback webhook receiver can receive | 3.13 | **gap**, see section 4 |
| Phase 2 auth APIs (lab org and keys) | Phase 2 | done |

Phase 4 depends on Phase 3 only through 3.19 (plan table, task 4.0), which is documented and awaiting owner approval.

## 3. Features that depend on unresolved owner decisions

| Open decision | Effect on Phase 4 |
|---|---|
| 3.4a log text search (S-4) | none for scenario execution: lab scenarios read logs through structured filters. A scenario that wants "search message" cannot use it; none of the five does |
| 3.17a retention/purge | none: purge is disabled; lab organizations are created and left in place (never deleted by the lab) |
| 3.0a external-user readiness | none |
| D1, D7, D8 (label definition, gate wording, review of the other 136 labels) | affects the credibility of the over-merge/over-split baseline numbers, not the ability to start; settle before baselines are published |
| 3.7a grouping verification sign-off | none for start; the baseline consumes grouping behavior |
| Fingerprint v2 | not needed; the baseline is defined against v1 and must record the v1 limitations (26 over-merge and 8 over-split pairs in the corpus) so they are not read as product regressions |

## 4. New finding: the lab's webhook receiver cannot be reached by the real notification path

Plan B4.3 says the lab verifies webhook signatures through a loopback receiver, run with `NEXUS_ALLOW_INSECURE_WEBHOOKS=true` plus "the test-only allow-list seam (refused when `NODE_ENV=production`, tested)". In the code (`apps/api/src/modules/notifications/ssrf.ts` and `config.ts`, read for this review) the HTTP-without-TLS permission is an env flag, but the loopback/private address allowance (`testAllowAddress`) is a constructor option of the SSRF policy that is only set from tests (it throws under `NODE_ENV=production`); no environment variable exposes it. The 3.18 E2E agent reached the same conclusion: loopback webhook URLs are refused at save time in a real process, and email was used instead (`docs/phase3-evidence/3.18-e2e.md`).

Consequence: scenarios' "expected_notifications" for the webhook channel cannot be exercised end to end by a real-process lab without a change.

Options (owner decision; any code change is outside this review and needs explicit authorization):
1. Add a non-production-only configuration to allow a named loopback host/port for webhooks (refused when `NODE_ENV=production`, test that it cannot be enabled there). Smallest change, security-sensitive (it weakens SSRF protection in dev), must be reviewed like any SSRF change.
2. Verify only email deliveries and signature handling through unit-level tests in the lab; accept the webhook path as covered by Phase 3 tests (`notifications-ssrf` 122, `notifications-deliver`, `notifications-signer`).
3. Run the lab receiver on a non-loopback address resolvable as a public-looking name in a closed test environment (operationally awkward, not recommended).

Recommendation: option 2 for the first baseline (no security change), option 1 only if the owner wants end-to-end webhook scoring.

## 5. Risks to baseline quality (not blockers)

- Shared dev database holds about 45,000 stale `created` tick jobs (expire 2 December 2026): run the baseline on a fresh throwaway database (the load smoke already does this) so time-to-detect is not skewed.
- Labels are implementer-assigned (136 not independently reviewed): grouping over-merge/over-split rates are relative to those labels; publish both corpus figures (144/156 gated, 127/156 collision-free).
- `metric_points` late or clamped points are clamped but not flagged in storage (scenario 11 partial for metrics): L2 noise runs on metrics will count clamping through the API, not a stored flag.
- Single machine, Windows, Node 24, raised ingest limits in the load smoke: baselines must state the environment (B4.8 already requires this) and must not be presented as production capacity.
- The org-deletion gate in the worker fails open on error (logged), cached 5 s for "live": irrelevant to lab runs, noted for the Phase 7 review.
- No real email provider: scenario email notifications are verified with the DevMailer or SMTP relay.
- Thresholds in B4 (T_max 10 minutes, lab rule thresholds, 10 seeds per scenario) are proposals tuned in the lab, not product defaults; the plan already says baselines come before targets.

## 6. Security and tenancy risks that would make Phase 4 unsafe to start

None identified. Basis (from the closure report and tests it cites, not re-run here): forced RLS on all 31 tenant tables on fresh install and upgrade; no `BYPASSRLS` role; security-matrix 803 cells over 73 org-scoped routes plus a route-exemption gate; org-deletion gate and disabled purge; SSRF protection for webhooks; no AI or LLM code present. Phase 4 adds a lab that creates its own organizations and kills only its own processes (plan B4.6): the runner must refuse non-lab targets (B4.7 test 8) and must not use real customer data.

Two cautions for the Phase 4 implementation: (1) any env switch that relaxes SSRF protection (section 4) must be refused when `NODE_ENV=production` and tested; (2) the lab must not delete organizations (purge undecided) and must not disable FORCE ROW LEVEL SECURITY for cleanup (standing rule).

## 7. What can proceed independently

- Scenario specs and label files written by hand before any run (skill `nexus-failure-lab`: spec fields, dataset v1 format) need no product change.
- The runner, seeded load generator, dataset generator and scoring script depend only on shipped APIs.
- Demo services for scenarios 1 to 5 reuse `tools/failure-lab-capture/` services where suitable (that directory already exists; `apps/failure-lab` does not).
- The scoring metrics (ingestion success, lag, detection time, false positives, grouping) read existing tables and APIs.

Waiting on a decision: end-to-end webhook scoring (section 4); publishing baselines (D1, D7, D8).

## 8. Missing decisions and acceptance details

- Webhook receiver approach (section 4).
- `T_max` and the lab rule thresholds are proposals; the plan says to revisit after the first baseline; acceptable, but record the chosen values per run.
- The dependency policy for `apps/failure-lab`: the plan allows a new app only at Phase 4 and no new third-party package unless justified; confirm that the runner stays dependency-free (workspace packages, node built-ins) as B4.5 implies.
- Where baselines are stored: `docs/failure-lab/baseline-YYYYMMDD.md` (plan); confirm.
- Whether Phase 4 should also include a real worker-kill recovery run against the NEXUS worker (currently deferred to Phase 7): the PRD Phase 4 exit does not require it.
- Confirm that scenario 2's service-dependency expectation remains a recorded observation, not a pass/fail gate (the plan already says so).

## 9. Conditions to start (checklist for the owner)

- [ ] Approve or amend the Phase 3 closure report and `docs/PHASE3-FINAL-CLOSURE-REVIEW.md`.
- [ ] Authorize the full `pnpm test` and `pnpm e2e` rerun after the `authz.ts` change (writes test rows to the dev database).
- [ ] Decide the webhook-receiver approach (section 4).
- [ ] Confirm baselines will run on a fresh throwaway database.
- [ ] Explicitly authorize Phase 4 (this review does not).

Statement: with those conditions, Phase 4 can begin safely. Without the owner's explicit authorization it must not begin.

---

## 10. Owner decisions recorded (19 November 2026)

- Readiness review accepted with explicit follow-ups. Phase 4 is NOT authorized yet.
- Webhook scope of the first baseline: email delivery and webhook signature tests only; **loopback webhook scoring excluded**; SSRF validation unchanged; no environment bypass; any non-production SSRF switch needs separate approval (section 4, option 2 chosen).
- D1 to D9 remain pending.
- Testing (`pnpm test`, `pnpm e2e`, migrations, cleanup) is not authorized; a throwaway database setup is proposed in `docs/PHASE4-BASELINE-TEST-DB-SETUP.md` and has not been created.
