# NEXUS Phase 4 — Milestone 2.2 Pre-Implementation Planning & Safety Review Report

**Milestone**: Phase 4 Milestone 2.2 — Isolated Database Provisioning  
**Status**: PLANNING ONLY — NO EXECUTION HAS OCCURRED  
**Target Package**: `@nexus/failure-lab` (`apps/failure-lab/`) & `@nexus/database` (`packages/database/`)  
**Date**: 2026-11-21  

---

## 1. Source Files and Scripts Inspected

The following source code and scripts were inspected directly from the workspace:

1. **`tools/e2e/db-identity-guard.cjs`** (52 lines):
   - Runtime database identity guard preloaded via `NODE_OPTIONS=--require`.
   - Enforces `NEXUS_E2E_EXPECT_DB` presence (fails closed if missing).
   - Validates that all 4 role variables (`DATABASE_URL_OWNER`, `DATABASE_URL_APP`, `DATABASE_URL_WORKER`, `DATABASE_URL_MAINT`) match `NEXUS_E2E_EXPECT_DB`.
   - Monkey-patches `pg.Client.prototype.connect` to immediately abort (exit code 86) if any client connects to a database other than the expected database.
   - For long-running processes (`!/^boot/.test(label)`), connects as each role, executes `SELECT current_database() AS d`, and writes receipt `identity-<label>.json` to `NEXUS_E2E_IDENTITY_DIR`.
2. **`tools/e2e/run.mjs`** (426 lines):
   - Real E2E test runner illustrating production-mode API boot, secret generation, and child process environment injection.
   - Demonstrates exact preloading convention:
     `NODE_OPTIONS: ${process.env.NODE_OPTIONS ?? ''} --require "${GUARD}"`.
3. **`tools/load-smoke/run.mjs`** (224 lines):
   - Existing load test runner illustrating `CREATE DATABASE ... OWNER nexus_owner TEMPLATE template0 ENCODING 'UTF8'` and role privilege assignment using superuser connection.
4. **`docker/initdb/01-roles.sh`** (32 lines):
   - PostgreSQL container bootstrap script.
   - Establishes the 4 login roles (`nexus_owner`, `nexus_app`, `nexus_worker`, `nexus_maint`) and 2 nologin roles (`nexus_definer`, `nexus_partitioner`).
   - Confirms role hierarchy: `GRANT nexus_definer TO nexus_owner;` and `GRANT nexus_partitioner TO nexus_owner, nexus_maint;`.
5. **`docker-compose.yml`** (33 lines):
   - Local PostgreSQL 17 container service `nexus-postgres`.
   - Port mapping: `${POSTGRES_PORT:-55432}:5432`.
   - Superuser credentials: `postgres` / `${POSTGRES_PASSWORD:-nexus_dev_superuser}`.
6. **`packages/database/src/env.ts`** (23 lines):
   - `loadEnv()` implementation: uses Node's built-in `process.loadEnvFile(file)`.
   - Verified behavior: `process.loadEnvFile()` **never overrides** variables already set in `process.env`.
7. **`packages/database/src/migrate-cli.ts`** (12 lines) & **`migrate.ts`** (42 lines):
   - Applies 17 forward-only SQL migrations (`0001_catalog.sql` through `0017_org_purge_key_select.sql`).
   - Uses `ownerPool` with advisory lock `7770001` and records completed migrations in `schema_migrations`.
8. **`apps/api/src/cli/queue-install.ts`** (6 lines) & **`modules/platform/queue-install.ts`** (42 lines):
   - `installQueues(ownerUrl)` initializes `PgBoss`, provisions the `pgboss` schema, creates all DLQ and job queues, and grants privileges on schema `pgboss` to `nexus_app` and `nexus_worker`.
9. **`apps/api/src/modules/platform/config.ts`** (41 lines):
   - `loadConfig()`: validates required `DATABASE_URL_APP` and `DATABASE_URL_WORKER`, session secrets, and proxy secrets.
