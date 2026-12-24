# NEXUS Failure Lab (Phase 4, B4b)

Reproducible failure scenarios, hand-written labels and a seeded dataset format for evaluating NEXUS (PRD 17.5, skill `nexus-failure-lab`). Plain Node ESM, **no third-party dependencies** (`@nexus/shared` is a workspace package, used to validate envelopes against the real wire contract). No AI code: the lab produces the dataset and, later, deterministic measurements.

## Milestone 1 (this milestone): foundation, specifications, labels, signal generation, dataset v1

| Path | Purpose |
|---|---|
| `scenarios/*.json` | one specification per scenario (five failures, four negatives): every field of the skill's spec table, labels written by hand from the known cause, `result_record: not_run` |
| `src/spec.mjs` | validators for specs and label files; rejects NEXUS-output fields and row ids in labels; webhook expectations are rejected (first baseline: email only) |
| `src/lab-rules.mjs` | lab rules R1 to R6 (proposals, not product defaults), validated against the real shared rule validators |
| `src/prng.mjs`, `src/signals.mjs` | seeded PRNG and deterministic generators; noise levels L0, L1, L2; envelopes of the real wire contract |
| `src/dataset.mjs`, `src/cli/generate.mjs` | dataset v1 directories `v1/<scenario>/<seed>-<noise>/` (`scenario.json`, `signals.ndjson`, `labels.json`), hash-verified, never overwritten |
| `src/safety.mjs` | target allow-list (loopback or `NEXUS_LAB_ALLOWED_HOSTS`), `lab-` organization names, fault-endpoint guard |

Usage: `node src/cli/generate.mjs <out-dir> [--scenario <id>] [--seeds 0,1,2] [--noise L0,L1,L2]`; tests: `pnpm --filter @nexus/failure-lab test`. Generated datasets are reproducible from seeds and are not committed.

## Not in this milestone (later Phase 4 milestones)

The runner that sends signals to a NEXUS instance, creates the lab organization, project, keys and rules through the product API, waits for settle and reads incidents, firings and deliveries; `observed.json` and `result.md`; the scoring script and baselines; the demo services (`/__lab/fault`) driving real faults; compound scenarios C1 and C2 and the reopen variant of scenario 4; the preliminary load profile. Loopback webhook scoring is excluded from the first baseline (owner decision of 19 November 2026): expected notifications are email only, signature handling stays covered by the Phase 3 notification tests.

## Rules of the lab

- Labels are written by hand before any run and never derived from NEXUS output; a mismatch is a finding (fix the product, or correct the spec with a documented reason), never a deleted expectation.
- Lab organizations are named `lab-<id>`; the runner refuses non-loopback targets unless explicitly allowed, refuses `NODE_ENV=production`, and never touches an existing development database for baselines (use a throwaway database).
- The lab never deletes organizations (purge is undecided) and never disables row level security.
