# NEXUS Phase 4 — Milestone 2.2: Database Provisioning Implementation — Read-Only Security Audit

**Audit Target**: Milestone 2.2 Isolated Database Provisioning Implementation  
**Audit Mode**: STRICT READ-ONLY (No PostgreSQL connections, no SQL execution, no Docker startup, no code modifications, no test execution)  
**Date**: 2026-12-24  

---

## 1. Files Inspected

- [apps/failure-lab/src/runner/db-provision.mjs](file:///c:/Users/GCV/Desktop/xelta-event/Xelta-ai/apps/failure-lab/src/runner/db-provision.mjs)
- [apps/failure-lab/src/cli/provision-db.mjs](file:///c:/Users/GCV/Desktop/xelta-event/Xelta-ai/apps/failure-lab/src/cli/provision-db.mjs)
- [apps/failure-lab/test/runner-db-provision.test.mjs](file:///c:/Users/GCV/Desktop/xelta-event/Xelta-ai/apps/failure-lab/test/runner-db-provision.test.mjs) (note: prompt referenced `src/runner/runner-db-provision.test.mjs`; actual test file resides in `apps/failure-lab/test/runner-db-provision.test.mjs`)
- [apps/failure-lab/src/runner/index.mjs](file:///c:/Users/GCV/Desktop/xelta-event/Xelta-ai/apps/failure-lab/src/runner/index.mjs)
- [apps/failure-lab/src/runner/config.mjs](file:///c:/Users/GCV/Desktop/xelta-event/Xelta-ai/apps/failure-lab/src/runner/config.mjs)
- [apps/failure-lab/artifacts/provisioning-receipt.json](file:///c:/Users/GCV/Desktop/xelta-event/Xelta-ai/apps/failure-lab/artifacts/provisioning-receipt.json)
- [tools/e2e/db-identity-guard.cjs](file:///c:/Users/GCV/Desktop/xelta-event/Xelta-ai/tools/e2e/db-identity-guard.cjs)
- [packages/database/src/env.ts](file:///c:/Users/GCV/Desktop/xelta-event/Xelta-ai/packages/database/src/env.ts)
- [packages/database/src/migrate-cli.ts](file:///c:/Users/GCV/Desktop/xelta-event/Xelta-ai/packages/database/src/migrate-cli.ts) & [packages/database/dist/migrate-cli.js](file:///c:/Users/GCV/Desktop/xelta-event/Xelta-ai/packages/database/dist/migrate-cli.js)
- [packages/database/src/migrate.ts](file:///c:/Users/GCV/Desktop/xelta-event/Xelta-ai/packages/database/src/migrate.ts)
- [apps/api/src/cli/queue-install.ts](file:///c:/Users/GCV/Desktop/xelta-event/Xelta-ai/apps/api/src/cli/queue-install.ts) & [apps/api/dist/cli/queue-install.js](file:///c:/Users/GCV/Desktop/xelta-event/Xelta-ai/apps/api/dist/cli/queue-install.js)
- [apps/api/src/modules/platform/queue-install.ts](file:///c:/Users/GCV/Desktop/xelta-event/Xelta-ai/apps/api/src/modules/platform/queue-install.ts)
- [docker-compose.yml](file:///c:/Users/GCV/Desktop/xelta-event/Xelta-ai/docker-compose.yml)
- [docker/initdb/01-roles.sh](file:///c:/Users/GCV/Desktop/xelta-event/Xelta-ai/docker/initdb/01-roles.sh)
- [docs/PHASE4-MILESTONE-2.2-PREFLIGHT-REPORT.md](file:///c:/Users/GCV/Desktop/xelta-event/Xelta-ai/docs/PHASE4-MILESTONE-2.2-PREFLIGHT-REPORT.md)

---

## 2. Verified Implementation Behavior

### Database Identity & Blacklist
- **Verified**: `generateIsolatedDbName()` (`db-provision.mjs:33-36`) generates `nexus_lab_<8-hex>` via `randomBytes(4).toString('hex')` and passes it through `assertSafeDatabaseName()` (`config.mjs:59-73`).
- **Verified**: `assertSafeDatabaseName()` rejects `nexus`, `nexus_final_baseline_5016983e43`, `nexus_final_baseline_1bb99467e7`, empty strings, and any name not matching `/^nexus_lab_[0-9a-f]{8,16}$/`.
- **Verified**: `checkCatalogCollision()` (`db-provision.mjs:76-83`) queries `pg_catalog.pg_database` on the `postgres` maintenance DB without connecting to existing databases.

### PostgreSQL Privileges & Role Isolation
- **Verified**: `createIsolatedDatabase()` (`db-provision.mjs:88-105`) creates the database with `OWNER nexus_owner TEMPLATE template0 ENCODING 'UTF8'`, sets `timezone TO 'UTC'`, revokes `ALL ON DATABASE ... FROM PUBLIC`, grants `CONNECT` only to the 4 login roles, and grants `USAGE` / `CREATE` on `public` schema matching `docker/initdb/01-roles.sh`.
- **Verified**: `verifyFourRoles()` (`db-provision.mjs:114-198`) connects independently with each of the 4 role URLs (`OWNER`, `APP`, `WORKER`, `MAINT`), checks `current_database() === safeDb` and `current_user === expectedUser`, asserts `rolsuper === false` and `rolbypassrls === false`, checks `nexus_owner` ownership and `nexus_definer`/`nexus_partitioner` memberships, and asserts `has_usage === true` and `has_create === false` for non-owner roles.

### Database Guard Coverage & Subprocesses
- **Verified**: `buildGuardedChildEnv()` (`db-provision.mjs:203-216`) sets all 4 `DATABASE_URL_*` variables, sets `NEXUS_E2E_EXPECT_DB`, and appends `--require "<guardPath>"` to `NODE_OPTIONS`.
- **Verified**: `db-identity-guard.cjs` synchronously validates `NEXUS_E2E_EXPECT_DB` and all 4 `DATABASE_URL_*` env vars (exiting `86` on mismatch/missing) and wraps `pg.Client.prototype.connect` before any application/migration code runs.
- **Verified**: Both `packages/database/dist/migrate-cli.js` and `apps/api/dist/cli/queue-install.js` call `loadEnv()` (`process.loadEnvFile()`), which in Node.js never overrides already-set `process.env` variables.
- **Verified Note**: `runGuardedSubprocess()` uses labels `'boot-migrate'` and `'boot-queue-install'`. Per `db-identity-guard.cjs:41` (`if (!/^boot/.test(label))`), `boot-*` processes intentionally skip the async 4-role background query (to avoid keeping short-lived CLI event loops open) while retaining full synchronous env validation and `pg.Client.prototype.connect` interception.

---

## 3. Critical Security Findings

**None.** No path allows silent connection or fallback to `nexus`, `nexus_final_baseline_5016983e43`, or `nexus_final_baseline_1bb99467e7`, and no automatic `DROP DATABASE` exists.

---

## 4. High-Priority Findings

1. **`verifyIsolatedSchema()` can silently pass if expected tenant tables do not exist** (`db-provision.mjs:266-277`):
   - `rlsRes` queries `pg_class` for `('error_groups', 'incidents', 'rules', 'rule_firings', 'notification_deliveries')` and only checks `rlsRes.rows.filter((r) => !r.relrowsecurity)`.
   - If any (or all) of those 5 tables were missing from `public`, `disabled` would be `[]` and the check would pass instead of failing.
   - **Required check**: Assert `rlsRes.rows.length === 5` (all 5 expected tables exist and have `relrowsecurity === true`).

2. **`buildRoleUrls()` does not load `.env` before falling back to hardcoded dev passwords** (`db-provision.mjs:41-50`, `provision-db.mjs`):
   - If a developer's local `.env` defines non-default `POSTGRES_PASSWORD` or `NEXUS_*_PASSWORD` values and the caller runs `node apps/failure-lab/src/cli/provision-db.mjs` without pre-exporting them into the shell, `buildRoleUrls()` falls back to `nexus_dev_superuser` / `owner_dev_pw` / etc.
   - Calling `loadEnv()` (or parsing `.env` without overriding existing `process.env`) in `provision-db.mjs` before `provisionIsolatedDatabase()` resolves this cleanly while preserving explicit env precedence.

---

## 5. Medium and Low-Priority Findings

1. **Medium — Partial `create_database` failure state in receipt** (`db-provision.mjs:375-389`):
   - `stepsCompleted.push('create_database')` occurs *after* both `CREATE DATABASE` and `GRANT ... ON SCHEMA public` complete. If `CREATE DATABASE` succeeds on `adminMain` and then `adminTarget.connect()` or `GRANT` fails, the database exists in PostgreSQL, but `steps_completed` in the failure receipt will omit `'create_database'`.
   - Recording `'create_database'` immediately after `CREATE DATABASE` (and `'grant_schema'` after the `adminTarget` grants) makes the failure receipt exact.

2. **Medium — `verifyFourRoles()` does not explicitly assert negative role memberships for `APP` and `WORKER`** (`db-provision.mjs:164-184`):
   - It checks `rolsuper`, `rolbypassrls`, `has_usage`, and `!has_create`, but does not check that `nexus_app` and `nexus_worker` are NOT members of `nexus_owner`, `nexus_definer`, or `nexus_partitioner`.

3. **Low — `NODE_OPTIONS` quoting when pre-existing `NODE_OPTIONS` is present** (`db-provision.mjs:205, 214`):
   - `NODE_OPTIONS` is constructed cleanly with quotes around `guardPath`, which handles spaces in paths on Windows, though unit tests only assert `--require ".*db-identity-guard\.cjs"` via regex rather than executing a real Node child process.

4. **Low — Concurrent `CREATE DATABASE` race** (`db-provision.mjs:344-365`):
   - Between `checkCatalogCollision()` and `CREATE DATABASE`, a concurrent run could theoretically claim the same 8-hex name, in which case PostgreSQL raises `42P04` (`duplicate_database`) and provisioning aborts safely without touching the other DB.

---

## 6. Missing Test Coverage

Inspecting [runner-db-provision.test.mjs](file:///c:/Users/GCV/Desktop/xelta-event/Xelta-ai/apps/failure-lab/test/runner-db-provision.test.mjs) (6 tests):
- **Covered**: `generateIsolatedDbName` format/uniqueness, `buildRoleUrls` loopback & blacklist rejection, `buildGuardedChildEnv` env/preload flags, `verifyFourRoles` happy path + wrong DB + `CREATE` privilege rejection, and `provisionIsolatedDatabase` happy path (no `DROP DATABASE`, redacted receipt).
- **Missing**:
  1. Failure tests for `provisionIsolatedDatabase` at each critical stage (connection failure before DB creation, role verification failure after DB creation, migration subprocess non-zero exit, queue-install subprocess non-zero exit, schema verification failure) verifying exact `steps_completed` and `FAILED` receipt contents.
  2. `verifyIsolatedSchema` test when RLS is disabled or expected tables are missing (`rlsRes.rows.length < 5`).
  3. `verifyFourRoles` tests for `rolsuper === true`, `rolbypassrls === true`, wrong `current_user`, or missing `nexus_definer`/`nexus_partitioner` membership.
  4. Real Node subprocess test (without PostgreSQL) verifying `NODE_OPTIONS=--require tools/e2e/db-identity-guard.cjs` actually executes and exits `86` when `DATABASE_URL_*` points to a mismatched DB.

---

## 7. Docker Startup and Volume Safety Assessment

- **Container & Volume** (`docker-compose.yml:2-33`):
  - `pnpm db:up` (`docker compose up -d postgres`) starts container `nexus-postgres` (`postgres:17`) backed by named volume `nexus_pgdata` on port `${POSTGRES_PORT:-55432}:5432`.
- **Volume Reuse & Co-residency**:
  - `nexus_pgdata` is the existing local development PostgreSQL data volume. Starting `nexus-postgres` mounts that cluster, which hosts the `nexus` database (and any baseline databases created in that cluster).
  - `docker/initdb/01-roles.sh` only executes when `nexus_pgdata` is initialized for the first time (empty data directory); on an existing volume it does not alter existing roles or databases.
- **Safety Assessment**:
  - Starting `pnpm db:up` does **not** modify `nexus` or `nexus_final_baseline_*` by itself, and provisioning `nexus_lab_<8-hex>` creates a separate database within the same PostgreSQL instance.
  - Because the prohibited databases share the same PostgreSQL server on port `55432`, strict enforcement of `assertSafeDatabaseName()` and `db-identity-guard.cjs` across every connection and subprocess is mandatory.

---

## 8. Could the Failed Connection Attempt Have Created Any Database?

**No.**
- Verified from [apps/failure-lab/artifacts/provisioning-receipt.json](file:///c:/Users/GCV/Desktop/xelta-event/Xelta-ai/apps/failure-lab/artifacts/provisioning-receipt.json):
  - `"database": null`
  - `"status": "FAILED"`
  - `"steps_completed": []`
  - `"error": "connect ECONNREFUSED 127.0.0.1:55432"`
- The failure occurred at Step 3 (`adminClient.connect()` for `checkCatalogCollision`) before any `CREATE DATABASE` statement was reached, and PostgreSQL was not listening on `127.0.0.1:55432`.

---

## 9. Exact Fixes Required

1. In `apps/failure-lab/src/runner/db-provision.mjs` (`verifyIsolatedSchema`):
   - Require `rlsRes.rows.length === 5` (all 5 expected tenant tables present) in addition to `relrowsecurity === true`.
2. In `apps/failure-lab/src/cli/provision-db.mjs` (or `db-provision.mjs`):
   - Load `.env` via `process.loadEnvFile` (only if `.env` exists, without overriding existing `process.env`) before calling `provisionIsolatedDatabase()`.
3. In `apps/failure-lab/src/runner/db-provision.mjs` (`provisionIsolatedDatabase` & `verifyFourRoles`):
   - Push `'create_database'` immediately after `CREATE DATABASE` succeeds and `'grant_schema'` after `adminTarget` grants succeed so partial failures are accurately recorded in `steps_completed`.
   - Assert `nexus_app` and `nexus_worker` are not members of `nexus_owner`, `nexus_definer`, or `nexus_partitioner`.
4. In `apps/failure-lab/test/runner-db-provision.test.mjs`:
   - Add failure-stage receipt tests, `verifyIsolatedSchema` missing-table/RLS-disabled tests, and negative role-membership tests.

---

## 10. Final Verdict

**READY AFTER FIXES**

The core isolation architecture, prohibited-database blacklist, four-role verification, `db-identity-guard.cjs` preloading, and no-auto-drop failure handling are sound, with no critical security flaws. Applying the 4 targeted fixes above (especially `rlsRes.rows.length === 5` in `verifyIsolatedSchema` and `.env` loading in `provision-db.mjs`) and adding the missing failure-stage tests will make Milestone 2.2 ready for live isolated provisioning once Docker/PostgreSQL is started.