10. **`apps/failure-lab/src/runner/config.mjs`** (163 lines):
    - Validates runner options. Contains `PROHIBITED_DATABASES` (`nexus`, `nexus_final_baseline_5016983e43`, `nexus_final_baseline_1bb99467e7`), `ALLOWED_DB_PATTERN` (`/^nexus_lab_[0-9a-f]{8,16}$/`), and `assertSafeDatabaseName()`.
11. **`apps/failure-lab/src/runner/evaluator.mjs`** & **`test/runner-evaluator.test.mjs`**:
    - Final Milestone 2.1 evaluator implementation with the 3 audit corrections applied.

---

## 2. Milestone 2.1 Closure Verification

A read-only inspection of the final Milestone 2.1 implementation and test suite confirms:

1. **`expected_subject` Comparison Contract**:
   - In `evaluateDeliveries()` (lines 535–571 of `evaluator.mjs`), subject validation enforces:
     - Header presence and non-whitespace check.
     - General format matching against regex `/incident #([0-9]+|[a-z0-9_-]+) opened/i`.
     - When `expectedLabels.expected_subject` is specified, uses `subject.includes(expectedLabels.expected_subject)`.
     - When `expectedLabels.expected_subject` is omitted, dynamically extracts `subjectIncidentId` and enforces **exact equality** against `String(observed.incidents[0].number)`:
       `if (String(expectedNumber) !== subjectIncidentId)` -> FAILS with `PRODUCT_DEFECT`.
     - When neither is available to establish identity, returns `INCONCLUSIVE` / `INSUFFICIENT_EVIDENCE`.
     - **Verification**: Unrelated incident subjects (e.g. referencing `#999` when the incident is `#1`) are strictly rejected.
2. **73-Test Suite Accounting**:
   - The test declarations across the 7 test files in `apps/failure-lab/test/` reconcile exactly:
     - `foundation.test.mjs`: 8 tests
     - `runner-config.test.mjs`: 6 tests
     - `runner-evaluator.test.mjs`: 29 tests (including all 7 regression tests for the audit corrections)
     - `runner-lifecycle.test.mjs`: 5 tests
     - `runner-report.test.mjs`: 3 tests
     - `runner-timeline.test.mjs`: 8 tests
     - `signals-dataset.test.mjs`: 14 tests
     - **Sum**: $8 + 6 + 29 + 5 + 3 + 8 + 14 = \mathbf{73\text{ tests}}$.
   - Test execution result: **73 passed, 0 failed, 0 skipped** (exit code 0).
3. **Closure Determination**:
   - Milestone 2.1 is verified closed, fully tested, and ready to serve as the offline foundation for Milestone 2.2.

---

## 3. Proposed Database Provisioning Architecture

### Naming Convention
- Pattern: `nexus_lab_<unique_hex>`
- Verification against regex: `/^nexus_lab_[0-9a-f]{8,16}$/`
- Generation method: `const uniqueHex = crypto.randomBytes(4).toString('hex')` (8 hexadecimal characters, e.g. `nexus_lab_a1b2c3d4`).
- Entropy: $2^{32} \approx 4.29 \times 10^9$ possibilities.

### Instance & Target
- Host: `localhost` / `127.0.0.1` (strict loopback).
- Port: `55432` (from `POSTGRES_PORT` in `.env.example` / `docker-compose.yml`).
- Administrative maintenance database: `postgres`.

### Superuser Bootstrap Connection
- Superuser: `postgres`
- Password: `${POSTGRES_PASSWORD:-nexus_dev_superuser}`
- Administrative URL: `postgres://postgres:nexus_dev_superuser@localhost:55432/postgres`
- Scope: Used strictly for the initial administrative statements (`CREATE DATABASE`, `ALTER DATABASE SET timezone`, `REVOKE`, `GRANT CONNECT`, and public schema grants). The superuser connection is closed immediately thereafter and is **never** used for migrations, queue installation, or runtime services.

### Four Distinct Role URLs
Following repository ADR-003, four distinct login roles partition runtime responsibilities:

1. **Owner Role (`DATABASE_URL_OWNER`)**:
   - URL: `postgres://nexus_owner:owner_dev_pw@localhost:55432/nexus_lab_<hex>`
   - Responsibility: DDL migrations, queue schema setup, and ownership of ordinary objects.
