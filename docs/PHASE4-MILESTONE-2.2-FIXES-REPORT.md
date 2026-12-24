# NEXUS Phase 4 — Milestone 2.2: Security Audit Fixes & Offline Verification Report

**Status**: FIXES COMPLETE — READY FOR FINAL REVIEW  
**Execution Mode**: Offline Code & Test Verification Only (No Docker startup, no PostgreSQL connections, no live provisioning)  
**Date**: 2026-12-24  

---

## 1. Audit Findings and Resolutions

| Finding | Severity | Resolution |
| :--- | :--- | :--- |
| **`verifyIsolatedSchema()` could pass on missing tables** | High | Added `EXPECTED_TENANT_TABLES` (`error_groups`, `incidents`, `rules`, `rule_firings`, `notification_deliveries`) and enforced that all 5 tables exist in `public` and have `relrowsecurity === true`. Missing tables or disabled RLS throw immediately. |
| **Hardcoded fallback passwords & missing `.env` loading** | High | Removed all hardcoded default passwords and the `POSTGRES_PASSWORD` fallback from `buildRoleUrls()`. Missing `POSTGRES_LAB_PASSWORD`, `NEXUS_OWNER_PASSWORD`, `NEXUS_APP_PASSWORD`, `NEXUS_WORKER_PASSWORD`, or `NEXUS_MAINT_PASSWORD` now fail closed. Added `loadRepoEnv()` in `provision-db.mjs` using `process.loadEnvFile()` (preserving explicit `process.env`). |
| **Docker `nexus_pgdata` volume reuse risk** | Mandatory Design Change | Added dedicated [docker-compose.lab.yml](file:///c:/Users/GCV/Desktop/xelta-event/Xelta-ai/docker-compose.lab.yml) with service `postgres-lab`, container `nexus-postgres-lab`, volume `nexus_lab_pgdata`, and loopback-only port `127.0.0.1:55433:5432`. Added `assertSafeLabEndpoint()` failing closed on dev port `55432` or volume `nexus_pgdata`. |
| **Partial `create_database` failure receipt accuracy** | Medium | Split Step 4 into `createDatabaseStep()` and `applyDatabaseAndSchemaGrants()`. `create_database` and `database_created: true` are recorded immediately after `CREATE DATABASE`, and `failure_stage` distinguishes `connection`, `database_creation`, `schema_grants`, `role_verification`, `migrations`, `queue_install`, and `schema_verification`. |
| **Negative role memberships for `APP` and `WORKER`** | Medium | Extended `verifyFourRoles()` to query `pg_has_role` for `nexus_owner`, `nexus_definer`, and `nexus_partitioner` and reject unexpected inheritance on `APP`, `WORKER`, and `MAINT`. |

---

## 2. Files Changed

- **Created**: [docker-compose.lab.yml](file:///c:/Users/GCV/Desktop/xelta-event/Xelta-ai/docker-compose.lab.yml) — Dedicated isolated lab PostgreSQL 17 service (`nexus-postgres-lab`, `nexus_lab_pgdata`, `127.0.0.1:55433`).
- **Modified**: [apps/failure-lab/src/runner/db-provision.mjs](file:///c:/Users/GCV/Desktop/xelta-event/Xelta-ai/apps/failure-lab/src/runner/db-provision.mjs) — RLS table completeness, explicit credentials, `assertSafeLabEndpoint()`, `loadRepoEnv()`, negative role checks, and `failure_stage` / `database_created` receipt tracking.
- **Modified**: [apps/failure-lab/src/cli/provision-db.mjs](file:///c:/Users/GCV/Desktop/xelta-event/Xelta-ai/apps/failure-lab/src/cli/provision-db.mjs) — Calls `loadRepoEnv(DEFAULT_WORKSPACE_ROOT)` before provisioning.
- **Modified**: [apps/failure-lab/test/runner-db-provision.test.mjs](file:///c:/Users/GCV/Desktop/xelta-event/Xelta-ai/apps/failure-lab/test/runner-db-provision.test.mjs) — Expanded from 6 to 9 comprehensive test cases covering all 12 required regression scenarios.
- **Unchanged**: [docker-compose.yml](file:///c:/Users/GCV/Desktop/xelta-event/Xelta-ai/docker-compose.yml) and `pnpm db:up` remain completely untouched.

---

## 3. Dedicated Lab PostgreSQL Architecture

- **Compose File**: `docker-compose.lab.yml` (independent of `docker-compose.yml`).
- **Service / Container**: `postgres-lab` / `nexus-postgres-lab` (`postgres:17`).
- **Host Binding**: `127.0.0.1:${POSTGRES_LAB_PORT:-55433}:5432` (loopback-only, distinct from dev `55432`).
- **Bootstrap DB**: `nexus_lab_bootstrap` (never `nexus`).
- **Initialization**: Mounts `./docker/initdb:/docker-entrypoint-initdb.d:ro` to initialize the 4 login roles (`nexus_owner`, `nexus_app`, `nexus_worker`, `nexus_maint`) and 2 nologin roles (`nexus_definer`, `nexus_partitioner`) inside the fresh lab volume.

---

## 4. Docker Volume Isolation Proof

From [docker-compose.lab.yml](file:///c:/Users/GCV/Desktop/xelta-event/Xelta-ai/docker-compose.lab.yml):
- Declares top-level `volumes: nexus_lab_pgdata:` and mounts `nexus_lab_pgdata:/var/lib/postgresql/data`.
- Contains zero references to `nexus_pgdata` in any service or volume definition.
- `assertSafeLabEndpoint()` in `db-provision.mjs` explicitly rejects `port === 55432` and `volumeName === 'nexus_pgdata'`.

---

## 5. Credential and Environment Precedence Behavior

1. `provision-db.mjs` calls `loadRepoEnv()` which uses Node's `process.loadEnvFile(envFile)` when `.env` exists at the repository root (identical to `packages/database/src/env.ts`).
2. `process.loadEnvFile()` **never overwrites** variables already present in `process.env`.
3. If `.env` is missing, `loadRepoEnv()` safely returns `false`.
4. `buildRoleUrls()` enforces `requireCredential()` for `POSTGRES_LAB_PASSWORD` (no fallback to dev `POSTGRES_PASSWORD`), `NEXUS_OWNER_PASSWORD`, `NEXUS_APP_PASSWORD`, `NEXUS_WORKER_PASSWORD`, and `NEXUS_MAINT_PASSWORD`, failing closed if any is missing.

---

## 6. Four-Role Membership Matrix

Enforced by `verifyFourRoles()` in `db-provision.mjs`:

| Role | `rolsuper` / `rolbypassrls` | `public` `USAGE` | `public` `CREATE` | `nexus_owner` Member | `nexus_definer` Member | `nexus_partitioner` Member |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: |
| `nexus_owner` | `false` / `false` | — (DB owner) | — (DB owner) | — (DB owner) | **`true`** | **`true`** |
| `nexus_app` | `false` / `false` | **`true`** | **`false`** | **`false`** | **`false`** | **`false`** |
| `nexus_worker` | `false` / `false` | **`true`** | **`false`** | **`false`** | **`false`** | **`false`** |
| `nexus_maint` | `false` / `false` | **`true`** | **`false`** | **`false`** | **`false`** | **`true`** |

---

## 7. Failure Receipt Behavior

`buildProvisioningReceipt()` records:
- `database`: `null` (if failed before creation) or `nexus_lab_<hex>`.
- `database_created`: `false` until `CREATE DATABASE` succeeds, `true` thereafter.
- `status`: `'READY'` or `'FAILED'`.
- `failure_stage`: `'configuration'`, `'connection'`, `'database_creation'`, `'schema_grants'`, `'role_verification'`, `'migrations'`, `'queue_install'`, `'schema_verification'`, or `null`.
- `steps_completed`: Ordered array of completed stages (`create_database` recorded immediately after `CREATE DATABASE`, `grant_schema` after grants).
- `sanitized_urls`: Credentials masked (`***:***`) via `sanitizeUrl()`.
- **No `DROP DATABASE`**: Never executed on any failure path.

---

## 8. New Regression Tests

Implemented in [apps/failure-lab/test/runner-db-provision.test.mjs](file:///c:/Users/GCV/Desktop/xelta-event/Xelta-ai/apps/failure-lab/test/runner-db-provision.test.mjs):
1. All 5 tenant tables present with RLS enabled (`verifyIsolatedSchema`).
2. Missing expected tenant table rejected (`verifyIsolatedSchema`).
3. Disabled RLS rejected (`verifyIsolatedSchema`).
4. Missing credentials fail closed (`buildRoleUrls`).
5. Existing `process.env` takes precedence over `.env`, missing `.env` handled safely (`loadRepoEnv`).
6. Partial failure after `CREATE DATABASE` (`failure_stage: 'schema_grants'`, `database_created: true`).
7. Migration subprocess failure receipt (`failure_stage: 'migrations'`, `database_created: true`).
8. Queue installation failure receipt (`failure_stage: 'queue_install'`, `database_created: true`).
9. Negative role membership checks for `APP` and `WORKER`.
10. Dedicated lab endpoint/volume (`127.0.0.1:55433`, `nexus_lab_pgdata`) & `docker-compose.lab.yml` inspection.
11. Prohibited dev port (`55432`) and dev volume (`nexus_pgdata`) rejection.
12. Assertion that `DROP DATABASE` is never executed across all failure paths.

---

## 9. Exact Offline Verification Results

- `node --check apps/failure-lab/src/runner/db-provision.mjs` — **PASSED** (exit 0)
- `node --check apps/failure-lab/src/cli/provision-db.mjs` — **PASSED** (exit 0)
- `pnpm --filter @nexus/failure-lab test` — **PASSED** (**82 passed, 0 failed, 0 skipped**)

---

## 10. Remaining Risks and Unresolved Decisions

1. **Docker Desktop & Lab Container Startup**: Live provisioning cannot run until Docker Desktop is started and the dedicated lab service is brought up via `docker compose -f docker-compose.lab.yml up -d postgres-lab` (requires `POSTGRES_LAB_PASSWORD` and `NEXUS_*_PASSWORD` set in `.env` or environment).
2. **Real PostgreSQL Verification**: All Milestone 2.2 tests used mocked `pg` clients and mocked subprocesses per the offline restriction; live 4-role verification against real PostgreSQL 17 awaits execution authorization.

---

**Final Status**: **FIXES COMPLETE — READY FOR FINAL REVIEW**
