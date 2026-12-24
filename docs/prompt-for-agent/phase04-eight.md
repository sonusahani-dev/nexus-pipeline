# NEXUS Phase 4 — Milestone 2.2: Isolated Database Provisioning — Pre-Implementation Planning & Safety Review

## Objective

Prepare a complete, source-verified implementation and execution plan for:

**Phase 4 — Milestone 2.2: Isolated Database Provisioning**

This is a STRICT PLANNING-ONLY task.

Do not create or connect to any database. Do not execute migrations, install queues, start processes, or perform replay.

No implementation or execution authorization is granted by this prompt.

## 1. Governing Documents

Read and inspect:

- `nexus-prd.md`
- `docs/prompt-for-agent/pahse04.md`
- All applicable Phase 4 follow-up prompts.
- Latest Milestone 2 planning reports.
- Milestone 2.1 completion and evaluator audit reports.
- `apps/failure-lab/` implementation.
- `tools/e2e/db-identity-guard.cjs`
- Existing database migration and queue installation scripts.
- Existing environment and database role configuration.
- API and worker startup scripts.
- Existing E2E infrastructure and safety checks.

Inspect actual source code and scripts. Do not rely on previous summaries alone.

## 2. First: Verify Milestone 2.1 Closure

Before planning Milestone 2.2:

- Inspect the final evaluator implementation.
- Verify the `expected_subject` comparison contract.
- Confirm whether it performs exact normalized equality or intentionally uses partial matching.
- Ensure unrelated incident subjects cannot pass.
- Verify the reported 73-test suite accounting from existing test declarations.

This is read-only inspection. Do not modify Milestone 2.1 files.

Report any remaining issue separately.

## 3. Database Isolation Architecture

Design the isolated database provisioning plan.

The proposed database naming convention is:

`nexus_lab_<unique_hex>`

Verify the existing repository conventions and determine the safest compatible naming and creation strategy.

The plan must specify:

- How the unique database name is generated.
- How collisions are detected without touching existing databases.
- How database ownership is assigned.
- How application, worker, maintenance, and other role URLs are configured.
- How all four role connections are independently verified.
- How database identity is checked before any destructive or schema-changing operation.
- How the database identity guard protects every relevant execution path.
- How connection strings and credentials are redacted from logs and reports.

Do not assume that creating a database automatically provides correct role permissions or isolation.

## 4. Absolute Database Prohibitions

The following databases are permanently prohibited:

- `nexus`
- `nexus_final_baseline_5016983e43`
- `nexus_final_baseline_1bb99467e7`

The future execution plan must guarantee:

- No connection to these databases.
- No inspection or comparison against these databases.
- No migration or queue installation on these databases.
- No cleanup, reset, restore, modification, or deletion.
- No fallback to any existing development database.

The guard must fail closed if the resolved database identity is missing, unexpected, or prohibited.

Do not weaken or bypass the existing identity guard.

## 5. Four-Role Identity Preflight

Plan independent identity verification for:

1. Owner role.
2. Application role.
3. Worker role.
4. Maintenance role.

For every role, define the required verification evidence:

- Successful authenticated connection.
- `current_database()` matches the newly provisioned isolated database.
- Expected role identity is confirmed.
- Expected permissions are verified without granting unnecessary privileges.
- No role URL silently resolves to a different database.

Do not execute these checks now.

## 6. Migration and Queue Installation Safety

Inspect the actual migration and queue installation commands.

Determine:

- Exact commands and their side effects.
- Whether migration tooling loads or overrides environment files.
- Whether explicit environment variables can be overwritten.
- Whether `NODE_OPTIONS` preload guards are preserved.
- Whether child processes inherit the required guard.
- Whether every migration and queue installation process is protected.
- How execution will stop if any process resolves to an unexpected database.

The existing database identity guard must protect migrations and queue installation, not merely API and worker startup.

Do not run any of these commands now.

## 7. Provisioning Lifecycle and Failure Handling

Design a safe provisioning lifecycle:

1. Generate isolated database identity.
2. Validate the target name against the prohibited list.
3. Create the isolated database.
4. Verify owner identity.
5. Configure application, worker, and maintenance roles.
6. Independently verify all four role connections.
7. Install migrations only after all identity checks pass.
8. Install queue schema only after all identity checks pass.
9. Verify the isolated environment.
10. Produce a provisioning report.

For each step, document:

- Preconditions.
- Expected result.
- Failure conditions.
- Safe stopping behavior.
- Whether manual intervention is required.

Do not implement automatic cleanup or database deletion.

If a step fails, preserve evidence and stop. Do not attempt speculative repair.

## 8. Safety Threat Review

Explicitly analyze:

- Environment variable precedence.
- `.env` loading and overriding behavior.
- Child-process environment inheritance.
- Database URL fallback behavior.
- Connection pooling and role URL selection.
- Migration subprocess execution.
- Queue installation subprocess execution.
- Accidental development database access.
- Database name collisions.
- Credential leakage.
- Unsafe cleanup or teardown behavior.

Identify any unresolved safety issue before recommending execution.

## 9. Scope Restrictions

This planning task must not:

- Create a database.
- Connect to PostgreSQL.
- Execute SQL.
- Run migrations.
- Run `queue:install`.
- Start API or worker processes.
- Start SMTP services.
- Perform telemetry ingestion.
- Perform replay.
- Modify source code, configuration, or package files.
- Modify Milestone 2.1 implementation.
- Commit or push changes.

Do not access the three prohibited databases under any circumstances.

## 10. Required Planning Report

Create a planning report:

`docs/PHASE4-MILESTONE-2.2-PREFLIGHT-REPORT.md`

Include:

1. Source files and scripts inspected.
2. Milestone 2.1 closure verification.
3. Proposed database provisioning architecture.
4. Database naming and collision strategy.
5. Four-role identity verification plan.
6. Migration and queue installation safety.
7. Guard coverage and environment inheritance.
8. Failure handling and stopping conditions.
9. Security risks and unresolved questions.
10. Exact proposed execution commands, clearly marked NOT EXECUTED.
11. Required manual approvals.
12. Final recommendation: READY FOR EXECUTION or NOT READY.

Clearly distinguish source-verified facts from proposed design decisions.

## 11. Final Instruction

This is planning only.

Do not create a database or connect to PostgreSQL.

Do not run migrations or queue installation.

Do not start API, worker, SMTP, or replay processes.

Do not modify implementation files.

After producing the preflight report, stop and await explicit authorization.

**A planning report is not permission to execute Milestone 2.2.**