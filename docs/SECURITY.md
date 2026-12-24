# NEXUS Security (Draft v0; Phase 2 parts implemented)

- **Status:** Approved baseline (owner, 17 November 2026). **Amended 17 November 2026 after technical validation.** Controls are design-time; the tenant-isolation mechanism and the ingestion hardening below were validated in isolated spikes (S-2, S-3, S-5), Phase 2 then implemented authentication, RBAC, tenancy, audit and ingestion admission (sections 3, 4 and 4.1 to 4.3 describe the implemented state); the rest remains design-time. Pending verification: the partition-owner split (ADR-003 3.1), PgBouncer, managed-service role limits, OTLP tier 2. **Amended 18 November 2026 (owner decisions): authentication stays the thin custom layer (ADR-008 section 7); the Phase 2.1 security fixes are decided and tracked in `docs/PHASE2-SECURITY-REMEDIATION.md` (statuses there; nothing marked "Phase 2.1" below is implemented until that file says so); `nexus_system` is withdrawn in favor of an id-only tenant-listing function (ADR-003 3.7).**
- **Date:** 17 November 2026
- **Related:** ADR-003, ADR-004, ADR-006, `AI-GOVERNANCE.md`, `DATABASE.md`

This is a design-time security specification and threat model for a portfolio-grade system. It is **not** a compliance claim (no SOC 2, ISO 27001, GDPR certification is asserted). Controls marked "Phase n" are scheduled, not yet implemented.

## 1. Scope, assets, and security goals

Assets: customer telemetry (may contain personal or sensitive data despite policy), project ingestion keys, user credentials and sessions, organization and incident data, notification and integration credentials, AI evidence packs and provider API keys, audit logs.

Goals: (1) no cross-tenant data access; (2) only authenticated, authorized, scoped writes; (3) no secret exposure through telemetry, logs or AI context; (4) bounded abuse impact (rate, size, cost); (5) every privileged action auditable; (6) failures degrade safely.

## 2. Trust boundaries and threat model

| Boundary / actor | Representative threats | Primary controls |
|---|---|---|
| Internet to ingest API | Unauthenticated floods, key theft/guessing, oversized/malformed payloads, replay, cardinality bombs | Credential check before heavy work, rate/quota/size limits, schema validation, idempotency, cardinality caps, `Retry-After` |
| Internet to dashboard API | Credential stuffing, session theft, CSRF, IDOR, privilege escalation | Throttled login, hardened cookies, CSRF defense, org-in-path membership checks, RBAC guards, RLS |
| Tenant A to tenant B | Missing tenant filter, wrong context, cache/queue/log/AI leakage, unique-violation oracle | ADR-003 (RLS, fail closed), org-scoped unique constraints, 404 on cross-org ids, tenant-keyed caches, AI pack builder as sole path |
| Telemetry content to UI | Stored XSS via messages, stack traces, attributes | Render as text only, CSP, no raw HTML sinks |
| Telemetry content to AI | Prompt injection, secret exfiltration to provider | Redaction, data-block isolation, no model tools, output sanitization (ADR-006) |
| NEXUS to customer webhooks | SSRF to internal network/metadata endpoints, data exfiltration | Section 8 |
| NEXUS to LLM provider | Data retention/training exposure, key leakage | Redaction, provider review, key in secret manager |
| Insider/operator | Direct DB access, secret access | Out of MVP scope; least-privilege roles, audit, documented residual risk |
| Supply chain | Malicious dependency, vulnerable image | Section 12 |

Methodology: STRIDE walk per boundary at design review and again at the Phase 7 security review; findings tracked as issues with owners.

## 3. Authentication, passwords, sessions (Phase 2)

