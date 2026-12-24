# NEXUS Phase 4 — Milestone 2.1: Offline Evaluator Correctness Review

Review and correct the existing offline evaluation implementation.

Target file: the file containing `evaluateGrouping`, `evaluateRules`, `evaluateIncidents`, `evaluateDeliveries`, and `evaluateScenario3`.

## Objective

Remove false PASS outcomes, improve evidence validation, and preserve the approved delivery semantics.

This is a focused evaluator correction. Do not redesign the entire runner.

## 1. Grouping Evaluation

- Require exactly one expected error group.
- Require the expected error type when specified.
- Require `occurrenceCount` to be present and a valid number.
- Require exactly 540 occurrences for Scenario 3.
- Missing occurrence count must never produce PASS.
- If processing is still pending at the settle timeout, return INCONCLUSIVE.
- If processing is complete but the count is incorrect, return FAIL.
- Preserve the distinction between insufficient evidence and confirmed product failure.

## 2. Rule Evaluation

- Inspect existing scenario labels and actual rule evidence formats.
- Establish reliable matching using verified rule identifiers and names.
- Do not assume human-readable IDs such as R1/R5 are database UUIDs.
- Require expected R1 and R5 evidence.
- Reject forbidden R2, R3, R4, and R6 firings.
- Missing evidence at settle timeout must be INCONCLUSIVE.
- Missing evidence after confirmed processing completion must be FAIL.
- Avoid false matches from undefined or empty identifiers.

## 3. Incident Evaluation

- Require exactly one expected incident.
- Validate service identity using the actual evidence contract.
- Validate final severity is high.
- Where escalation evidence is available, verify the expected medium-to-high transition.
- Do not invent an escalation event format if the actual evidence does not provide it.
- Missing required evidence must not silently produce PASS.

## 4. Delivery Evaluation

Preserve these semantics:

- One database delivery row is expected for the normal scenario.
- `event_type` must be `incident.created`.
- State must be `delivered`.
- `attempts` must be exactly 1 for the normal successful path.
- `sent_at` must be present.
- Exactly one SMTP message must be captured.
- SMTP recipient must match the expected recipient.
- SMTP subject must be present and match the expected incident subject.

Use expected labels or an explicit expected-evidence contract for recipient and subject validation.

Do not make assumptions about SMTP stub output structure. Inspect the existing stub and its captured message format first.

Classification:
- Duplicate DB rows: PRODUCT_DEFECT / FAIL.
- Multiple SMTP captures during a normal run: SCENARIO_FAILURE / FAIL.
- Terminal failed state: DELIVERY_INFRASTRUCTURE_FAILURE / FAIL, without automatically attributing it to a product-code defect.
- Pending queued/sending at settle timeout: SETTLE_TIMEOUT / INCONCLUSIVE.
- Missing SMTP evidence without sufficient terminal evidence: INSUFFICIENT_EVIDENCE / INCONCLUSIVE.

Correct the delivery concurrency comment. It must not claim unconditional at-most-one concurrent attempt.

Accurately describe:
- Transactional claim coordination using SKIP LOCKED.
- Claim transaction commits before SMTP I/O.
- Lease-based stale recovery.
- Duplicate active attempts are possible after lease expiration.
- At-least-once SMTP delivery semantics across recoverable crashes and lease expirations.
- Database row deduplication does not guarantee exactly-once SMTP delivery.

## 5. Overall Evaluation

- Preserve all dimension-level results.
- Preserve all failure categories and reasons.
- Do not discard additional failures when calculating the overall verdict.
- Any definitive FAIL should produce overall FAIL.
- If there are no FAIL results but one or more INCONCLUSIVE results, overall verdict must be INCONCLUSIVE.
- PASS is allowed only when every required dimension has sufficient evidence and passes.
- Return all failure and inconclusive reasons, not only the first category.

## 6. Tests

Add focused unit tests for:

- Missing occurrenceCount.
- Incorrect occurrenceCount.
- Missing expected rule evidence.
- Forbidden rule firing.
- Missing incident evidence.
- Incorrect incident severity.
- Missing delivery record.
- Duplicate delivery records.
- Terminal delivery failure.
- Missing SMTP recipient.
- Wrong SMTP recipient.
- Missing SMTP subject.
- Incorrect SMTP subject.
- Multiple SMTP captures.
- Settle timeout with pending delivery.
- Combined FAIL and INCONCLUSIVE results.
- Normal successful PASS path.

Use existing test conventions and fixtures.

## 7. Restrictions

- Offline evaluation only.
- No database connections or commands.
- No migrations or queue installation.
- No API/worker/SMTP process startup.
- No replay or network requests.
- Do not modify fingerprinting.
- Do not weaken security controls.
- Do not access prohibited databases:
  - `nexus`
  - `nexus_final_baseline_5016983e43`
  - `nexus_final_baseline_1bb99467e7`
- No commits or pushes.

## 8. Completion

Report:
- Exact files modified.
- Corrected behavior.
- New test coverage.
- Verification commands and outcomes.
- Any evidence contract assumptions.
- Confirmation that all restrictions were followed.

Do not proceed beyond offline evaluator corrections. Stop and await review.