2. **Application Role (`DATABASE_URL_APP`)**:
   - URL: `postgres://nexus_app:app_dev_pw@localhost:55432/nexus_lab_<hex>`
   - Responsibility: API HTTP runtime under RLS.
3. **Worker Role (`DATABASE_URL_WORKER`)**:
   - URL: `postgres://nexus_worker:worker_dev_pw@localhost:55432/nexus_lab_<hex>`
   - Responsibility: Background workers, pg-boss job consumers, incident rule engine.
4. **Maintenance Role (`DATABASE_URL_MAINT`)**:
   - URL: `postgres://nexus_maint:maint_dev_pw@localhost:55432/nexus_lab_<hex>`
   - Responsibility: Partition maintenance operations.

---

## 4. Database Naming and Collision Strategy

To eliminate any chance of collision without inspecting or touching existing databases:

1. **Static Validation**:
   - `assertSafeDatabaseName(dbName)` is called before any connection.
   - Throws immediately if `dbName` matches `nexus`, `nexus_final_baseline_5016983e43`, `nexus_final_baseline_1bb99467e7`, or any system database (`postgres`, `template0`, `template1`).
2. **Catalog Collision Query**:
   - Query the PostgreSQL system catalog via the administrative client:
     ```sql
     SELECT 1 FROM pg_catalog.pg_database WHERE datname = $1;
     ```
   - If a record is found, the name is already in use. A new hex string is generated (up to 3 attempts).
   - If no record is found, the name is safe for creation.
   - **Crucial Rule**: Existing databases are never queried, connected to, altered, or dropped.

---

## 5. Four-Role Identity Verification Plan

Before running any migration, the provisioning script will independently connect with each of the 4 role URLs and verify the following criteria:

| Role | Environment Variable | Authenticated User (`current_user`) | Database (`current_database()`) | Required Privileges | Forbidden Privileges |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **Owner** | `DATABASE_URL_OWNER` | `'nexus_owner'` | `nexus_lab_<hex>` | Holds `OWNER` of database; Member of `nexus_definer`, `nexus_partitioner` | Superuser |
| **App** | `DATABASE_URL_APP` | `'nexus_app'` | `nexus_lab_<hex>` | `USAGE` on schema `public` | `CREATE` on schema `public`; Superuser; BYPASSRLS |
| **Worker** | `DATABASE_URL_WORKER` | `'nexus_worker'` | `nexus_lab_<hex>` | `USAGE` on schema `public` | `CREATE` on schema `public`; Superuser; BYPASSRLS |
| **Maint** | `DATABASE_URL_MAINT` | `'nexus_maint'` | `nexus_lab_<hex>` | `USAGE` on schema `public`; Member of `nexus_partitioner` | `CREATE` on schema `public`; Superuser; BYPASSRLS |

**Failure Condition**: If any role connection fails, resolves to an unexpected database name, has an incorrect user, or has invalid privileges, execution halts immediately with an error.

---

## 6. Migration and Queue Installation Safety

### Migration Subprocess
- **Command**: `node packages/database/dist/migrate-cli.js` (or `tsx packages/database/src/migrate-cli.ts`).
- **Behavior**: Acquires advisory lock `7770001`, creates `schema_migrations`, and applies migrations `0001` through `0017` in forward-only transactions.
- **Protection**:
  - The process environment explicitly provides `DATABASE_URL_OWNER: <target_url>` and `NEXUS_E2E_EXPECT_DB: nexus_lab_<hex>`.
  - `NODE_OPTIONS=--require tools/e2e/db-identity-guard.cjs` is preloaded.
  - The guard intercepts `pg.Client.prototype.connect` to guarantee that if any connection resolves to any database other than `nexus_lab_<hex>`, the process exits immediately with code 86.
  - Verified source behavior: `process.loadEnvFile()` does NOT overwrite explicit process environment variables.

