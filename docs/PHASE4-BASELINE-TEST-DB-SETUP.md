# Proposed isolated test database for the final test baseline (NOT executed)

Date: 19 November 2026. Status: proposal only. No database was created, no migration was run, no test was run, nothing was touched. It waits for the owner's explicit approval of the test run and database setup.

## 1. Goal

Run the full `pnpm test` and `pnpm e2e` (final baseline after the `platform/authz.ts` change) against a fresh, empty, throwaway PostgreSQL database, so the shared dev database `nexus` (about 45,000 stale tick jobs, many leftover test tenants) is neither modified nor allowed to skew results.

## 2. Facts that make this possible (verified by reading code)

- The test helpers and processes read the four role URLs from the environment (`DATABASE_URL_OWNER`, `_APP`, `_WORKER`, `_MAINT`); `loadEnv()` loads the root `.env` but never overrides variables already set in the environment (`packages/database/src/env.ts`). No test hardcodes the database name `nexus` (grep of `apps/api/test`, `packages/database/test`, `tools/e2e`).
- `packages/database/test/global-setup.ts` and `apps/api/test/global-setup.ts` apply migrations and provision partitions into whatever database those URLs point at.
- Precedent: `tools/load-smoke/run.mjs` creates and drops a throwaway `nexus_load_smoke_<hex>` database through the container's `postgres` superuser (same cluster, same roles), and `packages/database/test/migrations-support.ts` does the same for the migration tests. Roles are cluster-level; grants and schema are per database.

## 3. Proposed setup (PowerShell; run only after approval; names are examples)

Name: `nexus_final_baseline_<10 hex>`. It must NOT equal `nexus`.

1. Create the database through the existing container's superuser (mirrors the load-smoke helper):
   - `CREATE DATABASE nexus_final_baseline_<hex> OWNER nexus_owner TEMPLATE template0 ENCODING 'UTF8';`
   - `ALTER DATABASE nexus_final_baseline_<hex> SET timezone TO 'UTC';`
   - `REVOKE ALL ON DATABASE nexus_final_baseline_<hex> FROM PUBLIC;`
   - `GRANT CONNECT ON DATABASE nexus_final_baseline_<hex> TO nexus_owner, nexus_app, nexus_worker, nexus_maint;`
   - inside the new database: `GRANT USAGE ON SCHEMA public TO nexus_app, nexus_worker, nexus_maint, nexus_definer, nexus_partitioner;` and `GRANT CREATE ON SCHEMA public TO nexus_definer, nexus_partitioner;`
2. In the shell that will run the tests (process environment only; the root `.env` is not edited), set the four URLs to the same host, port and passwords with the new database name. Print the four values once to confirm the database name before anything runs.
3. Apply migrations to the new database only: `pnpm db:migrate`, then `pnpm queue:install` (both read the environment URLs; confirm each reports the new database). Expected: migrations 0001 to 0017 applied, pg-boss schema and queues created in the new database.
4. Run in order with the same environment: `pnpm build`, `pnpm typecheck`, `pnpm boundaries`, `pnpm test`, then `pnpm e2e` (needs `openssl` on PATH: add `C:\Program Files\Git\mingw64\bin` to `PATH` for the shell). Record exact counts per package in a new evidence section.
5. Safety checks: before step 3 confirm `SELECT current_database()` through the owner URL is the new name; take read-only row counts of the dev database `nexus` (for example `ingest_requests` and `pgboss.job`) before step 2 and compare after the run to show it was not touched.
6. Teardown only if the owner approves: `DROP DATABASE nexus_final_baseline_<hex> WITH (FORCE)` through the superuser, guarded by an exact-name check (the same `assertMine` pattern as the load smoke). If the owner prefers to keep it for inspection, leave it and record the name in the evidence file.

## 4. Caveats

- Tests that create their own databases (migration fresh-install and upgrade tests, load smoke) use `nexus_mig_test_*` and `nexus_load_smoke_*` names and drop only those; they run unchanged.
- The `nexus_*` roles are shared with the dev database; this plan creates, alters or drops no role.
- Some tests are timing-sensitive on Windows (an intermittent `otlp` decompression-bomb `fetch failed` was seen once in an earlier combined run): a rerun of a failing file must be reported as a rerun, not silently merged.
- A fresh database removes the stale tick backlog and the dev seed data; tests create their own tenants, so no seed is needed. `pnpm db:seed` is not part of this plan.
- The run does not exercise the real upgrade path of the dev database; `migrations-upgrade-path.test.ts` covers that.

## 5. Approval needed

- [ ] Approve creating `nexus_final_baseline_<hex>` in the existing Postgres container.
- [ ] Approve running migrations and `queue:install` against that new database only.
- [ ] Approve `pnpm test` and `pnpm e2e` against it.
- [ ] Decide teardown (drop or keep).
