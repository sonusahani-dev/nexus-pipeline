# NEXUS Phase 4 — Milestone 2.1: Offline Runner Foundation

## Objective

Implement **Milestone 2.1 — Offline Runner Foundation** for NEXUS Phase 4 Milestone 2.

This milestone establishes the database-independent foundation of the Failure Lab runner. It must prepare the runner architecture, configuration handling, deterministic execution planning, result reporting, and offline unit coverage.

**This is an implementation task, but strictly limited to offline, database-independent work.**

Do not proceed to database provisioning, API/worker startup, migrations, queue installation, or replay.

## 1. Governing Documents — Read First

Before making changes, inspect:

- `nexus-prd.md`
- `docs/prompt-for-agent/pahse04.md`
- `phase04-second-prompt.md`
- `phase04-fourth-prompt.md`
- `phase04-fifth-prompt.md`
- `phase04-sixth-prompt.md`
- `phase04-seventh-prompt.md`
- Latest corrected Milestone 2 planning and delivery concurrency report
- `apps/failure-lab/` existing implementation
- Existing package scripts, workspace conventions, and test conventions

Inspect the current repository structure and existing code before deciding what to create.

Do not assume paths, interfaces, package scripts, or API contracts without verifying them.

## 2. Scope of Implementation

Implement only the offline runner foundation.

Expected responsibilities:

1. Configuration parsing and validation.
2. Runner lifecycle/state representation.
3. Deterministic replay execution planning.
4. Timestamp and timeline validation.
5. Structured result collection.
6. PASS / FAIL / INCONCLUSIVE evaluation primitives.
7. Machine-readable and human-readable offline reports.
8. Unit tests for the above components.

Follow the existing architecture and naming conventions. Reuse existing Failure Lab utilities wherever possible.

Do not introduce unnecessary abstractions or dependencies.

## 3. Suggested Runner Structure

Inspect the existing `apps/failure-lab/src/` structure first.

If compatible with the repository, organize the offline foundation under:

`apps/failure-lab/src/runner/`

Potential modules:

- `config.mjs` — parse and validate runner configuration.
- `timeline.mjs` — deterministic replay timeline and timestamp calculations.
- `lifecycle.mjs` — runner lifecycle states and valid transitions.
- `evaluator.mjs` — offline PASS / FAIL / INCONCLUSIVE evaluation primitives.
- `report.mjs` — structured report generation.
- `index.mjs` — public runner exports.

These are suggestions, not mandatory filenames. Prefer existing conventions over blindly creating this structure.

## 4. Configuration Requirements

Validate configuration without connecting to any external service.

The configuration layer should:

- Reject missing required values.
- Reject malformed values and invalid types.
- Validate numeric ranges and timeout values.
- Validate scenario and dataset references against existing supported formats.
- Reject production-mode execution.
- Reject configurations that reference prohibited database names.
- Avoid logging credentials, tokens, secrets, or connection strings.
- Never silently substitute unsafe defaults.

Do not connect to PostgreSQL or attempt to verify database availability.

Database identity verification belongs to a later, separately authorized milestone.

## 5. Deterministic Timeline Requirements

Implement pure functions for calculating the replay timeline.

Preserve the approved dataset design:

- Seed: `42`
- Exception events: `540`
- Metric points: `30`
- Logs: `0`
- Deployments: `0`
- Total telemetry items: `570`
- Baseline metric offsets: `-120s` through `-10s`, every 10 seconds.
- Fault metric offsets: `0s` through `170s`, every 10 seconds.
- Exception stream: 3 events per second for 180 seconds.
- First baseline signal defines `Tstart`.
- `T0 = Tstart + 120 seconds`.
- Event timestamps use `T0 + t_offset_ms`.
- Last exception occurs at `Tstart + 299.7 seconds`.
- Replay is complete only after the final HTTP 202 response in the future online runner.
- The future online runner has a 90-second settle window beginning after that final HTTP 202 response.

Important:

- Do not implement actual HTTP requests in this milestone.
- Do not accelerate timestamps.
- Do not introduce future timestamps or manipulate system clocks.
- Do not confuse the final event timestamp with the final scheduling boundary.
- Preserve the existing dataset generator and its semantics.

Add unit tests for:
- Exact baseline offsets.
- Exact fault offsets.
- Monotonic exception timestamps.
- Correct total item counts.
- Correct `Tstart` / `T0` calculations.
- Final exception timestamp.
- Timeline boundary and completion calculations.
- Invalid timeline inputs.

Use deterministic fixtures. Do not rely on arbitrary sleeps or wall-clock timing in tests.

## 6. Evaluation Foundation

Implement pure evaluation logic that consumes supplied evidence objects.

Preserve these evaluation semantics:

### PASS

Normal successful delivery evidence requires:

- Exactly one expected delivery record.
- `event_type === 'incident.created'`.
- `state === 'delivered'`.
- `attempts === 1`.
- `sent_at !== null`.
- Exactly one expected SMTP capture.
- Matching recipient and incident subject.

### FAIL

Scenario failure conditions include:

