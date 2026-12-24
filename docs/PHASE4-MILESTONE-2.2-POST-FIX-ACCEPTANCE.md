# NEXUS Phase 4 — Milestone 2.2: Post-Fix Final Source-Level Acceptance Audit

**Audit Mode**: STRICT READ-ONLY (No source files modified, no tests executed, no Docker/Compose/PostgreSQL commands run)  
**Date**: 2026-12-24  

---

## 1. Files Inspected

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

## 2. Credential Isolation Findings — **VERIFIED PASS**

- `buildRoleUrls()` (`db-provision.mjs:117-148`) sets `postgresPassword = env.POSTGRES_LAB_PASSWORD` (`db-provision.mjs:123`) with **zero fallback** to `env.POSTGRES_PASSWORD`.
- `requireCredential()` (`db-provision.mjs:107-112`) fails closed on any non-string or whitespace-only credential for `POSTGRES_LAB_PASSWORD`, `NEXUS_OWNER_PASSWORD`, `NEXUS_APP_PASSWORD`, `NEXUS_WORKER_PASSWORD`, and `NEXUS_MAINT_PASSWORD` (`db-provision.mjs:132-136`). No hardcoded defaults remain anywhere in `db-provision.mjs` or `provision-db.mjs`.
- `provision-db.mjs:9` calls `loadRepoEnv(DEFAULT_WORKSPACE_ROOT)` (`db-provision.mjs:44-52`), which uses `process.loadEnvFile(envFile)` when `.env` and `pnpm-workspace.yaml` exist, never overrides already-set `process.env` variables, and safely returns `false` if `.env` is absent.
- Passwords are URL-encoded with `encodeURIComponent(pass)` (`db-provision.mjs:139`) and masked via `sanitizeUrl()` in `buildProvisioningReceipt()` (`db-provision.mjs:334-336`).
- Verified in `runner-db-provision.test.mjs:114-137`: tests explicitly assert missing-credential rejection for all 5 keys and prove `POSTGRES_PASSWORD` alone without `POSTGRES_LAB_PASSWORD` throws `/missing required credential POSTGRES_LAB_PASSWORD/`.

---

## 3. Docker and Database Isolation Findings — **VERIFIED PASS**

- [docker-compose.lab.yml](file:///c:/Users/GCV/Desktop/xelta-event/Xelta-ai/docker-compose.lab.yml) (`lines 4-35`) defines:
  - Dedicated service `postgres-lab` and container `nexus-postgres-lab` (`postgres:17`).
  - Dedicated named volume `nexus_lab_pgdata` (`lines 24, 34-35`), with zero references to `nexus_pgdata`.
  - Loopback-only host port `127.0.0.1:${POSTGRES_LAB_PORT:-55433}:5432` (`line 15`), distinct from dev port `55432` in `docker-compose.yml:14`.
  - Dedicated bootstrap database `nexus_lab_bootstrap` (`line 9`, never `nexus`).
  - Independent service definition with no `depends_on` or link to `docker-compose.yml`'s `postgres` service.
  - Volume naming (`nexus_lab_pgdata` vs `nexus_pgdata`) cannot collide even under the same Compose project directory; passing `-p nexus-lab` provides additional project isolation.
- In-process provisioning (`db-provision.mjs:75-105, 367`) calls `assertSafeLabEndpoint()` (rejecting dev port `55432`, dev volume `nexus_pgdata`, and non-loopback hosts) and `assertSafeDatabaseName()` (rejecting `nexus`, `nexus_final_baseline_5016983e43`, `nexus_final_baseline_1bb99467e7`, and non-`nexus_lab_<hex>` names).

---

## 4. Database Identity Guard Findings — **VERIFIED PASS**

- `buildGuardedChildEnv()` (`db-provision.mjs:231-244`) sets `NEXUS_E2E_EXPECT_DB`, all 4 `DATABASE_URL_*` variables, and appends `--require "${guardPath}"` to existing `NODE_OPTIONS`.
- `runGuardedSubprocess()` (`db-provision.mjs:249-275`) executes `packages/database/dist/migrate-cli.js` and `apps/api/dist/cli/queue-install.js` directly with `process.execPath` and `buildGuardedChildEnv()`.
- `db-identity-guard.cjs` (`lines 13-39`) fails closed (exit `86`) if `NEXUS_E2E_EXPECT_DB` or any `DATABASE_URL_*` is missing/mismatched and wraps `pg.Client.prototype.connect` before any migration or queue-install code loads.

---

## 5. Four-Role and RLS Findings — **VERIFIED PASS**

- `verifyFourRoles()` (`db-provision.mjs:142-226`) independently connects as `OWNER`, `APP`, `WORKER`, and `MAINT`, verifying `current_database() === safeDb`, `current_user === expectedUser`, `rolsuper === false`, and `rolbypassrls === false`:
  - `OWNER` (`nexus_owner`): owns `dbName`, member of `nexus_definer` and `nexus_partitioner` (`lines 184-195`).
  - `APP` (`nexus_app`) & `WORKER` (`nexus_worker`): `has_usage=true`, `has_create=false`, `is_owner=false`, `is_definer=false`, `is_partitioner=false` (`lines 197-214`).
  - `MAINT` (`nexus_maint`): `has_usage=true`, `has_create=false`, `is_owner=false`, `is_definer=false`, `is_partitioner=true` (`lines 197-211`).
- `verifyIsolatedSchema()` (`db-provision.mjs:281-319`) enforces `schema_migrations >= 17`, `pgboss` tables > 0, all 5 `EXPECTED_TENANT_TABLES` (`error_groups`, `incidents`, `rules`, `rule_firings`, `notification_deliveries`) present in `public`, and `relrowsecurity === true` for all 5.
- `provisionIsolatedDatabase()` (`db-provision.mjs:390-467`) records `create_database` and `database_created = true` immediately after `CREATE DATABASE`, tracks `failure_stage`, redacts URLs in receipts, and contains zero `DROP DATABASE` statements.

---

## 6. Test Coverage Limitations

- **Real Source / Pure-Function Tests**: `generateIsolatedDbName()`, `assertSafeLabEndpoint()`, `buildRoleUrls()`, `loadRepoEnv()`, `buildGuardedChildEnv()`, and `docker-compose.lab.yml` text assertions execute real module logic without mocks.
- **Mocked PostgreSQL & Subprocess Tests**: `verifyFourRoles()`, `verifyIsolatedSchema()`, `createDatabaseStep()`, `applyDatabaseAndSchemaGrants()`, and `provisionIsolatedDatabase()` lifecycle/failure-receipt tests use mocked `pg.Client` and mocked `execFn`.
- **Requires Live PostgreSQL 17 Verification**: Real `postgres-lab` container boot with `01-roles.sh`, real `CREATE DATABASE`, real `pg_roles` / `pg_has_role` / `relrowsecurity` queries, and real `migrate-cli.js` + `queue-install.js` execution under `db-identity-guard.cjs`.

---

## 7. Remaining Runtime Risks

1. **Unverified Live Container & PostgreSQL Execution**: Live Docker startup (`docker compose -f docker-compose.lab.yml -p nexus-lab up -d postgres-lab`) and live provisioning (`node apps/failure-lab/src/cli/provision-db.mjs`) have not yet been executed.
2. **Environment Variable Setup**: Operator must ensure `POSTGRES_LAB_PASSWORD` and `NEXUS_*_PASSWORD` are set in `.env` or environment before starting `postgres-lab`.

---

## Final Verdict

**ACCEPTED — READY FOR EXPLICIT LIVE PROVISIONING AUTHORIZATION**