- Email and password. Password hashing: **scrypt** (`node:crypto`, N=2^17, r=8, p=1, self-describing hash with `needsRehash`) per ADR-008, which replaced the earlier argon2id assumption (no native dependency). Minimum length 10, maximum 128 (the code value, ADR-008 section 6); breached-password check is P1.
- Email verification required before access to organizations; password reset via single-use, hashed, expiring tokens (`auth_tokens`, 1 hour for reset, 24 hours for verification). Responses for forgot-password and login are uniform to avoid account enumeration.
- Login throttling without Redis: counters in Postgres keyed by account and by IP (for example 5 failures per 15 minutes per account with exponential delay, 20 per 15 minutes per IP); accounts are not hard-locked (avoids lockout abuse) but are delayed. Throttle state is itself rate-limited.
- Sessions: 256-bit random opaque token, only its hash stored; cookie `__Host-` prefixed, `HttpOnly; Secure; SameSite=Lax; Path=/`; idle timeout 12 hours, absolute timeout 14 days; token rotated on login, password change and password reset (not on role change: the role is read per request, ADR-008 section 6); logout and "revoke all sessions" invalidate server-side.
- Google OAuth: deferred (P1). **U-1 is resolved by ADR-008** (thin custom layer on `node:crypto` inside the `identity` module; no auth library). Implemented in Phase 2: register, verify-email, login, logout, logout-all, forgot/reset/change password, sessions list/revoke, Postgres-backed throttling, uniform responses, `auth_events` audit.
- MFA: not in the MVP (documented gap).
- **Phase 2.1 (decided and implemented 18 November 2026; evidence in `docs/PHASE2-SECURITY-REMEDIATION.md`; design in ADR-008 section 8):**
  - **D1 client IP:** the dashboard server sends `X-Nexus-Proxy-Auth` (= `NEXUS_PROXY_SECRET`) and `X-Nexus-Client-IP`; the API resolves the address in `platform/client-ip.ts` (vouched header, else Express `req.ip` honoring `NEXUS_TRUST_PROXY` hops 0..5, default 0); code uses `req.clientIp`, never `req.ip`; callers without an attributable address get account-level throttling only; the web side applies `NEXUS_WEB_TRUST_PROXY`; production requires `NEXUS_PROXY_SECRET` of at least 32 characters.
  - **D2 account takeover:** an unverified account never holds a usable credential; each registration stores its password hash as a pending credential bound to its verification token (`auth_tokens.pending_password_hash`, migration 0005); `POST /auth/verify-email` takes `{token, password}`; the newest registration invalidates older tokens and pending credentials; verification revokes all sessions and other tokens; a verified account is never modified by a register call.
  - **D3 / D4:** throttle and token checks run before hashing; a process-wide password-hash limiter (max 2 concurrent, bounded queue, `503` + `Retry-After`); login attempts are reserved atomically (`INSERT ... ON CONFLICT DO UPDATE ... RETURNING`) before hashing.
  - **D5:** the post-login `next` parameter must be a strict same-origin relative path; the verify-email page no longer consumes the token on GET (explicit confirm form).
  - **Real email delivery:** SMTP (`nodemailer`, pinned) behind the `Mailer` port (invitations too); production refuses to start without a complete TLS SMTP configuration (`NEXUS_MAIL_TRANSPORT`, `NEXUS_SMTP_HOST/PORT/SECURE/USER/PASSWORD`, `NEXUS_MAIL_FROM`); links and tokens are never logged with a real transport.
  - **Session rotation policy (final):** rotate on login, password change and password reset; a role change does not rotate sessions (role read from membership on every request, proven by tests); removal from an organization takes effect on the next request.
  - **Per-IP ingestion protection:** pre-authentication per-IP bucket and failed-authentication budget, bounded memory, IPv6 aggregated to /64, `NEXUS_INGEST_IP_*` configuration.

## 4. Authorization and tenancy

- Every authenticated request resolves `(user, org from path, role)`; no data access before membership is verified. Roles and permissions:

| Capability | Viewer | Engineer | Admin | Owner |
|---|---|---|---|---|
| Read telemetry (logs, metrics), errors, incidents, rules, deployments, investigations | yes | yes | yes | yes |
| Read notification channels and delivery history (metadata only; never secrets) | no | yes | yes | yes |
| Comment, change incident status/assignment, change error group status, start investigations, decide on recommendations | no | yes | yes | yes |
| Manage rules, channels, projects, services, API keys; moderate (delete) other authors' incident comments | no | no | yes | yes |
| Manage members and roles, integrations | no | no | yes | yes |
| Billing/ownership transfer, delete organization | no | no | no | yes |

- Role checks are server-side guards on every route, tested per route (a generated matrix test: each route x each role).
- **Permission notes (owner decisions of 18 November 2026; the permission-to-role mapping itself is the section 4.1 table):**
  - Moderation: `incident.moderate` (admin and owner) allows deleting other authors' incident comments; editing a comment stays author-only for every role. Deleting your own comment needs `incident.manage`.
  - Error group status changes reuse `incident.manage` (no separate error permission).
  - Logs and metrics reads reuse `event.read` (viewer and above).
  - Deployments: reads use `deployment.read` (viewer and above). Deployment recording is **ingestion only**: the credential-scoped `deployment` event type (`/ingest/events`) and the thin CI adapter that uses the same accept path and project credential. There is no human-session manual deployment route and no manual-record permission; this is revisited only with an explicit PRD-grounded requirement.
  - Rules: reads `rule.read` (viewer and above), management `rule.manage` (admin and owner). Channels: reads `channel.read` (engineer and above, **metadata only**), management `channel.manage` (admin and owner). Attaching channels to a rule (`PUT /rules/:id/channels`) requires `channel.manage` only; `GET /rules/:id/channels` returns channel ids only under `rule.read`.
  - **Channel secrets are never exposed**: no response of any channel, rule, delivery or audit route contains a webhook URL, signing secret, config blob or recipient list; a signing secret is shown once at create and rotate.
  - **Consistency mechanism:** a test parses the section 4.1 table and asserts that its permission/role mapping equals `ROLE_PERMISSIONS` in `packages/shared/src/rbac.ts` (and that every permission appears in exactly one row), so the documentation cannot drift from the code silently. Rationale and history: `docs/PHASE3-RBAC-PROPOSAL.md`.
