# Phase 2 Report: Authentication, Authorization and Production Safety

Status: implemented and verified in the **uncommitted local working tree**. There are no git commits: the baseline and Phase 2 commits were deliberately removed at the owner's request, and nothing was ever pushed. Measurements below were taken on 18 November 2026. No AI investigation (Phase 3) was started. Review of this report: `docs/PHASE2-CLOSURE-REVIEW.md`.

Plan and ownership: `docs/PHASE2-PLAN.md`. Authentication decision: `docs/adr/ADR-008-authentication.md` (resolves U-1).

## 1. What was built, by brief step

| Brief step | Delivered | Status |
|---|---|---|
| 0 Protect the milestone | git initialised, `.gitignore` (secrets, `.env`, DB files, `node_modules`, build output), spike reports and evidence preserved, no remote. The baseline commit was made and then undone at the owner's request. | Partial (by owner decision) |
| 1 Authentication architecture | ADR-008 before implementation. Chosen: thin layer on `node:crypto` (scrypt, hashed opaque sessions, HMAC CSRF), not an established library: a documented departure from "prefer an established solution" that needs owner sign-off. Email/password only. | Done (with departure) |
| 2 Organization and membership | Tenancy module: create/list/switch/delete organizations, members, role change, removal, leave, ownership transfer, invitations (hashed, 7-day expiry, verified-email match, single use). Organization context from validated membership. | Done |
| 3 RBAC | `packages/shared/src/rbac.ts` (owner/admin/engineer/viewer, 18 permissions), `@OrgScoped` guards plus service-level hierarchy checks. `incident.*` permissions exist but there is no incident feature yet. | Done (caveats) |
| 4 Dashboard security | Dev bypass removed (production refuses `NEXUS_DEV_NO_AUTH`), session-gated dashboard, middleware redirect, expiry, cross-tenant and viewer enforcement tested. | Done |
| 5 Ingestion production safety | Per-credential, per-project, per-org limits; monthly quotas; 429/503 with `Retry-After`/`RateLimit-*`; bounded queue; aggregate health endpoint; API-key cache and revocation reviewed. All state is per process. | Partial (single instance) |
| 6 Idempotency retention | 72 h policy (floor enforced in app and database), SECURITY DEFINER batched purge, worker job, concurrency tests. | Done |
| 7 Audit and security testing | `audit_logs` (append-only) for membership, role, ownership, invitation, project and API-key actions; login/logout in `auth_events` (not readable via the audit API); route x role matrix and the listed test families. | Done (split storage) |

The earlier version of this report numbered deliverables by workstream, not by the brief; this table replaces it.

## 2. Evidence

### 2.1 End-to-end run (`pnpm e2e`, real processes, real PostgreSQL, no `NEXUS_DEV_NO_AUTH`)

Result: **38/38 checks passed** on 18 November 2026 after Phase 2.1 (the original 23 plus 15 for D1, D2, D5, real SMTP delivery, verify-link safety and the per-IP ingestion gate).

Flow: the script starts the API (development mode), the worker, a production-mode API and the production-built Next server; registers users through `POST /api/v1/auth/register`; reads the verification link from the API's DevMailer log; verifies; logs in (cookie + CSRF token); creates organizations, projects and API keys through the product API; runs the demo Node app with that key (SDK -> API -> pg-boss -> worker -> PostgreSQL -> grouping); reads the dashboard as the logged-in user through both the API and the Next SSR pages.

The 14 Phase 1 checks (all kept, auth adapted): processes start; demo app exits 1 for each of two tenants; org A SSR dashboard shows `GatewayTimeoutError`, the uncaught `TypeError`, the service name, the 3-event group, its own message and none of org B's data; org B sees only its own errors; detail page renders the in-app stack frame; org A's group id under org B is a 404 page; each org recorded exactly 4 events in 2 groups.

Nine new checks:

