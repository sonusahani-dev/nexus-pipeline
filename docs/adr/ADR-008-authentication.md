# ADR-008: Authentication Library vs Thin Custom Layer (resolves U-1)

- **Status:** Accepted for Phase 2 (17 November 2026). **Accepted by the owner on 18 November 2026: keep the thin custom layer; do not migrate to Better Auth or Auth.js** (section 7). The Phase 2.1 design changes in section 8 are **decided; implementation status is recorded in `docs/PHASE2-SECURITY-REMEDIATION.md`** and nothing in section 8 may be described as implemented until the lead confirms it there.
- **Related:** ADR-001, ADR-003, `SECURITY.md` sections 3-4, `ARCHITECTURE.md` section 11, `DATABASE.md` section 4, `docs/PHASE2-SECURITY-REMEDIATION.md`.
- **Resolves:** open decision U-1 ("authentication library versus thin custom implementation").

## 1. Context

Phase 2 needs email/password accounts, server-side sessions, email verification, password reset, CSRF protection and organization
membership. The architecture already fixes the shape of the solution:

- The **API (NestJS) owns all business logic and all database access**; the Next.js dashboard is a pure frontend that forwards the
  session cookie (`ARCHITECTURE.md` 11, ADR-001).
- Sessions are **opaque 256-bit tokens, only their hash stored**, with idle (12 h) and absolute (14 d) expiry, rotation on login/password
  change/reset (not on role change: see section 6), revoke-all (`SECURITY.md` 3).
- Identity tables are **hand-written SQL owned by `nexus_owner`**, accessed by a least-privilege `nexus_app` role; tenant tables use
  **FORCE RLS with transaction-local context** (ADR-002, ADR-003). Credentials and sessions are *global* (no `organization_id`).
- Login throttling must work **without Redis** (counters in Postgres). Email goes through the `Mailer` port (a development mailer in Phase 2; real SMTP delivery is a Phase 2.1 decision, section 8).

## 2. Options evaluated

Versions checked against the npm registry on 17 November 2026.

| Criterion | Better Auth 1.7 | Auth.js (`next-auth` 4.24 / `@auth/core` 0.41) | Lucia 3 | Thin layer on `node:crypto` |
|---|---|---|---|---|
| Fit with a separate NestJS API owning the DB | Possible (mounted handler) but it wants to own its `user/session/account/verification` tables and migrations | Designed for Next.js; DB adapters and credentials provider are second-class (credentials provider forces JWT sessions, not DB sessions) | Library deprecated; now a learning resource | Native fit |
| Session model required by SECURITY.md (hashed opaque token, idle + absolute expiry, rotation, revoke-all) | Own cookie/session format; stores session tokens in its schema; idle/absolute semantics differ; hashing of stored tokens not the default | JWT for credentials login: no server-side revocation or revoke-all | n/a (deprecated) | Exactly as specified |
| Fit with hand-written SQL, `FORCE RLS`, per-role grants, `SECURITY DEFINER` lookups (ADR-002/003) | Its generated schema and runtime queries would have to be re-hosted under our grants and adapter, losing most of its convenience | Same | n/a | Native fit |
| Password hashing | scrypt built in | Not provided for credentials (you write it) | Not provided | scrypt via `node:crypto` (OWASP-accepted parameters), no native addon |
| CSRF | Origin checks + SameSite | Built in for its own routes only | Not provided | Origin allow-list + per-session HMAC header (SECURITY.md 6) |
| Account recovery | Provided (email OTP/link) | Email provider only | Not provided | Single-use hashed `auth_tokens` (specified) |
| Throttling without Redis | In-memory/secondary storage; DB mode available but another schema | Not provided | Not provided | Postgres counters (specified) |
| New dependency surface | Large (framework + adapters + plugins) | Large | n/a | None |
| Maintainability | Fast-moving major-version churn; our rules would live in plugin hooks | Credentials flow is intentionally discouraged upstream | Unmaintained | ~600 lines we own, covered by tests |

## 3. Decision

**Use a thin authentication layer built on Node.js built-in cryptography, inside the `identity` module. Do not adopt Better Auth,
Auth.js or Lucia.** (Reaffirmed by the owner on 18 November 2026, section 7.)