- Tenancy: ADR-003. Cross-org resource access returns 404. IDs are not secrets but also not trusted.
- Invitations: single-use, hashed, 7-day expiry; role cannot exceed the inviter's; accepting requires a verified email matching the invitation.
- Last-owner protection: an organization cannot be left without an owner.

### 4.1 RBAC matrix (24 permissions; 18 from Phase 2, 6 added by task 3.1 after the owner approval of 18 November 2026)

Single source of truth: `packages/shared/src/rbac.ts` (guards, services and tests import it). Controllers declare `@OrgScoped(permission)`; membership is resolved from the path organization and the session user, never from a body.

| Permission | Viewer | Engineer | Admin | Owner |
|---|---|---|---|---|
| `org.read`, `member.read`, `project.read`, `error.read`, `event.read`, `incident.read`, `rule.read`, `deployment.read` | yes | yes | yes | yes |
| `incident.manage`, `channel.read` | no | yes | yes | yes |
| `org.settings.update`, `member.invite`, `member.role.update`, `member.remove`, `project.manage`, `apikey.read`, `apikey.create`, `apikey.revoke`, `audit.read`, `rule.manage`, `channel.manage`, `incident.moderate` | no | no | yes | yes |
| `org.delete`, `org.ownership.transfer` | no | no | no | yes |

Member management hierarchy (`canManageMember`): an actor may touch a member only if the actor strictly outranks the member's current role (owners may touch anyone), may grant a role only up to its own, and never `owner` (ownership moves only through the explicit transfer; the last owner is protected). Invitable roles: viewer, engineer, admin. State-changing session requests require the `X-Nexus-CSRF` header (per-session HMAC) and an allowed `Origin`. Evidence: `apps/api/test/security-matrix*.test.ts` and the `pnpm e2e` checks (unauthenticated 401, cross-org 404, viewer 403 on key/project creation).

### 4.2 Ingestion safety decisions (Phase 2)

- Admission control (per-credential request gate, per-project and per-organization event buckets, monthly quotas, in-flight and queue high-water shedding, `Retry-After`/`RateLimit-*`): `docs/INGEST-ADMISSION.md`. Acknowledged data is never dropped to relieve pressure.
- Idempotency key retention (72 h floor, batched purge): `docs/IDEMPOTENCY-RETENTION.md`.
- API key cache and revocation (same-process revocation is immediate; other instances within the 30 s cache TTL): `docs/API-KEY-REVOCATION-REVIEW.md`.

### 4.3 Known limitations at the end of Phase 2

**Organization deletion (Phase 3 task 3.0b, approved 18 November 2026), remaining risks:** (R-3.0b-1) a revoked key can keep working on other API instances for up to the 30 s cache TTL; (R-3.0b-2) events already queued for a deleted organization may still be processed until the purge; (R-3.0b-3) the post-commit cache invalidation has no per-participant timeout; (R-3.0b-4) task 3.17 must explicitly define queued-job behavior and deleted-tenant data isolation. Tracked in `docs/PHASE3-IMPLEMENTATION-PLAN.md`. **Status after task 3.17 (19 November 2026 sync):** R-3.0b-2 and R-3.0b-4 are addressed by mechanism: the worker runner drains jobs of soft-deleted organizations (`DeletedOrgGate`; residual: it fails open on a gate error and a live verdict is cached 5 s per worker, so jobs queued for an organization deleted within the last 5 s may still run) and every handler was run against a purged organization and is a no-op or `PoisonError`; see section 7.1. R-3.0b-1 and R-3.0b-3 are unchanged.


Status of each item after the 18 November 2026 owner decisions: items marked **Phase 2.1** are implemented and verified (acceptance criteria in `docs/PHASE2-SECURITY-REMEDIATION.md`); the others are **documented limitations** that stay documented (they are not on the approved external-user list). The list describes the state at the end of Phase 2 until the lead confirms Phase 2.1 items as implemented.

