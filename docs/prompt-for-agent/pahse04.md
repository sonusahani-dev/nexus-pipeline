# NEXUS — Phase 4, Milestone 2: Planning & Safety Review

You are working on **NEXUS — AI Production Incident Intelligence Platform**, governed by PRD v1.0 dated 17 November 2026.

Product promise: **Detect. Investigate. Understand. Resolve.**

Phase 3 is formally closed as:

`CLOSED — ACCEPTED WITH DOCUMENTED FOLLOW-UPS`

Phase 4 Milestone 1 (Failure Lab Foundation) has been implemented locally. Its implementation and verification are documented in:

- `docs/PHASE4-MILESTONE-1.md`
- `apps/failure-lab/`

The next proposed milestone is:

**Milestone 2 — Failure Lab Runner + Isolated Product Integration + First End-to-End Scenario Comparison**

## IMPORTANT: Current authorization

You are authorized to:
- Inspect the repository and relevant documentation.
- Review Milestone 1 implementation.
- Analyze dependencies and identify risks.
- Prepare a detailed Milestone 2 implementation plan.
- Propose acceptance criteria and verification commands.

You are NOT authorized yet to:
- Implement the runner.
- Create, migrate, reset, drop or modify any database.
- Start API/worker processes against any database.
- Replay datasets.
- Create organizations, projects, rules or incidents.
- Modify production application behavior.
- Commit or push anything.

**This is a planning-only task. Stop after presenting the plan. Wait for explicit approval before implementation.**

---

## 1. Mandatory repository inspection

Before proposing anything, inspect the actual repository state.

Read:

1. `nexus-prd.md`
2. `docs/ARCHITECTURE.md`
3. `docs/PHASE3-IMPLEMENTATION-PLAN.md`
4. `docs/PHASE3-CLOSURE-REPORT.md`
5. `docs/PHASE3-FINAL-CLOSURE-REVIEW.md`
6. `docs/PHASE4-READINESS-REVIEW.md`
7. `docs/PHASE4-MILESTONE-1.md`
8. `docs/SDK-SPEC.md`
9. `docs/AI-GOVERNANCE.md`
10. Relevant ADRs.
11. Relevant `.claude/skills/`, especially:
    - `nexus-tenancy`
    - `nexus-ingestion`
    - `nexus-api-conventions`
    - `nexus-test-matrix`
    - `nexus-failure-lab`
    - `nexus-dod-review`

Inspect the complete `apps/failure-lab/` implementation, including:
- Scenario specifications.
- Negative scenarios.
- Rule specifications.
- Seeded generators.
- Dataset writer, reader and CLI.
- Safety guards.
- Tests and README.

Inspect existing API routes, services, database schemas, worker processing, authorization and test infrastructure that the proposed runner would depend on.

Do not assume a route, API contract, database behavior or permission exists. Verify it in the source.

## 2. Proposed Milestone 2 scope

The proposed milestone should establish a safe, reproducible integration between Failure Lab and the real NEXUS product.

Expected workflow:

1. Validate the lab dataset and its hash.
2. Validate the target environment and database identity.
3. Start or connect to explicitly configured local API/worker processes.
4. Create a dedicated `lab-` organization through the real product API.
5. Create the required lab project and configure the necessary rules through real product APIs.
6. Replay the selected dataset using the actual supported ingestion contract.
7. Allow the real worker to process the events.
8. Retrieve the resulting groups, incidents, rule firings and other relevant output through supported product interfaces.
9. Compare actual product output with independently authored lab expectations.
10. Generate a machine-readable and human-readable evaluation report.

For this first integration milestone, focus on **Scenario 3: Elevated 500s**.

Do not silently expand the scope to all scenarios.

## 3. Database isolation — non-negotiable

The following databases are retained and must never be used as Milestone 2 targets:

- `nexus`
- `nexus_final_baseline_5016983e43`
- `nexus_final_baseline_1bb99467e7`

The previous invalid E2E run caused historical side effects in `nexus`. Do not attempt to repair, clean, restore or investigate those side effects as part of this milestone.

The implementation plan must specify:

- A new explicitly named disposable database for the lab run.
- How the database is provisioned separately from existing databases.
- How all four role URLs are checked:
  - owner
  - app
  - worker
  - maint
- How each process independently verifies `current_database()`.
- How the runner verifies the expected database name before starting.
- How the runner aborts on missing or mismatched identity.
- How the existing `tools/e2e/db-identity-guard.cjs` can be reused safely, if applicable.
- How migrations and queue installation are scoped exclusively to the new database.
- How test results record the database identity without exposing credentials.

