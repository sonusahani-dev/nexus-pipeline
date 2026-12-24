# NEXUS Phase 4 — Milestone 2.1: Final Three Evaluator Corrections

Apply only the three correctness fixes identified in the Final Offline Evaluator Acceptance Audit.

Files:
- `apps/failure-lab/src/runner/evaluator.mjs`
- `apps/failure-lab/test/runner-evaluator.test.mjs`

## 1. Incident Escalation Evidence

In `evaluateIncidents()`:

- Scenario 3 requires medium-to-high escalation.
- If timeline events are supplied and the array is non-empty, require a valid `severity_changed` event with:
  - `data.from === 'medium'`
  - `data.to === 'high'`
- If events are non-empty but no valid escalation event exists, return FAIL with PRODUCT_DEFECT.
- If an escalation event exists but has an incorrect transition, return FAIL.
- If timeline evidence is entirely absent, do not silently claim escalation was verified. Use the appropriate insufficient-evidence or inconclusive result according to the existing evidence contract.
- Preserve final incident severity validation.

## 2. Exact SMTP Recipient Matching

In `evaluateDeliveries()`:

- Inspect the actual SMTP stub message structure.
- Support `msg.to` as an array and `msg.headers.to` as a display-header string.
- Extract actual email addresses from display-header values.
- Compare normalized email addresses using exact equality.
- Do not use substring `.includes()` matching.
- Reject missing, malformed, and unrelated recipient addresses.
- Add a regression test proving that `not-oncall@example.com` cannot match `oncall@example.com`.

## 3. SMTP Subject and Incident Identity

In `evaluateDeliveries()`:

- Preserve required subject presence and existing subject-format validation.
- When `expectedLabels.expected_subject` is provided, preserve exact expected-subject validation.
- When it is absent but an observed incident number is available, bind the captured subject to that incident number.
- Do not allow a generic valid incident subject for an unrelated incident to pass.
- If the evidence does not contain enough information to establish identity, return the appropriate insufficient-evidence result rather than claiming verification.

Inspect the actual notification payload subject-generation contract before implementing this.

## 4. Regression Tests

Add focused tests for:

- Non-empty incident events without `severity_changed`.
- Incorrect medium-to-high transition.
- Missing timeline evidence.
- Exact SMTP recipient matching.
- Display-header recipient extraction.
- Superset/substring recipient rejection.
- Correct incident number in SMTP subject.
- Unrelated incident number in SMTP subject.
- Missing incident identity evidence.

Preserve all existing tests and evaluation semantics.

## 5. Restrictions

- Offline implementation only.
- No database connections or commands.
- No migrations or queue installation.
- No API, worker, or SMTP process startup.
- No network requests or replay.
- Do not modify unrelated runner modules.
- Do not access `nexus`, `nexus_final_baseline_5016983e43`, or `nexus_final_baseline_1bb99467e7`.
- No commits or pushes.

Run only the focused offline test suite after inspecting its setup.

## 6. Completion

Report exact changes, regression tests, verification results, and confirmation that all restrictions were followed.

Stop after these corrections. Do not proceed to Milestone 2.2 or 2.3.