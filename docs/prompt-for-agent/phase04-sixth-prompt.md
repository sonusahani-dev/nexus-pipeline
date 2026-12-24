# NEXUS Phase 4 — Milestone 2: SMTP Delivery Semantics Correction

Planning-only. Do not modify application code, test files, databases or processes.

Inspect the existing notification delivery implementation and SMTP stub.

Resolve the following:

1. Determine whether the delivery handler can crash after SMTP accepts a message but before the delivery row transitions to `delivered`.
2. Determine whether retries can resend that message.
3. Inspect whether the SMTP stub supports an idempotency key or another mechanism that prevents duplicate captures.
4. Distinguish clearly between:
   - At-most-one delivery database row.
   - At-most-one concurrent delivery attempt.
   - Exactly-once SMTP acceptance.
5. Document the normal successful-path expectation of exactly one captured email without claiming a stronger guarantee than the implementation supports.
6. Define PASS, FAIL and INCONCLUSIVE based on observable evidence.

Do not weaken product notification behavior or modify delivery semantics for the lab.

Restrictions:
- Planning only.
- No code or tests modified.
- No database commands or connections.
- No migrations, queue installation, processes or replay.
- No commits or pushes.
- Never access or modify `nexus`, `nexus_final_baseline_5016983e43`, or `nexus_final_baseline_1bb99467e7`.

Return a concise source-backed report and stop for explicit authorization.