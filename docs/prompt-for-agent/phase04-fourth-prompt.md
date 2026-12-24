# NEXUS Phase 4 — Milestone 2: Final Pre-Implementation Clarifications

Planning-only task. Do not implement anything.

Review the latest Milestone 2 planning report and make the following details explicit.

1. **Replay completion and settle window**
   - Define replay completion as occurring only after the final scheduled signal has been transmitted and its ingestion response has been received.
   - Start the 90-second processing settle window only after replay completion.
   - A timeout without sufficient processing evidence must produce INCONCLUSIVE.
   - Distinguish the final signal timestamp (~299.7 seconds) from the runner's replay-completion boundary.

2. **Exact metric offsets**
   - Read the actual metric offsets directly from `signals.mjs`.
   - Document the exact 12 baseline and 18 fault offsets.
   - Explicitly document endpoint inclusivity and ensure there is no duplicated logical-onset point.
   - Do not independently regenerate or reinterpret the dataset.

3. **Notification expectations**
   - Inspect notification routing and delivery behavior for `incident.created`, `severity_changed`, and `rule.fired`.
   - Document why the scenario should produce exactly one `incident.created` email.
   - Confirm how R1 is configured through the public API to avoid an additional notification.
   - Do not modify product notification behavior or weaken notification logic.

4. **Database guard**
   - Specify deterministic absolute-path preload behavior.
   - Preserve existing NODE_OPTIONS when adding the guard.
   - Confirm the preload applies to migrations, queue installation, API and worker processes.
   - Preserve independent preflight verification of OWNER, APP, WORKER and MAINT.

Return a concise source-backed correction report with exact file paths and remaining uncertainties.

STRICT RESTRICTIONS:
- Planning only.
- No application code or test files modified.
- No database connections or commands.
- No migrations or queue installation.
- No processes or replay.
- No commits or pushes.
- Never access, modify, clean up, restore, reset or drop `nexus`, `nexus_final_baseline_5016983e43`, or `nexus_final_baseline_1bb99467e7`.
- Do not weaken security controls or introduce trusted-proxy spoofing or SSRF bypasses.

Stop after the report and wait for explicit authorization.