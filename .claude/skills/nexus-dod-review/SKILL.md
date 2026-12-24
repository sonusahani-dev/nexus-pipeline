---
name: nexus-dod-review
description: Use before merging or declaring done any NEXUS feature, phase or documentation change - runs the Definition of Done review (PRD section 19), the architecture-invariant red-flag check, and the documentation consistency and spike-status check, then produces a pass/fail report with evidence. Trigger on "definition of done", "is this ready", "review before merge", "phase exit", "DoD", "done?".
---

# NEXUS definition-of-done review

Authoritative sources: `nexus-prd.md` section 19 (definition of done), section 12 (phase exit gates), `docs/REVIEW-RESOLUTION.md` (spike status, open decisions, assumptions), all ADRs. This skill is a review procedure; it does not replace reading the diff and the sources.

## Principle

Report what you verified, with evidence (file, test name, command output). A criterion you could not verify is reported as **not verified**, never as passed. Do not mark a spike-dependent decision as proven unless the spike result is documented.

**Current status (17 November 2026):** S-1, S-2 (tier 1), S-3, S-5, S-7 (spike level) and S-8 passed (`docs/technical-validation/`); **S-6 is partial and NOT passed** and U-3 is undecided; S-4 not executed. Decided: U-5 pg-boss (custom poller fallback), U-11, U-13, pnpm. **Still pending and must be reported as not verified if a change relies on them:** PgBouncer, `pg_partman`, OTLP tier 2, assembled-system load testing, the `nexus_maint`/`nexus_partitioner` ownership split, retry jitter mapping, pg-boss heartbeat, S-4, S-6/U-3, and the **Phase 3 real-error fingerprint corpus gate**.

**Phase 2.1 (decided 18 November 2026; status in `docs/PHASE2-SECURITY-REMEDIATION.md`):** D1 to D5, trusted proxy, SMTP delivery, verify-link safety, session rotation policy and per-IP ingestion protection must be confirmed by the lead before any Phase 3 implementation task is declared started (Phase 3 is NOT started). Report any of them as **not verified** unless the remediation doc and test evidence say otherwise.

## Procedure

1. **Scope:** list the changed files/modules and map them to the ADR module map; identify which phase and exit gate apply.
2. **Run the red-flag scan** (section below) over the change.
3. **Walk the DoD checklist** (section below), attaching evidence per item.
4. **Check documentation consistency:** if behavior, schema, limits, endpoints or decisions changed, the PRD, ADRs, `ARCHITECTURE.md`, `DATABASE.md`, `SDK-SPEC.md`, `AI-GOVERNANCE.md`, `SECURITY.md` and `REVIEW-RESOLUTION.md` must be updated together, and new assumptions recorded in the assumptions register.
5. **Check spike and decision status:** any code or doc relying on a still-pending item (list above) or an open decision (U-1 to U-13 not yet decided, notably U-3) must say "pending verification" until the outcome is documented in the relevant ADR and `REVIEW-RESOLUTION.md`.
6. **Emit the report:** `PASS`, `PASS WITH FOLLOW-UPS` or `FAIL`; blocking findings first, each with location and the required fix; list unverified items explicitly.

## Architecture red flags (any one is a blocking finding)