1. Start refusal: `NODE_ENV=production` + `NEXUS_DEV_NO_AUTH=true` exits non-zero with "NEXUS_DEV_NO_AUTH is not supported".
2. Users registered, verified through the logged link, logged in; org, project and API key created through the product API.
3. Unauthenticated errors read is 401.
4. Unauthenticated dashboard request is redirected to `/login` (307) with no data.
5. A user of another org gets 404 on org A's error list and error detail.
6. An invited viewer (invitation link read from the log, accepted through the API) reads errors (200) but gets 403 creating an API key or a project.
7. A revoked key ingests (202) before and is rejected (401) after revoke, within the same process (12 ms observed).
8. A second API boot with `NEXUS_INGEST_REQUESTS_PER_SECOND=1`, `NEXUS_INGEST_REQUEST_BURST=3`: a burst of 12 requests gives 3 x 202 and 9 x 429 `rate_limited` with an integer `Retry-After`.
9. The same boot with `NEXUS_INGEST_DEFAULT_MONTHLY_EVENTS=1`: first event 202, second 429 `quota_exceeded` with `Retry-After` to the next month.

Script caveats worth knowing (not product defects, but findings):
- `next start` always runs in production mode and uses the `__Host-nexus_session` cookie name, which only a production-mode API accepts; the dev API (the only one that logs verification links) uses `nexus_session`. Sessions are in PostgreSQL, so the script starts a second, production-mode API for the web server.
- The developer `.env` still contains `NEXUS_DEV_NO_AUTH=true`. It is harmless in development but correctly stops any production-mode boot, so the script runs the production-mode API from a directory without a `.env`. Remove the line from `.env` (`.env.example` no longer has it).

### 2.2 Automated tests (measured 18 November 2026, working tree)

| Suite | Result |
|---|---|
| `@nexus/api` (17 files) | 373 passed |
| `@nexus/web` | 87 passed |
| `@nexus-monitor/node` (SDK) | 31 passed |
| `@nexus/shared` | 18 passed |
| `@nexus/database` | 31 passed |
| Total | 540 passed |
| `pnpm typecheck` | 0 errors |
| `pnpm boundaries` | no violations (87 modules, 308 dependencies) |
| `pnpm e2e` | 38/38 |

Per-workstream evidence: `docs/INGEST-ADMISSION.md`, `docs/IDEMPOTENCY-RETENTION.md`, `docs/API-KEY-REVOCATION-REVIEW.md`.

## 3. Decisions

See ADR-008 (auth), `docs/INGEST-ADMISSION.md`, `docs/IDEMPOTENCY-RETENTION.md`, `docs/API-KEY-REVOCATION-REVIEW.md`. A role change does not rotate the user's session token: the role is read from membership on every request, so access changes apply at once (ADR-008 section 6 and SECURITY.md amended accordingly).

## 4. Known limitations and defects

Tracked, classified and given fixes in `docs/PHASE2-SECURITY-REMEDIATION.md`: the eight planned gaps (verify-link scanners, session rotation wording, distributed rate limiting, revocation propagation, real mail provider, trusted proxy, per-IP ingestion protection, quota rollover) **and five defects found by the closure review (D1 to D5: global IP throttle key because the web server forwards no client IP, pre-registration password hijack, unthrottled scrypt on register/reset, parallel-login throttle bypass, open redirect via TAB in the next parameter)**. D1 to D5 and the approved external-user gaps were fixed in Phase 2.1 (see `docs/PHASE2-SECURITY-REMEDIATION.md`, verification record). Also: usage counters can lose up to about 2 s of accounting on a hard crash; incident permissions have no enforcement point yet; invitation accept is unthrottled; org soft-delete does not invalidate the API-key cache (30 s effect).

## 5. Phase 3 prerequisites (Phase 3 NOT started)

Owner review of Phase 2.1 and `docs/PHASE3-IMPLEMENTATION-PLAN.md`. The mail provider decision (SMTP) and fixes for D1 to D5 are done.