Rationale, honestly stated: the instruction is to prefer an established solution over custom code, and for most products that is right.
Here the approved architecture *already specifies* every behavioral requirement (hashed opaque sessions, idle/absolute expiry,
Postgres throttling, `auth_tokens`, RLS-compatible global identity tables, API-owned database access). Adopting a library would mean
overriding its storage, session format, hashing of stored tokens, throttling backend and adapter so they meet those requirements, which
produces **more custom integration code than the thin layer and weaker guarantees** (two session models, schema owned by a library
outside our migration and grant discipline). The security-critical primitives are not re-invented: they are the platform's own
(`crypto.scrypt`, `crypto.randomBytes`, `crypto.createHash`, `crypto.createHmac`, `crypto.timingSafeEqual`).

What stays library-grade: password hashing is scrypt N=2^17, r=8, p=1 (OWASP Password Storage Cheat Sheet), self-describing format with
`needsRehash` for parameter upgrades; tokens are 256-bit CSPRNG values and only SHA-256 hashes are stored; comparisons are constant time.

## 4. Design (normative for Phase 2)

- **Hashing:** `identity/password.ts` (scrypt). Min 10, max 128 characters; NFKC-normalized. Unknown accounts run a dummy verification.
- **Sessions:** cookie `__Host-nexus_session` in production (`Secure; HttpOnly; SameSite=Lax; Path=/`, no `Domain`), `nexus_session` on
  `http://localhost`. Idle 12 h (sliding, written at most once a minute), absolute 14 d. A new session (new token) on login, password change,
  and password reset; logout and revoke-all set `revoked_at`. A role change does NOT rotate sessions (see section 6).
- **CSRF:** every state-changing request needs (a) `Origin`, when present, equal to the configured web origin and (b) the header
  `X-Nexus-CSRF` equal to `HMAC-SHA256(NEXUS_SESSION_SECRET, rawSessionToken)` (stateless, rotates with the session). CORS stays disabled.
  The dashboard server (Next.js) is the only browser-facing origin and forwards cookie and CSRF header.
- **Verification and reset:** `auth_tokens` (24 h verify, 1 h reset), single use, hashed. Login, register, forgot-password and
  resend responses are uniform to prevent account enumeration. Sessions require a verified email.
- **Throttling:** `auth_throttle` counters by account (5 failures / 15 min) and IP (20 / 15 min) with exponential delay; accounts are delayed, never hard-locked.
- **Authorization:** platform ports `SessionResolver` (identity) and `MembershipResolver` (tenancy) feed `AuthGuard` and `OrgGuard`
  (`platform/authz.ts`). The organization in the URL is validated against membership read through RLS in user context; non-members get 404,
  members lacking the permission get 403. The permission matrix lives in `packages/shared/src/rbac.ts`.
- **Mailer:** `Mailer` port; Phase 2 ships a development mailer (logs the link and keeps an in-memory outbox for tests). Real delivery is decided in section 8 (D5-mail).
- **Google OAuth:** not in Phase 2 scope; `users.password_hash` is nullable so it can be added later without a migration.
- **Dev bypass removed:** `NEXUS_DEV_NO_AUTH` no longer exists in code. If it is set when `NODE_ENV=production` the API refuses to start.

## 5. Consequences

- We own ~600 lines of auth code; mitigated by the security test matrix (session expiry, rotation, CSRF, enumeration uniformity, throttling, privilege escalation).
- No third-party session format to migrate away from; adding OAuth or WebAuthn later means new credential types on the same `users`/`user_sessions` model.
- Revisit this ADR if requirements add SSO/SAML, passkeys or social login (an established library then becomes worth its integration cost); the full list of revisit triggers is in section 7.

## 6. Amendment (18 November 2026, Phase 2 closure review)

- **Role change does not rotate sessions.** The original text required rotation on role change. The implementation reads the role from `organization_members` on every request (`OrgGuard` to `MembershipResolver`), proven by `security-matrix.test.ts` (a role change or removal takes effect on the very next request), so a rotated token would add no security. Rotation remains on login, password change and reset.
- **Password policy:** minimum 10, maximum 128 characters (the code value; SECURITY.md previously said 12).
- **Review outcome:** the closure review (`docs/PHASE2-CLOSURE-REVIEW.md`) found no defect in the cryptographic and session primitives that justifies replacing this layer. Defects D1 to D5 are in the integration layer and are fixed in place (`docs/PHASE2-SECURITY-REMEDIATION.md`).

