---
name: nexus-api-conventions
description: Use when adding or changing NEXUS HTTP endpoints, DTOs, validation schemas, error responses, pagination, authorization guards, idempotency keys, audit logging or OpenAPI output in apps/api and packages/shared. Covers tenant-aware URLs (/api/v1/orgs/{orgId}/...), problem+json errors, cursor pagination, RBAC guards, and the separate credential-scoped ingestion routes. Trigger on "endpoint", "controller", "route", "DTO", "pagination", "error response", "guard", "OpenAPI", "audit log".
---

# NEXUS API conventions

Authoritative sources: `docs/ARCHITECTURE.md` section 10, `docs/SECURITY.md` (sections 3, 4, 6, 10), `docs/adr/ADR-003-tenant-isolation.md`, `docs/adr/ADR-001-architecture-style.md` (module map), `nexus-prd.md` section 7. Read the relevant section first; this is a working checklist.

## Status of contracts (do not invent)

Exact endpoint contracts (`API.md` / OpenAPI) **do not exist yet**. Endpoint listings in the PRD are illustrative groupings. When you design a new endpoint, state the shape as a proposal in the PR/doc and record any new field or behavior as an assumption; do not present it as an approved contract. Only the ingestion wire contract in `docs/SDK-SPEC.md` is specified.

**Validated since the baseline (17 November 2026):** the ingestion receiver rules from S-2 (`Content-Length` validated before reading, `413` on oversize, `Connection: close` on early 4xx/413, `415` for unsupported content-type/encoding, `400` for malformed/truncated payloads, never `500`, `partial_success` for per-record rejection on OTLP) apply to every request-size-limited endpoint, not only ingestion. Since Phase 2 the dashboard API requires a session: the Phase 1 dev-only no-auth mode was **removed** (a leftover `NEXUS_DEV_NO_AUTH` is a startup error in production). Controllers use `@Authenticated()` or `@OrgScoped(permission)` (role matrix in `packages/shared/src/rbac.ts`, ADR-008); the organization comes from `/orgs/{orgId}/...` validated against the session user's membership, never from a body; state-changing session requests need `X-Nexus-CSRF` and an allowed `Origin`; cross-org child resources return 404, insufficient role 403, no session 401. Ingestion stays on separate credential-scoped routes with admission control (`docs/INGEST-ADMISSION.md`). Toolchain: pnpm workspaces, Node.js >= 22.12 (ADR-001).

**Resolved:** authentication implementation (U-1, ADR-008: thin custom layer, reaffirmed by the owner on 18 November 2026). **Phase 2.1 (decided; implementation status in `docs/PHASE2-SECURITY-REMEDIATION.md`, do not call implemented until confirmed there):** client IP, verify-email contract and mail delivery as in the conventions below (ADR-008 section 8). **Documented limitations / open:** distributed rate limiting (U-2), key revocation propagation, `API.md`/OpenAPI contract. Follow `SECURITY.md` sections 3, 4 and 4.3.

## Conventions (binding)