- **Documented limitation:** rate limits, in-flight counters and the quota estimate are **per process** (U-2): with N API instances the effective limits are up to N times higher. Single instance for the MVP.
- **Phase 2.1:** `DevMailer` (and the logging invitation notifier) only log links; **a real mail provider (U-9) must replace them before production**. In production-like config the links are not logged, so verification and invitation emails are not delivered at all.
- **Phase 2.1:** `trust proxy` is not configured by default (`NEXUS_TRUST_PROXY` unset = 0 hops): behind a load balancer all clients share one IP for throttling and audit until the hop count is set.
- **Phase 2.1:** no per-IP gate on unauthenticated ingestion (a flood of requests with invalid keys only costs the key lookup); belongs at the reverse proxy/WAF.
- **Documented limitation:** a revoked API key can keep working on another API instance for up to 30 s (cache TTL).
- **Known reliability risk (owner decision FD-7, 18 November 2026):** the SMTP mail queue is **in memory**. Queued messages are lost on a crash or restart, there is no bounce or complaint handling and no delivery status; failures are visible only in logs. Users recover by re-requesting (verification, reset) or by inviting again. This is not a durable queue and no durable queue is introduced by the current work; the external-user readiness checklist in `docs/PHASE2-SECURITY-REMEDIATION.md` and `docs/EMAIL-DELIVERY.md` track what must be proven before external users.
- **Decided trade-off (FD-8):** an address over its failed-authentication budget on the ingestion route is rejected with `429 ip_rate_limited` even with a valid key for up to 60 s (an SDK fleet behind one NAT shares the budget). Preserved; troubleshooting and monitoring requirements are in `docs/INGEST-ADMISSION.md`.
- **Organization deletion (task 3.0b, completed and approved 18 November 2026):** deleting an organization now revokes every API key and pending invitation, clears the activation pointers and audits in one transaction, and drops the key cache after commit. Remaining risks R-3.0b-1 to R-3.0b-4 (30 s cross-instance window, already queued events, no post-commit timeout, queued-job and deleted-tenant isolation to be defined in task 3.17) are listed in section 4.3 and `docs/PHASE3-IMPLEMENTATION-PLAN.md`. The asynchronous purge mechanism (task 3.17) is now built but disabled unless `NEXUS_ORG_PURGE_RETENTION_DAYS` is set, and its retention duration remains a pending owner decision (FD-6, 3.17a); see section 7.1.
- **Phase 2.1:** the dashboard's `/verify-email?token=...` page consumes the single-use token on page load, so an email link scanner that fetches the link can burn the token (the user then requests a new one).
- `pnpm e2e` caveat: the production-built Next server uses the `__Host-` cookie name, so the script runs a second, production-mode API for it; a developer `.env` still containing `NEXUS_DEV_NO_AUTH` makes any production-mode boot fail by design (remove it).

## 5. Ingestion credentials (API keys)

- Format `nxs_<env>_<prefix>_<secret>`; secret ≥ 128 bits from a CSPRNG. Revealed once at creation; only prefix and SHA-256 hash stored; constant-time comparison.
- Bound to (project, environment). Rotation creates a second active key; the old key gets `revoke_at` (default 24 hours overlap). Revocation is immediate in the database and effective on all API instances within the cache TTL (30 s, documented and tested).
- Last-used timestamp updated at most once per minute per key.
- Keys appear in logs only as prefix; the full credential is never logged. Telemetry attributes named like keys are scrubbed.
- Leak response runbook: revoke, rotate, review audit logs and `last_used_at`/source IP summary, notify the owner (Phase 7 runbook).
- **Pre-tenant lookup hardening (ADR-003 3.4).** The key lookup runs through a `SECURITY DEFINER` function owned by the dedicated `NOLOGIN`, `NOBYPASSRLS` role `nexus_definer`, which has `SELECT` on `api_keys` only and a role-specific `FOR SELECT TO nexus_definer USING (true)` policy. The function has a fixed safe `search_path`, schema-qualified references, returns only the minimal columns, and `EXECUTE` is revoked from `PUBLIC` and granted only to `nexus_app` and `nexus_worker`. A function owned by `nexus_owner` returns no rows under `FORCE` RLS (verified), so that variant must not be used. The owner role can read `api_keys` through the inherited policy (migration role only; not used at runtime).

## 6. Input validation and web application security

