# NEXUS Phase 4 — Milestone 2.2: Database Provisioning Implementation — Read-Only Security Audit

## Objective

Audit the newly implemented isolated database provisioning code before any live provisioning attempt.

This is a STRICT READ-ONLY audit.

Do not modify files, connect to PostgreSQL, start Docker, execute provisioning, or run database commands.

## Files to Inspect

- `apps/failure-lab/src/runner/db-provision.mjs`
- `apps/failure-lab/src/cli/provision-db.mjs`
- `apps/failure-lab/src/runner/runner-db-provision.test.mjs`
- `apps/failure-lab/src/runner/index.mjs`
- `tools/e2e/db-identity-guard.cjs`
- Database migration CLI and queue installation scripts.
- Docker Compose configuration and database startup scripts.
- Relevant database role, privilege, and RLS configuration.
- Latest Milestone 2.2 provisioning implementation report.

Inspect actual source and configuration. Do not rely only on test descriptions.

## 1. Database Identity and Blacklist

Verify:

- Database names always follow `nexus_lab_<8-hex>`.
- Name validation rejects prohibited names and malformed names.
- Collision detection is safe and correctly handles concurrent provisioning attempts.
- Database creation cannot silently target an existing database.
- Every connection independently validates `current_database()` and `current_user`.

Absolutely prohibited databases:

- `nexus`
- `nexus_final_baseline_5016983e43`
- `nexus_final_baseline_1bb99467e7`

Do not connect to or inspect these databases.

## 2. PostgreSQL Privileges and Role Isolation

Inspect actual SQL and verify:

- Database ownership is correct.
- PUBLIC privileges are revoked as intended.
- APP, WORKER, and MAINT have only required privileges.
- No unintended superuser or BYPASSRLS privileges exist.
- Role memberships are necessary and correctly scoped.
- Schema privileges do not accidentally grant excessive access.
- RLS policies and tenant isolation are preserved after migrations.

Identify any privilege escalation or role inheritance risk.

## 3. Database Guard Coverage

Inspect `db-identity-guard.cjs` and every subprocess invocation.

Verify:

- Guard executes before migration and queue installation code.
- Guard cannot be bypassed through environment overrides.
- `NEXUS_E2E_EXPECT_DB` is validated against the actual database identity.
- `NODE_OPTIONS` is inherited by child processes.
- Existing `NODE_OPTIONS` are preserved safely.
- Guard preload works with the actual Node invocation and process environment.
- Relative paths, working directories, and compiled entrypoints cannot bypass the guard.
- All errors fail closed.

## 4. Environment and Connection Safety

Inspect:

- Environment file loading precedence.
- Explicit environment variable handling.
- Role URL construction.
- URL encoding of credentials.
- Host validation and loopback restrictions.
- Database URL fallback behavior.
- Credential redaction in logs and receipts.
- Child process environment inheritance.

Ensure a missing role URL cannot silently fall back to a development database URL.

## 5. Provisioning Failure Handling

Review the complete lifecycle.

Verify:

- A failed connection stops provisioning immediately.
- Partial provisioning state is recorded accurately.
- No automatic DROP DATABASE or cleanup occurs.
- A retry cannot accidentally reuse an unexpected database.
- Receipts do not expose credentials.
- The CLI cannot report success before every required verification completes.

Pay particular attention to whether the receipt distinguishes:

- Connection failure before database creation.
- Database created but role verification failed.
- Migration failure.
- Queue installation failure.
- Schema verification failure.
- Fully successful provisioning.

## 6. Docker and PostgreSQL Startup Safety

Inspect Docker Compose and `pnpm db:up` scripts without executing them.

Determine:

- Which PostgreSQL container and volume would start.
- Whether an existing development database volume is reused.
- Whether port 55432 maps to the intended isolated PostgreSQL instance.
- Whether startup could expose or modify the prohibited databases.
- Whether Docker initialization scripts create or alter existing roles/databases.

Do not start Docker or PostgreSQL.

## 7. Test Quality

Inspect the six new provisioning tests.

Determine whether they genuinely verify:

- Blacklist rejection.
- Loopback enforcement.
- Four-role identity verification.
- Fail-closed behavior.
- Guard environment inheritance.
- Provisioning lifecycle ordering.
- Failure at every critical lifecycle stage.
- No cleanup or destructive action after failure.

Identify mocked behavior that may hide real PostgreSQL or subprocess risks.

Do not run tests during this audit.

## 8. Required Output

Produce:

`docs/PHASE4-MILESTONE-2.2-SECURITY-AUDIT.md`

Include:

1. Files inspected.
2. Verified implementation behavior.
3. Critical security findings.
4. High-priority findings.
5. Medium and low-priority findings.
6. Missing test coverage.
7. Docker startup and volume safety assessment.
8. Whether the failed connection attempt could have created any database.
9. Exact fixes required, if any.
10. Final verdict:

- READY FOR ISOLATED PROVISIONING
- READY AFTER FIXES
- NOT READY

Clearly distinguish verified facts from assumptions.

## Absolute Restrictions

- No PostgreSQL connection.
- No SQL execution.
- No Docker startup.
- No `pnpm db:up`.
- No provisioning CLI execution.
- No API or worker startup.
- No migrations or queue installation.
- No replay.
- No source/configuration modifications.
- No commits or pushes.
- Never access the three prohibited databases.

Stop after writing the audit report. Await explicit authorization.