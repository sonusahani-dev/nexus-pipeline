# NEXUS Phase 4 — Milestone 2 Final Planning Corrections

The revised planning report is substantially improved. Before implementation authorization, resolve the following remaining issues.

This is still a planning-only task.

Do not modify application code, create databases, run migrations, start services, or replay data.

## 1. Correct the complete replay timeline

The report identifies:
- Earliest signal: -120,000 ms.
- Latest signal: +179,700 ms.
- Total timeline: approximately 299,700 ms.

Therefore, the complete dataset spans approximately 300 seconds, not 180 seconds.

Define replay T0 as the earliest signal's logical timestamp.

The runner must:
- Replay baseline metric signals at their original relative offsets.
- Replay exception signals beginning at their original relative offsets.
- Preserve the relative ordering of all signals.
- Preserve the 180-second exception stream.
- Complete the full timeline in approximately 300 seconds at 1:1 speed.

Document how the runner handles the baseline metrics that precede the exception stream.

Do not compress the timeline or send future-dated events to accelerate execution.

Add unit-test scenarios for timestamp ordering, pacing, and replay completion calculations.

## 2. Verify incident severity escalation

R5 has medium severity and creates the initial incident.

R1 has high severity and is expected to attach to the same incident.

Inspect the actual incident update/correlation implementation and establish whether attaching a higher-severity firing upgrades an existing incident's severity.

Identify the exact source file and behavior.

If severity escalation does not exist, document that the current expected high-severity outcome is not guaranteed.

Do not modify product behavior to force the lab expectation.

## 3. Verify service provisioning and discovery

R1 requires a service ID to produce the same service-scoped correlation key as R5.

Find the actual supported mechanism for creating and discovering `user-service`.

Verify:
- Whether ingestion automatically creates the service.
- Whether a public API lists services.
- Whether the runner can obtain the service ID without direct database access.
- Whether rule creation accepts the required service ID.

Do not invent endpoints or write directly to product tables.

If no supported mechanism exists, document the missing capability and propose the smallest legitimate resolution for owner review.

## 4. Verify environment matching

The correlation key includes project ID, environment ID, correlation scope and service ID.

Verify that both R1 and R5 use the same:
- Project ID.
- Environment ID.
- Correlation scope.
- Service ID.

Document how the runner discovers and configures the correct environment.

Do not assume that matching service IDs alone guarantee correlation.

## 5. Resolve the pg dependency

The proposed `db-guard.mjs` uses `pg.Client`, while the original package dependency plan lists only Node built-ins and `@nexus/shared`.

Inspect `apps/failure-lab/package.json` and pnpm workspace dependency behavior.

Propose either:
- An explicit direct `pg` dependency, if necessary and justified.
- Or reuse of existing database tooling without hidden dependency imports.

Also verify all four role URLs independently:
- OWNER
- APP
- WORKER
- MAINT

Every connection must prove the expected database identity before any modifying operation.

Do not weaken or bypass the existing identity guard.

## 6. Verify metric query evidence

Inspect the actual metrics read API.

Establish whether its query response can prove that all 30 expected metric points were processed, rather than merely returning an aggregated or truncated series.

Document the correct query range, resolution and expected response shape.

If exact point-level evidence is unavailable, classify that part of the evaluation as insufficient evidence rather than assuming 30 returned points.

## 7. Final response

Return:
- Exact source files inspected.
- Exact replay duration and pacing design.
- Verified incident severity behavior.
- Verified service creation/discovery mechanism.
- Verified environment matching.
- Resolved dependency strategy.
- Metric completion evidence.
- Any remaining product gaps.
- Final revised acceptance criteria.

Do not implement anything.

Do not create or modify databases.

Do not start processes or replay data.

Do not commit or push.

Stop and wait for explicit authorization.