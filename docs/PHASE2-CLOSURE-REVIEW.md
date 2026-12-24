# Phase 2 Closure Review

Date: 18 November 2026. Scope: brief Parts 1 and 2 (closure mapping, authentication review). Remediation plan: `docs/PHASE2-SECURITY-REMEDIATION.md`. Nothing was changed in application code by this review; documentation corrections applied are listed in section 4.

## 1. Summary

- Phase 2 is implemented and verified, but **not ready for external users**: the authentication review found five integration-layer defects (D1 to D5), two of which (D1, D2) are exploitable by an unauthenticated stranger, plus the missing real mail provider.
- **No defect justifies replacing the custom authentication layer.** The cryptographic and session primitives (scrypt parameters, token generation and hashing, expiry and revocation, CSRF derivation, one-time tokens, membership and RLS authorization) were checked and are sound. All defects are fixable in place.
- ADR-008 chose a thin custom layer where the brief said "prefer an established solution". It is an accepted departure that **needs the owner's explicit sign-off** (section 3.1).
- The repository has **no git commits** (the baseline and Phase 2 commits were removed at the owner's request). The request text citing commit `b0707e0` is outdated; the report no longer mentions commits as a state.

## 2. Verification measured during this review (working tree, 18 November 2026)

| Check | Result |
|---|---|
| `@nexus/api` | 287 passed (14 files) |
| `@nexus/web` | 21 passed |
| `@nexus-monitor/node` (SDK) | 31 passed |
| `@nexus/shared` | 18 passed |
| `@nexus/database` | 31 passed |
| Typecheck | 0 errors |
| Module-boundary lint | no violations (80 modules, 288 dependencies) |
| Real e2e | 23/23 (run earlier the same day, same code) |

These match the numbers in the review request (SDK 31, shared 18, database 31, API 287, web 21).

## 3. Decisions the owner must confirm

1. **Custom authentication instead of an established library** (brief Step 1). Rationale and risks: section 6 below and ADR-008. Alternative if rejected: Better Auth behind the same ports, accepting the integration cost described in ADR-008.
2. **Role change does not rotate sessions.** ADR-008 and SECURITY.md said it did; the code reads the role per request, so rotation adds nothing. Docs were amended (ADR-008 section 6). Confirm.
3. **Fix D1 to D5 before Phase 3 starts** (recommended; they are small and sit on the paths Phase 3 builds on). Not done yet because the review brief says not to expand scope silently.

## 4. Documentation corrections applied

- `docs/PHASE2-REPORT.md` rewritten: steps now follow the brief's numbering 0 to 7, measured test counts, no commit claims, no stale `FILL` markers, no claim that `.env` still holds the dev bypass, limitations list completed and linked to D1 to D5.
- `docs/adr/ADR-008-authentication.md`: sessions rotate on login, password change and reset, not on role change; password policy 10 to 128; review outcome (section 6).
- `docs/SECURITY.md`: same rotation wording; password minimum; header no longer says nothing is implemented.
- `docs/PHASE2-PLAN.md`: stale baseline-commit reference removed.
- Not corrected here (belongs to the fixes): stale "GAP"/"BUG" comments in `security-matrix.test.ts` and the "not wired" comment in `identity/purge.ts`; both are code files.

---

# Part 1: Mapping of the report to the original brief

## Part 1: Phase 2 closure mapping (brief steps 0-7 vs delivered work)

Method: each brief step is mapped to code, tests and docs inspected in the working tree on 18 November 2026. Test and run counts are **not** restated here: wherever a number is needed it is measured in section 2 (the lead inserts measured values). Status values: Done / Partial / Gap.

Repository state (verified): `.git` exists with **no commits and no branch refs** (`git log` fails with "does not have any commits yet"; `git ls-files` is empty; `git count-objects` reports 191 leftover objects, consistent with the baseline commit having been created and then undone). There are no commits in this repo, so any document saying "committed" or citing `b0707e0`, `01c2281` or `18c60f7` is outdated (section B). Hash search result: `18c60f7` appears in `docs/PHASE2-PLAN.md` line 3, `01c2281` in `docs/PHASE2-REPORT.md` line 13, and `b0707e0` appears nowhere in `docs/`, `.claude/`, `apps/`, `packages/` or `tools/`.

### A. Step-by-step mapping

| Brief step | Delivered (file evidence) | Status | Departure / weak evidence |
|---|---|---|---|
| 0 Protect the milestone | `.git` initialised; `.gitignore` excludes `node_modules/`, `dist/`, `.next/`, `.env`, `.env.*` (keeps `!.env.example`), `*.pem`, `*.key`, DB files, logs, `spikes/*/fixtures/`. Spike reports preserved in `docs/technical-validation/` (S-1, S-2, S-3, S-5, S-6, S-7, REPOSITORY-AUDIT, ARCHITECTURE-DECISIONS) and `spikes/` (s1..s8). Original PRD kept at `docs/archive/nexus-prd-v1.0.original.md`. No remote in `git config --local`. | Partial | The baseline commit was made, then **deliberately undone at the user's request**; the tree is uncommitted. "Verify staged files before committing" cannot be evidenced from the current state (nothing staged, nothing committed). `.gitignore` excludes `spikes/*/fixtures/`, so generated spike fixtures are not protected by git (reports are). Stale hashes remain in `docs/PHASE2-PLAN.md` and `docs/PHASE2-REPORT.md`. |
| 1 Authentication architecture | `docs/adr/ADR-008-authentication.md` written before implementation (17 Nov); compares Better Auth, Auth.js, Lucia and a thin layer on `node:crypto`. Implemented in `apps/api/src/modules/identity/` (`password.ts` scrypt, `auth.service.ts` sessions/tokens/cookies, `throttle.service.ts`, `mailer.ts`, `session.resolver.ts`); per-session HMAC CSRF plus Origin check; `__Host-` cookie in production (`auth.service.ts`, `apps/web/lib/cookies.ts`); recovery via hashed single-use `auth_tokens`. Email/password only; no Google OAuth (`password_hash` nullable for later). | Done (with departure) | **Departure:** the brief said prefer an established library over custom code; ADR-008 chose a thin custom layer (`identity/` is 642 lines including mailer and purge; the ADR says about 600). The ADR argues this honestly (library would need its storage, session format, hashing and throttling overridden), but the libraries were judged costly, not incompatible (Better Auth is "possible"). Treat as an accepted deviation that needs owner sign-off. Internal conflict: ADR-008 and `password.ts` (`PASSWORD_MIN = 10`) say minimum 10; `SECURITY.md` section 3 says minimum 12. |
| 2 Organization and membership | `tenancy/` module: `organizations.service.ts` (create/list/get/update/delete, `activate` = switching), `members.service.ts` (list, role change, remove, leave, ownership transfer, last-owner lock), `invitations.service.ts` (create/list/revoke/accept; hashed token, 7-day expiry, verified-email match, single-use claim), `membership.resolver.ts` (membership read in user context under RLS; org id from the path validated against membership, never from the body). Tests: `tenancy*.test.ts`, `security-matrix*.test.ts`. | Done | Invitation delivery is only a logging notifier (`tenancy/notifier.ts`): invitations are not deliverable by email in any real environment. Org switching is a server-side `activate`; no client org id is trusted (verified in the resolver). |
| 3 RBAC | `packages/shared/src/rbac.ts` (viewer < engineer < admin < owner, 18 permissions, `canManageMember`); controllers use `@OrgScoped(permission)` (`platform/authz.ts`); services re-check hierarchy (`members.service.ts`). Matrix documented in `SECURITY.md` 4.1. Tests: `security-matrix.test.ts` (route table completeness, route x role x own/other org, privilege escalation), `catalog-api-keys.test.ts` role matrix. | Done (two caveats) | `incident.read` and `incident.manage` exist in the matrix but **there is no incident feature** (no controller or service; "incident" occurs only in `authz.ts` and `purge.ts`), so brief item "incident management" has a permission but no enforcement point. A role change does **not** rotate the affected user's sessions although ADR-008 section 4 and `SECURITY.md` 3 say it does (`members.service.ts` never touches `user_sessions`). Privileges still change immediately because the role is read from `organization_members` on every request. |
| 4 Dashboard security | `NEXUS_DEV_NO_AUTH` removed: it appears only in `platform/config.ts` (startup error in production), a `main.ts` comment, tests and `tools/e2e/run.mjs`; no code path serves tenant data without a session. `apps/web/middleware.ts` redirects unauthenticated users. Expired/idle sessions: `identity.test.ts` "session lifetime" (idle 12 h, absolute 14 d). Cross-tenant and viewer enforcement: `security-matrix*.test.ts` and e2e checks (unauthenticated 401, 307 to `/login`, cross-org 404, viewer 403 on key/project creation). Production refusal of dev bypass, short secret and non-https origin: `config.ts`, `security-matrix-audit.test.ts` "startup safety". | Done | A stale compiled `apps/api/dist/modules/platform/config.d.ts` mentions the variable in a comment only (build artefact). E2E needs a second production-mode API because `next start` forces `__Host-` cookies (documented). The current `.env` has no `NEXUS_DEV_NO_AUTH` line (grep), so the report's statement that it still does is outdated. |
| 5 Ingestion production safety | `ingest/admission.service.ts`, `token-buckets.ts`, `quota-limits.ts`, `usage-meter.ts`, `admission.config.ts`, `ingest-health.controller.ts`: per-credential request gate, per-project and per-org event buckets, monthly quota (`quotas`/`usage_counters`), in-flight cap, pool-pressure 503, queue high-water 429 with hysteresis, `Retry-After` and `RateLimit-*` headers, aggregate health endpoint. API-key cache review: `docs/API-KEY-REVOCATION-REVIEW.md` and `catalog/api-key.service.ts` (30 s TTL, 5 s negative TTL, LRU cap 10,000, `invalidate()` after revoke/archive/rotate/create). Tests: `ingest-safety.test.ts`, `catalog-api-keys.test.ts`. | Partial | All admission state is **per process** (U-2): limits are up to N times higher with N instances; revocation on other instances takes up to 30 s; no per-IP gate for unauthenticated ingestion; queue depth is exposed on a metrics endpoint (404 in production unless a token is set) with no alerting. Month rollover test proves only that the gate opens on a fake clock (single instance, one quota). Org soft-delete does not call `invalidate()`. These are documented limitations, not closed items. |
| 6 Idempotency retention | `docs/IDEMPOTENCY-RETENTION.md`; `telemetry/idempotency-retention.ts` (purge job), migration `0004_idempotency_retention.sql` (SECURITY DEFINER `purge_ingest_idempotency`, 72 h floor also in the DB), `worker.service.ts` wiring; SDK retry horizon derived from `packages/sdk-node/src/{client,transport}.ts`. Tests: `idempotency-retention.test.ts` (document lists concurrent-ingestion and expired-key-processed-as-new cases). | Done | The 72 h figure is bound by inbox retention, not the SDK horizon (the doc says so). The 265 s horizon, 150 bytes/row and 26 GB estimates are derived, not measured. Not re-run by this review. |
| 7 Audit and security testing | Auth events (register, verify, login success/failure/throttled, logout, logout-all, session revoke, password reset/change) go to `auth_events` (`identity/auth.service.ts` `event(...)`). Membership, role, ownership, invitation, org, project and API-key actions go to `audit_logs` via `recordAudit` inside the same transaction (`platform/audit.ts`; verified actions: `member.role_changed`, `member.removed`, `member.left`, `org.ownership_transferred`, `invitation.created/accepted/revoked`, `api_key.created/revoked/rotated`, `project.created/updated/archived`, `org.created/updated/deleted`). Append-only for runtime roles: `security-matrix-audit.test.ts`. Test files exist for cross-tenant, privilege escalation, session expiry, invitation abuse (`tenancy-invitations.test.ts`), API-key revocation, rate limit, quota, queue overload (`ingest-safety.test.ts`), idempotency cleanup. | Done (split storage) | Login/logout live in `auth_events`, **not** `audit_logs`; the `audit.read` API serves only `audit_logs`, so admins cannot see login/logout through the product. No test asserts session rotation on role change (behaviour absent). Counts: measured in section 2. |

### B. Inaccuracies in `docs/PHASE2-REPORT.md` (and sibling docs)

Numbering and structure
1. Report section 1 numbers deliverables 0-7 by **workstream**, not by the brief: report "Step 0" is the foundation (brief step 0 is protecting the milestone); "Step 3" is catalog/dashboard API (brief step 3 is RBAC); "Step 4" is ingestion safety (brief 4 is dashboard security, ingestion is brief 5); "Step 5" is idempotency (brief 6); "Step 6" is web dashboard auth (brief 4); "Step 7" is the test suite (brief 7 also covers audit). Brief step 1's ADR and brief step 3's RBAC have no row of their own. An unresolved `FILL: the lead should align the numbering with the brief` remains in the text. Use section A as the corrected mapping.
2. The report never states the brief step 0 outcome and never mentions that the baseline commit was undone.

Commits (all outdated: there are no commits)
3. Report section 1, "Step 0" row: "Commit `01c2281`" is false for the current repo.
4. `docs/PHASE2-PLAN.md` line 3: "commit after baseline `18c60f7`" is outdated (its rule 10 "Do not commit, do not push" is current). `b0707e0` was not found in any file.
5. Any "committed" wording about project state must become "uncommitted working tree". (Other hits for "committed" in `docs/` are unrelated: SDK-SPEC "durably committed", SECURITY.md "lockfile committed" as a CI design rule, ADR-004 outbox.)

Claims not backed or contradicted by code
6. Identity row lists "session rotation": true for login, password change and reset (`auth.service.ts` around lines 157, 224, 252) but **not for role change**; ADR-008 section 4 and `SECURITY.md` 3 state rotation on role change. Not listed under report "Known limitations".
7. Known limitations omit: no session rotation on role change; no incident feature behind `incident.*` permissions; invitation accept has no throttling; org delete does not invalidate the API-key cache; auth events not readable through the audit API.
8. Section 2.1 caveat and section 5: "developer `.env` still contains `NEXUS_DEV_NO_AUTH=true`": the current `.env` has no such line (grep). Outdated.
9. Ingestion row "Acknowledged data never dropped": design claim backed by ADR-004 and tests, but usage counters can lose up to one flush interval (2 s) on a hard crash (`usage-meter.ts` header comment), so quota accounting is not loss-free; the report implies it is.
10. "12 ms observed" (e2e check 7) is a runtime measurement not reproducible from the repo; indicative only.
11. `SECURITY.md` header still says "nothing is implemented in the product yet" and "Draft v0" while sections 3, 4.1 and 4.3 describe implemented behaviour; its password minimum (12) conflicts with ADR-008/`password.ts` (10).
12. Report section 5 treats a real mail provider as a Phase 3 prerequisite; `SECURITY.md` 4.3 says "before production". Without it, verification and invitation emails cannot be delivered outside development, so external users cannot onboard: this is stronger than a prerequisite (see `PHASE2-SECURITY-REMEDIATION.md`).

Test counts and measurements (all measured in section 2)
13. Section 2.2: `@nexus/api` "287 passed", `@nexus/web` "21", "31 + 31 + 18 passed (sdk-node, shared, database)" (the parenthetical order is reversed relative to the sequence, and the label is inconsistent with the row name), "80 modules" from boundaries, `pnpm typecheck` "0 errors": none can be verified from files. Replace each with measured in section 2. The `pnpm e2e` row repeats "(F2 run)" and the date redundantly.
14. `docs/INGEST-ADMISSION.md` ("20 ingest-safety tests; 55 with ingest and worker suites", i.e. 20 + 22 + 13) and equivalent counts in other docs: measured in section 2.
15. E2E: `tools/e2e/run.mjs` contains 23 statically distinct `check(...)` calls, and the report's 14 Phase 1 plus 9 new split matches that static structure. Pass/fail is a run result: measured in section 2.
16. "Status: complete; numbers from the final full run on 18 November 2026": cannot be tied to a code state because there are no commits. If numbers are re-measured, record a timestamp and a file-tree fingerprint.

### C. Honest departures from the brief (summary)

- Step 0: baseline commit made then undone at the user's request; the repo has no commits.
- Step 1: thin custom layer instead of an established library (ADR-008).
- Step 3: incident permissions defined, no incident feature.
- Steps 1/3: session rotation on role change specified, not implemented.
- Step 5: single-instance approximations (U-2), no per-IP gate, 30 s revocation window on other instances.
- Step 7: auth events stored in `auth_events`, outside the admin-readable audit API.
- Weak evidence: quota rollover (fake clock only), retention sizing (derived), all numeric counts (not verified here).


---

# Part 2: Authentication review

## Part 2 (Phase 2) custom authentication: independent security review

Reviewer stance: skeptical, code-first. Docs and test names were not trusted; every verdict below cites code read in this review.
Paths are relative to the repo root. `AS` = `apps/api/src/modules/identity/auth.service.ts`. Read-only review: no code or other docs were changed.
One micro-benchmark (scrypt timing) and one predicate check (`safeNext`) were run in a scratch shell; results are quoted where used.

Verdict scale: OK / Concern / Defect. Severity: Low / Medium / High (production-readiness impact for this product, not CVSS).

### 0. Summary

| # | Area | Verdict | Severity |
|---|---|---|---|
| 1 | Password hashing (parameters, NFKC, salt, rehash, dummy verify) | OK | |
| 1b | Unthrottled scrypt on `register` and `reset-password`; thread-pool/memory DoS | Defect | Medium |
| 2 | Session token generation and hashing | OK | |
| 3 | Session expiry, sliding, revocation, disabled user | OK (minor notes) | Low |
| 4 | CSRF layers | OK (relies on topology, see 4.3) | Low |
| 5 | Email verification | OK; GET consumption Concern | Low |
| 5b | Pre-registration account hijack (register on existing unverified email) | Defect | Medium-High |
| 6 | Password reset | OK; timing and mail-suppression Concerns | Low-Medium |
| 7 | Login throttling: global IP key behind the Next.js BFF | Defect | High (availability) |
| 7b | Throttle check-then-hash race (parallel guesses) | Defect | Medium |
| 7c | Victim lockout by attacker; unbounded `auth_events` growth | Concern | Medium / Low |
| 8 | Cookies | OK; env split Concern | Low |
| 9 | Org membership authorization | OK | |
| 10 | Role change vs sessions (docs wrong, code safe) | OK (docs Defect) | Low |
| 11a | `safeNext` open-redirect bypass with TAB | Defect | Medium |
| 11b | Other findings (logging, headers, mailer, docs drift) | Concern | Low |

No defect is in a cryptographic or session primitive. Every demonstrated defect sits in the integration layer (BFF, throttling, register
flow, redirect helper) and is fixable in place. See section 13 for the replace-or-keep verdict.

### 1. Password hashing

- **OK** Parameters `identity/password.ts:4-8`: scrypt N=2^17, r=8, p=1, 64-byte key, 16-byte random salt (`:18`), `maxmem` 256 MiB. This is one of the
  OWASP-listed scrypt configurations. Output is self-describing (`:20`).
- **OK** NFKC is applied inside the single `scrypt()` wrapper (`:14`), so hash and verify can never diverge. No trimming, no truncation.
- **OK** Length bounds: new passwords 10..128 UTF-16 units (`:10-11,46-47`; controller `auth.controller.ts:11`); login/change accept up to 1024
  (`:17,19`). scrypt cost is independent of password length apart from a linear PBKDF2 prehash; 1 KiB is harmless. Body is capped at 16 KiB (`body.ts:5`).
  NFKC expansion of a 128-unit input is bounded (x18 worst case).
- **OK** Verify is constant-time (`:35`), stored params are bounded (`h.n > 2**20` rejected, `:33`; memory also capped by `maxmem`, a malformed
  row can only throw, never allocate GBs). `needsRehash` (`:39`) is exercised by the test at `identity.test.ts:369`. Rehash occurs only after
  verified login (`AS:153`).
- **Concern (Low)** `dummyVerify` (`:43`) lazily hashes on first use, so the first unknown-account login after process start costs about 2x:
  a one-off timing signal. Pre-compute at boot. During a parameter migration, legacy-param accounts verify faster than the dummy (current params).
- **Concern (Low)** No breached-password check (documented P1). SECURITY.md says minimum 12; code, ADR and web form say 10 (`:10`). Docs drift.
- **Defect (Medium) DoS: hashing runs before any throttle on two unauthenticated endpoints.**
  - `register`: `const hash = await hashPassword(...)` at `AS:85` precedes `allowMail` at `AS:86`; the hash is "always paid" by design (timing) but
    there is no per-IP or global gate in front of it. `reset-password`: `hashPassword` at `AS:214` precedes the token lookup at `AS:217`, so a
    garbage token still costs a full hash.
  - Login is the only unauthenticated path where throttling precedes hashing (`AS:133` before `:146-147`), and that gate is itself broken (section 7).
  - Measured (this workstation, Node 24, `scrypt` N=2^17,r=8,p=1): 1 hash = 331 ms; 16 parallel hashes finish in 1793 ms total (about 9 hashes/s;
    libuv pool = 4 threads, `UV_THREADPOOL_SIZE` is not set anywhere in the repo). The pool executes 4 at a time at about 128 MiB each, so
    steady-state transient memory is about 4 x 134 MiB = about 540 MiB regardless of queue length (`maxmem` 256 MiB is a per-call cap, not a global one).
  - Effect: the event loop is NOT blocked (async scrypt), and ingestion is unaffected by the pool (`ingest/body.ts:32` uses `gunzipSync`; `pg`
    uses sockets). But about 10 requests/s of `POST /auth/register` or `/auth/reset-password` keeps all four pool threads busy; every legitimate
    login/register/reset queues behind them (latency grows with queue depth, no shedding), and the process needs about 0.6 GiB headroom, which an
    undersized container limit turns into an OOM kill (all products share one API process).
  - Reproduction reasoning: send 50 req/s of valid-shape bodies `{email:<random>,password:<10+ chars>,name:"x"}` to `/api/v1/auth/register`. Every request
    reaches `AS:85`. Nothing in code limits this; SECURITY.md 4.3 pushes rate limiting to the proxy/WAF only for ingestion, not for auth.
  - Fix: gate before hashing (per-IP counter, cheap), cap in-flight hashes with a semaphore returning 503/429 beyond N queued, check the reset
    token cheaply (SELECT) before hashing, and for register compute the dummy hash only when needed.

### 2. Session token generation and hashing

- **OK** `security.ts:4`: 32 bytes of `randomBytes`, base64url (256-bit). Stored as SHA-256 only (`:7`; `user_sessions.token_hash bytea UNIQUE`,
  migration `0003:21`). A fast hash is correct for 256-bit CSPRNG input. Lookup is an indexed equality on the hash, so no timing oracle on the token.
- **OK** Resolver bounds raw length 20..200 (`session.resolver.ts:21`). `readCookie` (`security.ts:19-30`) takes the first match, linear parse, no regex,
  so no ReDoS; `__Host-` prevents cookie tossing from subdomains in production.
- **Concern (Low)** Login never revokes the previous session of the same browser (`AS:154-159`); old rows stay valid until expiry. Not fixation (tokens are
  server-minted) but orphan sessions accumulate (`listSessions` caps at 100, `AS:184`).

### 3. Session lifetime, sliding, revocation, disabled user

- **OK** Idle 12 h and absolute 14 d are enforced in code (`session.resolver.ts:28`), revoked and disabled users are excluded in SQL (`:25`).
  Slide at most once a minute and clamped to the absolute limit (`:29-31`). `logout` and `logout-all` set `revoked_at` and clear the cookie (`AS:165-178`).
  Password reset and change revoke all sessions (`AS:224,252`); change-password issues a fresh session in the same transaction (`AS:253`).
  Tests: `identity.test.ts:199-247`, `security-matrix.test.ts:270-303` (real DB, all session routes).
- **Concern (Low)** The slide UPDATE swallows errors (`:31 .catch(() => undefined)`), which is the right availability trade-off but invisible; add a counter/log.
- **Concern (Low)** Disabling a user has no endpoint yet; the SQL filter is proven only by a test that flips the column directly.

### 4. CSRF

- **4.1 OK** Token = HMAC-SHA256(server secret, "csrf:" + raw session token) (`security.ts:10`), stateless, rotates with the session, compared with
  `safeEqual` (`:12-16`, constant time, length leak only). Required on POST/PUT/PATCH/DELETE (`authz.ts:43,57-62`). Production refuses a short/default secret
  (`config.ts:27`). Honest note: the HMAC adds little beyond "cross-site code cannot read it"; the secret's only job is to bind the value to the token.
- **4.2 OK** `Origin` is checked only when present (`authz.ts:59`); an absent Origin falls through to the header check. That is acceptable because the CSRF
  header is mandatory and cannot be sent cross-site without CORS (disabled: no `enableCors` anywhere in `apps/api/src`).
- **4.3 Concern (Low)** The API-side Origin check is effectively inert in the real topology: the Next server calls the API server-to-server with no Origin
  (`apps/web/lib/api-core.ts:19-27`). The browser-facing protection is the web layer: `assertSameOrigin` requires Origin and rejects a missing one
  (`web/lib/origin.ts:5`, `server.ts:19-26`, called by `sessionMutate`/`publicPost`), plus Next's built-in server-action origin check. This works but
  means the API must never be browser-reachable on a shared cookie scope; document that as an invariant (ADR-008 only says "CORS stays disabled").
- **4.4 Unauthenticated mutating routes (login/register/forgot/reset/resend/verify):** no CSRF token and no Origin check at the API. What protects them:
  `readJson` demands `Content-Type: application/json` (`body.ts:10`), which a cross-site HTML form cannot send and a cross-site `fetch` can only send after a
  CORS preflight that the API fails. At the web layer `publicPost` enforces same-origin. Login CSRF (forcing a victim into the attacker's session) is therefore
  blocked by two independent mechanisms. **OK**, but it hinges on the content-type check; add a regression test (none exists for a cross-origin login attempt).
- **4.5 SameSite=Lax:** cookie is not sent on cross-site POST/fetch; it is sent on top-level cross-site GET navigations. No GET mutates state (only
  `GET /auth/me` slides the idle window). Same-site sibling subdomains bypass Lax; mitigated by `__Host-` + the CSRF header. **OK.**

### 5. Email verification

- **OK** 256-bit token, SHA-256 stored (`AS:62-68`), 24 h TTL, single use via atomic `UPDATE ... WHERE used_at IS NULL AND expires_at > now RETURNING`
  (`AS:113-116`), user flag set in the same transaction, one uniform error (`AS:19`). Re-issue supersedes older unused tokens (`AS:64`). Tested
  (`identity.test.ts:270-297`).
- **Concern (Low)** API is POST-only (good), but the dashboard consumes the token on GET page load (`apps/web/app/verify-email/page.tsx:13`). A mail
  scanner/prefetcher burns it; the user sees "invalid or expired". SECURITY.md 4.3 already admits it. Cheap fix: GET renders a confirm button that POSTs.
  The reset page does not have this problem (`reset-password/page.tsx` only renders a form).
- **Defect (Medium-High) pre-registration account hijack (pre-hijacking).**
  - Code: `register` for an existing UNVERIFIED address discards the submitted password and just re-sends a verification mail for the existing row
    (`AS:88-94`, `hash` computed at `:85` is unused on that branch).
  - Reproduction reasoning: (1) attacker registers `victim@example.com` with password P_a (row created, unverified, hash of P_a, `AS:100`). (2) Victim later
    registers the same address with their own password P_v; response is uniform 202 and a verification mail is sent for the ATTACKER's row. (3) Victim clicks the
    link: `verifyEmail` sets `email_verified_at` (`AS:117`); the stored hash is still P_a. (4) Attacker logs in with P_a (`AS:147-153` passes) and owns an account
    the victim now believes is theirs; anything the victim then creates (organization, projects, API keys, invitations accepted) is reachable by the attacker
    until the victim notices that their own password fails and uses "forgot password" (reset revokes all sessions, `AS:224`). The same applies to an
    invitation sent to the victim's email: the victim accepts into the attacker-controlled account.
  - Not covered by any test (`identity.test.ts:94-125` only tests the verified-exists branch).
  - Fix (one of): on register for an unverified existing address overwrite `password_hash`/`name` with the newest submission (last registrant before
    verification wins) and revoke prior unused tokens; or delete unverified rows older than N hours; or set the password only at verification time.

### 6. Password reset

- **OK** Enumeration: forgot-password returns 202 for unknown, disabled and unverified alike (`AS:198-209`; controller `auth.controller.ts:92-96`).
  Single use and supersession: `issueToken` marks earlier tokens used (`AS:64`); `resetPassword` consumes atomically and marks every other reset token used
  (`AS:217-223`); all sessions revoked (`AS:224`); password-change confirmation mail (`AS:258`). 1 h TTL. Tested (`identity.test.ts:298-321`).
- **Concern (Low-Medium) timing oracle:** an existing account does a DB transaction plus `await mailer.send` (`AS:202-208`); an unknown address returns
  immediately (`AS:201`). With DevMailer the difference is small; with a real SMTP/API provider it becomes tens to hundreds of ms and is distinguishable.
  The same is true of `register` (existing branch sends mail inline, `AS:91-93`). Fix: enqueue the mail (pg-boss is already present) and return.
- **Concern (Medium) reset/verify suppression:** `allowMail` increments counters even while blocked (`throttle.service.ts:61-66`), keyed by account (5 per 15 min)
  and IP (30 per 15 min), and the response stays 202. An attacker who posts 5+ forgot-password requests for a victim email makes the victim's own reset request
  silently produce no mail, for up to 15 min and renewable. Mail bombing is bounded at 5 mails/15 min/address. Combined with defect 7a (global IP key) this
  becomes site-wide.
- **Concern (Low)** `resetPassword` does not check `disabled_at` (`AS:222`): a token issued before disabling still sets a password and verifies the email;
  login still refuses (`AS:148`). Add the check for hygiene.
- **Concern (Low)** Reset verifies an unverified account (`AS:222`). Reasonable (mail proves control) and it incidentally limits defect 5b, but it also means
  token supersession by an attacker's repeated register calls (`AS:93`) can invalidate the victim's verification mail.

### 7. Login throttling

- **OK in design:** accounts delayed with exponential backoff capped at 15 min, never locked (`throttle.service.ts:12-13,43-46`); success clears the account
  key (`AS:160`); atomic upsert for the counter itself (`:37-41`); purge of expired rows is wired into the worker (`worker.service.ts:66`; the comment in
  `purge.ts:8` saying "not wired" is stale).
- **Defect (High, availability) the IP key is the web server's address for every user.**
  - Code: the IP comes from `req.ip` (`auth.controller.ts:24`). All dashboard traffic reaches the API as one server-to-server connection from the Next
    process (`web/lib/api-core.ts:19-27` sends no `X-Forwarded-For`, `server.ts` never adds one). `NEXUS_TRUST_PROXY` (`bootstrap.ts:12-13`) cannot help: it only
    trusts an XFF header that the web tier never sets. So `ip:<web-server-address>` is a single global key (`throttle.service.ts:16`).
  - Consequence 1 (login): `LOGIN_IP_LIMIT` = 20 failures per 15 min across ALL users and unknown emails (`AS:140`, `throttle.service.ts:9`). After 20 failures
    `assertNotBlocked([acct, ip])` (`AS:133`) answers 429 to every login attempt of every user, including correct passwords; delay doubles per further failure up
    to 15 min. Twenty ordinary typos from different people in a quarter hour trip it; an attacker needs about 20 requests, then one request per delay expiry to
    keep it closed. Successful logins do not clear the IP key (`AS:160` clears only `acct`).
  - Consequence 2 (mail): `MAIL_IP_LIMIT` = 30 per 15 min (`:11`) is also global, so after about 30 register/forgot/resend calls site-wide every verification and
    reset mail is silently skipped (`allowMail` false, uniform 202).
  - Consequence 3 (audit): every `login_*`, `register` and audit row records the web server's IP, so `auth_events.ip`/`user_sessions.ip` and the sessions list
    (`AS:185`) show the wrong address; investigations lose attribution.
  - SECURITY.md 4.3 mentions only the load-balancer case and says "until the hop count is set"; with the BFF architecture it is not fixable by that setting alone.
  - The e2e/integration tests hit the API directly, so they cannot see this (`identity.test.ts:153` exercises the IP limit from a single test client).
  - Fix: web forwards the client IP (from its own trusted `X-Forwarded-For`/socket) as `X-Forwarded-For`, the API sets `trust proxy` to exactly the web hop
    (or a shared-secret header), and add a test through `apps/web/lib/api-core.ts`.
- **Defect (Medium) check-then-hash race gives N guesses instead of 5.** The block is checked once at the top (`AS:133`); failures are recorded only after
  the slow verify (`AS:147`, `fail` at `:139-141`). With the 4-thread pool each hash takes 0.3+ s, so an attacker firing e.g. 200 parallel logins for one
  account has all 200 pass `assertNotBlocked` before the 5th failure is written; all 200 are verified. Throttle then blocks for 15 min and the burst can
  repeat each window (about 19k guesses/day/account at that burst size; the number scales with attacker concurrency). This is a real bypass for weak/common
  passwords; random 10+ character passwords stay out of reach. No test exercises concurrency. Fix: reserve the attempt atomically before verifying
  (increment first, decrement/clear on success) or serialize per key.
- **Concern (Medium) attacker-induced lockout of a victim:** the account key is derived from the submitted email only (`accountKey`, `:15`), and a blocked
  account refuses even the correct password (`AS:133`; test `identity.test.ts:136`). Five bad guesses a window keep a named victim at 15 s..15 min delay,
  renewable at about one request per expiry. This is the documented trade-off ("delayed, not locked") but it is a targeted denial. Mitigations: key the
  account counter on (account, IP) pairs plus a looser per-account cap, remember known-good device cookie, or let a valid password through when the
  guess rate was low.
- **Concern (Low)** Unbounded growth: one `auth_throttle` row per distinct email/IP tried (purged hourly, OK) but `auth_events` gets a row for every failed
  and every throttled request (`AS:135,141`) and has no retention or purge; an attacker can flood storage cheaply. Add rate-limited event writes or retention.
- **Concern (Low)** `email_not_verified` (403, `AS:149-151`) is reachable only with the correct password and is not counted as a failure: it confirms valid
  credentials for an unverified address. Low impact; counting it as a failure removes the oracle.

### 8. Cookies

- **OK** `AS:37-42`: `HttpOnly; SameSite=Lax; Path=/; Max-Age=1209600`, `Secure` when `secureCookies` (= `NODE_ENV=production`, `config.ts:30`), never a `Domain`.
  With `Secure` + `Path=/` + no Domain the `__Host-` prefix constraints are met (`session.resolver.ts:10`). Max-Age is the absolute lifetime; server enforces idle.
  Clear uses `Max-Age=0` + epoch Expires.
- **OK** The web relay forces the same attributes and drops any other cookie name (`web/lib/cookies.ts:28-39`), host-only by construction, sets `secure: production`.
- **Concern (Low)** Cookie-name split by `NODE_ENV` in two processes (`session.resolver.ts:10`, `web/lib/api-core.ts:14`, `web/middleware.ts:4`). If API and web
  disagree (e.g. API production + web `next dev`, which the e2e script already has to work around), the web silently drops the API cookie (`cookies.ts:32`):
  login "succeeds" with no session. It fails closed, but it is a trap; derive both from one explicit variable and fail loudly on a name mismatch.
- **Concern (Low)** A production-mode web server on plain `http://localhost` sets Secure cookies that some browsers (Safari) refuse. Dev-only.

### 9. Organization membership authorization

- **OK** `OrgGuard` (`authz.ts:79-90`) validates the URL org id as UUID, resolves membership through `withUser` with only `app.user_id` set, so RLS exposes only the
  caller's own rows (`membership.resolver.ts:15-23`; policies `0003:156-159`), joins `organizations` and filters soft-deleted, and ignores any body/query org id.
  Role is read from the database on EVERY request (no cache), so demotion/removal applies to the next request (proven: `security-matrix.test.ts:503-517`).
- **OK** 404 vs 403 oracle: non-member, malformed id, soft-deleted org all give an identical 404 (`:83,85`); 403 with the permission name only after membership is
  proven, so the oracle exists only for members. Invitation token failures use one 410 for every unusable state (`invitations.service.ts:14,94`).
- **OK** TOCTOU: guard reads in its own transaction, services re-read under `SELECT ... FOR UPDATE` before deciding (`locks.ts:14-21`; `members.service.ts:29-36`
  throws 404 if membership vanished). Owner/last-owner races are handled under the lock. For product modules (catalog, errors) that rely only on the guard's
  role, the exposure is the few milliseconds between guard and handler transaction; acceptable and noted.
- **OK** Invitations: 256-bit token, hash only, single use via conditional UPDATE (`:104-106`), bound to an exact verified email (`:96`), owner role refused (`:94`),
  role cannot exceed inviter's (`:36`), pre-tenant lookup via `SECURITY DEFINER` with `search_path` pinned and EXECUTE restricted (`0003:192-203`). Note the
  interaction with defect 5b: accepting into an attacker-controlled unverified-then-verified account.
- **Concern (Low)** Two diverging `readJson` implementations (`identity/body.ts` returns 422/415, `tenancy/http.ts` returns 400, accepts empty body as `{}`
  and a pre-parsed body). Consolidate.

### 10. Role change and sessions

- ADR-008 section 4 and SECURITY.md section 3 claim a new session token "on role change". **The code does not do this** and does not need to: sessions carry no role
  (`ResolvedSession` has none, `authz.ts:17-25`), `members.service.ts:37-40` updates the membership row and clears only `user_sessions.last_org_id`
  (`locks.ts:24-27`); no token is rotated or revoked.
- **No privilege-retention risk:** authorization is recomputed from `organization_members` on every request (`authz.ts:84`), so a demoted or removed user loses
  the privilege immediately; test `security-matrix.test.ts:503` proves it. Rotation would add nothing (an attacker holding the old token would hold the new
  one after the user's next request anyway; revocation is the useful tool, and `remove` does not need it either because membership is the gate).
- **Docs defect (Low):** replace the claim with: "Sessions are not role-bound. Role is read per request from membership, so changes apply on the next request.
  Tokens rotate on login, password change and password reset; all sessions are revoked on reset and change; logout-all revokes everything." Also correct the
  password minimum (10, not 12) and the audit-gap/GAP test comment in `security-matrix.test.ts:559-561` (guard now checks `emailVerified`, `authz.ts:56`) and the
  "BUG" comment at `:526-530` if that test is no longer `it.fails`.

### 11. Other findings

- **Defect (Medium) open redirect bypass in `safeNext`** (`web/lib/origin.ts:18-21`). It rejects `//`, `/\` and `\r\n` but not TAB (or other chars the WHATWG URL
  parser strips). Executed check: `safeNext("/\t/evil.com")` returns the input unchanged and `new URL("/\t/evil.com","https://app.test").href` is
  `https://evil.com/` (same for `"/\t\\evil.com"`). Attack path: victim opens `/login?next=%2F%09%2Fevil.com`, the page embeds `safeNext(sp.next)` in the hidden field
  (`login/page.tsx:13`), `loginAction` re-applies the same helper and `redirect()`s (`actions/auth.ts:16`) after a real login, so the browser is sent to an attacker page
  that can imitate "session expired, sign in again". The predicate bypass is demonstrated; final browser behaviour through Next's client router was not run here.
  Fix: reject any control character `[\x00-\x20]`, require `new URL(v,"http://x").origin === "http://x"`, and add `'/\t/evil'` to `auth.test.ts:62`.
- **Concern (Low)** Tokens travel in URLs (`/verify-email?token=`, `/reset-password?token=`, `/invitations/accept?token=`, and `middleware` copies the invitation URL
  into `?next=`, `auth-routes.ts:9`). No `Referrer-Policy`, CSP, HSTS or `X-Frame-Options` is set anywhere in `apps/web` or `apps/api` (grep: no helmet, no `headers()` in
  `next.config.ts`), although SECURITY.md 6 lists them. Browsers default to `strict-origin-when-cross-origin`, which limits referrer leakage, but add explicit headers;
  this is a documented requirement that is not implemented.
- **Concern (Low) secrets in logs:** `ProblemFilter` logs `exception.stack` for unhandled errors (`problem.ts:34`). `drizzle-orm` 0.45 query errors embed the SQL and
  parameter list in `message`, so a non-23505 failure inserting a user logs the scrypt `password_hash`, and session/token inserts log token hashes (not raw tokens).
  Not proven by test (`identity.test.ts:382` checks responses and `auth_events` only, not logs). Strip params from logged errors.
- **Concern (Low)** DevMailer is the only mailer in every environment (`identity.module.ts:14`): in production nothing is delivered, and the in-memory outbox keeps up to
  500 raw tokens and links in process memory (`mailer.ts:30`); email addresses are logged (`:32`). Known and documented (SECURITY.md 4.3, U-9); it blocks production use of
  registration, reset and invitations until a provider is wired. Treat as a launch blocker, not a design flaw.
- **OK** Error messages: validation errors echo paths and messages only, never values (`body.ts:24-26`); unknown failures return a generic 500; login failures use one
  body for unknown/wrong/disabled (`AS:18`). Body limits: 16 KiB cap on declared and streamed length for all auth/tenancy bodies. No custom regexes beyond bounded ones.
  `strict()` schemas reject mass assignment. Request ids are validated (`bootstrap.ts:6,17`).
- **OK** Audit: auth events cover register, verify, login success/failure/throttle, logout, logout-all, session revoke, reset request/complete, password change; tenancy
  actions are audited inside the same transaction (`audit.ts:27-31`), append-only for runtime roles with triggers (`0003:111-114`). Gaps: no event for resend-verification,
  `account_exists` mails, mail-throttle suppression, or token supersession; throttled attempts have `user_id` null so a targeted victim cannot see them in their own history.

### 12. Security rationale for custom authentication

Why a thin layer was a defensible call here (ADR-008): the product already fixed hard requirements that libraries would have to be bent around: an API that owns the database
and Postgres `FORCE RLS` with hand-written migrations and per-role grants, opaque hashed server-side sessions with revoke-all, Postgres-only throttling (no Redis), a
`SECURITY DEFINER` pre-tenant lookup pattern, and a separate Next.js BFF. Auth.js with credentials forces JWT sessions (no server revocation); Better Auth would own its tables
and session format. The code actually uses the platform's primitives (`scrypt`, `randomBytes`, `createHash`, `createHmac`, `timingSafeEqual`) and the audited result for those parts is
correct. About 600 lines is reviewable.

What an established library would have given: tested edge cases around account linking, built-in email-change/verification flows, pluggable rate limiting, 2FA/passkey/OAuth
plug-ins, a CVE and patch channel, and redirect-URL validation helpers. What it would NOT have given: correct client-IP propagation through your BFF (defect 7a is a topology
fact that every library inherits), a rate limit that is atomic with your Postgres, your RLS/grant discipline, or protection from the integration-level defects found here
(pre-hijack depends on the product's register semantics; `safeNext` is app code; unthrottled hashing is a deployment concern). Several libraries have shipped their own versions of
pre-hijacking and open-redirect bugs, so adoption is not a substitute for this review.

Where the custom approach is weaker, honestly: the throttling and registration flows are the least conventional parts and are where the defects are; nothing here has had
external review; concurrency behavior is untested.

Revisit the decision (adopt a library or managed IdP) if any of these become true: SSO/SAML/SCIM, passkeys/WebAuthn, social login, MFA or step-up are required; email change or
account-merge flows are added; multiple API instances need shared, atomic rate limiting; an enterprise customer demands a vendor-attested identity layer; the team cannot sustain
fixing and testing the items below within a phase; or a second serious defect appears in a primitive (not integration) layer.

### 13. Remaining risks, ranked

1. (High) Global IP throttle key behind the BFF: single actor can disable login and mail sitewide; audit IP is wrong (7a).
2. (Medium-High) Pre-registration account hijack (5b), amplified by invitations.
3. (Medium) Unthrottled scrypt on register/reset-password: unauthenticated CPU/memory DoS; no hash concurrency cap (1b).
4. (Medium) Throttle race: parallel guessing bypass (7b).
5. (Medium) Open redirect via TAB in `safeNext` (11a).
6. (Medium) Targeted victim lockout and reset-mail suppression (6, 7c).
7. (Launch blocker, not a defect) No real mailer: registration/reset/invitation emails are not delivered in production (11).
8. (Low) Mail timing oracle once a real mailer exists; `email_not_verified` oracle; first-call dummy timing.
9. (Low) No security headers (Referrer-Policy/CSP/HSTS) despite SECURITY.md 6; tokens in URLs; verify-on-GET scanner burn.
10. (Low) Drizzle error text may carry password hash into logs; `auth_events` has no retention.
11. (Low) Docs drift: role-change rotation, min length 12 vs 10, stale test/purge comments.
12. (Accepted) No MFA, no breached-password check (documented).

### 14. Verdict: does a concrete defect justify replacing the implementation?

**No.** I demonstrated no defect in the password hashing, session token/hash, expiry/revocation, CSRF derivation, one-time token handling, or membership/RLS authorization:
these match their specification and are backed by real-DB tests. Every defect found is integration or policy logic that a library would not have prevented and that is fixable in
place with small, local changes. Replacing the layer would cost more than fixing it and would reopen the RLS/grant/session-model integration that the review found sound.

The implementation is NOT ready for production until at least defects D1-D5 are fixed, because D1 and D3 are exploitable by an unauthenticated stranger.

Demonstrated defects (each with reproduction reasoning above):

- **D1 (High)** Global IP throttle key through the BFF: section 7, `api-core.ts:19-27`, `bootstrap.ts:12-13`, `throttle.service.ts:16`, `AS:133,140`. Reproduce: 20 failed logins
  through the dashboard (any emails) then any user's login returns 429.
- **D2 (Medium-High)** Pre-registration hijack: section 5, `AS:85-94,117,147`. Reproduce with two register calls and one verification click.
- **D3 (Medium)** Unthrottled hashing on register/reset-password: section 1, `AS:85-86,214-217`, measured 331 ms/hash, 4 concurrent, about 540 MiB.
- **D4 (Medium)** Throttle check-then-hash race: section 7, `AS:133-147`. Reproduce: 200 parallel wrong-password logins for one email all return 401, none 429.
- **D5 (Medium)** `safeNext` TAB bypass: section 11, `web/lib/origin.ts:19`, executed check returns `https://evil.com/`.
- **D6 (Low)** Documentation contradicts the code: role-change rotation (ADR-008 section 4, SECURITY.md 3), min length 12, stale GAP/BUG/"not wired" comments.

Suggested closure order: D1 (forward client IP + trusted-hop config + test via web client), D2, D3+D4 (reserve-then-verify, in-flight hash cap, pre-hash gate), D5, then
mailer provider, security headers, log scrubbing, and doc corrections.

### 15. What the tests do and do not prove

Proven with a real PostgreSQL and the full HTTP pipeline: full register/verify/login/logout flow; idle/absolute expiry and revocation on every session route; CSRF/Origin on every
state-changing session route; token single use and expiry; reset revokes all sessions; account throttle delay and cap; secret non-leakage in responses and `auth_events`; cross-tenant
and role-matrix authorization; role change effective on next request; audit append-only.
Not proven: concurrency of throttling; any request through the web tier (IP, cookie-name split, redirect helper beyond four inputs); pre-registration takeover; hash-before-throttle
cost; timing equivalence (no timing test exists, the "uniform" tests compare status/body only); cross-origin login attempt; log contents; real-mailer behavior.