- All inputs validated with Zod at the edge (type, size, enumerations, bounds); unknown fields rejected on authenticated product APIs (ignored with logging on ingestion for forward compatibility only where documented).
- **SQL injection:** Drizzle parameterized queries only; no string-built SQL; the log query DSL compiles an allowlisted AST to parameterized SQL; raw SQL is confined to reviewed migrations and `packages/database` helpers.
- **XSS:** all telemetry-derived content (messages, stack traces, attributes, AI output) rendered as text; no `dangerouslySetInnerHTML`; strict Content-Security-Policy (no inline scripts, no remote script sources); markdown is not rendered from telemetry or AI output.
- **CSRF:** `SameSite=Lax` cookies plus required custom header (for example `X-Nexus-CSRF` with a per-session value) on state-changing requests; same-origin API only; CORS disabled for product APIs.
- **Security headers:** HSTS, `X-Content-Type-Options`, `Referrer-Policy`, frame protection via CSP `frame-ancestors`.
- **Broken access control:** guard-per-route, matrix tests, 404 for cross-org resources.
- **Rate limits:** per user/IP on auth and product APIs; per project on ingestion (ADR-004).
- **Request size handling on ingestion/OTLP:** the API key is checked first; **`Content-Length` is validated before the body is read** (oversized declared length gets `413` immediately); the streamed body is capped at 1 MiB compressed; gzip is inflated with a hard cap of 5 MiB (decompression bombs return `413`; 50 MiB of zeros in about 50 KB was verified); at most 100 events per request and 64 KiB per event; unsupported content-type or encoding `415`; malformed or truncated payloads `400`, never `500`; early `4xx`/`413` responses send `Connection: close` (a reused keep-alive connection after an early reject caused `ECONNRESET` in S-2).
- **Error responses** use stable codes and never include stack traces or SQL.

## 7. Data protection, redaction, retention

- **Encryption in transit:** TLS everywhere (ALB, database connections with TLS required).
- **Encryption at rest:** managed database/storage encryption; application-level envelope encryption (AES-256-GCM, key id per row) for webhook URLs/secrets and integration tokens; master key in the secret manager, rotatable.
- **Data classification (proposed):** telemetry = Customer Confidential; credentials = Secret; audit = Internal/Confidential.
- **Redaction layers:**
  1. SDK-side (best effort; `SDK-SPEC.md` section 6).
  2. **Server-side at acceptance (implemented, task 3.2):** `scrubEvent` (`packages/shared/src/scrub.ts`, `events.ts`) runs in `ingest.service.ts` on **every event type before the inbox insert**, so `ingest_requests.payload` and all typed tables only hold scrubbed content. Best effort: sensitive keys (case-insensitive substring denylist) lose their value in `attributes` and log `body`; patterns in `message`, string attributes, `body` strings, `logger`, deployment `url` and `repository` are replaced by `[REDACTED]`: Bearer tokens, JWTs (detected structurally: a compact JWS or JWE whose first segment decodes to a JSON object with a string `alg`, also a header plus payload with the signature cut off; look-alike strings such as dotted identifiers are not redacted; the SDK keeps its own simpler regex, see `SDK-SPEC.md` section 6), AWS key ids (`AKIA`/`ASIA`), URL userinfo (`scheme://user:pass@host`), and 13-19 digit runs that pass Luhn **and** have a plausible card-issuer prefix (deliberately narrow so epoch milliseconds and long ids are not redacted). Control characters except newline and tab are stripped from `message`. Changed events get the `redacted` flag. **Emails and IP addresses are not redacted in storage** (they are redacted before AI use, layer 3), and free-text secrets matching no pattern are stored. Per-project additive rules are planned (P1). Spec: `SDK-SPEC.md` section 6.
  3. **Before AI:** pack builder redaction (`AI-GOVERNANCE.md` section 4), including emails and IPs.
  4. **Logs of NEXUS itself:** structured logging with a redaction serializer; telemetry content is not logged.
- Neither layer is a guarantee. Customer documentation states: do not send secrets or unnecessary personal data.
- **Retention:** defaults in `DATABASE.md` section 9; retention is enforced by partition drops and tested.
- **Deletion:** organization deletion is soft then purged tenant by tenant; user deletion/anonymization procedure is a Phase 7 item. Data export is out of MVP scope.
- **Organization deletion lifecycle (decided approach, owner decision FD-6; **part 1, immediate revocation, is implemented (task 3.0b, 18 November 2026)**: one transaction soft-deletes the organization, revokes every API key and pending invitation, clears active-org pointers and audits, and the key cache is invalidated after commit (same instance immediately, others within the 30 s cache TTL); **part 2, asynchronous data deletion with a retention period, is implemented as a mechanism (task 3.17, section 7.1) but disabled until a retention duration is configured**; its duration is a pending owner decision):** *immediate access revocation and credential invalidation, asynchronous data deletion.* On a delete request (`org.delete`, owner only), in ONE transaction: set `deleted_at`; revoke all API keys (`status` revoked, `revoked_at`); revoke all pending invitations; end every session's active-org pointer; disable all rules and notification channels (channel secrets made unusable); write the audit row; enqueue the `purge-organization` job (pg-boss, idempotent, resumable, batched, run by the worker role, tenant context from the payload `organizationId` re-validated against a soft-deleted organization past retention). After commit the API-key cache is invalidated: immediately on the same instance, on other instances at most the documented cache TTL (30 s), because `authenticate` also checks `organizations.deleted_at`. Membership checks already return 404 for deleted organizations. The purge deletes tenant data in dependency order; every new tenant table must register with it; partitioned telemetry is deleted per tenant by the worker role through the partitioned parent (restrictive policy, soft-deleted organizations only) and also expires by retention. `identity/purge.ts` (expired sessions and tokens) is separate. **The retention period before purge is NOT approved: pending owner decision** (immediate, 7 or 30 days with owner-initiated restore; recommendation 7 days), to be decided together with restore, audit-log retention for deleted organizations, legal and PII erasure obligations and backups (task 3.17a). Detail: `docs/PHASE3-IMPLEMENTATION-PLAN.md` section 2.4 FD-6, `docs/DATABASE.md` section 9.
- Provider data handling reviewed before real customer data reaches an LLM provider (`AI-GOVERNANCE.md` section 5).