Do not execute any database commands during this planning task.

## 4. Runner architecture

Propose the smallest practical architecture.

Prefer:
- Plain Node ESM.
- Existing workspace conventions.
- Existing shared contracts and validators.
- Existing product APIs.
- Deterministic execution.
- Explicit configuration.
- Clear failure reporting.

Avoid:
- New third-party dependencies unless justified.
- Duplicating product business logic.
- Direct database writes from the lab runner.
- Bypassing authentication or authorization.
- Test-only production routes.
- Hardcoded credentials.
- Unnecessary abstractions or premature framework design.

Explain whether the runner should live inside `apps/failure-lab/` or in a separate package, based on actual repository boundaries.

## 5. Safety and tenant isolation

The plan must demonstrate how the runner prevents:

- Accidental connection to `nexus` or retained baseline databases.
- Cross-tenant data access.
- Creation of non-lab organizations.
- Use of non-lab projects or API keys.
- Requests to external or production targets.
- Dataset overwrite or accidental mutation.
- Duplicate replay causing uncontrolled data growth.
- Cleanup of resources not created by the current run.

All resources must be traceable to a unique lab run ID.

Cleanup, if included, must be restricted to resources created by that exact run. Prefer explicit ownership markers and verified resource IDs over broad deletion queries.

Do not implement a cleanup mechanism that can delete existing organizations, projects, events or rules.

Loopback-only target restrictions must remain enforced. Do not introduce an environment variable, test switch or code path that bypasses SSRF protections.

## 6. Scenario 3 evaluation design

Define measurable expectations for the Elevated 500s scenario.

The plan must specify:

- Input dataset and seed.
- Expected event count.
- Expected error-group behavior.
- Expected incident behavior.
- Expected rule firings.
- Expected severity and lifecycle behavior.
- Expected time window and cooldown handling.
- How delayed or asynchronous worker processing is handled.
- How actual results are correlated with the lab run.
- How false positives and false negatives are calculated.
- How missing or unexpected outputs are reported.

Do not let the evaluator derive expected labels from NEXUS output.

Expected outcomes must come from independently authored lab specifications.

If a required product capability or API is missing, report the gap. Do not invent an endpoint or change production behavior to make the lab pass.

## 7. Evaluation report

Propose a report format containing:

- Run ID.
- Dataset ID and hash.
- Scenario and seed.
- Database identity.
- Product/API/worker version information where available.
- Input counts.
- Processed counts.
- Expected outputs.
- Actual outputs.
- Rule firing comparison.
- False positives.
- False negatives.
- Unmatched records.
- Errors and timeouts.
- Safety guard results.
- Final PASS / FAIL / INCONCLUSIVE result.

The report must distinguish:
- Product failure.
- Lab runner failure.
- Environment/setup failure.
- Insufficient evidence.

A timeout must never automatically be treated as a product failure without explaining the evidence.

## 8. Testing strategy

Specify tests at each level:

- Unit tests for runner configuration and validation.
- Dataset integrity tests.
- Database identity guard tests.
- Scenario expectation tests.
- API integration tests.
- Worker processing verification.
- Tenant-isolation tests.
- Negative safety tests.
- Repeatability tests.
- Failure/recovery behavior.

Identify which tests can run without PostgreSQL and which require a disposable isolated database.

Do not run the tests during this planning-only task.

## 9. Documentation updates

Identify which documents should change during implementation.

At minimum consider:
- `docs/PHASE4-MILESTONE-2.md`
- `apps/failure-lab/README.md`
- `docs/PHASE3-CLOSURE-REPORT.md` only if a genuine historical correction is required.

Do not rewrite historical Phase 3 evidence unnecessarily.

## 10. Required final response

Return a structured planning report with:

1. Repository findings and actual existing capabilities.
2. Proposed Milestone 2 architecture.
3. Exact implementation file plan.
4. Database isolation and identity-verification design.
5. Security and tenant-isolation design.
6. Scenario 3 evaluation specification.
7. Test plan and exact commands.
8. Acceptance criteria.
9. Risks, unknowns and decisions requiring my approval.
10. Estimated implementation sequence in small sub-milestones.

For every proposed integration point, mention the actual source file or existing API contract that supports it.

Clearly separate:
- Verified existing capabilities.
- Proposed new implementation.
- Missing capabilities.
- Owner decisions.

### Final stop condition

Do not modify files.
Do not run database commands.
Do not start services.
Do not execute replay.
Do not commit or push.

Finish by presenting the complete Milestone 2 plan and asking for explicit authorization to implement it.

**Wait for my approval.**