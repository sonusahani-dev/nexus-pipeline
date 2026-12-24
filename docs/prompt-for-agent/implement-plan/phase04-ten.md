# NEXUS Phase 4 — Milestone 2.2: Security Audit Fixes & Offline Verification

## Objective

Resolve the findings from:

`docs/PHASE4-MILESTONE-2.2-SECURITY-AUDIT.md`

This task authorizes targeted source-code and test modifications only.

It does NOT authorize live database provisioning.

## 1. Fix RLS Schema Verification

File: `apps/failure-lab/src/runner/db-provision.mjs`

In `verifyIsolatedSchema()`:

- Require all five expected tenant tables to exist:
  - `error_groups`
  - `incidents`
  - `rules`
  - `rule_firings`
  - `notification_deliveries`
- Require exactly five matching table records.
- Require `relrowsecurity === true` for every expected table.
- Missing tables must fail verification.
- Disabled RLS must fail verification.
- Do not silently treat missing tables as successful verification.

## 2. Fix Environment Loading and Credentials

File: `apps/failure-lab/src/cli/provision-db.mjs`

- Load the intended `.env` file before resolving database credentials.
- Preserve already-exported `process.env` values.
- Handle a missing `.env` file safely.
- Verify the actual repository environment-loading conventions first.
- Do not introduce a second conflicting environment-loading mechanism.

File: `apps/failure-lab/src/runner/db-provision.mjs`

- Remove silent fallback to hardcoded development passwords.
- Require explicitly configured credentials for every required role.
- Missing credentials must fail closed before any database connection.
- Never log passwords or full connection URLs.

## 3. Fix Provisioning Receipt Accuracy

In `provisionIsolatedDatabase()`:

- Record `create_database` immediately after successful `CREATE DATABASE`.
- Record schema grant completion separately.
- Ensure a failure after database creation accurately reports that the database already exists.
- Distinguish connection failure, creation failure, role verification failure, migration failure, queue installation failure, and schema verification failure.
- Preserve sanitized error details.
- Never introduce automatic DROP DATABASE or cleanup.

## 4. Strengthen Four-Role Verification

In `verifyFourRoles()`:

- Add explicit checks for unexpected role memberships.
- Inspect actual PostgreSQL role inheritance and intended role design first.
- Ensure APP and WORKER cannot inherit owner-level or unnecessary privileged capabilities.
- Do not break legitimate MAINT, definer, or partitioner functionality.
- Keep superuser and BYPASSRLS rejection.
- Preserve independent current_database() and current_user checks.

Document the expected membership matrix.

## 5. Docker Volume Isolation — Mandatory Design Change

Audit identified that existing `pnpm db:up` uses the development volume `nexus_pgdata`, which contains prohibited databases.

Do not use that volume for NEXUS lab provisioning.

Inspect the current Docker Compose configuration and design a separate lab PostgreSQL service with:

- A dedicated service/container.
- A dedicated named volume, such as `nexus_lab_pgdata`.
- A distinct loopback-only host port.
- No reuse of `nexus_pgdata`.
- No dependency on the existing development PostgreSQL service.
- No initialization or modification of existing development roles/databases.
- Explicit lab-specific environment configuration.

Do not blindly modify the existing development `pnpm db:up` behavior.

If a separate lab instance cannot be implemented safely without changing broader infrastructure, stop and report the blocker instead of making a risky change.

The provisioning CLI must fail closed if its resolved target does not match the approved lab database endpoint/configuration.

Do not start Docker or PostgreSQL.

## 6. Add Offline Regression Tests

Extend:

`apps/failure-lab/test/runner-db-provision.test.mjs`

Add tests for:

1. All five tenant tables present and RLS enabled.
2. Missing expected tenant table.
3. RLS disabled.
4. Missing credentials.
5. Existing environment variables taking precedence over `.env`.
6. Partial failure after successful CREATE DATABASE.
7. Migration subprocess failure receipt.
8. Queue installation failure receipt.
9. Negative role membership checks.
10. Dedicated lab volume/endpoint configuration.
11. Prohibited development volume rejection.
12. No DROP DATABASE during every failure path.

Use mocks for PostgreSQL-dependent behavior. Do not connect to a real database.

## 7. Verification

Inspect exact package scripts before running commands.

Run only appropriate offline checks:

- `pnpm --filter @nexus/failure-lab test`
- Relevant syntax/type checks if supported.
- Relevant boundary checks if required.

Report exact results.

Do not run the live provisioning CLI.

## 8. Absolute Restrictions

Never access or modify:

- `nexus`
- `nexus_final_baseline_5016983e43`
- `nexus_final_baseline_1bb99467e7`

Do not:

- Start Docker.
- Run `pnpm db:up`.
- Connect to PostgreSQL.
- Execute SQL.
- Create a database.
- Run migrations.
- Install the queue schema.
- Start API or worker.
- Start SMTP.
- Perform replay.
- Execute the provisioning CLI.
- Commit or push changes.

Do not weaken the identity guard or SSRF protections.

## 9. Required Report

Create:

`docs/PHASE4-MILESTONE-2.2-FIXES-REPORT.md`

Include:

1. Each audit finding and its resolution.
2. Files changed.
3. Dedicated lab PostgreSQL architecture.
4. Docker volume isolation proof from configuration.
5. Credential and environment precedence behavior.
6. Four-role membership matrix.
7. Failure receipt behavior.
8. New regression tests.
9. Exact offline verification results.
10. Remaining risks and unresolved decisions.

Final status must be one of:

- FIXES COMPLETE — READY FOR FINAL REVIEW
- PARTIALLY FIXED — BLOCKED
- NOT READY

Stop after the report. Do not execute live provisioning.