## 8. Outbound requests: SSRF, webhooks, signatures

Applies to notification webhooks now and to GitHub/Slack later.

- Destination validation at save and at **every send**: HTTPS only (HTTP allowed only in a development flag); resolve DNS, **reject** loopback, private (RFC 1918), link-local (including 169.254.169.254 metadata), CGNAT, multicast and unique-local ranges, IPv4-mapped IPv6 forms, and reserved names; connect to the **resolved IP** (pin) to defeat DNS rebinding; **do not follow redirects** (or revalidate each hop, default: do not follow).
- Egress limits: connect and total timeouts (5 s / 10 s), maximum response size read (64 KiB), maximum request body (256 KiB), concurrency limits per organization.
- Outbound requests run in the `notify` worker pool; infrastructure egress rules (security groups) additionally block internal ranges where feasible (Phase 7).
- **Signing:** each webhook carries `X-Nexus-Signature: t=<unix>,v1=<hex HMAC-SHA256(secret, t + "." + body)>` and `X-Nexus-Delivery-Id`; receivers reject timestamps older than 5 minutes (replay protection) and dedupe by delivery id (at-least-once). Per-channel secrets are generated server-side, shown once, stored encrypted.
- **Inbound webhooks** (GitHub, Phase 6): verify signature over the raw body with a constant-time compare, reject stale deliveries, dedupe by delivery id, ignore unknown event types.

## 9. Secrets management

- No secrets in source control; configuration via environment injected from the secret manager (AWS Secrets Manager in deployment, `.env` for local development, git-ignored). A secret scanner runs in CI.
- Separate credentials per database role (`nexus_app`, `nexus_worker`, `nexus_maint`, migrations/`nexus_owner`). The `nexus_maint` credential is available only to the maintenance job. (`nexus_system` was withdrawn on 18 November 2026; ADR-003 3.7.)
- **Maintenance role boundaries (ADR-003 3.1).** `BYPASSRLS` does not grant DDL, and general maintenance roles are **not** given `BYPASSRLS` or table ownership. **No `BYPASSRLS` role exists** (owner decision 6): tenant-id enumeration for sweepers uses the id-only `SECURITY DEFINER` function of ADR-003 3.7 (owned by `nexus_definer`, `EXECUTE` to `nexus_worker` only). Partition provisioning and retention run as `nexus_maint`, a login role that is a member of `nexus_partitioner`, which owns **only** the partitioned telemetry parents; `nexus_maint` has no access to non-partitioned tables and no runtime use. This ownership split is implemented (migrations 0002, 0010, 0014) and its DDL boundary is asserted by repository tests as `nexus_app` and `nexus_worker` (`partitions.test.ts`, `log-records-partitions.test.ts`, `metric-points-partitions.test.ts`); it was originally a **proposal pending a repository test** (S-5 validated membership in the owner role, not this exact split).
- LLM provider key, application encryption master key, session/CSRF secrets, and email provider credentials are distinct secrets with documented rotation procedures.
- Startup refuses to run in production with a default, missing or short (< 32 chars) `NEXUS_SESSION_SECRET`, a non-`https://` `NEXUS_WEB_ORIGIN`, or with `NEXUS_DEV_NO_AUTH` set at all (`apps/api/src/modules/platform/config.ts`). **Phase 2.1 (decided):** production additionally refuses to start without `NEXUS_PROXY_SECRET` (at least 32 characters), without a complete TLS SMTP configuration, or with an out-of-range `NEXUS_TRUST_PROXY` (0..5). The Phase 1 no-auth dashboard mode **has been removed**: there is no code path that serves tenant data without a session. A leftover `NEXUS_DEV_NO_AUTH` is ignored in development and is a startup error in production (a stale deployment variable is noticed). Verified by `pnpm e2e` (spawns the API with `NODE_ENV=production NEXUS_DEV_NO_AUTH=true` and asserts a non-zero exit).

## 10. Audit logging