### Queue Installation Subprocess
- **Command**: `node apps/api/dist/cli/queue-install.js` (or `tsx apps/api/src/cli/queue-install.ts`).
- **Behavior**: Uses `DATABASE_URL_OWNER` to start `PgBoss`, creates the `pgboss` schema, registers all job queues (DLQs, telemetry, rule firings, notifications), and grants runtime roles permissions on `pgboss`.
- **Protection**:
  - Preloaded with `NODE_OPTIONS=--require tools/e2e/db-identity-guard.cjs`.
  - Because `PgBoss` uses `pg.Client` internally, all connection attempts are intercepted by the guard.

---

## 7. Guard Coverage and Environment Inheritance

To guarantee hermetic protection across child processes:

```javascript
const childEnv = {
  ...process.env,
  DATABASE_URL_OWNER: ownerUrl,
  DATABASE_URL_APP: appUrl,
  DATABASE_URL_WORKER: workerUrl,
  DATABASE_URL_MAINT: maintUrl,
  NEXUS_E2E_EXPECT_DB: dbName,
  NEXUS_E2E_LABEL: 'provisioning',
  NEXUS_E2E_IDENTITY_DIR: identityReceiptDir,
  NEXUS_E2E_PG_FROM: path.join(workspaceRoot, 'packages', 'database', 'package.json'),
  NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ''} --require "${guardPath}"`.trim(),
};
```

1. Every Node child process inherits `NODE_OPTIONS`.
2. The guard executes before any user code or module import.
3. If `NEXUS_E2E_EXPECT_DB` is missing or mismatched, the guard fails closed (exit code 86).
4. Direct execution of `node <script>` avoids npm/pnpm wrapper shell layers that could strip or modify flags.

---

## 8. Provisioning Lifecycle and Failure Handling (10 Steps)

| Step | Action | Preconditions | Expected Outcome | Failure Condition & Stopping Behavior |
| :--- | :--- | :--- | :--- | :--- |
| **1** | Generate Identity | Node.js runtime | `dbName = 'nexus_lab_' + hex` generated | Fails if PRNG fails. Stop. |
| **2** | Blacklist Check | Step 1 passed | `assertSafeDatabaseName(dbName)` passes | Fails if name matches prohibited list. Stop immediately. |
| **3** | Catalog Check | Superuser available on port 55432 | `SELECT 1 FROM pg_database` returns 0 rows | Collision detected. Generate new hex and retry (max 3). If exhausted, stop. |
| **4** | Create Database | Step 3 passed | Superuser runs `CREATE DATABASE ... OWNER nexus_owner ...`, revokes public, grants connect, grants public schema usage. | SQL error. Stop. **Do not drop database**; preserve logs. |
| **5** | Verify Owner | Step 4 passed | `DATABASE_URL_OWNER` connects, `current_database()` and `current_user` verified. | Connection fails or mismatch. Stop. |
| **6** | Verify Four Roles | Step 5 passed | `nexus_owner`, `nexus_app`, `nexus_worker`, and `nexus_maint` all pass connection and privilege assertions. | Any role fails. Stop. |
| **7** | Apply Migrations | Step 6 passed | `migrate-cli` executes with preloaded guard; 17 migrations applied. | Exit code $\ne 0$ or guard exit 86. Stop. |
| **8** | Install Queues | Step 7 passed | `queue-install` executes with preloaded guard; `pgboss` schema provisioned. | Exit code $\ne 0$ or guard exit 86. Stop. |
| **9** | Schema Verification | Step 8 passed | Tables in `public` and `pgboss` schemas counted; RLS enabled on tenant tables. | Table count mismatch or RLS disabled. Stop. |
| **10** | Provisioning Receipt | Step 9 passed | Sanitized `provisioning-receipt.json` written to artifacts. | Stop and await user authorization for Milestone 2.3. |

**No Automatic Cleanup Rule**: If any step fails, the runner preserves all state and error receipts for post-mortem analysis. It will **not** attempt speculative repair or issue `DROP DATABASE`.

---

## 9. Safety Threat Review

| Threat Area | Risk | Mitigation |
| :--- | :--- | :--- |
| **1. Env Var Precedence** | Process environment accidentally shadowed by `.env`. | `process.loadEnvFile()` does not overwrite set environment variables. Explicit variables take precedence. |
| **2. `.env` Fallback** | Unset variable falls back to `.env` (`nexus`). | `db-identity-guard.cjs` verifies all 4 role variables are present and match `NEXUS_E2E_EXPECT_DB`. Fails closed if missing. |
| **3. Process Inheritance** | Child process does not inherit guard. | `NODE_OPTIONS` is explicitly set in `spawn(..., { env: childEnv })`. Direct `node` invocation bypasses wrapper shells. |
| **4. Database URL Fallback** | Code connects to a default database string. | `createPool()` requires connection string. Guard intercepts `pg.Client.prototype.connect` for all connections. |
| **5. Role URL Selection** | Wrong role URL used for operations. | Independent verification asserts role identity for each URL in Step 6. |
| **6. Migration Subprocess** | Migration connects to prohibited database. | Guard preload intercepts connection; exits 86 immediately on mismatch. |
| **7. Queue Subprocess** | PgBoss connects to prohibited database. | PgBoss uses `pg` internally; intercepted by guard. |
| **8. Prohibited DB Access** | Accidental access to `nexus` or baseline DBs. | Prohibited database blacklist in both runner config and preflight assertions. |
| **9. Name Collisions** | Reusing an existing database. | Catalog query against `pg_database` before creation. |
| **10. Credential Leakage** | Database passwords printed to console/artifacts. | `sanitizeUrl()` redacts credentials (`***`) before logging or report creation. |

---

## 10. Proposed Execution Commands (NOT EXECUTED)

The following commands are planned for Milestone 2.2 execution and are **STRICTLY NOT EXECUTED** during this planning phase:

```powershell
# [PROPOSED ONLY - NOT EXECUTED]
# Step 1-6: Provision database and verify roles via dedicated provisioning script
node apps/failure-lab/src/runner/db-provision.mjs

