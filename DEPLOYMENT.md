# NEXUS Production Deployment & Hardening Runbook (Phase 7)

## 1. Architecture & Runtime Topology
- **API Process** (`apps/api/dist/main.js`): Stateless NestJS HTTP server using `DATABASE_URL_APP` (`nexus_app`, `NOBYPASSRLS`).
- **Worker Process** (`apps/api/dist/worker.js`): Background pg-boss consumer using `DATABASE_URL_WORKER` (`nexus_worker`, `NOBYPASSRLS`) and `DATABASE_URL_MAINT` (`nexus_maint`).
- **Web Process** (`apps/web`): Next.js SSR frontend communicating with API over `NEXUS_API_URL` and vouching client IPs via `NEXUS_PROXY_SECRET`.
- **PostgreSQL 17**: Four-role isolation (`nexus_owner`, `nexus_app`, `nexus_worker`, `nexus_maint`) + nologin object owners (`nexus_definer`, `nexus_partitioner`), forced RLS on all tenant tables.

---

## 2. Required Production Environment Variables
- `NODE_ENV=production`
- `DATABASE_URL_OWNER`, `DATABASE_URL_APP`, `DATABASE_URL_WORKER`, `DATABASE_URL_MAINT`
- `NEXUS_WEB_ORIGIN=https://<dashboard-domain>` (must be `https://` in production)
- `NEXUS_SESSION_SECRET` (random >= 32 chars)
- `NEXUS_PROXY_SECRET` (random >= 32 chars, shared between API and Web)
- `NEXUS_ENCRYPTION_KEYS` (`<key_id>:<base64-32B-key>`)
- `NEXUS_MAIL_TRANSPORT=smtp`, `NEXUS_SMTP_HOST`, `NEXUS_SMTP_PORT`, `NEXUS_SMTP_USER`, `NEXUS_SMTP_PASSWORD`, `NEXUS_MAIL_FROM`
- Ensure `NEXUS_DEV_NO_AUTH` is **unset** (production startup fails closed if set).

---

## 3. Deployment Sequence
1. Build all workspace packages:
   ```bash
   pnpm build
   ```
2. Run forward-only SQL migrations as `nexus_owner` (never at API/worker startup):
   ```bash
   pnpm db:migrate
   ```
3. Install/update `pg-boss` queues and grants as `nexus_owner`:
   ```bash
   pnpm queue:install
   ```
4. Start processes (API, Worker, Web) and verify health probes:
   - `GET /api/v1/health/live` -> `200 OK`
   - `GET /api/v1/health/ready` -> `200 OK` (confirms PostgreSQL connectivity)
   - `GET /api/v1/health/ingest` -> `200 OK` (with `NEXUS_INGEST_METRICS_TOKEN` bearer token)

---

## 4. Backup & Restore Runbook (RPO / RTO)
- **Logical Backup** (`pg_dump` custom format):
  ```bash
  pg_dump -Fc -h <host> -p <port> -U postgres -d <db> -f nexus-backup.dump
  ```
- **Restore to Clean Target Database**:
  ```bash
  createdb -h <host> -p <port> -U postgres -O nexus_owner -T template0 -E UTF8 <target_db>
  pg_restore -h <host> -p <port> -U postgres -d <target_db> --no-owner --role=nexus_owner nexus-backup.dump
  ```
- **Post-Restore Verification**:
  - Verify `SELECT count(*) FROM schema_migrations;` matches expected migration count.
  - Verify `pgboss` schema tables exist and RLS is enabled (`relrowsecurity = true`) on tenant tables.

---

## 5. Security & Boundary Verification
- Run `pnpm boundaries` to enforce ADR-001 module isolation rules.
- Run `pnpm --filter @nexus/failure-lab test` and `pnpm --filter @nexus/api exec vitest run --config vitest.ai.config.ts`.
