# NEXUS Phase 4 — Milestone 2.1: Final Offline Evaluator Acceptance Audit

Perform a final read-only audit of the corrected evaluator implementation.

Target:
- `apps/failure-lab/src/runner/evaluator.mjs`
- `apps/failure-lab/test/runner-evaluator.test.mjs`

Inspect the actual implementation and tests. Do not rely solely on the previous completion report.

Verify:

1. Rule UUID mapping:
   - Actual database `rule_id` values are matched correctly through `ruleMapping`.
   - Missing mappings cannot produce false PASS.
   - Empty, undefined, and unrelated identifiers never match.
   - Human-readable rule codes and canonical names are handled consistently.

2. Incident escalation:
   - Verify the actual incident event structure from source.
   - Confirm `severity_changed` filtering checks the expected medium-to-high transition.
   - Missing escalation evidence cannot silently pass when escalation is required.

3. SMTP recipient:
   - Verify both `msg.to` and `msg.headers.to` formats against the actual SMTP stub.
   - Require an exact expected recipient match.
   - Missing, malformed, or unrelated recipients must not pass.

4. SMTP subject:
   - Verify the expected incident identity, not merely a generic valid incident subject.
   - Missing or unrelated incident subjects must not pass.

5. Overall evaluator:
   - All dimension results remain available.
   - All failure and inconclusive reasons remain preserved.
   - PASS is possible only when all required evidence is present and valid.

6. Test accounting:
   - Reconcile the reported 22 evaluator tests with the actual test cases.
   - Confirm the package total of 66 tests corresponds to the current test suite.

## Restrictions

Read-only audit only.

Do not modify source files or tests.
Do not run database commands, migrations, queue installation, servers, workers, SMTP processes, or replay.
Do not access:
- `nexus`
- `nexus_final_baseline_5016983e43`
- `nexus_final_baseline_1bb99467e7`

No commits or pushes.

## Output

Return:
- Exact source locations inspected.
- PASS / FAIL / NOT VERIFIED for each of the six audit areas.
- Any remaining correctness gaps.
- Whether the evaluator is ready for acceptance.

Stop after the audit and await authorization.