# [PROPOSED ONLY - NOT EXECUTED]
# Step 7: Run migrations under database identity guard
$env:NODE_OPTIONS = "--require tools/e2e/db-identity-guard.cjs"
$env:NEXUS_E2E_EXPECT_DB = "nexus_lab_<hex>"
$env:DATABASE_URL_OWNER = "postgres://nexus_owner:owner_dev_pw@localhost:55432/nexus_lab_<hex>"
$env:DATABASE_URL_APP = "postgres://nexus_app:app_dev_pw@localhost:55432/nexus_lab_<hex>"
$env:DATABASE_URL_WORKER = "postgres://nexus_worker:worker_dev_pw@localhost:55432/nexus_lab_<hex>"
$env:DATABASE_URL_MAINT = "postgres://nexus_maint:maint_dev_pw@localhost:55432/nexus_lab_<hex>"
node packages/database/dist/migrate-cli.js

# [PROPOSED ONLY - NOT EXECUTED]
# Step 8: Install pg-boss queue schema under database identity guard
node apps/api/dist/cli/queue-install.js
```

---

## 11. Required Manual Approvals

Before proceeding with Milestone 2.2 implementation or execution, the user must explicitly authorize:

1. **Local PostgreSQL Connection**: Authorization to connect as superuser `postgres` to `localhost:55432` for administrative database creation.
2. **Database Provisioning**: Authorization to execute `CREATE DATABASE nexus_lab_<unique_hex>` and assign roles.
3. **Schema Execution**: Authorization to run migration and queue installation CLI commands against the newly created isolated database.

---

## 12. Final Recommendation

- **Status**: **READY FOR EXECUTION (SUBJECT TO EXPLICIT USER AUTHORIZATION)**.
- The preflight safety architecture is completely source-verified, complies with all Phase 4 governance requirements, guarantees permanent isolation from `nexus`, `nexus_final_baseline_5016983e43`, and `nexus_final_baseline_1bb99467e7`, and utilizes the existing `db-identity-guard.cjs` at every execution boundary.
- **Stopping**: I have stopped as instructed by `phase04-eight.md`. No database commands, migrations, queue installations, processes, or git commits have been executed.