- Audit events (written in the same transaction as the action): login success/failure summaries, password change/reset, session revocation, member invite/accept/role change/removal, API key create/rotate/revoke, rule and channel changes, integration connect/disconnect, incident status/severity/assignment changes, recommendation approve/reject, investigation start/cancel, organization settings and deletion, use of the tenant-listing function (aggregate counts per sweep) and `nexus_maint` (partition provisioning/retention) actions (aggregate).
- Records: actor, action, target, request id, IP, user agent, structured detail (no secrets). Append-only for runtime roles. Retention indefinite in the MVP.
- Audit read access: Admin and Owner.

## 11. AI-specific security

Governed by ADR-006 and `AI-GOVERNANCE.md`: tool-less synthesis, tenant-scoped pack builder, redaction, data-block isolation, plain-text rendering, server-side evidence validation, per-investigation and per-org cost caps, approval gates for any external effect.

## 12. Supply chain, build and operations

- Dependency vulnerability scanning in CI (for example `pnpm audit` plus a scheduled scanner), lockfile committed, exact version pinning for Drizzle, pg-boss and security-sensitive libraries, automated update PRs reviewed by a human.
- Container images: minimal base, non-root user, read-only root filesystem where feasible, image scanning in CI, pinned base image digests.
- CI/CD: least-privilege deploy role, protected main branch, required checks (lint, tests, schema lint, scan), no long-lived cloud keys in CI (OIDC federation preferred).
- Infrastructure: private subnets for database and workers, security groups least-privilege, database not publicly reachable, backups encrypted, restore drill (Phase 7).
- Logging and monitoring for security events: repeated auth failures, `rls_context_missing_total`, DLQ growth, quota abuse, revoked-key usage attempts.

## 13. NEXUS incident response (for the platform itself)

Runbooks (Phase 7): suspected cross-tenant exposure (disable affected endpoints, snapshot logs, identify scope via audit logs, notify), leaked ingestion key, leaked provider/master key (rotate, invalidate encrypted blobs by re-encryption), compromised user session, queue/DLQ flood, bad deploy rollback, database restore. Each runbook lists detection signal, containment steps, evidence to preserve, and communication template.

## 14. Security test plan

| Area | Test |
|---|---|
| Tenant isolation | PRD scenarios 1 and 5: users, API, workers and AI pack builder cannot read/write across orgs; direct SQL as `nexus_app` without context returns zero rows; schema-lint (RLS enabled/forced/policy on every table with `organization_id`; no runtime role with `BYPASSRLS`; non-login definer roles accounted for) |
| Non-owner cross-tenant (definer function) | As `nexus_app`/`nexus_worker`: lookup returns the key row or nothing with no context; direct `api_keys` select returns zero rows; owner-owned-function variant returns zero rows (regression guard); non-returned columns fail; `EXECUTE` denied to `PUBLIC` and other roles; cross-tenant `INSERT`/`UPDATE` of `api_keys` rejected; `search_path` fixed and references schema-qualified (ADR-003 3.4 list) |
| Non-owner cross-tenant (tenant-listing function, ADR-003 3.7) | `nexus_app` cannot execute it; `nexus_worker` receives ids only (column list asserted, soft-deleted excluded); no tenant tables readable through it; the definer role has no other table or column privilege and no `BYPASSRLS`; RLS unchanged; catalog assertions (owner, `search_path`, ACL); bounded paging; schema-lint still reports zero `BYPASSRLS` roles |
| Maintenance DDL boundary | As `nexus_app`, `nexus_worker`: `CREATE`/`DETACH`/`DROP` partition denied; as `nexus_maint`: provisioning, concurrent detach, finalize and drop succeed; `nexus_maint` cannot read or write non-partitioned tenant tables (pending the ownership-split test) |
| AuthZ matrix | Generated test: every route x every role x own/other org |
| Credentials | Invalid, revoked (within TTL), rotated keys; scope mismatch; key never present in logs (log-scan test) |
| Injection | SQL (DSL fuzzing), XSS payloads in telemetry fields rendered inertly, prompt-injection suite (PRD scenario 10) |
| CSRF/session | State-changing requests without header rejected; session rotation and expiry; role change and removal apply on the next request without rotation |
| Authentication (Phase 2.1 regression families D1 to D5) | D1: 25 failures from IP A do not block IP B, vouched header honored only with the shared secret, `NEXUS_TRUST_PROXY` hop rules, audit IP correct; D2: an attacker-registered password cannot log in after the victim verifies, `{token, password}` verification, newest registration invalidates older tokens, a verified account is unchanged by register; D3: a 50-register burst bounds concurrent hashes and returns `503` + `Retry-After`; D4: 200 parallel wrong passwords verify at most 5; D5: hostile `next` table (tab, CR, LF, backslash, encoded, protocol-relative) and a GET on verify-email never consumes the token; mail: production refuses to start without TLS SMTP, no token or link in logs |
| SSRF | Private/loopback/metadata/redirect/rebinding cases for webhook destinations |
| Abuse | Per-IP ingestion flood of random key prefixes gets `429` before any DB lookup, valid keys unaffected, IPv6 /64 aggregation, bounded memory; oversized (`Content-Length` and streamed), zip-bomb, invalid gzip, truncated protobuf, unsupported content-type/encoding, keep-alive reuse after an early `413`, cardinality bomb, replay, flood (429 behavior without data loss for accepted data) |
| Dependencies/containers | Scanner gate in CI |
| External review | Phase 7 checklist review against OWASP ASVS (selected levels) and OWASP Top 10; findings tracked |

