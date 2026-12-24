# Repository Audit

- **Date:** 17 November 2026
- **Scope:** `C:\Users\GCV\Desktop\xelta-event\Xelta-ai` before and during technical validation. Nothing was restructured.

## 1. What exists

| Item | Finding |
|---|---|
| Version control | **Not a git repository** (the worktree isolation request failed for this reason in the documentation task). `git` is installed. |
| Application code | **None.** No `package.json`, lockfile, source file, Dockerfile, `docker-compose.yml`, migration or database setup existed. |
| `backend/` | Empty directory (0 items). |
| `frontend/` | Empty directory (0 items). |
| Documentation | `nexus-prd.md` (v1.1), `docs/ARCHITECTURE.md`, `DATABASE.md`, `SDK-SPEC.md`, `AI-GOVERNANCE.md`, `SECURITY.md`, `REVIEW-RESOLUTION.md`, `docs/adr/ADR-001` to `ADR-007`, `docs/archive/nexus-prd-v1.0.original.md`. |
| ADR statuses | All seven: "Approved as documentation baseline (owner, 17 November 2026)" with explicit unverified items. None claimed any spike as passed. |
| Skills | All eight present in `.claude/skills/<name>/SKILL.md` with `name` and `description` frontmatter: `nexus-tenancy`, `nexus-ingestion`, `nexus-ai-governance`, `nexus-api-conventions`, `nexus-test-matrix`, `nexus-failure-lab`, `nexus-dod-review`, `nexus-sdk`. Each has a "Pending verification" section referencing S-1 to S-7 as not executed. |
| Spike code | Created by this task only, isolated in `spikes/` (own `package.json`). No existing frontend/backend code was touched (there was none). |

## 2. Machine environment (at audit time)

| Tool | State |
|---|---|
| Node.js | v24.16.0 (pg-boss 12 needs >= 22.12: satisfied) |
| npm | 11.13.0 |
| pnpm | **not installed** (relevant to U-10) |
| Docker CLI | present, **daemon was not running**; Docker Desktop 29.4.3 was started by this task |
| PostgreSQL / `psql` | not installed locally; containers used instead |
| git | installed |
| LLM provider keys | none set (`ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `GOOGLE_API_KEY`, `GEMINI_API_KEY`, `OPENROUTER_API_KEY`) |

## 3. Side effects of this task on the machine (for transparency and cleanup)

- Docker Desktop was started (it was not running).
- Images `postgres:16` and `postgres:17` pulled; containers `nexus-spike-pg17` (port 55417) and `nexus-spike-pg16` (port 55416) are running with a throwaway superuser password.
- `spikes/node_modules` installed (dependencies listed in each report; all confined to `spikes/`).
- Two npm tarballs for `@opentelemetry/otlp-grpc-exporter-base@0.57.2` and `@opentelemetry/otlp-transformer@0.57.2` were downloaded and **extracted without executing any code** under the job temp directory (`.claude/jobs/39e7f503/tmp/otlp-protos`); one generated file (`root.js`) was vendored into `spikes/s2-otlp/vendor/` with its Apache-2.0 license.
- Cleanup: `docker rm -f nexus-spike-pg17 nexus-spike-pg16`; delete `spikes/node_modules`.

## 4. Open items from the audit

### U-13: existing `backend/` and `frontend/` folders vs the `apps/` layout

**Evidence:** both folders are empty, have no history (not a git repo) and nothing depends on them. There is no migration cost either way.

**Recommendation (owner decision still required):** adopt the ADR-001 layout (`apps/api`, `apps/web`) at scaffold time and delete the two empty folders. Keeping `backend/` and `frontend/` is equally workable technically, but then ADR-001 section 3 item 6 and the PRD section 16 tree must be amended so that every skill and doc keeps pointing at the real paths. **Not restructured in this task.**

### U-11: should `packages/sdk-node` be in the initial workspace?

**Evidence from the spikes:** the corpus test in S-7 needs two things that live in different packages under ADR-001: the **V8 stack parser and path normalization** (SDK-side, `SDK-SPEC` section 4) and the **fingerprint algorithm** (server-side, `packages/shared`). A single shared corpus must run through both, which requires the SDK package to be importable by the shared/server tests (as a dev dependency) or the parser to be duplicated (which would let SDK and server drift). S-2 shows the OTLP path maps independently of the SDK, so the SDK is not needed for that.

**Recommendation:** keep `packages/sdk-node` in the initial workspace as ADR-001 proposes, and make it a dev dependency of the fingerprint/corpus tests. **Not created in this task.**

### U-10: module boundaries and lint tooling

**Executed (spike S-8):** `dependency-cruiser` enforces the ADR-001 dependency matrix and the "public index only" rule, with the config **generated from the matrix** (see `S-8` section in `ARCHITECTURE-DECISIONS.md`). Good and bad fixtures behave as required. Two tooling gotchas were found: the `json` reporter exits 0 even with violations (CI must use the `err` reporter or inspect `summary.error`), and Windows absolute paths defeat the `/modules/` regexes (run from the repo root with relative paths).

**Not verified:** TypeScript/NestJS path aliases and `eslint-plugin-boundaries` as an alternative (only plain `.mjs` imports were exercised).

**Still open under U-10:** the monorepo package manager. `pnpm` is not installed on this machine; the spikes used npm. The decision (pnpm workspaces per ADR-001's default, or npm workspaces) should be made before the walking skeleton, and pnpm must be installed (for example via `corepack enable`) if chosen.