- Tenant-scoped query outside `withTenant`/`withUser`/`withSystem`; session-level `SET`; `BYPASSRLS`/owner in runtime path; new tenant table without RLS (enabled, forced, policy), `organization_id`, composite FK, org-scoped uniques.
- `organization_id`, `project_id` or `environment` taken from a payload, body or model output.
- `202` before commit; AI or heavy work in the ingest request path; per-event jobs; consumer that is not idempotent or depends on ordering; acknowledged data dropped under pressure.
- LLM given tools or data access; unvalidated model output displayed; unredacted telemetry sent to a provider; model-reported confidence shown; model output rendered as HTML/Markdown.
- External side effect (PR, outbound action) without explicit human approval bound to the exact action; any automatic merge or deployment.
- New package, service, queue technology (Redis/BullMQ, Kafka), vector store or abstraction layer not justified by an ADR trigger; deep imports across modules violating the ADR-001 dependency matrix.
- Webhook delivery without SSRF protection and signing; secrets in source, logs, telemetry or AI context.
- Cross-org 403 instead of 404; list endpoint without pagination; telemetry rendered as raw HTML.
- Claim of a measured result, quality number or passed spike without recorded evidence; **S-6 described as passed**; spike numbers presented as guaranteed throughput.
- **Partition retention by a blocking `DROP` of an attached partition** instead of `DETACH ... CONCURRENTLY` with `lock_timeout`, retries and `FINALIZE`; a DEFAULT partition; bare date partition bounds without `+00`; no partitions-ahead alert.
- **Final planning decisions (plan section 2.4) violated:** rules scoped per environment instead of project plus optional environments, or a `dedup_key` without the environment id (FD-1); a direct `rules -> deployments` import (FD-2); log storage moved into `telemetry` (FD-3); a log text-search or `message` index chosen or implemented before the S-4 evidence review and owner decision (FD-4); the two error-grouping changes combined or Part B's release columns before gate 3.7a (FD-5); organization deletion described as implemented, or a new tenant table not registered with the purge (FD-6); the in-memory email queue called durable (FD-7); the shared-IP lockout silently removed (FD-8); `nexus_system` described as required (FD-9); `protobufjs` installed before its task (FD-10); a Phase 3 task marked started or done without evidence (FD-11).
- **A maintenance or general role with `BYPASSRLS` or table ownership**; **any `BYPASSRLS` role (the `nexus_system` proposal is withdrawn)**; a tenant-listing function that returns more than ids, is unbounded, includes soft-deleted tenants or is executable by `nexus_app`/`PUBLIC`; a `SECURITY DEFINER` function owned by `nexus_owner` (or lacking a fixed `search_path`, schema-qualified references, and an `EXECUTE` boundary).
- **Token budgets enforced with a character-per-token constant (for example `chars/3.5`)** instead of provider-specific counting; token budgets, call limits, cost limits and model pricing not validated together per model; provider SDK retries left on; provider/model chosen before S-6 completes.
- pg-boss left on its default `maintenanceIntervalSeconds`, or started at runtime with DDL privileges (`migrate`/`createSchema` on); request body read before `Content-Length` validation; early 4xx/413 without `Connection: close`.
- `in_app` computed without requiring a line number; `rootDir` without the `process.cwd()` default.
- Module-boundary lint gated on the `json` reporter exit code (it exits 0 with violations) instead of the `err` reporter.
- **Phase 2.1 checks:** client IP read from `req.ip`/`X-Forwarded-For` instead of `req.clientIp`; an unverified account holding a usable credential, or a register call modifying a verified account; verify-email consuming the token on GET or not requiring `{token, password}`; hashing before throttle/token checks or without the process-wide hash limiter; login attempts not reserved atomically before hashing; a post-login `next` that is not a strict same-origin relative path; links or tokens logged with a real mail transport, or production starting without a complete TLS SMTP configuration or `NEXUS_PROXY_SECRET` >= 32 characters; rotating sessions on role change (decided: no), or role changes/removals not taking effect on the next request; ingestion without the pre-authentication per-IP gates; `nodemailer` or `protobufjs` added unpinned, or any other new dependency.

## Definition-of-done checklist (PRD section 19, made checkable)

- [ ] Backend validation (Zod) and server-side authorization (guard + RBAC) present.
- [ ] Tenant isolation: RLS policy, composite keys, test as a non-owner role (see `nexus-tenancy`).
- [ ] Loading, empty, error, retry and permission-denied states in the UI.
- [ ] Structured logs with request/job ids, redaction, and useful metrics.
- [ ] Unit and integration tests; relevant mandatory scenarios and failure-matrix rows covered (see `nexus-test-matrix`).
- [ ] API documented (OpenAPI/proposal recorded) where applicable (see `nexus-api-conventions`).
- [ ] Security review of sensitive operations against `docs/SECURITY.md` (auth, keys, SSRF, CSRF, XSS, injection).
- [ ] Audit logging for privileged actions.
- [ ] Operational ownership and failure behavior documented (timeouts, retries, degradation, DLQ).
- [ ] Deployment and rollback considered (forward-only migrations, expand/contract, no destructive migration with a code rollback gap).
- [ ] Documentation updated consistently (step 4) and assumptions recorded.
- [ ] Phase exit gate criteria satisfied when closing a phase.
- [ ] Phase 2.1 items touched by the change are confirmed in `docs/PHASE2-SECURITY-REMEDIATION.md` with test evidence (D1 to D5 families in `nexus-test-matrix`).
- [ ] Module-map or matrix changes update ADR-001 section 5 and `tools/boundaries/matrix.json` together and `pnpm boundaries` passes.

## Documentation-change review (when the diff is docs only)

- [ ] No duplicated or contradictory statements between PRD, ADRs and companion docs (numbers, retention, limits, statuses, section references).
- [ ] ADR statuses accurate; unverified decisions remain Proposed/Open; no spike described as executed unless it was.
- [ ] New decisions are written as ADR changes (context, alternatives, decision, reasons, consequences, risks) rather than slipped into a skill or code comment.
- [ ] Skills do not contradict the ADRs.

## Report template

```text
NEXUS DoD review: <change/phase>
Result: PASS | PASS WITH FOLLOW-UPS | FAIL
Blocking: <location> - <issue> - <required fix>
Follow-ups: ...
Verified (evidence): ...
Not verified: ...
Pending spikes/decisions relied on: ...
```