## 7. Owner decision (18 November 2026): keep the thin custom layer

**Decision.** Keep the thin custom layer under this ADR. Do **not** migrate to Better Auth or Auth.js. Keep the existing interfaces (`SessionResolver`, `MembershipResolver`, `Mailer`, the `identity` public index) and the security primitives (scrypt, 256-bit hashed tokens, per-session HMAC CSRF, Postgres throttling).

**What we own (and must keep tested).**

| Area | We own | Where proven |
|---|---|---|
| Password hashing and parameter upgrades | scrypt parameters, format, `needsRehash`, dummy verification for unknown accounts | `identity` unit tests |
| Session lifecycle | token generation, hash-only storage, idle/absolute expiry, rotation rules, revoke-all, cookie attributes | `security-matrix.test.ts` |
| CSRF | Origin allow-list and per-session HMAC header | `security-matrix.test.ts` |
| Verification, reset and invitation tokens | single-use hashed `auth_tokens`, expiry, uniform responses | identity tests, Phase 2.1 D2 tests |
| Throttling and abuse resistance | Postgres counters, delays, attempt reservation, hash concurrency limit | Phase 2.1 D3/D4 tests |
| Client-IP attribution | trusted-proxy rules and the dashboard-to-API vouching header | Phase 2.1 D1 tests |
| Mail delivery adapter | SMTP transport behind the `Mailer` port | Phase 2.1 mail tests |
| Authorization | guards, RBAC matrix, membership resolution | generated route-by-role matrix |

**What a library would have given us.** A larger body of battle-tested edge-case handling (account-linking flows, OAuth/OIDC providers, passkey and TOTP plugins, an OTP flow, built-in email-verification plumbing), community scrutiny of the session and CSRF code, and less first-party code to review. These are real benefits. They are outweighed here because adopting a library would require overriding its schema, session format, token hashing, throttling backend and adapter to match requirements the architecture already fixes (section 3), leaving two session models and library-owned tables outside our migration and grant discipline. The Phase 2 review (D1 to D5) found defects in integration code that a library would not have prevented (IP propagation across the web-to-API hop, our own RLS-aware schema, our own throttle store).

**Trade-offs accepted.** Ownership of roughly 600 lines of security-critical code plus the Phase 2.1 additions; no free upgrades for new attack classes; no ready-made social login or MFA. Mitigations: primitives come from `node:crypto`; behavior is specified here and in `SECURITY.md`; the security test matrix is a merge gate; an external review is planned in Phase 7 (OWASP ASVS selected levels).

**Revisit triggers (any one reopens this decision).** (1) A requirement for SSO/SAML, OIDC login, social login or SCIM. (2) A requirement for passkeys/WebAuthn or MFA beyond what a small bounded addition can deliver (a TOTP step would be a bounded addition; passkeys would not). (3) The Phase 7 external review or a security incident attributes a defect to the custom layer that a maintained library would have prevented. (4) Auth-related code exceeds roughly 1,500 lines or needs a second developer's regular attention. (5) A library gains first-class support for the external-database, hashed-token and Postgres-RLS requirements without schema override.

## 8. Phase 2.1 design changes (decided 18 November 2026; implementation status recorded in `docs/PHASE2-SECURITY-REMEDIATION.md`)

These are **Phase 2.1** changes. They are decided designs, not implemented behavior: do not describe any of them as implemented until the lead confirms it in `docs/PHASE2-SECURITY-REMEDIATION.md`.