1. **Versioning:** everything under `/api/v1`.
2. **Tenant-aware URLs:** authenticated product APIs live under `/api/v1/orgs/{orgId}/...`. Verify membership for `{orgId}` before any data access; derive the database tenant context from it (see `nexus-tenancy`). A child resource belonging to a different org returns **404**.
3. **Ingestion routes are different:** `/api/v1/ingest/events` and `/api/v1/otlp/v1/{logs|metrics|traces}` are not org-scoped in the URL; tenancy comes from the project key (see `nexus-ingestion`). The v1.0 routes `/ingest/logs` and `/ingest/traces` are removed.
4. **Errors:** `application/problem+json` (RFC 9457 shape) with stable `code` and `request_id`; no stack traces, SQL or secrets. Cross-org and unknown ids both return 404.
5. **Pagination:** cursor-based, `limit` default 50, max 200, opaque `cursor`; no unbounded lists. Log queries additionally require a time range and use keyset on `(occurred_at, id)`.
6. **Validation:** Zod schemas in `packages/shared` for requests and responses; unknown fields rejected on authenticated product APIs. OpenAPI is generated from the NestJS code (assumption, not a verified toolchain).
7. **Idempotency:** `Idempotency-Key` on retry-prone `POST`s (ingestion, incident creation, comments).
8. **Request correlation:** accept or generate `X-Request-Id`, log it on every line, return it.
9. **RBAC:** server-side guard on every route using the role matrix in `SECURITY.md` section 4 (Viewer read-only; Engineer incident work and investigations; Admin rules, channels, projects, keys, members; Owner billing/ownership/deletion). Engineers are organization-wide in the MVP (A-6). The permission names and role mapping are the `SECURITY.md` section 4.1 table and `packages/shared/src/rbac.ts` (**24 permissions** after the 18 November 2026 owner approval: 18 from Phase 2 plus `rule.read`, `deployment.read`, `channel.read`, `rule.manage`, `channel.manage`, `incident.moderate`); do not copy the count or lists into other documents (a test keeps 4.1 equal to `ROLE_PERMISSIONS`). Route guard conventions: one permission per `@OrgScoped(...)` route; reads use `*.read` (`rule.read`, `deployment.read`, `incident.read`, `event.read` for logs and metrics, `error.read`), writes use `*.manage`; error group status changes reuse `incident.manage`; deleting another author's incident comment needs `incident.moderate` (checked in the service); `channel.read` is engineer+ and **metadata only**. **There is no `deployment.record`:** deployments are recorded only through credential-scoped ingestion (the `deployment` event type and the thin CI adapter), never through a human-session route. Do not add new permissions without an owner decision recorded in `docs/PHASE3-RBAC-PROPOSAL.md`.
10. **Audit:** privileged actions write `audit_logs` in the same transaction (list in `SECURITY.md` section 10).
10a. **Channel secrets are never exposed:** no response, log or audit `data` of any channel, rule, delivery or audit route contains a webhook URL, signing secret, `config` or recipient list (a signing secret is returned once at create and rotate). `GET /rules/{id}/channels` returns **channel ids only** (`rule.read`); `PUT /rules/{id}/channels` requires `channel.manage` only.
11. **Rate limits:** per user/IP on auth and product APIs with `Retry-After`; ingestion limits per project (ADR-004).
12. **Rendering safety:** telemetry-derived and AI-derived strings are returned as data and rendered as text; the API never returns HTML built from telemetry.
13. **Client IP (Phase 2.1):** use the resolved address `req.clientIp` (from `platform/client-ip.ts`: vouched `X-Nexus-Proxy-Auth` + `X-Nexus-Client-IP` from the dashboard server, else Express `req.ip` with `NEXUS_TRUST_PROXY` hops 0..5) for throttling, audit and session rows; **never read `req.ip` or `X-Forwarded-For` directly**; callers without an attributable address get account-level throttling only.
14. **Verify-email contract (Phase 2.1):** `POST /auth/verify-email` takes `{ token, password }` (the password must match the pending credential bound to the token); the web page never consumes the token on GET; post-login `next` is a strict same-origin relative path.
15. **Mail goes through the `Mailer` port** (SMTP via pinned `nodemailer` behind it; invitations too); never send mail or log links/tokens from a controller or service directly; production requires the complete TLS SMTP configuration.
16. **Modules:** a controller belongs to one module and calls only that module's public service interface; cross-module effects go through domain-event jobs (ADR-001 section 5).

## Workflow: adding an endpoint

1. Pick the owning module; confirm the dependency is allowed by the ADR-001 matrix.
2. Write the Zod request/response schemas in `packages/shared` first.
3. Add the controller route with: authentication, org membership check, RBAC guard, validation, then `withTenant`.
4. Implement in the module service; write the audit record in the transaction if privileged.
5. Return problem+json errors with stable codes; add the code to the error catalog in docs.
6. Add tests (below) and update the generated OpenAPI.
7. If the endpoint introduces a new concept, field or limit, update the relevant doc (`DATABASE.md`, `ARCHITECTURE.md`) and the assumptions register.

## Validation checklist

- [ ] Route is under `/orgs/{orgId}` (or is a documented credential-scoped ingestion route).
- [ ] Guard enforces the role; the generated route-by-role matrix test includes the route (add the row in the same change that introduces the route); a new permission is added to `rbac.ts` and the `SECURITY.md` section 4.1 table together.
- [ ] Cross-org id returns 404; no existence oracle through error messages or unique violations.
- [ ] List endpoint paginates with a cursor and a capped limit.
- [ ] Errors are problem+json with `code` and `request_id`.
- [ ] State-changing request is CSRF-protected (`SECURITY.md` section 6) and idempotent where retried.
- [ ] Audit record written for privileged actions.
- [ ] No tenant or project identity is read from the body.
- [ ] Contract documented as a proposal if not already specified.
- [ ] Client address read from `req.clientIp` only; no direct `req.ip`/`X-Forwarded-For`; any mail is sent through the `Mailer` port.

## Forbidden

Org id from request bodies; reading `req.ip` or `X-Forwarded-For` directly; sending mail or logging tokens/links outside the `Mailer` port; business logic or database access in Next.js; unbounded list endpoints; raw SQL fragments from clients; 403 responses that confirm another org's resource exists; adding WebSockets in the MVP (polling is the decision, live streaming is P2).