## 15. Residual risks and non-goals (MVP)

- Operators with database or secret-manager access can read all tenant data; no customer-managed keys.
- No MFA, SSO/SAML, SCIM, IP allowlists, or data residency controls.
- Redaction can miss secrets in free text; customers are told not to send them.
- pg-boss tables are outside RLS (ids only).
- Single-region deployment; DDoS protection limited to what the load balancer/WAF configuration provides (WAF is a Phase 7 evaluation item).
- No formal compliance attestation.

### 8.1 Notification channels as implemented (task 3.13)

- **Secret encryption (`apps/api/src/modules/platform/crypto.ts`):** AES-256-GCM, fresh 96-bit nonce per seal, blob `version || nonce || ciphertext || tag`, the key id stored in its own column per row and per ciphertext (`key_id`, `secret_key_id`). The AAD is `nexus:v1:<purpose>:<organization>:<channel>:<type>` (purpose `config` for the webhook URL / email recipient ids, `secret` for the signing secret), so a blob copied to another row, channel, column or tenant fails authentication. Keyring env `NEXUS_ENCRYPTION_KEYS=id:base64,...` (each key >= 32 bytes decoded; the AES key is HKDF-SHA256 of it) and `NEXUS_ENCRYPTION_CURRENT_KEY_ID`; **production refuses to start without a valid keyring**; development derives one public, clearly labelled key (`dev-insecure`). Rotation: add key, set current, enqueue `rotate-channel-keys` per organization, retire the old key. Errors never contain key material, plaintext or ciphertext.
- **The API role can write but never read ciphertext:** `nexus_app` has no SELECT on `config_encrypted`, `key_id`, `secret_encrypted`, `secret_key_id` (column-level grants, migration 0012); only the worker decrypts, at send time. Channel reads (`channel.read`, engineer+) return metadata only (webhook destination as masked host, email as a recipient count); the signing secret appears exactly once in the create and rotate-secret responses and never in a log, audit row or later response. A channel delete or an organization deletion NULLs the ciphertext and key references (`wiped_at`): the secrets are unusable by construction (CHECK constraints), whatever happens to the keys.
- **Webhook sender (`notifications/ssrf.ts`, `signer.ts`):** exactly the rules above, enforced at save and at every send; ports 443/8443 only (80/8080 with the development flag `NEXUS_ALLOW_INSECURE_WEBHOOKS=true`, never in production); a test seam (accept `127.0.0.1`, extra CA) exists as an injected option and is refused when `NODE_ENV=production`. Delivery rows store generic error codes and the HTTP status only, never a response body or an address. Redelivery shares one `X-Nexus-Delivery-Id`.
- **Email channels:** recipients are verified, enabled members of the organization, resolved at send time through the definer function `channel_recipient_emails()` (answers only for the caller's tenant context). Email channels return 409 `email_provider_not_configured` where no real mailer is configured (production-like configuration with only the development mailer, or no mailer bound).

### 7.1 Organization purge mechanism (task 3.17; retention duration is a PENDING OWNER DECISION, 3.17a)

Built and tested, **disabled unless configured**: `NEXUS_ORG_PURGE_RETENTION_DAYS` unset or blank means no organization data is ever purged (the periodic finder does not even query; a stray `purge-organization` job is a logged no-op). A set value must be an integer in 1..3650; `0`, negatives, fractions and text are a startup error (never clamped), and the database functions enforce the same floor. No default duration exists in code. The worker role (never the owner, no BYPASSRLS) deletes under the tenant RLS context in batches; each table's DELETE passes a RESTRICTIVE policy that is true only while the organization is soft-deleted (`org_deleted_in_context`, a tenant-bound definer function), so a live organization cannot lose a row even through a bug. `audit_logs` is NOT purged (no grant; audit retention for deleted organizations is an owner decision), so the organization row stays as a tombstone (`data_purged_at`). Jobs of a soft-deleted organization are drained by the worker runner (R-3.0b-2/-4). Details and limits: `docs/phase3-evidence/3.17.md`.

