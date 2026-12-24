# Phase 2 Plan: Authentication, Authorization and Production Safety

Scope: PRD Phase 2 and the Phase 2 brief. **No AI investigation (Phase 3). No pushes to any remote.** Foundation (already in place; the repository has no commits by owner decision):
migration `0003`, Drizzle schema, `withUser`/`withTenant({userId})`, `packages/shared/src/rbac.ts`, platform `security.ts`/`authz.ts`/`audit.ts`/`config.ts`,
base `SessionResolver` and `MembershipResolver`, `identity/password.ts`, test helpers (`createUser`, `createSession`, `addMember`, `actorIn`, `api`).

## Workstreams (disjoint file ownership)

| ID | Workstream | Owns | Brief exit criteria |
|---|---|---|---|
| A | Identity | `apps/api/src/modules/identity/**`, `apps/api/test/identity*.test.ts` | register/verify/login/logout/logout-all/forgot/reset/change-password/me/sessions; throttling; dev mailer; session rotation; uniform responses; audit of auth events in `auth_events` |
| B1 | Tenancy | `apps/api/src/modules/tenancy/**`, `apps/api/test/tenancy*.test.ts` | org create/list/get/update/delete, switch (activate), members list/role/remove/leave, ownership transfer, invitations create/list/revoke/accept/expire, audit-log read; last-owner protection; audit rows |
| B2 | Catalog + dashboard API | `apps/api/src/modules/catalog/**` (management only; do not break `ApiKeyService`), `apps/api/src/modules/errors/**`, `apps/api/test/catalog*.test.ts`, `apps/api/test/errors-read.test.ts` | projects (+environments), API keys create/list/revoke through the product with RBAC and audit; errors read API behind `OrgScoped('error.read')`; legacy dev bypass gone; API-key revocation/cache behavior reviewed |
| C | Ingestion safety | `apps/api/src/modules/ingest/**`, new `apps/api/src/modules/catalog/usage*.ts` is NOT allowed (put usage code in `ingest/`), migration `0005_*.sql`, `apps/api/test/ingest-safety*.test.ts` | per-project and per-org rate limits, quotas (`quotas`/`usage_counters`), overload 429/503 with `Retry-After`/`RateLimit-*`, bounded queue growth + metrics endpoint/log, API-key cache + revocation review |
| D | Idempotency retention | `apps/api/src/modules/telemetry/**` (cleanup job), `apps/api/src/worker*.ts`, migration `0004_*.sql`, `apps/api/test/idempotency-retention*.test.ts`, `docs/IDEMPOTENCY-RETENTION.md` | retention policy derived from SDK retry horizon, event clock window and inbox retention; safe batched cleanup job; concurrent-ingestion test |
| E | Web dashboard auth | `apps/web/**` | login/register/verify/forgot/reset pages, middleware redirect for unauthenticated users, cookie forwarding, org list/switcher, invitation accept page, members page; Origin/CSRF handled by the Next server |
| F (after A-E) | Security suite, e2e, review | `apps/api/test/security-matrix*.test.ts`, `tools/e2e/run.mjs`, docs | route x role matrix, cross-tenant, escalation, session expiry, invitation abuse, e2e without `NEXUS_DEV_NO_AUTH` |

## Rules for every workstream
1. Read `.claude/skills/nexus-*/SKILL.md` relevant to the task, `docs/SECURITY.md`, `docs/adr/ADR-003`, `ADR-008`, and this plan before coding.
2. Module boundaries are lint-enforced (`pnpm boundaries`): identity -> platform; tenancy -> platform, identity; catalog -> platform, tenancy; errors -> platform, catalog; ingest -> platform, catalog, telemetry.
   Controllers in catalog/errors use `@OrgScoped(permission)` / `@Authenticated()` from `platform`.
3. Tenant data: only through `withTenant`/`withUser`; org id from `req.org.organizationId` (validated membership), never from body/query. Cross-org child resources return 404.
4. Mutations audit inside the same transaction with `recordAudit(tx, ...)` (never log secrets).
5. Error responses: `ProblemException` (problem+json). Validate with Zod at the edge, reject unknown fields on product APIs.
6. Do not edit files owned by another workstream. If you need a change there, describe it in your final report instead. Shared files (`platform/*`, `packages/*`, `app.module.ts`) are frozen except where your row says otherwise; additive exports to `platform/index.ts`/`packages/shared` are allowed if truly needed.
7. After editing `packages/shared` or `packages/database` run `pnpm --filter <pkg> build` (typecheck of `apps/api` reads `dist`; vitest reads `src`).
8. Verify: `pnpm --filter @nexus/api typecheck`, your own test files (`pnpm --filter @nexus/api exec vitest run test/<file>`), and `pnpm boundaries`. Do not run the full suite concurrently with other agents (shared database): run only your files. Tests must create their own tenants/users (unique ids) and never delete other tests' rows.
9. Migrations: `0004_*` (workstream D) and `0005_*` (workstream C) only; hand-written SQL, FORCE RLS, minimal grants; never edit `0001`-`0003`.
10. Do not commit, do not push.