- Duplicate delivery records.
- Multiple SMTP captures during a normal run.
- Confirmed terminal delivery failure.

A terminal delivery failure must not automatically be described as proof of a product-code defect. External SMTP or infrastructure failure may be responsible.

### INCONCLUSIVE

Examples:

- Settle timeout while delivery remains queued or sending.
- No SMTP capture and no terminal delivery state before timeout.
- Infrastructure barriers preventing reliable observation.

Do not claim exactly-once SMTP delivery.

Preserve the corrected guarantees:

- `FOR UPDATE SKIP LOCKED` coordinates transactional claims.
- The claim transaction commits before SMTP network I/O.
- Lease expiration allows stale recovery.
- Duplicate active SMTP attempts are possible after lease expiration.
- Database row deduplication does not guarantee exactly-once SMTP delivery.
- Delivery semantics are at-least-once across recoverable crashes and lease expirations.

This milestone implements only evaluation primitives. It must not query the database, call the API, or connect to the SMTP stub.

## 7. Reporting Requirements

Provide a structured report model containing, where applicable:

- Scenario identifier.
- Dataset identifier.
- Runner version.
- Execution mode.
- Start and completion timestamps supplied by the caller.
- Timeline summary.
- Expected evidence.
- Observed evidence.
- PASS / FAIL / INCONCLUSIVE status.
- Failure or inconclusive reasons.
- Warnings.
- Sanitized configuration summary.

Do not include:

- Database credentials.
- API keys.
- Authentication tokens.
- SMTP credentials.
- Raw connection strings.
- Unredacted secrets.

Report generation must be deterministic for identical inputs, except for timestamps explicitly supplied by the caller.

Support machine-readable JSON output and a concise human-readable summary if consistent with existing conventions.

## 8. Strict Safety Restrictions

The following restrictions are mandatory.

### Database Restrictions

Never access, connect to, inspect, modify, clean, restore, reset, migrate, or drop:

- `nexus`
- `nexus_final_baseline_5016983e43`
- `nexus_final_baseline_1bb99467e7`

For this milestone:

- Do not create any database.
- Do not run migrations.
- Do not run `queue:install`.
- Do not execute database commands.
- Do not initialize database clients.
- Do not start database-backed setup scripts.

### Process Restrictions

Do not start:

- API server.
- Worker.
- Queue processor.
- SMTP server.
- Replay process.
- Any service requiring database access.

Do not perform actual replay or network requests.

### Security Restrictions

- Do not weaken SSRF protections.
- Do not introduce trusted-proxy spoofing.
- Do not add test-only security bypasses.
- Do not modify production safety controls.
- Do not change fingerprint v1 behavior.
- Do not approve D1–D9 decisions.

### Git Restrictions

- Do not commit.
- Do not push.
- Do not change branches.
- Do not perform unrelated cleanup.

## 9. Dependencies and Package Boundaries

Inspect existing package dependencies before modifying them.

Do not add dependencies unless strictly necessary for the offline runner foundation.

Do not add PostgreSQL `pg` integration in this milestone.

The direct `pg` dependency belongs to a later database-enabled runner stage, not this offline foundation.

Preserve workspace boundaries and existing package conventions.

## 10. Verification

Run only safe, database-independent verification.

Allowed:

- Focused Failure Lab unit tests.
- Existing offline package tests.
- Relevant static type checks.
- Relevant boundary checks.
- Formatting/lint checks if they do not trigger database-backed setup.

Before running a command, inspect its script definition and setup behavior.

Do not run root commands blindly if they can trigger database setup, migrations, queue installation, or services.

If a verification command could touch a database or start a process, do not run it.

Report exactly which commands were executed and their outcomes.

## 11. Required Completion Report

Create:

`docs/PHASE4-MILESTONE-2.1-REPORT.md`

Include:

1. Implemented modules and responsibilities.
2. Files created and modified.
3. Configuration validation behavior.
4. Timeline implementation and verified values.
5. Evaluation behavior.
6. Report format and sanitization.
7. Unit coverage summary.
8. Exact verification commands and results.
9. Dependencies added or confirmation that none were added.
10. Explicit confirmation that no database, migration, queue, server, worker, SMTP process, or replay was used.
11. Explicit confirmation that all prohibited databases remained untouched.
12. Remaining work and known limitations.
13. Recommended next milestone.

Do not claim that the online runner or end-to-end replay is complete.

## 12. Execution Workflow

Follow this sequence:

1. Inspect governing documents and existing implementation.
2. Identify the smallest safe implementation plan.
3. Implement only offline runner foundation.
4. Add focused unit tests.
5. Run safe offline verification.
6. Review the diff for scope violations and accidental secrets.
7. Write the completion report.
8. Stop.

If any requirement cannot be implemented safely without database access, network activity, or an out-of-scope change, document it and stop rather than improvising.

## Final Instruction

**Implement Milestone 2.1 only.**

Do not proceed to Milestone 2.2 or Milestone 2.3.

Do not create or connect to any database. Do not start API/worker/SMTP processes. Do not perform replay.

After completing the report, stop and wait for explicit authorization before any database provisioning or online execution work.