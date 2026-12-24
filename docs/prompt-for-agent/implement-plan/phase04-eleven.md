# NEXUS Phase 4 — Milestone 2.2: Final Source-Level Acceptance Audit

## Objective

Perform a final read-only acceptance audit of the Milestone 2.2 security fixes.

Read:
- `docs/PHASE4-MILESTONE-2.2-SECURITY-AUDIT.md`
- `docs/PHASE4-MILESTONE-2.2-FIXES-REPORT.md`

Inspect the actual current source code and configuration. Do not rely solely on implementation reports.

## 1. Credential Isolation

Inspect:
- `apps/failure-lab/src/runner/db-provision.mjs`
- `apps/failure-lab/src/cli/provision-db.mjs`
- `.env` loading behavior
- `docker-compose.lab.yml`
- `docker/initdb/01-roles.sh`

Verify:

- Lab credentials are independently configurable.
- `POSTGRES_PASSWORD` cannot silently introduce development credentials into the lab environment.
- Every role password is required.
- Docker initialization and provisioning use compatible credentials.
- Existing environment variables retain precedence.
- No credentials appear in logs, errors, or receipts.

If the fallback to `POSTGRES_PASSWORD` is unsafe, recommend a targeted fix.

## 2. Docker Isolation

Inspect the complete Compose configuration.

Verify:

- Lab service uses a dedicated container.
- Lab volume is distinct from `nexus_pgdata`.
- Host port is loopback-only and distinct from 55432.
- No existing development volume is mounted.
- No dependency on the development PostgreSQL service exists.
- Initialization scripts cannot access or modify databases on the existing development cluster.
- Compose project naming and volume resolution cannot cause accidental volume reuse.

Do not execute Docker or Compose commands.

## 3. Database Identity Guard

Inspect the complete guard and every provisioning subprocess.

Verify:

- Every database connection is guarded.
- Every role URL resolves to the expected isolated database.
- Missing or unexpected database identity fails closed.
- Prohibited database names are rejected.
- Child processes inherit the guard.
- `NODE_OPTIONS` cannot be accidentally replaced.
- No migration or queue installation path bypasses the guard.
- No database fallback can occur.

## 4. Four-Role Permissions

Inspect actual SQL, membership checks, and role initialization.

Confirm the intended role membership matrix:

- OWNER: required definer and partitioner membership.
- APP: no owner, definer, or partitioner membership.
- WORKER: no owner, definer, or partitioner membership.
- MAINT: only explicitly approved partitioner membership.

Check that role inheritance and privileges match the intended architecture.

## 5. Schema and Failure Safety

Verify:

- Exactly five expected tenant tables are checked.
- Every expected table must have RLS enabled.
- Missing tables cannot pass.
- Partial database creation is accurately recorded.
- Every failure stage produces an accurate receipt.
- No failure path executes DROP DATABASE.
- Credentials are always redacted.

## 6. Test Evidence

Inspect the 82-test suite and its actual assertions.

Distinguish:
- Real behavior verified by tests.
- Behavior verified only through mocks.
- Behavior that still requires live PostgreSQL verification.

Do not execute tests during this read-only audit.

## 7. Required Report

Create:

`docs/PHASE4-MILESTONE-2.2-FINAL-ACCEPTANCE-AUDIT.md`

Include:

1. Source files inspected.
2. Credential isolation verdict.
3. Docker volume isolation verdict.
4. Database guard verdict.
5. Four-role privilege verdict.
6. RLS and failure receipt verdict.
7. Test coverage limitations.
8. Remaining risks.
9. Exact blockers, if any.

Final verdict:

- ACCEPTED — READY FOR EXPLICIT LIVE PROVISIONING AUTHORIZATION
- ACCEPTED WITH DOCUMENTED LIMITATIONS
- NOT ACCEPTED — FIXES REQUIRED

## Absolute Restrictions

- No Docker startup.
- No Compose execution.
- No PostgreSQL connections.
- No SQL.
- No database creation.
- No migrations.
- No queue installation.
- No API or worker startup.
- No SMTP.
- No replay.
- No source modifications.
- No commits or pushes.

Never access:
- `nexus`
- `nexus_final_baseline_5016983e43`
- `nexus_final_baseline_1bb99467e7`

Stop after writing the report.