# NEXUS Phase 4 — Milestone 2: Final Lease-Concurrency Wording Correction

**Mode: Planning-Only. No implementation is authorized by this task.**

Review the latest Milestone 2 SMTP Delivery Semantics Correction Report and make one final documentation correction.

## 1. Correct Delivery Concurrency Guarantees

Inspect the actual implementation in:

- `apps/api/src/modules/notifications/deliver.handler.ts`
- `apps/api/src/modules/notifications/maintenance.ts`

The documentation must distinguish database row locking from external SMTP execution.

The accurate guarantee is:

- `SELECT ... FOR UPDATE SKIP LOCKED` coordinates transactional delivery claims.
- The claim transaction commits before SMTP network I/O.
- The delivery lease supports recovery of stale `sending` rows.
- If a worker continues processing beyond its lease expiration, another worker may reclaim the row while the original worker is still active.
- Therefore, duplicate active SMTP attempts are possible after lease expiration.
- Database row deduplication does not guarantee exactly-once SMTP delivery.
- NEXUS provides at-least-once delivery semantics across recoverable crashes.

Do not describe the worker layer as providing an unconditional at-most-one concurrent attempt guarantee.

## 2. Preserve Evaluation Criteria

Keep the existing evaluation classifications:

**PASS**
- Exactly one expected delivery record.
- `event_type === 'incident.created'`.
- `state === 'delivered'`.
- `attempts === 1`.
- Exactly one expected SMTP capture.

**FAIL**
- Duplicate delivery records.
- Multiple SMTP captures during the normal scenario.
- Confirmed terminal delivery failure.

**INCONCLUSIVE**
- Processing remains queued or sending when the settle timeout expires.
- SMTP capture is absent and delivery completion cannot be established.
- Infrastructure conditions prevent reliable verification.

Do not classify every delivery failure as proof of a product-code defect. Distinguish scenario failure from confirmed product regression.

## 3. Final Report

Update the planning report with:
- Exact source paths inspected.
- Corrected delivery guarantee terminology.
- Final PASS / FAIL / INCONCLUSIVE criteria.
- Confirmation that no implementation authorization has been assumed.

## STRICT RESTRICTIONS

- Planning/documentation only.
- Do not modify application source code or test files.
- Do not connect to or execute database commands.
- Do not run migrations or queue installation.
- Do not start API, worker or other processes.
- Do not execute replay.
- Do not commit or push.
- Never access, modify, clean up, restore, reset or drop:
  - `nexus`
  - `nexus_final_baseline_5016983e43`
  - `nexus_final_baseline_1bb99467e7`
- Do not weaken security controls, introduce proxy spoofing or SSRF bypasses.

**Stop after returning the corrected report. Wait for explicit authorization before beginning any implementation.**