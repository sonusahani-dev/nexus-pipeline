# NEXUS Phase 4 — Milestone 2.2: Final Source-Level Acceptance Audit

**Audit Mode**: STRICT READ-ONLY (No Docker, no Compose, no PostgreSQL, no tests executed, no source modifications)  
**Date**: 2026-12-24  

---

## 1. Source Files Inspected

- [apps/failure-lab/src/runner/db-provision.mjs](file:///c:/Users/GCV/Desktop/xelta-event/Xelta-ai/apps/failure-lab/src/runner/db-provision.mjs)
- [apps/failure-lab/src/cli/provision-db.mjs](file:///c:/Users/GCV/Desktop/xelta-event/Xelta-ai/apps/failure-lab/src/cli/provision-db.mjs)
- [apps/failure-lab/test/runner-db-provision.test.mjs](file:///c:/Users/GCV/Desktop/xelta-event/Xelta-ai/apps/failure-lab/test/runner-db-provision.test.mjs)
- [apps/failure-lab/src/runner/config.mjs](file:///c:/Users/GCV/Desktop/xelta-event/Xelta-ai/apps/failure-lab/src/runner/config.mjs)
- [docker-compose.lab.yml](file:///c:/Users/GCV/Desktop/xelta-event/Xelta-ai/docker-compose.lab.yml)
- [docker-compose.yml](file:///c:/Users/GCV/Desktop/xelta-event/Xelta-ai/docker-compose.yml)
- [docker/initdb/01-roles.sh](file:///c:/Users/GCV/Desktop/xelta-event/Xelta-ai/docker/initdb/01-roles.sh)
- [tools/e2e/db-identity-guard.cjs](file:///c:/Users/GCV/Desktop/xelta-event/Xelta-ai/tools/e2e/db-identity-guard.cjs)
- [docs/PHASE4-MILESTONE-2.2-SECURITY-AUDIT.md](file:///c:/Users/GCV/Desktop/xelta-event/Xelta-ai/docs/PHASE4-MILESTONE-2.2-SECURITY-AUDIT.md)
- [docs/PHASE4-MILESTONE-2.2-FIXES-REPORT.md](file:///c:/Users/GCV/Desktop/xelta-event/Xelta-ai/docs/PHASE4-MILESTONE-2.2-FIXES-REPORT.md)

---

## 2. Credential Isolation Verdict — **PARTIAL PASS (Targeted Fix Recommended)**

- **What Passes**:
  - `db-provision.mjs` removed all hardcoded default passwords (`nexus_dev_superuser`, `owner_dev_pw`, etc.) and fails closed via `requireCredential()` if any of the 5 passwords is missing.
  - `provision-db.mjs` calls `loadRepoEnv()` (`process.loadEnvFile()`), which preserves existing `process.env` values and safely no-ops if `.env` is absent.
  - `docker-compose.lab.yml` strictly requires `${POSTGRES_LAB_PASSWORD:?...}` and all 4 `NEXUS_*_PASSWORD` variables.
  - Credentials are URL-encoded (`encodeURIComponent`) and redacted (`sanitizeUrl`) before receipt persistence.
- **Unsafe Fallback Identified**:
  - In `db-provision.mjs:123`, `postgresPassword = env.POSTGRES_LAB_PASSWORD ?? env.POSTGRES_PASSWORD` still falls back to `env.POSTGRES_PASSWORD`.
  - If `.env` contains `POSTGRES_PASSWORD=nexus_dev_superuser` and `POSTGRES_LAB_PASSWORD` is unset, `buildRoleUrls()` silently accepts the development superuser password, whereas `docker-compose.lab.yml` rejects it.
  - Additionally, `NEXUS_OWNER_PASSWORD`, `NEXUS_APP_PASSWORD`, `NEXUS_WORKER_PASSWORD`, and `NEXUS_MAINT_PASSWORD` share variable names with `.env.example`, so loading `.env` will supply dev role passwords unless lab-specific values are exported in `process.env`.
- **Targeted Fix Recommended**:
  - Change `db-provision.mjs:123` from `env.POSTGRES_LAB_PASSWORD ?? env.POSTGRES_PASSWORD` to `env.POSTGRES_LAB_PASSWORD` only (matching `docker-compose.lab.yml`).

---

## 3. Docker Volume Isolation Verdict — **PASS**

- Verified in [docker-compose.lab.yml](file:///c:/Users/GCV/Desktop/xelta-event/Xelta-ai/docker-compose.lab.yml):
  - Dedicated service `postgres-lab` and container `nexus-postgres-lab` (`postgres:17`).
  - Dedicated named volume `nexus_lab_pgdata` (zero references to `nexus_pgdata`).
  - Loopback-only host port `127.0.0.1:${POSTGRES_LAB_PORT:-55433}:5432`, distinct from dev `55432`.
  - Bootstrap database `nexus_lab_bootstrap` (never `nexus`).
  - No dependency on `docker-compose.yml`'s `postgres` service; `docker/initdb/01-roles.sh` operates only on the fresh `nexus_lab_pgdata` volume.
  - Even under the shared directory Compose project name, `nexus_lab_pgdata` and `nexus_pgdata` resolve to distinct Docker volumes; running with `-p nexus-lab` provides additional project-level separation.

---

## 4. Database Guard Verdict — **PASS**

- `buildGuardedChildEnv()` (`db-provision.mjs:231-244`) sets `NEXUS_E2E_EXPECT_DB`, all 4 `DATABASE_URL_*` variables, and appends `--require "<guardPath>"` to any existing `NODE_OPTIONS`.
- `db-identity-guard.cjs` synchronously validates `NEXUS_E2E_EXPECT_DB` and all 4 `DATABASE_URL_*` variables (exiting `86` on missing/mismatch) and wraps `pg.Client.prototype.connect` before `migrate-cli.js` or `queue-install.js` executes.
- `loadEnv()` in `migrate-cli.js` and `queue-install.js` uses `process.loadEnvFile()`, which never overrides explicit environment variables.
- In-process provisioning connections (`adminMain`, `adminTarget`, `verifyFourRoles`, `verifyIsolatedSchema`) are protected by `assertSafeDatabaseName()` and `assertSafeLabEndpoint()`.

---

## 5. Four-Role Privilege Verdict — **PASS**

Verified in `verifyFourRoles()` (`db-provision.mjs:142-226`) against `docker/initdb/01-roles.sh`:
- `OWNER` (`nexus_owner`): `rolsuper=false`, `rolbypassrls=false`, owns `dbName`, member of `nexus_definer` and `nexus_partitioner`.
- `APP` (`nexus_app`): `rolsuper=false`, `rolbypassrls=false`, `has_usage=true`, `has_create=false`, not member of `nexus_owner`, `nexus_definer`, or `nexus_partitioner`.
- `WORKER` (`nexus_worker`): `rolsuper=false`, `rolbypassrls=false`, `has_usage=true`, `has_create=false`, not member of `nexus_owner`, `nexus_definer`, or `nexus_partitioner`.
- `MAINT` (`nexus_maint`): `rolsuper=false`, `rolbypassrls=false`, `has_usage=true`, `has_create=false`, member of `nexus_partitioner`, not member of `nexus_owner` or `nexus_definer`.

---

## 6. RLS and Failure Receipt Verdict — **PASS**

- `verifyIsolatedSchema()` (`db-provision.mjs:281-319`) verifies `schema_migrations >= 17`, `pgboss` table count > 0, all 5 expected tenant tables (`error_groups`, `incidents`, `rules`, `rule_firings`, `notification_deliveries`) present in `public`, and `relrowsecurity === true` for every one.
- `provisionIsolatedDatabase()` records `create_database` and `database_created = true` immediately after `CREATE DATABASE`, distinguishes all 7 `failure_stage` values, redacts all URLs via `sanitizeUrl()`, and never executes `DROP DATABASE` on any failure path.

---

## 7. Test Coverage Limitations

- **Real Behavior Verified**: `generateIsolatedDbName()`, `assertSafeLabEndpoint()`, `buildRoleUrls()` credential validation, `loadRepoEnv()` `.env` precedence, `buildGuardedChildEnv()` `NODE_OPTIONS` construction, and `docker-compose.lab.yml` configuration assertions.
- **Verified Only Through Mocks**: `verifyFourRoles()`, `verifyIsolatedSchema()`, `createDatabaseStep()`, `applyDatabaseAndSchemaGrants()`, and `provisionIsolatedDatabase()` lifecycle/failure receipts all use mocked `pg.Client` and mocked `execFn`.
- **Requires Live PostgreSQL Verification**: Real PostgreSQL 17 `CREATE DATABASE`, `01-roles.sh` role creation in `nexus_lab_pgdata`, real `pg_has_role` / `has_schema_privilege` responses, real `migrate-cli.js` + `queue-install.js` execution under `db-identity-guard.cjs`, and real `relrowsecurity` inspection.

---

## 8. Remaining Risks

1. `db-provision.mjs:123` fallback `env.POSTGRES_LAB_PASSWORD ?? env.POSTGRES_PASSWORD` can silently accept a dev `POSTGRES_PASSWORD` if `POSTGRES_LAB_PASSWORD` is unset.
2. Live `docker-compose.lab.yml` startup and real 4-role PostgreSQL provisioning have not yet been executed.

---

## 9. Exact Blockers

- **Credential Fallback**: Remove `?? env.POSTGRES_PASSWORD` in `db-provision.mjs:123` so only `POSTGRES_LAB_PASSWORD` is accepted for the lab superuser.
- **Runtime Prerequisite**: Docker Desktop must be running and `docker compose -f docker-compose.lab.yml -p nexus-lab up -d postgres-lab` must be authorized and started before live provisioning.

---

## Final Verdict

**ACCEPTED WITH DOCUMENTED LIMITATIONS**

Milestone 2.2's isolation architecture, Docker volume separation, `db-identity-guard.cjs` preloading, four-role verification, RLS schema completeness checks, and failure-safe receipts are sound. Removing the `?? env.POSTGRES_PASSWORD` fallback in `db-provision.mjs:123` before authorizing live provisioning is recommended.