**D1. Client IP propagation (Phase 2.1).**
- The dashboard (Next.js server) calls the API server to server. It sends `X-Nexus-Proxy-Auth` (value `NEXUS_PROXY_SECRET`) and `X-Nexus-Client-IP` (the browser address it resolved).
- The API resolves the client address in `platform/client-ip.ts`: if `X-Nexus-Proxy-Auth` matches `NEXUS_PROXY_SECRET` (constant-time compare) the `X-Nexus-Client-IP` value is used, otherwise the address comes from Express `req.ip`, which honors `NEXUS_TRUST_PROXY` hops (integer 0 to 5, default 0). Controllers and services use the resolved value (`req.clientIp`), never `req.ip` directly.
- A caller with no attributable address gets account-level throttling only (no per-IP key is invented, and no shared "unknown" bucket).
- Web side: `NEXUS_WEB_TRUST_PROXY` defines how many hops of the platform's forwarding header the web server trusts when it derives the browser address; the default trusts none.
- Production requires `NEXUS_PROXY_SECRET` of at least 32 characters (startup fails otherwise).

**D2. Account-takeover defence for registration (Phase 2.1).**
- An **unverified account never holds a usable credential**: it cannot log in with any password until verification.
- Every registration stores the password hash it was submitted with as a **pending credential bound to that registration's verification token** (new column `auth_tokens.pending_password_hash`, migration 0005).
- `POST /auth/verify-email` takes `{ token, password }`; verification succeeds only if the password matches the pending hash bound to the token, so the verifier proves they own the password chosen at that registration. The password is hashed through the same limiter as other hashing (D3).
- The **newest registration invalidates older verification tokens and their pending credentials** for that address.
- **Verification revokes all sessions and all other tokens** of the account.
- **A verified account is never modified by a register call** (it receives the uniform response and an "account exists" mail only).

**D3. Throttle and token checks before hashing; process-wide hash limiter (Phase 2.1).** Registration, reset and verification check throttle state and token validity before any scrypt work. A process-wide password-hash concurrency limiter (maximum 2 concurrent hashes, bounded queue) protects memory and latency; when the queue is full the API answers `503` with `Retry-After`.

**D4. Atomic attempt reservation (Phase 2.1).** Login reserves an attempt with a single `INSERT ... ON CONFLICT DO UPDATE ... RETURNING` before hashing and releases it on success, so parallel wrong-password attempts cannot exceed the per-account budget.

**D5. Open-redirect and scanner safety in the web layer (Phase 2.1).**
- The post-login `next` parameter is validated as a strict **same-origin relative path** (reject control characters, backslashes, protocol-relative and encoded variants; parse against the app origin and require the same origin).
- The `/verify-email` page no longer consumes the token on GET. It renders an explicit confirm form (the verifier enters the password, D2) and consumes the token only on submit, so link scanners and prefetchers cannot burn it.

**Real email delivery (Phase 2.1).**
- SMTP via `nodemailer` (exact version pinned, at least two weeks old at the time of pinning) behind the existing `Mailer` port. Invitations use the same port.
- Environment: `NEXUS_MAIL_TRANSPORT`, `NEXUS_SMTP_HOST`, `NEXUS_SMTP_PORT`, `NEXUS_SMTP_SECURE`, `NEXUS_SMTP_USER`, `NEXUS_SMTP_PASSWORD`, `NEXUS_MAIL_FROM`.
- **Production refuses to start** without a complete, TLS-protected SMTP configuration. Links and tokens are never logged when a real transport is configured.

**Session rotation policy (Phase 2.1, records the section 6 behavior as final).** Sessions rotate on login, password change and password reset. A role change does **not** rotate sessions because the role is read from membership on every request; access changes apply on the next request, proven by tests. Removal from an organization takes effect on the next request.

**Per-IP ingestion protection (Phase 2.1).** A pre-authentication per-IP token bucket and a failed-authentication budget protect the ingestion path (bounded memory, IPv6 aggregated to /64, configuration `NEXUS_INGEST_IP_*`). The address comes from the same `platform/client-ip.ts` resolution (ingestion has no vouching header; it relies on `NEXUS_TRUST_PROXY`). Details and acceptance criteria: `docs/PHASE2-SECURITY-REMEDIATION.md`.

**Consequences of section 8.** One migration (0005, `auth_tokens.pending_password_hash`), one new runtime dependency (`nodemailer`, pinned), three new secrets/config groups (`NEXUS_PROXY_SECRET`, `NEXUS_MAIL_*`/`NEXUS_SMTP_*`, `NEXUS_INGEST_IP_*`), and a changed verify-email contract (`{token, password}`) that the web page and tests must follow.
