# ADR-007: MVP Scope, Priorities, and Portfolio-Grade Positioning

- **Status:** Approved baseline (owner, 17 November 2026). **Amended 17 November 2026 after technical validation** (scope note below only). Open: U-4; U-3 (provider) gates Phase 5. The 20-26 week estimate is an unvalidated planning assumption (A-12). Cross-ADR pending items: S-4, PgBouncer, `pg_partman`, OTLP tier 2, assembled-system load testing, S-6/U-3, partition-owner split verification, retry jitter mapping, pg-boss heartbeat.
- **Date:** 17 November 2026
- **Related:** all ADRs, `nexus-prd.md` sections 1, 3, 12, 13
- **Resolves review items:** #1 (realistic timeline), #2 (P0/P1 contradictions), #12 (positioning)

## 1. Context and problem

The original PRD had three problems at the scope level:

1. **Positioning was ambiguous.** It read as a competing product (Sentry/Datadog/incident.io class) and as a portfolio piece at the same time.
2. **The 12-week plan was not credible** for a solo developer given the P0 list (multi-tenant auth, ingestion pipeline, grouping, incidents, log explorer, AI).
3. **Priorities contradicted each other.** The flagship AI example needs a connection-pool metric (metrics were P2); AI deployment analysis and the demo needed deployments (P1); incidents were created automatically by rules (P0) while alert rules were P1 although they are the same mechanism.

## 2. Alternatives considered

| Option | Verdict |
|---|---|
| Position as a product competing with incumbents | Rejected. Requires breadth (many SDKs, integrations, scale, pricing, support) that is not the goal. |
| Keep the 12-week plan and cut features to fit | Rejected. Cutting to fit would remove the very depth (tenant isolation, reliability, evaluated AI) that makes the project credible. |
| **Portfolio-grade, product-shaped; fewer features, deeper rigor; realistic 20-26 week estimate** | **Chosen.** |

## 3. Decision

### 3.1 Positioning statement

NEXUS is a **portfolio-grade, product-shaped** AI production-incident intelligence platform. It exists to demonstrate, with working code and reproducible evidence: reliable asynchronous ingestion, multi-tenant security proven by tests, error grouping and incident management, evidence-backed AI investigation with measured quality, failure simulation, and operational readiness. It does **not** attempt to out-feature Sentry, Datadog or incident.io. Reviewers should be able to conclude: "this engineer understands failure modes, isolation, and evaluation," not "this replaces our tooling."

Implications for prioritization: when forced to choose, prefer depth and proof (tests, failure lab, evaluation, runbooks) over breadth (integrations, UI polish, protocol coverage).

### 3.2 Revised priorities (resolves #2)

| Capability | Old | New | Reason |
|---|---|---|---|
| Deployment **events** (register via API/CI, store release and commit sha) | P1 | **P0** | AI deployment analysis and demo scenario depend on it |
| GitHub integration (commit comparison, PRs) | P1 | P1 (post-MVP) | Not needed for exit criteria |
| Metrics: gauge and delta-counter points, threshold rules, simple time-series view | P2 | **P0** | Pool-utilization evidence and error-rate scenarios need them |
| Histograms, metric query language, dashboards | P2 | P2 | Not a metrics backend |
| Trace/span storage and trace UI | P2 | P2 (Phase 6 tier 2 storage only) | Correlation by `trace_id` is enough for MVP |
| Incident rules and alert rules | P0 / P1 | **One unified `rules` model, P0** | Same mechanism; see ARCHITECTURE section 7 |
| Notifications: email and generic webhook | P1 | **P0** | An alert that cannot notify is not an alert |
| Slack notifications | P1 | P1 | Post-MVP |
| Escalation policies, quiet hours | P1 | P2 | Enterprise SRE workflow |
| Live log streaming (WebSocket) | P0 | P2 (use polling refresh) | Cost/benefit |
| Saved log queries | P0 | P1 | Convenience only |
| Google OAuth | P0 | P1 | Email/password sessions suffice |
| Incident merging | P0 | P1 | Rare path; suppression/dedup covers MVP |
| Org switching UI polish | P0 | P1 (switching works via URL) | Cosmetic |

### 3.3 Release definition

- **MVP (public technical demo)** = Phases 1-5 and Phase 7. Phase 6 (expanded OTLP, GitHub, deployment context from GitHub, Slack) is **optional for the MVP demo** and may run after Phase 7 (open decision U-4). PRD exit criteria are unchanged.
- Phase numbering preserves the owner's requested order; the Phase 6/7 relationship is flexible by design.

### 3.4 Timeline (resolves #1)

Planning estimate for the full phased scope: **20-26 weeks** for one developer at a sustainable pace (assumption A-12: roughly 30 focused hours per week, including tests and documentation, with no allowance for external blockers).

| Phase | Weeks (low-high) |
|---|---|
| 1 Walking skeleton | 3-4 |
| 2 Multi-tenancy and security | 3-4 |
| 3 Incident intelligence | 5-6 |
| 4 Failure lab and evaluation | 2-3 |
| 5 AI investigation | 3-4 |
| 6 Integrations | 2-3 |
| 7 Production hardening | 2 |
| **Total** | **20-26** |

Estimates are revisited at every phase exit using actuals. If a phase overruns by more than 25 percent, the response is to cut scope using the priority table, not to remove tests.

## 4. Reasons

- Clear positioning lets every later trade-off be settled by one question: does this demonstrate engineering rigor?
- Resolving priority contradictions before building avoids discovering at Phase 5 that the AI has no signals to analyze.
- An honest estimate protects the quality gates (tests, isolation proofs, evaluation) that are the project's value.

## 5. Consequences and trade-offs

- Fewer visible features at demo time (no Slack/GitHub in the MVP, no live streaming, no trace UI); mitigated by a strong failure lab, runbooks and evaluation report as demo assets.
- Moving metrics, deployments and notifications into P0 grows the MVP; offset by the P1/P2 demotions above.
- A 20-26 week plan delays a first public artifact; mitigated by the walking skeleton in Phase 1, which is demoable immediately.

### What this decision does not solve

- It does not remove the schedule risk of a solo build; it only makes the estimate honest.
- Portfolio positioning does not reduce the need for real security and reliability work; the same standards apply.

## 6. Risks and unresolved questions

- **U-4:** demo before Phase 6, or complete Phase 6 first? Default: demo after Phase 7, Phase 6 afterwards.
- Phase 3 is the largest and riskiest phase (lifecycle, rules, notifications, logs, metrics ingestion, and the real-error fingerprint corpus gate). Pre-agreed contingency: defer notifications' webhook channel or the log explorer UI polish before touching tests.

## Amendment 17 November 2026 (technical validation)

- **Scope change requested by the owner:** the Phase 1 walking skeleton includes **minimal error grouping (fingerprint v1)** and a dev-only Errors dashboard, so the first milestone is one end-to-end flow: Node SDK to ingestion API (project API key) to the pg-boss durable queue to the worker to tenant-scoped persistence to error grouping to the Errors dashboard. This moves the grouping implementation from Phase 3 to Phase 1; the **real-error corpus (at least 60 cases from the demo services, S-7) remains a Phase 3 gate**. The overall 20-26 week estimate is unchanged and still unvalidated; revisit at the Phase 1 exit.
- No priority changes. U-4 is unchanged.
- Estimates assume the spikes S-1 to S-7 complete inside the phases that list them; a failed S-1 adds roughly one week.
