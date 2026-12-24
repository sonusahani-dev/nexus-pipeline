# NEXUS Phase 4 — Milestone 2.2: Credential Isolation Fix

Implement only the targeted credential-isolation fix identified in `docs/PHASE4-MILESTONE-2.2-FINAL-ACCEPTANCE-AUDIT.md`.

### Required Change
In `apps/failure-lab/src/runner/db-provision.mjs`, locate the PostgreSQL lab superuser credential resolution:

Current:
`env.POSTGRES_LAB_PASSWORD ?? env.POSTGRES_PASSWORD`

Required:
`env.POSTGRES_LAB_PASSWORD`

The lab provisioning process must never silently reuse the development `POSTGRES_PASSWORD`.

### Requirements
1. Keep `requireCredential()` fail-closed behavior.
2. Do not introduce hardcoded credentials or fallback passwords.
3. Preserve existing `process.env` precedence and `loadRepoEnv()` behavior.
4. Add or update a focused test proving:
   - `POSTGRES_LAB_PASSWORD` is accepted.
   - Only `POSTGRES_PASSWORD` being present is rejected.
   - Missing lab credentials fail before any database connection.
5. Preserve all existing role credentials and validation behavior.
6. Update the Milestone 2.2 fixes report and final acceptance audit with the exact change and verification evidence.

### Verification
- Run the focused database provisioning test.
- Run the complete `@nexus/failure-lab` test suite.
- Report exact test totals and results.

### Strict Restrictions
- Do not start Docker or Docker Compose.
- Do not connect to PostgreSQL.
- Do not create, migrate, modify, or drop any database.
- Do not run queue installation, API, worker, SMTP, or replay processes.
- Do not modify unrelated files.
- Do not commit or push.

At completion, provide changed files, test results, and any remaining limitations. Stop and wait for approval.