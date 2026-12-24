# NEXUS Phase 4 — Milestone 2 Planning Revision

Revise the existing Milestone 2 Planning & Safety Review Report based on the following review findings.

This remains a PLANNING-ONLY task.

Do not modify application code, create databases, run migrations, start processes, or replay datasets.

## 1. Verify replay timestamp semantics

Inspect the actual implementation of:
- Rule evaluation.
- Error count threshold evaluation.
- Metric threshold evaluation.
- Rule scheduler and periodic tick.
- Error event persistence and timestamp handling.
- Incident creation and correlation.

Establish whether the system evaluates using occurred_at, ingestion time, processing time or database time.

Explain how future-dated events affect rule evaluation.

For the first integration run, design a 1:1 real-time replay unless the source proves a safe alternative.

Do not claim accelerated replay is valid without source-level evidence and a dedicated test design.

## 2. Verify R1/R5 incident correlation

Inspect the real implementation of:
- `new_error_group` rule evaluation.
- `error_count_threshold` evaluation.
- Rule firing processing.
- Incident creation and correlation.
- Notification dispatch.

Determine whether R1 and R5 can create separate incidents or attach to one existing incident.

Verify whether exactly one email delivery is a valid expectation.

If current product behavior cannot guarantee the expected result, document the discrepancy. Do not change product behavior to force a passing lab evaluation.

## 3. Verify Scenario 3 dataset

Inspect the actual generated dataset and scenario specification.

Report:
- Exact number of exception events.
- Exact number of metric events.
- Exact timestamp range.
- Event types.
- Service identity.
- Fingerprint inputs.
- Expected error-group count.
- Exact R1/R5 rule parameters.
- Forbidden-rule conditions.

Do not use approximate counts when exact values can be calculated from the source or existing dataset generator.

## 4. Remove trusted proxy impersonation

The runner must not manually fabricate:
- `X-Nexus-Proxy-Auth`
- `X-Nexus-Client-IP`

Use ordinary authenticated product API requests.

If local proxy configuration is required, document it as infrastructure configuration and explain how it is independently trusted.

Do not weaken proxy validation.

## 5. Strengthen database identity guard

Verify that the actual migration driver is covered by the existing `tools/e2e/db-identity-guard.cjs`.

The guard must protect:
- Migrations.
- Queue installation.
- API.
- Worker.
- Any supporting API process.

Do not assume that interception of `pg.Client.prototype.connect` covers every driver.

Every process must independently prove its database identity before performing modifications.

The following databases remain absolutely prohibited:
- nexus
- nexus_final_baseline_5016983e43
- nexus_final_baseline_1bb99467e7

No cleanup, repair, reset or comparison against these databases.

Database provisioning credentials must never be hardcoded or written into reports.

## 6. Strengthen target restrictions

The runner must reject non-loopback targets even if an inherited `NEXUS_LAB_ALLOWED_HOSTS` variable exists.

Do not introduce an SSRF bypass or a new trusted test switch.

## 7. Poller and completion evidence

Inspect existing public APIs to determine whether they can establish that all replayed events have completed processing.

An incident or rule firing alone is not proof that every event was processed.

Do not add an endpoint or directly query database tables just to make the runner pass.

If completion cannot be established, report `INCONCLUSIVE`.

## 8. Idempotency and delivery semantics

Define deterministic idempotency keys per logical replay batch.

A retry must reuse the same key for the same logical batch.

Inspect email delivery records and SMTP stub behavior. Distinguish:
- Dispatch attempted.
- SMTP accepted.
- Delivery recorded as successful.

Do not claim inbox delivery unless the system actually provides that evidence.

## 9. Revise acceptance criteria

Require independent evidence for:
- Database isolation.
- Target safety.
- Dataset integrity.
- Event acceptance.
- Event processing completion.
- Grouping correctness.
- R1/R5 firing correctness.
- Incident correlation.
- Notification delivery.
- Report integrity.

`PASS` requires complete evidence. `INCONCLUSIVE` is required when evidence is insufficient.

## 10. Final output

Update the planning report and `docs/PHASE4-MILESTONE-2.md` proposal only if appropriate.

Provide:
- Exact source files inspected.
- Verified product behavior.
- Remaining unknowns.
- Corrected architecture.
- Corrected file plan.
- Revised acceptance criteria.
- Revised test plan.
- Owner decisions required.

Do not implement anything.

Do not create or modify any database.

Do not start processes or replay data.

Do not commit or push.

Stop after the revised report and wait for explicit implementation authorization.