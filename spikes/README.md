# NEXUS technical-validation spikes (NOT production code)

Isolated, throwaway proofs of concept for the architecture decisions in `docs/adr/`. Nothing here is imported by, or
will be copied wholesale into, the application. Results and conclusions: `docs/technical-validation/`.

| Dir | Spike | Needs |
|---|---|---|
| `s3-rls/` | S-3 Drizzle + PostgreSQL RLS, tenant context, non-owner roles | Postgres |
| `s1-queue/` | S-1 pg-boss vs custom inbox poller | Postgres |
| `s5-partitions/` | S-5 daily partition maintenance and retention | Postgres |
| `s2-otlp/` | S-2 OTLP/HTTP decode + canonical-envelope mapping (official OTel exporters) | none |
| `s7-fingerprint/` | S-7 error fingerprinting against a corpus of real Node errors | none |
| `s6-llm/` | S-6 provider abstraction, validator, budgets; live provider tests (need keys) | none (live: API keys) |
| `s8-boundaries/` | S-8 module-boundary lint (ADR-001 matrix) with dependency-cruiser | none |
| `lib/` | shared connection helpers | |

## Prerequisites

- Node.js >= 22.12 (pg-boss 12 requirement). Verified with Node 24.16.0.
- Docker (Desktop on Windows must be **running**).

## Setup

```bash
# PostgreSQL 17 (default test target, port 55417) and 16 (port 55416)
docker run -d --name nexus-spike-pg17 -e POSTGRES_PASSWORD=spike_super -p 55417:5432 postgres:17 -c max_connections=200
docker run -d --name nexus-spike-pg16 -e POSTGRES_PASSWORD=spike_super -p 55416:5432 postgres:16 -c max_connections=200

cd spikes
npm install
```

## Run

```bash
npm run test:s3     # RLS (rls.test.mjs + perf.test.mjs)
npm run test:s1     # pg-boss + custom inbox (several minutes: includes throughput runs and kill -9 recovery)
npm run test:s5     # partitions
npm run test:s2     # OTLP
npm run test:s7     # fingerprint (corpus already generated; `npm run gen:s7` regenerates it from real errors)
npm run test:s6     # LLM pipeline + mock-transport adapters (live tests skip without keys)
npm run test:s8     # module boundaries
npm test            # everything, sequentially

# Run a Postgres spike against PostgreSQL 16 instead of 17
SPIKE_PG_BASE=postgres://postgres:spike_super@localhost:55416 npm run test:s5      # bash
$env:SPIKE_PG_BASE='postgres://postgres:spike_super@localhost:55416'; npm run test:s5   # PowerShell
```

Live provider tests (S-6; spends real money, set a billing cap first):

```bash
ANTHROPIC_API_KEY=... [ANTHROPIC_MODEL=claude-opus-5-5] npm run test:s6
OPENAI_API_KEY=... OPENAI_MODEL=<model id> npm run test:s6
```

## Things to know

- Tests run **one file at a time** (`--test-concurrency=1`) because the Postgres spikes drop and recreate their
  databases (`s3_rls`, `s1_queue`, `s5_partitions`) and roles (`nexus_*`, `s1_*`, `s5_*`).
- A superuser connection is used **only for setup and for explicit "control" tests** that demonstrate why a superuser
  proves nothing. Every isolation/permission assertion runs as a non-owner, non-superuser role.
- `--test-force-exit` is set so a failed test can never hang the runner on a leaked worker.
- Per-spike raw results are written to `<spike>/results/*.json`.
- `s2-otlp/vendor/` contains one generated protobuf file borrowed from `@opentelemetry/otlp-transformer@0.57.2`
  (Apache-2.0); see its README.
- Cleanup: `docker rm -f nexus-spike-pg17 nexus-spike-pg16`, then delete `spikes/node_modules`.
