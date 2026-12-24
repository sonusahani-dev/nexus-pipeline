# Phase 3 Part A: Incident Lifecycle, Detection Rules, Error-Group Correlation, Service Relationships

- **Status:** PLANNING PROPOSAL (not approved, no code written). Author: part A planner. Part B (log explorer, deployments, notification rules/channels, Failure Lab) owns `log_events`, `deployments`, `notification_channels`, `notification_deliveries`.
- **Builds on:** PRD 4.5, 4.9, 12 (Phase 3); ARCHITECTURE 5-8; DATABASE 2, 3, 7; ADR-001/003/004/007; SECURITY 4; PHASE2-PLAN; the real Phase 1/2 code (`error_groups` 0002, `withTenant`, `OrgScoped`, `recordAudit`, `bossDbFromTx`, `rbac.ts`, `worker.service.ts`).
- **Principles:** modular monolith, PostgreSQL + pg-boss only, no new packages, hand-written SQL with `ENABLE` + `FORCE` RLS, deterministic and explainable logic, no AI.

## 0. Findings from the code that shape this plan

| # | Finding (verified in repo) | Consequence |
|---|---|---|
| F1 | `error_groups` (0002) has `status` only: no `regressed`, `resolved_at`, `resolved_by`, `resolved_in_release`, `ignored_until`. No API changes group status. `nexus_app` has SELECT only on it. | Regression detection (ARCH 8.3) needs 0006 columns, a status-change API (`PATCH /errors/{id}`), and column-level UPDATE for `nexus_app`. |
| F2 | `organizations.incident_seq` (DATABASE 4) does **not** exist in migrations; `nexus_app` may only UPDATE `(name, deleted_at)` of `organizations`. | Per-org incident numbering uses a new `incident_counters` table, not a grant widening on `organizations`. |
| F3 | `nexus_system` role does not exist (`docker/initdb/01-roles.sh` has only app/worker/maint/definer/partitioner). The sweeper (ARCH 7.2) needs tenant enumeration. | Recommended: a `SECURITY DEFINER` enumeration function owned by `nexus_definer` (same hardened pattern as `auth_lookup_api_key`, `purge_ingest_idempotency`) instead of a new BYPASSRLS login role. ADR-003 3.1 amendment needed (Open question Q1). |
| F4 | Boundary matrix: `rules` -> {platform, catalog, telemetry, errors}; `incidents` -> {platform, tenancy, catalog, errors, rules}; `notifications` -> {..., incidents}. `incidents` may NOT import `telemetry`. | Correlation queries over `error_events` (trace ids) live in `errors` (public `ErrorEvidenceReader`). `rules` cannot call `incidents`: rules emit a queue job, incidents consume it. `incidents` cannot call `notifications`: it emits queue jobs. |
| F5 | `error_events` is owned by `nexus_partitioner`; `nexus_owner` cannot `CREATE INDEX` on it without `SET ROLE`. Existing index: `(org, project, service, occurred_at DESC)`, `(org, trace_id)`. | Project-wide threshold rules without a service filter may scan many services; measured, index decision in Q6. |
| F6 | Ingest worker: one tenant tx per request in `process-request.ts`; `ensureGroups` upserts with a no-op `DO UPDATE` (returns id + row lock). Queue port `IngestQueue.enqueueProcessRequest(tx, ...)` uses `bossDbFromTx`. | Fast path hooks plug into `TelemetryService.storeErrorEvents` and extend the port with `enqueueFastPath(tx, job)`; "created" is detectable via `RETURNING (xmax = 0)`. |
| F7 | RBAC has `incident.read` (viewer+), `incident.manage` (engineer+). No rule permissions. SECURITY 4 says rules are admin-managed, engineers comment/assign/transition. | Add `rule.read` (viewer+), `rule.manage` (admin+), `incident.moderate` (admin+) to `rbac.ts` and SECURITY 4.1 (see 1.4). |
| F8 | SDK `attributes` are free-form (`endpoint`, `status_code`, ...); there are no spans/parent ids until Phase 6. | Observed service dependencies are limited to an explicit `peer.service` attribute and trace co-occurrence (undirected). No invented direction. |

## 0.1 Conventions, naming and migration sequence

Naming deviations from DATABASE.md 7 (docs to be updated at implementation; Part B please use the new names): `incident_signals` -> **`incident_links`**, `incident_timeline` -> **`incident_events`**, `notifications` -> `notification_deliveries` (Part B). `rule_state`, `rule_firings`, `incident_comments` keep their names.

Migration sequence (hand-written SQL, run by `nexus_owner`; Part A reserves 0006-0009, Part B 0010+; renumber only at merge, never edit an applied file):

| # | File | Contents |
|---|---|---|
| 0006 | `0006_error_group_lifecycle_rules.sql` | `error_groups` lifecycle columns + grants; `rules`, `rule_state`, `rule_firings`; enumeration function `list_rule_tenants()` |
| 0007 | `0007_incidents.sql` | `incident_counters`, `incidents`, `incident_events`, `incident_links`, `incident_comments`, immutability trigger |
| 0008 | `0008_service_dependencies.sql` | `service_dependencies` |
| 0009 | `0009_incident_indexes_followups.sql` | reserved for measured index changes (e.g. `error_events` project-time index via `SET ROLE nexus_partitioner`, Q6) |

Common to every new table: `id uuid PRIMARY KEY` (UUIDv7 from the app), `organization_id uuid NOT NULL`, `UNIQUE (organization_id, id)`, composite FKs `(organization_id, x_id)` to parents, `REVOKE ALL ... FROM PUBLIC`, `ENABLE` + `FORCE ROW LEVEL SECURITY`, and the standard policy (DATABASE 3.1, copied from 0002):

```sql
CREATE POLICY tenant_isolation ON <t>
  USING      (organization_id = (SELECT nullif(current_setting('app.org_id', true), '')::uuid))
  WITH CHECK (organization_id = (SELECT nullif(current_setting('app.org_id', true), '')::uuid));
```

Shared constants (`packages/shared/src/incidents.ts`, pure, no dependencies): `INCIDENT_STATUSES`, `TRANSITIONS` table, `SEVERITIES` + rank, `RESOLUTION_TYPES`, `CORRELATION_WINDOW_S=1800`, `REOPEN_WINDOW_S=3600`, `TRACE_CORRELATION_WINDOW_S=900`, `DEPENDENCY_CORRELATION_WINDOW_S=600`, `RULE_LATENESS_S=120`, `REGRESSION_GRACE_S=60`, rule param Zod-free validators (hand-written guards, as in `process-request.ts`, unless Zod is already a dependency of `apps/api`; check before choosing).

---

# A2. Incident detection: unified rules (built first; A1 and A3 consume it)

## A2.1 User value

An engineer defines, per project and environment, what "something is wrong" means (a new error group, a regression, N errors in a window; metric threshold and failed deployment when Part B/metrics land) and what to do (open or update an incident, notify). Detection is deterministic, auditable (every firing is stored with the observed value and window) and does not page for every error event: cooldown, hysteresis and idempotent firing keys suppress duplicates. Rule changes are admin-only and audited; engineers can read rules and see why an incident opened.

## A2.2 Database changes

### 0006: `error_groups` lifecycle (prerequisite for regression, F1)

```sql
ALTER TABLE error_groups
  ADD COLUMN regressed boolean NOT NULL DEFAULT false,
  ADD COLUMN regressed_at timestamptz,
  ADD COLUMN resolved_at timestamptz,
  ADD COLUMN resolved_by uuid,                    -- user id (soft: users are global, no FK)
  ADD COLUMN resolved_in_release text,
  ADD COLUMN ignored_until timestamptz,
  ADD CONSTRAINT error_groups_resolved_chk CHECK (status <> 'resolved' OR resolved_at IS NOT NULL);
GRANT UPDATE (status, regressed, regressed_at, resolved_at, resolved_by, resolved_in_release, ignored_until) ON error_groups TO nexus_app;
-- nexus_worker already has table-level UPDATE (0002)
```

Existing resolved rows (none can exist: no API) need no backfill.

### 0006: `rules`

```sql
CREATE TABLE rules (
  id uuid PRIMARY KEY, organization_id uuid NOT NULL,
  project_id uuid NOT NULL, environment_id uuid NOT NULL,        -- assumption A-A1: rule is per environment (needed for the correlation key)
  service_id uuid,                                               -- NULL = every service in the project/environment
  name text NOT NULL CHECK (length(name) BETWEEN 1 AND 120),
  description text CHECK (length(description) <= 1000),
  enabled boolean NOT NULL DEFAULT true,
  condition_type text NOT NULL CHECK (condition_type IN ('error_count_threshold','new_error_group','error_regression','metric_threshold','deployment_failed')),
  params jsonb NOT NULL, params_version int NOT NULL DEFAULT 1,
  window_seconds int, eval_interval_seconds int,                 -- NULL for fast-path types
  severity text NOT NULL CHECK (severity IN ('critical','high','medium','low')),
  correlation_scope text NOT NULL DEFAULT 'service' CHECK (correlation_scope IN ('rule','service','project')),
  cooldown_seconds int NOT NULL DEFAULT 300 CHECK (cooldown_seconds BETWEEN 30 AND 86400),
  actions jsonb NOT NULL,                                        -- {"open_incident":true,"notify":{"channel_ids":["<uuid>",...]}} ; >= 1 action
  version int NOT NULL DEFAULT 1,                                -- optimistic concurrency (If-Match style expected_version)
  created_by uuid NOT NULL, created_at timestamptz NOT NULL DEFAULT now(),
  updated_by uuid, updated_at timestamptz NOT NULL DEFAULT now(), deleted_at timestamptz,
  UNIQUE (organization_id, id),
  FOREIGN KEY (organization_id, project_id) REFERENCES projects (organization_id, id),
  FOREIGN KEY (organization_id, environment_id) REFERENCES environments (organization_id, id),
  FOREIGN KEY (organization_id, service_id) REFERENCES services (organization_id, id),
  CHECK ((condition_type IN ('new_error_group','error_regression','deployment_failed') AND window_seconds IS NULL AND eval_interval_seconds IS NULL)
      OR (condition_type IN ('error_count_threshold','metric_threshold') AND window_seconds BETWEEN 30 AND 86400 AND eval_interval_seconds >= 30)),
  CHECK (jsonb_typeof(actions) = 'object' AND (actions ? 'open_incident' OR actions ? 'notify'))
);
CREATE UNIQUE INDEX rules_name_uq ON rules (organization_id, project_id, environment_id, lower(name)) WHERE deleted_at IS NULL;
CREATE INDEX rules_eval ON rules (organization_id, project_id, environment_id, condition_type) WHERE enabled AND deleted_at IS NULL;
```

`params` is validated in the service per `(condition_type, params_version)`:

| condition_type | params | Evaluated by | Phase 3 owner |
|---|---|---|---|
| `error_count_threshold` | `{threshold:int 1..100000, group_id?:uuid, min_severity?, handled?:bool}` | scheduled | A |
| `new_error_group` | `{min_severity?}` | fast path | A |
| `error_regression` | `{}` | fast path | A |
| `metric_threshold` | `{series_name, aggregation:'avg'\|'max'\|'min'\|'sum', operator:'gt'\|'gte'\|'lt'\|'lte', threshold:number, min_points:int>=1}` | scheduled | A defines schema + evaluator registry; the evaluator is enabled only when the `metric_points` migration exists (Q4: who owns metrics storage) |
| `deployment_failed` | `{}` | fast path emitted by Part B | A consumes `rule-fast-path` kind `deployment_failed` |

Limits: 100 non-deleted rules per project (assumption), `notify.channel_ids` <= 20. Channel ids are **soft references** (no FK: `notification_channels` is Part B's). Because the matrix forbids `rules` importing `notifications`, validation on write goes through an injected port token `CHANNEL_EXISTENCE` (`exist(tx, ids)` returning missing ids; declared in `platform`, implemented by Part B, wired in `app.module.ts`) and runs under the caller's `withTenant` tx. Dangling ids at delivery time are skipped by Part B and recorded as a failed delivery, never an error in A.

### 0006: `rule_state`, `rule_firings`

```sql
CREATE TABLE rule_state (
  organization_id uuid NOT NULL, rule_id uuid NOT NULL,
  state text NOT NULL DEFAULT 'ok' CHECK (state IN ('ok','firing')),
  consecutive_ok int NOT NULL DEFAULT 0, last_evaluated_at timestamptz, last_fired_at timestamptz,
  cooldown_until timestamptz, last_value double precision,
  PRIMARY KEY (organization_id, rule_id),
  FOREIGN KEY (organization_id, rule_id) REFERENCES rules (organization_id, id) ON DELETE CASCADE);

CREATE TABLE rule_firings (
  id uuid PRIMARY KEY, organization_id uuid NOT NULL, rule_id uuid NOT NULL,
  kind text NOT NULL CHECK (kind IN ('fired','signal')),     -- 'fired' = ok->firing or fast-path hit; 'signal' = repeat while firing after cooldown
  fired_at timestamptz NOT NULL DEFAULT now(),
  window_start timestamptz, window_end timestamptz, observed_value double precision,
  subject_type text, subject_id uuid,                        -- 'error_group' | 'deployment' | NULL
  dedup_key text NOT NULL,
  incident_id uuid, details jsonb NOT NULL DEFAULT '{}'::jsonb,
  UNIQUE (organization_id, rule_id, dedup_key), UNIQUE (organization_id, id),
  FOREIGN KEY (organization_id, rule_id) REFERENCES rules (organization_id, id));
CREATE INDEX rule_firings_rule_time ON rule_firings (organization_id, rule_id, fired_at DESC);
```

Dedup keys (deterministic, the idempotency anchor): `new_error_group:{group_id}`; `regression:{group_id}:{regressed_at epoch ms}` (one per regression cycle); `deployment_failed:{deployment_id}`; scheduled: `sched:{floor(tickEpoch / cooldown_seconds)}`.

Grants: `nexus_app`: SELECT on `rules` (+ INSERT, UPDATE: management API, no DELETE: soft delete), SELECT on `rule_state`, `rule_firings`. `nexus_worker`: SELECT on `rules`; SELECT, INSERT, UPDATE on `rule_state`; SELECT, INSERT, `UPDATE (incident_id)` on `rule_firings`.

### 0006: tenant enumeration for the sweeper (Q1)

```sql
CREATE FUNCTION public.list_rule_tenants() RETURNS TABLE (organization_id uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT DISTINCT r.organization_id FROM public.rules r WHERE r.enabled AND r.deleted_at IS NULL AND r.eval_interval_seconds IS NOT NULL
  UNION SELECT DISTINCT i.organization_id FROM public.incidents i WHERE i.status NOT IN ('resolved','postmortem') $$;
ALTER FUNCTION ... OWNER TO nexus_definer;  -- plus: GRANT SELECT (organization_id, enabled, deleted_at, eval_interval_seconds) ON rules / (organization_id, status) ON incidents TO nexus_definer,
                                            --   policy "enum_definer" FOR SELECT TO nexus_definer USING (true) on both tables; REVOKE EXECUTE FROM PUBLIC; GRANT EXECUTE TO nexus_worker.
```

The function returns ids only, never rows. (This function references `incidents`, so it ships in 0007; 0006 ships the `rules` half and 0007 replaces it with `CREATE OR REPLACE`.)

## A2.3 API requirements

Base `/api/v1/orgs/{orgId}`. Errors are `application/problem+json` with the existing `code`s (`validation_failed` 422/400, `not_found` 404, `forbidden` 403) plus new: `version_conflict` 409, `rule_limit_reached` 409, `invalid_params` 422 (with `errors[]` per field in `extra`), `unknown_channel` 422, `project_archived` 409 (existing).

| Route | Permission | Request / response |
|---|---|---|
| `GET /rules?project_id&environment_id&service_id&condition_type&enabled&limit&cursor` | `rule.read` | `{items:[Rule], next_cursor}`, keyset `(created_at, id)` desc, limit 1..100 (default 25, as `errors`) |
| `POST /rules` | `rule.manage` | body = Rule fields (no ids/state); `Idempotency-Key` honored (`rules.idempotency_key` not needed: unique name returns 409 `name_taken`); 201 `Rule` (+`state:'ok'`) |
| `GET /rules/{ruleId}` | `rule.read` | `Rule` + `state` (state, last_evaluated_at, last_value, cooldown_until) |
| `PATCH /rules/{ruleId}` | `rule.manage` | partial update + required `expected_version`; changing `condition_type` is rejected (create new); resets `rule_state` when params/window change |
| `DELETE /rules/{ruleId}` | `rule.manage` | soft delete (`deleted_at`, `enabled=false`), firings kept; 204 |
| `POST /rules/{ruleId}/test` | `rule.manage` | read-only dry run over the last window: `{would_fire, observed_value, window_start, window_end, sample_group_ids[]}`; never writes; rate-limited to 10/min/org (platform throttle) |
| `GET /rules/{ruleId}/firings?limit&cursor` | `rule.read` | `{items:[{id, kind, fired_at, observed_value, window_start, window_end, subject_type, subject_id, incident_id, details}], next_cursor}` |
| `PATCH /errors/{groupId}` (extends `errors` module) | `incident.manage` | `{status:'resolved'\|'unresolved'\|'ignored', resolved_in_release?, ignored_until?}`; sets `resolved_at/by`, clears `regressed` on manual unresolve; 409 `invalid_group_transition` for `ignored->resolved` without unresolve (assumption); audit `error_group.status_changed` |

Every mutation writes `recordAudit` (`rule.created|updated|deleted|enabled|disabled`, `error_group.status_changed`) in the same tx. Rule `PATCH` that only toggles `enabled` is a distinct audit action.

## A2.4 Frontend requirements (apps/web)

- `app/orgs/[orgId]/rules/page.tsx`: table (name, project/env/service, condition summary, severity, enabled toggle, last state, last fired). Viewer/engineer see read-only (hide controls via `apps/web/lib/rbac.ts`, mirrored from `rbac.ts` with the 3 new permissions).
- `rules/new/page.tsx` and `rules/[ruleId]/page.tsx`: one form component `RuleForm` with a condition-type selector that swaps a typed params sub-form (`ErrorCountParams`, `NewGroupParams`, ...); live "Test rule" button calling `/test`; shows validation errors from `invalid_params`; actions section (open incident checkbox, channel multi-select populated by Part B's channel list endpoint).
- `rules/[ruleId]/page.tsx` also shows the firings table and a link to each created incident.
- `errors/[id]` (existing `error-detail.tsx`): add resolve / reopen / ignore buttons (engineer+), "regressed" badge, resolved release input.
- Server actions in `app/actions/rules.ts`, `app/actions/errors.ts` (existing pattern: CSRF header via `lib/api-core.ts`).

## A2.5 Background processing

| Queue (pool `rules`) | Producer | Payload (ids only) | Retry / idempotency | DB role |
|---|---|---|---|---|
| `rule-fast-path` (+ `rule-fast-path-dlq`) | ingest worker in the same tx as the group change (`TelemetryService`); Part B for deployments | `{organizationId, kind:'new_error_group'\|'error_regression'\|'deployment_failed', subjectId, occurredAt}` | retryLimit 5, backoff, expire 60 s; `singletonKey = fp:{orgId}:{kind}:{subjectId}:{cycle}`; real dedup = `rule_firings` unique | `nexus_worker` |
| `evaluate-rules` (+ dlq) | maintenance sweeper | `{organizationId, tickAt}` (tickAt floored to 30 s) | retryLimit 2, expire 60 s, `singletonKey = eval:{orgId}` with `singletonSeconds 30` (no overlap per org); per-rule `SELECT ... FOR UPDATE` on `rule_state` serializes any duplicate evaluator | `nexus_worker` |
| `process-rule-firing` (+ dlq) | rules handlers (same tx as the firing insert) | `{organizationId, firingId}` | retryLimit 8 backoff; consumer is idempotent (A1.5) | `nexus_worker` |

**Fast path hook (ingest worker).** In `ErrorGroupingService.ensureGroups` return `inserted` per group (`RETURNING ..., (xmax = 0) AS inserted`). In `recordOccurrences`, for each group with `status='resolved' AND lastSeen > resolved_at + 60 s` (compare with the group's `resolved_at` read under `FOR UPDATE` row lock already taken by the upsert), run `UPDATE error_groups SET status='unresolved', regressed=true, regressed_at=now() WHERE id=$ AND status='resolved' AND resolved_at < $lastSeen - interval '60 seconds' RETURNING regressed_at`; only the row that actually flipped enqueues `error_regression`. `ignored` groups never emit fast-path jobs. Events whose `occurred_at <= resolved_at + 60 s` just count (grace period). The enqueue uses `bossDbFromTx(tx)`, so it commits or rolls back with the event insert (redelivery-safe: counters and the flip only happen for newly inserted rows, ADR-004 3.2).

**Fast-path handler** (`rules` module): `withTenant(orgId)`; load the subject (group/deployment) **under tenant context** (not visible = `PoisonError` -> DLQ); select enabled matching rules from DB scope (project, environment, optional service) derived from the subject row, never from the payload; for each: `INSERT INTO rule_firings ... ON CONFLICT (organization_id, rule_id, dedup_key) DO NOTHING RETURNING id`; if inserted, enqueue `process-rule-firing` in the same tx; `rule_state` is set to `firing`, `last_fired_at=now()`, `cooldown_until=now()+cooldown`. Fast-path rules do not use hysteresis (events are discrete); cooldown is expressed by the dedup keys above.

**Scheduled evaluator** (`evaluate-rules`): for each enabled windowed rule whose `last_evaluated_at + eval_interval <= tickAt`: lock `rule_state` row `FOR UPDATE`; compute value over `[tickAt - window, tickAt)` by `occurred_at` (sliding; events up to 120 s late are included by the next tick, later ones are stored but never change an already-recorded firing); `error_count_threshold`:
```sql
SELECT count(*) FROM error_events WHERE organization_id=$1 AND project_id=$2 AND environment_id=$3
  AND occurred_at >= $4 AND occurred_at < $5 [AND service_id=$6] [AND group_id=$7] [AND severity = ANY($8)]
```
State machine: condition true and `ok` -> `firing`, insert `fired` firing (key `sched:{bucket}`); true and `firing` and `now >= cooldown_until` -> `signal` firing (same key scheme, new bucket); false -> `consecutive_ok++`, back to `ok` after 2; on that transition the incident handler (A1) adds a `condition_cleared` timeline note (no auto-resolve, ARCH 7.2). `rule_state` update and firing insert are in one tx. `rule.test` reuses the same pure evaluator with no writes.

**Sweeper** (maintenance pool, `setInterval` 30 s like the existing purge loop, single-run guard): `SELECT organization_id FROM public.list_rule_tenants()` (nexus_worker pool, definer function), then `boss.send('evaluate-rules', {organizationId, tickAt}, {singletonKey, singletonSeconds: 30})`. Add all three queues + DLQs to `queue-install.ts` (owner-run deploy step) and `WORKER_QUEUES=rules`.

## A2.6 Tenant isolation requirements

- All handlers start with `withTenant(db, payload.organizationId, ...)`; payload ids are lookup hints only. Subject not visible, rule scope mismatch or malformed payload is `PoisonError` (no retry, DLQ), never a cross-tenant search (ADR-003 3.5).
- Sweeper sees organization ids only (definer function). It never reads rule contents in a privileged context.
- `rules.service_id` / `project_id` / `environment_id` use composite FKs, so a rule cannot reference another tenant's project/service even through a forged request body; `ChannelExistence` is evaluated under the caller's `withTenant`.
- `/rules/{id}` of another org is 404 (OrgGuard) and a rule id of org A under org B's URL is 404 (RLS); `/test` also runs under the caller's tenant.
- Window queries always carry `organization_id` and `occurred_at` bounds (partition pruning).

## A2.7 Test cases

Integration (real PostgreSQL, runtime roles, no owner connections):
1. CRUD validation matrix per condition type (invalid params -> 422 `invalid_params`; `eval_interval_seconds < 30` rejected by CHECK and by service; fast-path types with a window rejected).
2. `new_error_group`: first event of a fingerprint creates one firing; redelivery of the same inbox request creates none; two different services with the same fingerprint create two groups and two firings.
3. Regression: resolve, event at `resolved_at+30s` does **not** regress (grace); event at `+61s` flips exactly once; 10 concurrent requests carrying events for the same resolved group produce exactly one `error_regression` job and one firing; second resolve/regress cycle creates a new dedup key.
4. Scheduled: threshold boundary (N-1 vs N events), window edge inclusivity, 120 s late event is counted on the next tick, a 130 s late event does not alter a recorded firing; hysteresis (2 consecutive ok before `ok`); cooldown emits one `signal` per cooldown bucket; service/group/severity filters.
5. **Concurrency:** two `evaluate-rules` handlers on the same org/tick -> one firing; kill -9 after firing insert and before commit -> no firing, retry recreates it; concurrent PATCH with stale `expected_version` -> one 409.
6. Disabled / soft-deleted rules never fire; rule update resets state.
7. Poison: payload with an org whose rules/subject are not visible goes to the DLQ in one attempt; malformed payload likewise.
8. Fast-path enqueue is transactional: forced failure after `ensureGroups` leaves no job.
9. Property-style: rule evaluation of the same data twice (shuffled event order) yields identical observed values.
10. `rule_firings` UNIQUE refuses a duplicate even when inserted as `nexus_worker` bypassing the app path.
11. Migration test (as in `packages/database/test`): grants per role (app cannot DELETE rules or write `rule_firings`; worker cannot DELETE anything), RLS FORCE and policy present on every new table, `list_rule_tenants()` owner/search_path/EXECUTE hardening, returns ids only, returns nothing without rules.

Security-matrix rows to add (route table in `security-matrix.test.ts`; the completeness test fails without them):
`GET /orgs/:orgId/rules` rule.read; `POST /orgs/:orgId/rules` rule.manage; `GET /orgs/:orgId/rules/:id` rule.read; `PATCH` rule.manage; `DELETE` rule.manage; `POST /orgs/:orgId/rules/:id/test` rule.manage; `GET /orgs/:orgId/rules/:id/firings` rule.read; `PATCH /orgs/:orgId/errors/:id` incident.manage. Plus: cross-tenant (A's rule id under B's URL = 404), engineer POST rule = 403, viewer GET rule = 200.

## A2.8 Acceptance criteria

- New group -> firing recorded within 2 s p95 of event commit at 20 events/s (demo load), measured via `rule_firings.fired_at - error_events.received_at`.
- Scheduled rule fires within one eval interval + 5 s of the threshold crossing (30 s interval: <= 35 s).
- Zero duplicate firings across 1,000 randomized redeliveries and 8 parallel worker handlers (assert by dedup key count).
- Regression is flagged exactly once per resolve cycle (test 3) and honors the 60 s grace.
- 100 percent of rule routes present in the security matrix; every `rules`/`rule_*` table passes the RLS/grant test.
- `list_rule_tenants()` returns no payload beyond ids (column check test).

## A2.9 Dependencies

Phase 1/2: `error_groups` upsert, `TelemetryService`, `IngestQueue` port, `withTenant`, `OrgScoped`, queue install step, worker pools. Part B: `deployment_failed` fast-path job producer, `ChannelExistence` provider and channel list for the UI, consumer of `rule-notify`. Part B / metrics owner: `metric_points` for `metric_threshold` (Q4). Real-error corpus gate (PRD) is independent but must pass before regression logic is declared done.

---

# A1. Incident lifecycle

## A1.1 User value

Detected problems become one trackable incident with an owner, a severity, a validated state machine, an append-only timeline, comments and the evidence that triggered it. Repeated signals attach instead of spawning duplicates; a recurring problem reopens the incident within an hour; noisy periods can be suppressed without losing signals. Engineers see what happened, who did what and why the system acted, with no AI involved.

## A1.2 Database changes (0007)

```sql
CREATE TABLE incident_counters (organization_id uuid PRIMARY KEY, last_number bigint NOT NULL DEFAULT 0);

CREATE TABLE incidents (
  id uuid PRIMARY KEY, organization_id uuid NOT NULL, project_id uuid NOT NULL, environment_id uuid NOT NULL,
  service_id uuid,                                              -- primary service (NULL for project scope)
  number bigint NOT NULL,                                       -- per-org, from incident_counters
  title text NOT NULL CHECK (length(title) BETWEEN 1 AND 200), summary text CHECK (length(summary) <= 4000),
  status text NOT NULL DEFAULT 'triggered' CHECK (status IN ('triggered','investigating','identified','mitigating','resolved','postmortem')),
  severity text NOT NULL CHECK (severity IN ('critical','high','medium','low')),
  severity_rank smallint GENERATED ALWAYS AS (CASE severity WHEN 'critical' THEN 4 WHEN 'high' THEN 3 WHEN 'medium' THEN 2 ELSE 1 END) STORED,
  created_by_type text NOT NULL CHECK (created_by_type IN ('rule','user')), created_by_id uuid,   -- rule id or user id (soft)
  assignee_user_id uuid,                                        -- must be an org member with incident.manage (checked in the tx)
  correlation_key text NOT NULL,                                -- '{project}:{env}:{scope}:{value}'
  origin_dedup_key text,                                        -- firing dedup key that created it (idempotent creation)
  idempotency_key text,                                         -- manual create retries
  opened_at timestamptz NOT NULL DEFAULT now(), first_signal_at timestamptz NOT NULL DEFAULT now(), last_signal_at timestamptz NOT NULL DEFAULT now(),
  resolved_at timestamptz, resolution_type text CHECK (resolution_type IN ('fixed','mitigated','false_positive','duplicate','no_action')), resolution_note text CHECK (length(resolution_note) <= 4000),
  postmortem text CHECK (length(postmortem) <= 20000), postmortem_at timestamptz,
  reopened_count int NOT NULL DEFAULT 0, last_reopened_at timestamptz,
  suppressed_until timestamptz, suppress_reason text,
  version int NOT NULL DEFAULT 1, updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (organization_id, id), UNIQUE (organization_id, number),
  FOREIGN KEY (organization_id, project_id) REFERENCES projects (organization_id, id),
  FOREIGN KEY (organization_id, environment_id) REFERENCES environments (organization_id, id),
  FOREIGN KEY (organization_id, service_id) REFERENCES services (organization_id, id),
  CHECK ((status IN ('resolved','postmortem')) = (resolved_at IS NOT NULL AND resolution_type IS NOT NULL AND resolution_note IS NOT NULL)),
  CHECK (status <> 'postmortem' OR postmortem IS NOT NULL));
CREATE UNIQUE INDEX incidents_origin_uq ON incidents (organization_id, origin_dedup_key) WHERE origin_dedup_key IS NOT NULL;
CREATE UNIQUE INDEX incidents_idem_uq   ON incidents (organization_id, created_by_id, idempotency_key) WHERE idempotency_key IS NOT NULL;
CREATE INDEX incidents_list     ON incidents (organization_id, status, severity_rank DESC, opened_at DESC);
CREATE INDEX incidents_project  ON incidents (organization_id, project_id, environment_id, status, last_signal_at DESC);
CREATE INDEX incidents_corrkey  ON incidents (organization_id, correlation_key, status, last_signal_at DESC);
CREATE INDEX incidents_assignee ON incidents (organization_id, assignee_user_id, status) WHERE assignee_user_id IS NOT NULL;
```

```sql
CREATE TABLE incident_events (                                  -- the timeline; append-only
  id uuid PRIMARY KEY, organization_id uuid NOT NULL, incident_id uuid NOT NULL,
  occurred_at timestamptz NOT NULL DEFAULT now(),
  actor_type text NOT NULL CHECK (actor_type IN ('user','rule','system','ai')), actor_id uuid,
  kind text NOT NULL CHECK (kind IN ('created','status_changed','severity_changed','assigned','unassigned','title_changed','summary_changed','signal_recorded','condition_cleared',
        'link_attached','link_detached','reopened','suppressed','unsuppressed','comment_added','comment_deleted','resolution_updated','postmortem_saved',
        'investigation_started','recommendation_decision')),  -- last two reserved for Phase 5
  data jsonb NOT NULL DEFAULT '{}'::jsonb, dedup_key text,
  UNIQUE (organization_id, id), FOREIGN KEY (organization_id, incident_id) REFERENCES incidents (organization_id, id));
CREATE UNIQUE INDEX incident_events_dedup ON incident_events (organization_id, incident_id, dedup_key) WHERE dedup_key IS NOT NULL;
CREATE INDEX incident_events_timeline ON incident_events (organization_id, incident_id, occurred_at, id);
-- immutability: same trigger pattern as audit_logs (BEFORE UPDATE OR DELETE, BEFORE TRUNCATE -> RAISE)

CREATE TABLE incident_comments (
  id uuid PRIMARY KEY, organization_id uuid NOT NULL, incident_id uuid NOT NULL, author_id uuid NOT NULL,
  body text NOT NULL CHECK (length(body) BETWEEN 1 AND 10000), idempotency_key text,
  created_at timestamptz NOT NULL DEFAULT now(), edited_at timestamptz, deleted_at timestamptz, deleted_by uuid,
  UNIQUE (organization_id, id), FOREIGN KEY (organization_id, incident_id) REFERENCES incidents (organization_id, id));
CREATE UNIQUE INDEX incident_comments_idem ON incident_comments (organization_id, author_id, idempotency_key) WHERE idempotency_key IS NOT NULL;
CREATE INDEX incident_comments_list ON incident_comments (organization_id, incident_id, created_at, id);
```

`incident_links` is defined in A3.2 (same migration). Grants:

| Table | `nexus_app` | `nexus_worker` |
|---|---|---|
| `incident_counters` | SELECT, INSERT, UPDATE | SELECT, INSERT, UPDATE |
| `incidents` | SELECT, INSERT, UPDATE | SELECT, INSERT, UPDATE |
| `incident_events` | SELECT, INSERT | SELECT, INSERT |
| `incident_comments` | SELECT, INSERT, `UPDATE (body, edited_at, deleted_at, deleted_by)` | SELECT |
| `incident_links` | SELECT, INSERT, `UPDATE (removed_at, removed_by)` | SELECT, INSERT |

No DELETE anywhere on incident data. Retention: indefinite (DATABASE 9); org purge job deletes tenant by tenant under the maintenance role (existing org deletion flow, extended).

**State machine** (ARCH 7.3, enforced by `canTransition(from,to)` in shared and re-checked in SQL by `UPDATE ... WHERE status = $expected AND version = $v`):

| From | To | Extra requirements |
|---|---|---|
| triggered | investigating, resolved | resolved: `resolution_type` + `resolution_note` |
| investigating | identified, mitigating, resolved | |
| identified | investigating, mitigating, resolved | |
| mitigating | investigating, resolved | |
| resolved | postmortem, investigating (reopen) | postmortem: non-empty `postmortem`; reopen clears `resolved_at/resolution_*` (previous values copied into the `reopened` event `data`), `reopened_count++` |
| postmortem | none | recurrences create a new incident |

Severity rules: automatic change is **escalate-only** (`severity = max(current, rule.severity)`), recorded as `severity_changed` with `data.by='rule'`; lowering and manual raise require `PATCH` by a human (`incident.manage`). `false_positive`/`duplicate`/`no_action` resolutions are **not** reopen-eligible by correlation (assumption A-A3): a new incident is created instead.

## A1.3 API requirements

All under `/api/v1/orgs/{orgId}`; unsafe verbs need CSRF as today; every mutation requires `expected_version` (the `version` from the last read) or returns 409 `version_conflict`; illegal transitions return 409 `invalid_transition` with `{from, to, allowed:[...]}`.

| Route | Permission | Request / response |
|---|---|---|
| `GET /incidents?status[]&severity[]&project_id&environment_id&service_id&assignee=me\|unassigned\|{uuid}&q&opened_from&opened_to&limit&cursor` | `incident.read` | `{items:[IncidentSummary], next_cursor}`; default sort `opened_at desc, id desc` keyset; `sort=severity` uses `incidents_list` with cursor `(severity_rank, opened_at, id)`; limit 1..100, default 25; `q` matches title/number (`#123`) with `ILIKE` over a bounded page |
| `GET /incidents/summary?project_id&environment_id` | `incident.read` | `{open_by_severity:{critical,..}, open_by_status:{...}, open_by_service:[{service_id,count,max_severity}]}` (feeds derived service health on the overview) |
| `POST /incidents` (manual) | `incident.manage` | `{project_id, environment_id, service_id?, title, severity, summary?}`; `Idempotency-Key` header -> `incidents_idem_uq`; 201 `Incident`; correlation key `manual:{incident id}` (never attaches); timeline `created` actor user |
| `GET /incidents/{id}` | `incident.read` | `Incident` (all columns, `links_count`, `comments_count`, `assignee {id,name}`, `allowed_transitions[]`) |
| `PATCH /incidents/{id}` | `incident.manage` | `{title?, summary?, severity?, expected_version}`; severity lower/raise allowed; timeline `severity_changed|title_changed|summary_changed` |
| `POST /incidents/{id}/transitions` | `incident.manage` | `{to, resolution_type?, resolution_note?, postmortem?, expected_version}`; resolved->investigating is the reopen; 409 `invalid_transition`, 422 `resolution_required` / `postmortem_required` |
| `PUT /incidents/{id}/assignee` | `incident.manage` | `{user_id\|null, expected_version}`; 422 `invalid_assignee` unless member with `incident.manage`; timeline `assigned|unassigned` |
| `POST /incidents/{id}/suppression`, `DELETE /incidents/{id}/suppression` | `incident.manage` | `{until (max 24 h ahead), reason}`; signals still attach (A2), notifications muted; auto-expires (read-time check `suppressed_until > now()`) |
| `GET /incidents/{id}/timeline?limit&cursor` | `incident.read` | `{items:[{id, occurred_at, actor_type, actor_id, actor_name?, kind, data}], next_cursor}`, ascending `(occurred_at, id)`, default 50, max 200 |
| `GET /incidents/{id}/comments`, `POST /incidents/{id}/comments` | `incident.read` / `incident.manage` | POST `{body}` + `Idempotency-Key`; 201; timeline `comment_added` (`data.comment_id`, no body copy) |
| `PATCH /incidents/{id}/comments/{commentId}` | `incident.manage` + author only | `{body}`; sets `edited_at`; other author's comment -> 403 `not_author` |
| `DELETE /incidents/{id}/comments/{commentId}` | `incident.manage`; non-author also needs `incident.moderate` | soft delete, body blanked in responses (`deleted:true`), timeline `comment_deleted` |

Audit (`recordAudit`, same tx): `incident.created`, `incident.status_changed`, `incident.severity_changed`, `incident.assigned`, `incident.suppressed`, `incident.comment_deleted_by_moderator`. Rule-driven actions use `actorType:'system'`.

`IncidentSummary`: `{id, number, title, status, severity, project_id, environment_id, service_id, assignee_user_id, opened_at, last_signal_at, resolved_at, reopened_count, suppressed, links_count}`.

## A1.4 RBAC additions (`packages/shared/src/rbac.ts`, SECURITY 4.1, `apps/web/lib/rbac.ts`)

| Permission | viewer | engineer | admin | owner |
|---|---|---|---|---|
| `rule.read` | yes | yes | yes | yes |
| `rule.manage` | no | no | yes | yes |
| `incident.moderate` (delete others' comments) | no | no | yes | yes |
| existing `incident.read` / `incident.manage` | yes / no | yes / yes | yes / yes | yes / yes |

Service dependencies reuse `project.read` / `project.manage` (admin+). Group status changes reuse `incident.manage` (Q5).

## A1.5 Frontend requirements

- `app/orgs/[orgId]/incidents/page.tsx`: filterable table (status chips, severity, project/env/service, assignee `me/unassigned`, search), severity badge, "reopened xN" and "suppressed" tags, cursor "load more"; summary header from `/incidents/summary`.
- `incidents/new/page.tsx`: manual create form (engineer+).
- `incidents/[incidentId]/page.tsx`: header (number, title inline-edit, severity select, assignee picker, status stepper showing only `allowed_transitions`), `TransitionDialog` (collects resolution type/note or postmortem), suppression control; tabs **Timeline** (grouped by day, actor chips Rule/User/System, human-readable per `kind`), **Evidence** (A3 links with the "why linked" text), **Comments** (composer, edit/delete own). Poll `router.refresh()` every 15 s while the tab is visible; optimistic concurrency conflict (409 `version_conflict`) shows "someone changed this, reload".
- Components: `incident-table.tsx`, `severity-badge.tsx`, `status-badge.tsx`, `timeline.tsx`, `comment-box.tsx`, `transition-dialog.tsx`, `evidence-card.tsx`. All permission-gated controls are hidden for viewers (backend still enforces).
- Overview (`orgs/[orgId]/page.tsx`): "Active incidents" panel from `/incidents/summary` (the derived service health itself is a separate item, Q3).

## A1.6 Background processing

| Queue (pool `rules`) | Producer | Payload | Behaviour |
|---|---|---|---|
| `process-rule-firing` | A2 handlers | `{organizationId, firingId}` | Incident engine (below) |
| `incident-domain-event` (A -> Part B) | incident engine / API (same tx) | `{organizationId, incidentId, incidentEventId, kind, suppressed:boolean}` | Part B consumer decides channel routing; A guarantees `singletonKey = ide:{incidentEventId}` |
| `rule-notify` (A -> Part B) | incident engine | `{organizationId, firingId, ruleId, incidentId:null\|uuid, suppressed:boolean}` | B sends rule notifications; emitted only when `actions.notify` present; `singletonKey = rn:{firingId}` |

Notifiable `incident-domain-event.kind`s (anything else is timeline-only): `created`, `reopened`, `severity_changed` (only when escalated to critical/high), `status_changed` (to resolved), `assigned`. `suppressed=true` events are still enqueued so Part B can record a "muted" delivery row; B must not send.

**Incident engine** (`process-rule-firing`, one tenant tx, in `incidents` module): 
1. `withTenant(orgId)`; load firing (+ rule); not visible -> `PoisonError`. If `firing.incident_id` already set -> no-op (redelivery).
2. If `actions.open_incident` is false: enqueue `rule-notify` (incident null) and finish.
3. Take `pg_advisory_xact_lock(hashtextextended('inc:'||org||':'||project||':'||env, 0))` **first** (serializes the create/attach/reopen decision per project+environment; collisions only add waiting; always acquired before row locks so no lock-order cycles).
4. Decision order (first match wins; each records `reason` and evidence in the timeline/links):
   a. open incident with the same `correlation_key` and `last_signal_at > now()-30 min` -> **attach** (A1 `signal_recorded`, `last_signal_at=now()`, escalate severity if higher);
   b. incident with that key `resolved` with `resolved_at > now()-60 min` and `resolution_type IN ('fixed','mitigated')` -> **reopen** to `investigating`, `reopened_count++`, `reopened` event "reopened by rule X";
   c. A3 correlation (same trace, then dependency) finds an open incident -> **attach** with evidence;
   d. else **create**: `number` via `INSERT INTO incident_counters ... ON CONFLICT (organization_id) DO UPDATE SET last_number = incident_counters.last_number + 1 RETURNING last_number` (row lock held to commit: creation is serialized per org for microseconds), `origin_dedup_key = firing.dedup_key`, status `triggered`, `created` event.
5. Link the subject (error group/deployment) via A3 `attachSubject` (idempotent unique), `UPDATE rule_firings SET incident_id`, enqueue `incident-domain-event` / `rule-notify` unless... (suppressed flag computed from `suppressed_until > now()`), commit.
Idempotency layers: `rule_firings` unique key (one firing per signal) -> `firing.incident_id` check -> `incidents_origin_uq` (second creation attempt for the same firing fails, handler re-reads and attaches) -> `incident_events.dedup_key = 'firing:'||firingId` -> unique `incident_links`. Auto-escalation and attach are monotone, so replays are harmless.

Stale open incident (key match but `last_signal_at` older than 30 min) is left open and a **new** incident is created (ARCH 7.4 wording); it is flagged "possible duplicate" in the UI (read-time query: same key, both open). Merge is P1 (ADR-007). See Q7.

## A1.7 Tenant isolation requirements

- Every route is `@OrgScoped(...)`; all reads/writes via `withTenant(db, req.org.organizationId, ...)`; the org id from the URL is validated against membership, tenant from `req.org` (as `errors.controller.ts`).
- Child ids from another tenant (incident, comment, link id in the path) -> 404, never 403, including mismatched `incidentId`/`commentId` pairs (comment must belong to the incident in the path).
- `assignee_user_id` is validated against `organization_members` under the tenant policy; a user of another org is 422 `invalid_assignee` (does not reveal existence).
- `project_id/environment_id/service_id` in `POST /incidents` are resolved under RLS (composite FKs back-stop).
- Worker: payload `organizationId` only selects the tenant; everything else is re-derived from rows read under that tenant. No cross-tenant sweeps outside the id-only function.

## A1.8 Test cases

1. Transition table: exhaustive from x to matrix (6x6), each allowed edge succeeds with the required fields, each disallowed edge returns 409 `invalid_transition`; `postmortem` terminal; reopen only from `resolved`.
2. Resolution requires type + note (422); false_positive resolution is not reopened by a later firing (new incident instead); fixed within 60 min is reopened, at 61 min creates new.
3. Severity: rule raises high->critical, rule never lowers; human lowers; timeline records both with actor.
4. **Concurrency:** 20 parallel `process-rule-firing` jobs for 20 distinct firings with the same correlation key produce **1** incident and 19 attaches; the same firing delivered 5 times in parallel produces 1 attach/creation; concurrent creates in two orgs both get number 1 (per-org numbering) and in one org strictly increasing with no gaps beyond rollbacks (gaps allowed, duplicates not); two engineers transitioning the same incident concurrently: one wins, the other 409 `version_conflict`.
5. Idempotency-Key on manual create and comment replays returns the same resource.
6. Timeline: every mutating route writes exactly one event with correct actor; UPDATE/DELETE on `incident_events` as `nexus_app` and `nexus_worker` fails (immutability trigger + no grant).
7. Suppression: signals attach and events are written, `incident-domain-event.suppressed=true`, expiry restores notifications; max 24 h enforced.
8. Comments: author-only edit; delete other's comment needs `incident.moderate` (engineer 403, admin 204); deleted body never returned.
9. Isolation (non-owner roles): org B cannot GET/PATCH/transition/comment/list-timeline an org A incident (404, incl. via org B's own URL with A's id); RLS test: `nexus_app` without `app.org_id` sees zero rows in every new table; `nexus_worker` cannot UPDATE `incidents.organization_id`; composite FK rejects cross-tenant `project_id`.
10. Assignee must be a member with `incident.manage` (viewer assignee rejected).
11. Crash test (pg-boss `kill -9` before/after commit): no duplicate incident, no lost firing->incident link.
12. Pagination: keyset stable under concurrent inserts; invalid cursor 400 `invalid_cursor`; limit bounds.

Matrix rows: `GET /orgs/:orgId/incidents` incident.read; `POST /orgs/:orgId/incidents` incident.manage; `GET /orgs/:orgId/incidents/summary` incident.read; `GET /orgs/:orgId/incidents/:id` incident.read; `PATCH /orgs/:orgId/incidents/:id` incident.manage; `POST /orgs/:orgId/incidents/:id/transitions` incident.manage; `PUT /orgs/:orgId/incidents/:id/assignee` incident.manage; `POST` and `DELETE /orgs/:orgId/incidents/:id/suppression` incident.manage; `GET /orgs/:orgId/incidents/:id/timeline` incident.read; `GET /orgs/:orgId/incidents/:id/comments` incident.read; `POST .../comments` incident.manage; `PATCH .../comments/:commentId` incident.manage; `DELETE .../comments/:commentId` incident.manage (+ in-test extra: engineer deleting another's comment = 403).

## A1.9 Acceptance criteria

- 100 percent of the transition matrix covered; no code path updates `incidents.status` outside the shared transition function (grep/lint test).
- 0 duplicate incidents in the concurrency test (20 workers x 100 iterations); duplicate-creation attempts all resolve to attach.
- Rule firing to incident visible in `GET /incidents` within 3 s p95 (excluding evaluation interval).
- Timeline completeness: every state change has an event in the same transaction (invariant test comparing `incidents.version` increments with events count).
- Viewer/engineer/admin/owner matrix rows pass for all routes; cross-tenant attempts all 404.

## A1.10 Dependencies

A2 (firings, `process-rule-firing`), A3 (`attachSubject`, correlation), Phase 2 membership/RBAC/audit, queue install. Part B: `incident-domain-event` and `rule-notify` consumers (until they exist, the jobs sit in the queue with a 7-day retention; the incident feature works without them), deployments for A3.4 links.

---

# A3. Error-group correlation (deterministic, explainable, no AI)

## A3.1 User value

When one fault produces errors in several groups and services (a database outage surfacing as timeouts in three services), engineers see **one incident** with every related group attached and a plain-language reason per attachment ("same trace 4bf9..., seen in groups A and B within 3 s"), instead of three unrelated incidents. Every link can be inspected and manually removed.

## A3.2 Database changes (0007, continued)

```sql
CREATE TABLE incident_links (
  id uuid PRIMARY KEY, organization_id uuid NOT NULL, incident_id uuid NOT NULL,
  kind text NOT NULL CHECK (kind IN ('error_group','rule_firing','deployment','metric_series','trace')),
  ref_id uuid, ref_text text,                                     -- uuid for rows, text for trace ids (32 hex); soft refs, no FK to partitioned/other-owned data
  ref_key text GENERATED ALWAYS AS (coalesce(ref_id::text, ref_text)) STORED NOT NULL,
  reason text NOT NULL CHECK (reason IN ('rule_fired','same_trace','dependency','deployment_window','manual')),
  correlator text NOT NULL, correlator_version int NOT NULL DEFAULT 1,   -- e.g. 'same_trace' v1: which deterministic procedure produced it
  evidence jsonb NOT NULL,                                        -- machine-readable proof, schema per reason (below), <= 8 KB
  added_by_type text NOT NULL CHECK (added_by_type IN ('rule','system','user')), added_by_id uuid,
  added_at timestamptz NOT NULL DEFAULT now(), removed_at timestamptz, removed_by uuid,
  CHECK (ref_id IS NOT NULL OR ref_text IS NOT NULL),
  UNIQUE (organization_id, id), FOREIGN KEY (organization_id, incident_id) REFERENCES incidents (organization_id, id));
CREATE UNIQUE INDEX incident_links_uq ON incident_links (organization_id, incident_id, kind, ref_key);
CREATE INDEX incident_links_ref ON incident_links (organization_id, kind, ref_key) WHERE removed_at IS NULL;   -- "which incident holds group G?"
```

(RLS, grants: see A1.2.) A manually removed link keeps its row (`removed_at`) and a re-attach by the engine is **blocked** for that `(incident, kind, ref_key)` (the unique index holds the tombstone): human decisions are not overruled. Invariant enforced in the service under the project advisory lock: a group has at most one **active** link to a non-resolved incident (a group already active in incident X is not linked to Y; instead correlation prefers X).

`evidence` shapes (all JSON, stable keys, rendered by the UI into sentences):

| reason | evidence |
|---|---|
| `rule_fired` | `{rule_id, rule_name, firing_id, condition_type, observed_value, window_start, window_end, dedup_key}` |
| `same_trace` | `{trace_id, via_group_id, via_incident_link_id, events:[{group_id, event_id, service_id, occurred_at}], max_gap_seconds}` |
| `dependency` | `{edge_id, edge_source:'declared'\|'observed', directed, direction:'depends_on'\|'dependency_of', anchor_group_id, anchor_service_id, group_service_id, group_first_event_at, anchor_last_event_at, gap_seconds}` |
| `deployment_window` | `{deployment_id, release, status, service_id, deployed_at, incident_opened_at, delta_seconds}` |
| `manual` | `{note?}` |

## A3.3 Correlation algorithm (versioned `correlator_version=1`)

Input: subject group `G` (service `S`, project `P`, environment `E`) that must be placed in an incident. Candidates are **open incidents** (`status NOT IN ('resolved','postmortem')`) in the same `(P,E)` with `last_signal_at > now() - 30 min`. All steps run in the incident-engine tx under the project advisory lock.

1. **C1 same trace (strong).** Let `T` = distinct non-null `trace_id` of G's error events in `[now - 15 min, now]` (up to 50). For each candidate incident, find an **active linked group** `A` (`kind='error_group'`) with an error event in that window sharing any trace id in `T`. Query goes through `errors.ErrorEvidenceReader.groupsSharingTraces(tx, {projectId, environmentId, traceIds, since})` (SQL on `error_events_trace (organization_id, trace_id)` with an `occurred_at` bound for partition pruning). Evidence: trace id, the two events, max gap. Tie-break among matching incidents: highest severity, then lowest `number`.
2. **C2 service dependency (medium).** Using **effective** edges for project `P` (A4: declared+active, or observed with >= 3 evidence and seen in the last 7 days, not dismissed), if `S` is adjacent (either direction, **one hop only**) to the service `S'` of an active linked group `A` with `A.last_seen_at > now() - 10 min` and `G` has an event in the last 10 min, and `|G.first_event_in_window - A.last_event| <= 10 min`: attach. Evidence records which edge, its provenance (declared/observed), direction relative to the anchor, and the time gap. Tie-break as C1.
3. **Time proximity alone is never a reason to attach (weak).** `GET /incidents/{id}/related-candidates` computes, at read time and not stored, groups in the same `(P,E)` whose first event falls within 60 s of the incident's `first_signal_at` and that are not linked, labelled "possibly related (same onset)", with a one-click manual attach. This keeps the system explainable and prevents over-merge during coincidences.
4. Precedence relative to A1 (key match, reopen): key-match attach > reopen > C1 > C2 > create (A1.6). C1/C2 also run **after** an incident was chosen by key match, to add **additional** groups to that incident (links only; no incident change).

Determinism: no randomness, no ML, no heuristic score; each decision is a pure function of rows read in one transaction plus the constants in `packages/shared/src/incidents.ts`. The correlator version and constants are stored on each link, so a later change is visible and old links stay explained.

Triggers for correlation (besides firings of rules whose subject is G):
- Fast path `new_error_group` / `error_regression` always also enqueue `correlate-error-group` `{organizationId, groupId}` **only if the org has an open incident** (cheap indexed check in the ingest tx would couple ingest to incidents; instead the enqueue is unconditional but throttled by `singletonKey = cg:{groupId}` with `singletonSeconds 30`, and the handler no-ops quickly when no candidate incident exists).
- Sweep: every 60 s per org with open incidents (`correlation-sweep` job) considers groups with an event in the last 5 min that are unlinked, in `(P,E)` of open incidents (bounded to 200 groups per tick), and runs C1/C2 so an already-existing noisy group is caught when it becomes relevant.

## A3.4 Deployment link (hook for Part B)

`link-deployment` job (B -> A): `{organizationId, deploymentId, projectId, environmentId, serviceId|null, occurredAt, status, release}`. Handler (A, `incidents`): `withTenant`; for open incidents in `(P,E)` with `opened_at` in `[occurredAt - 0, occurredAt + 30 min]` (service must match `incident.service_id` or the incident's active groups' services when `serviceId` is set) insert `kind='deployment'`, `reason='deployment_window'` link idempotently; also run for an incident created **after** a deployment: the engine enqueues `incident-domain-event(created)` and Part B answers with `link-deployment` for deployments in `[opened_at - 60 min, opened_at]`. A never reads the `deployments` table (it is B's, and `incidents` may not import it): B owns the lookup and calls A only through this job.

## A3.5 API requirements

| Route | Permission | Request / response |
|---|---|---|
| `GET /incidents/{id}/links?kind&include_removed` | `incident.read` | `{items:[{id, kind, ref_id, ref_text, reason, correlator, correlator_version, evidence, added_by_type, added_at, removed_at, display:{title, service, group_status...}}]}` (display joined from `error_groups`/`services` under RLS; missing source shown as `expired:true`) |
| `POST /incidents/{id}/links` | `incident.manage` | `{kind:'error_group', ref_id, note?, expected_version}`; subject resolved under RLS (foreign group 404); error group must be in the incident's project; 409 `already_linked` (group active in another open incident, response names that incident number) |
| `DELETE /incidents/{id}/links/{linkId}` | `incident.manage` | sets `removed_at`; tombstone; timeline `link_detached`; the rule-fired link of the incident's origin group can be removed too (human decision) |
| `GET /incidents/{id}/related-candidates?limit` | `incident.read` | weak time-proximity candidates, each with `{group, onset_delta_seconds, reason:'same_onset'}` |
| `GET /errors/{groupId}` (existing, extend) | `error.read` | adds `incident: {id, number, status}\|null` for the group's active open link |

Errors: `already_linked` 409, `invalid_link_kind` 422, `not_found` 404, `version_conflict` 409.

## A3.6 Frontend requirements

- Incident **Evidence** tab: list of `evidence-card.tsx` per link: group title/service/status, an icon for the reason, and the generated sentence (examples: "Linked because the same trace `4bf9...` produced errors in this group and in `payments-api: TimeoutError` 3 s apart"; "Linked because `checkout -> payments-api` is a declared dependency and both groups started within 40 s"). Expandable raw evidence JSON, "Remove link" (engineer+), "Add error group" picker, "Possibly related" panel for candidates.
- Error group detail shows the incident chip if linked.
- Sentence templates live in `apps/web/lib/evidence-text.ts` keyed by `reason` and `correlator_version` with unit tests (golden strings).

## A3.7 Background processing

| Queue (pool `rules`) | Producer | Payload | Notes |
|---|---|---|---|
| `correlate-error-group` | ingest worker (same tx as the group change, with the fast-path job) | `{organizationId, groupId}` | idempotent through `incident_links_uq`; `singletonKey cg:{groupId}`, 30 s; retryLimit 5 |
| `correlation-sweep` | maintenance sweeper (ids from `list_rule_tenants()`) | `{organizationId, tickAt}` | `singletonKey cs:{orgId}`, 60 s |
| `link-deployment` | Part B | see A3.4 | idempotent |

All run as `nexus_worker` under `withTenant(payload.organizationId)`; the group is loaded under the tenant (not visible: `PoisonError`).

## A3.8 Tenant isolation requirements

- `ErrorEvidenceReader` takes a `TenantTx` only (no pool, no org parameter that could override the tenant); trace ids are matched inside the tx, RLS on `error_events` (parent and partitions) prevents a trace id collision with another org's events from matching; the unique/composite structure includes `organization_id` everywhere (`incident_links_ref`).
- Trace ids are customer-supplied strings: treated as opaque equality keys, validated `^[0-9a-f]{32}$` before use, never concatenated into SQL.
- Evidence JSON contains ids, timestamps and service ids only (no message text, no attributes), so an incident page cannot leak event payload beyond what the viewer may read through `error.read` (viewer has both).
- Link subject ids from other tenants: 404.

## A3.9 Test cases

1. C1: two services, one trace id, two groups -> one incident, link evidence contains both event ids; trace ids in different orgs with the same value never correlate (isolation test with identical trace id in org B).
2. C1 boundary: gap 14 min correlates, 16 min does not; trace without incident anchor does nothing.
3. C2: declared edge A->B; B has an incident; A's group (events within 10 min) attaches; edge dismissed -> does not attach; observed edge with 2 evidence -> does not; with 3 -> does; stale edge (> 7 d) -> does not; two-hop chain does not.
4. Time proximity only: groups with the same onset but no trace/edge are **not** attached; they appear in `related-candidates`.
5. Precedence: key match beats C1; C1 beats C2; ties resolved by severity then number (golden test with 3 candidate incidents).
6. Manual remove then engine re-run does not re-link (tombstone); manual attach of a group already active elsewhere -> 409 `already_linked`.
7. **Concurrency:** 10 parallel `correlate-error-group` jobs for the same group -> exactly one link; two groups of one trace processed concurrently in different workers -> both in the same incident, no second incident; project advisory lock prevents split incidents.
8. Deterministic replay: same DB snapshot, correlator run twice -> identical links/evidence (JSON deep-equal modulo ids/timestamps).
9. Corpus-level (feeds the Phase 4 evaluation): labeled demo-service scenarios (DB connection exhaustion across 3 services) assert grouping into a single incident and report over-merge/over-split counts.
10. RBAC matrix rows: `GET /orgs/:orgId/incidents/:id/links` incident.read; `POST .../links` incident.manage; `DELETE .../links/:linkId` incident.manage; `GET .../related-candidates` incident.read.
11. Evidence-text goldens in `apps/web` (`render.test.tsx` style).

## A3.10 Acceptance criteria

- On the 3-service connection-exhaustion scenario (Phase 4 input): 1 incident, all 3 groups linked, every link has non-empty `evidence` and a rendered reason; 0 links without `correlator`.
- Over-merge guard: coincidental-onset test (2 independent faults, 30 s apart, no trace/edge) yields 2 incidents.
- Correlator never produces a link for a group in another project/environment (property test).
- Correlation latency: link visible within 5 s p95 of the fast-path job, 65 s via sweep.
- Replay determinism test green.

## A3.11 Dependencies

A1 (`incidents`, project advisory lock, engine), A2 (fast-path job emission), A4 (effective edges), Phase 1 `error_events` trace index, `errors` module public API (`ErrorEvidenceReader`, boundary-lint allowed). Part B: `link-deployment` producer, deployments data, display of deployment links.

---

# A4. Service and project relationships

## A4.1 User value

Teams declare "checkout depends on payments-api" once, and NEXUS also learns edges from telemetry (explicit `peer.service` attributes, repeated trace co-occurrence), each labelled declared or observed with evidence. The service graph shows what depends on what and which services have open incidents, and the same edges let correlation attach related errors to the right incident. Humans can dismiss a wrong observed edge.

## A4.2 Database changes (0008)

```sql
CREATE TABLE service_dependencies (
  id uuid PRIMARY KEY, organization_id uuid NOT NULL, project_id uuid NOT NULL,        -- project-level (topology is environment-independent)
  source_service_id uuid NOT NULL,                              -- the dependent ("source depends on target"); for undirected rows the smaller uuid
  target_service_id uuid NOT NULL,
  directed boolean NOT NULL DEFAULT true,                       -- false = co-occurrence only (no direction known; Phase 6 spans add directed edges)
  declared boolean NOT NULL DEFAULT false, declared_by uuid, declared_at timestamptz, declared_note text CHECK (length(declared_note) <= 500),
  observed_count int NOT NULL DEFAULT 0, observed_first_at timestamptz, observed_last_at timestamptz,
  observed_via text CHECK (observed_via IN ('peer_service_attr','trace_cooccurrence')),
  evidence jsonb NOT NULL DEFAULT '[]'::jsonb,                  -- last <= 5 samples [{via, trace_id?, event_id?, at}]; app-capped, CHECK jsonb_array_length <= 5
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active','dismissed')), dismissed_by uuid, dismissed_at timestamptz,
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK (source_service_id <> target_service_id), CHECK (declared OR observed_count > 0),
  CHECK (directed OR source_service_id < target_service_id),
  UNIQUE (organization_id, id), UNIQUE (organization_id, project_id, source_service_id, target_service_id, directed),
  FOREIGN KEY (organization_id, project_id) REFERENCES projects (organization_id, id),
  FOREIGN KEY (organization_id, source_service_id) REFERENCES services (organization_id, id),   -- both services are in the SAME project (service ids re-verified in the service layer; services UNIQUE is (org,id))
  FOREIGN KEY (organization_id, target_service_id) REFERENCES services (organization_id, id));
CREATE INDEX service_deps_source ON service_dependencies (organization_id, project_id, source_service_id) WHERE status = 'active';
CREATE INDEX service_deps_target ON service_dependencies (organization_id, project_id, target_service_id) WHERE status = 'active';
```

Grants: `nexus_app` SELECT, INSERT, `UPDATE (declared, declared_by, declared_at, declared_note, status, dismissed_by, dismissed_at, updated_at)`; `nexus_worker` SELECT, INSERT, `UPDATE (observed_count, observed_first_at, observed_last_at, observed_via, evidence, updated_at)`. Column-level split prevents the inference job from changing human decisions and the API from forging observations.

**Effective edge** (used by A3, a single SQL view-free predicate in the repository): `status='active' AND (declared OR (observed_count >= 3 AND observed_last_at > now() - interval '7 days'))`. A declared edge is never subject to the 7-day expiry. Dismissing an observed edge sets `status='dismissed'`; further inference only updates counters (row stays dismissed, no resurrection); a human can restore it. Same-project check: services referenced must have `services.project_id = project_id` (service-layer check plus a deferrable constraint trigger is **not** added; the check is enforced in the write path and asserted by test).

**Cross-project relationships** are not modeled: the project is the boundary for services and correlation (Q8).

## A4.3 API requirements

| Route | Permission | Request / response |
|---|---|---|
| `GET /projects/{projectId}/service-graph?environment_id` | `project.read` | `{nodes:[{service_id, name, first_seen_at, open_incidents:{count,max_severity}, last_error_at}], edges:[{id, source_service_id, target_service_id, directed, declared, observed_count, observed_last_at, observed_via, status, effective, evidence}]}`; node health from open incidents only (derived at query time, no stored label) |
| `POST /projects/{projectId}/service-dependencies` | `project.manage` | `{source_service_id, target_service_id, note?}`; creates or flips `declared=true` on an existing observed row (also restores a dismissed one); 409 `dependency_exists`, 422 `self_dependency`, 404 for services not in the project; 201 `Edge`; audit `service_dependency.declared` |
| `PATCH /projects/{projectId}/service-dependencies/{depId}` | `project.manage` | `{status:'active'\|'dismissed', note?}`; audit `service_dependency.dismissed|restored` |
| `DELETE /projects/{projectId}/service-dependencies/{depId}` | `project.manage` | removes only the **declared** flag (row stays if observed evidence exists, else the row has no basis -> `DELETE` is a soft state: `declared=false`; rows with `observed_count=0` and not declared are purged by the sweeper); 204 |
| `GET /projects/{projectId}/services/{serviceId}/dependencies` | `project.read` | `{depends_on:[Edge+service], depended_on_by:[Edge+service]}` |

## A4.4 Frontend requirements

- `app/orgs/[orgId]/projects/[projectId]/services/page.tsx`: service list with open-incident badge and a **dependency graph** drawn as inline SVG with a simple deterministic layered layout (topological layers from edges, alphabetical within a layer): no graph library (no new package). Edge styling: solid = declared, dashed = observed, dotted = co-occurrence; dismissed edges hidden behind a toggle.
- `DependencyEditor` (admin/owner): pick source/target, add note, declare; per edge "Dismiss / Restore / Remove declaration" with provenance and last evidence samples (trace ids, timestamps).
- Service detail panel: depends on / depended on by lists, link to open incidents of the service.
- Hidden controls for non-admins via `lib/rbac.ts`.

## A4.5 Background processing

| Job (pool `rules`) | Trigger | Payload | Logic | Role |
|---|---|---|---|---|
| `infer-service-dependencies` | maintenance sweeper every 5 min per org that has >= 2 services (ids via definer function extended to include `services` counts, or reuse `list_rule_tenants()` for orgs with open incidents plus a nightly all-org run) | `{organizationId, projectId, since}` | (a) `peer_service_attr`: error events since `since` with `attributes->>'peer.service'` equal to an existing service name in the project (never auto-creates services) -> directed edge `source=event service -> target=peer`, `observed_count += distinct trace/event days...` counted as **distinct events capped 1 per (source,target) per minute** to resist floods; (b) `trace_cooccurrence`: trace ids with events in >= 2 services -> undirected canonical pair, `observed_count += 1` per distinct trace id (cap 100 traces/run). Upsert `ON CONFLICT DO UPDATE` touching only the worker-owned columns; evidence ring buffer of 5 | `nexus_worker` |
| `prune-service-dependencies` | same sweeper, daily | `{organizationId}` | delete rows with `NOT declared AND observed_last_at < now()-30 d` (needs DELETE grant on those rows only: policy-free table-level `DELETE` to worker limited by a `USING (NOT declared)` second policy; Q9: or leave rows) | `nexus_worker` |

Idempotency: each run recomputes from a bounded lookback (`since = last_run - 2 min`, default 10 min) and increments by **distinct trace ids not already in `evidence` samples**... because counters can double count on retry, the run uses a per-edge watermark: `observed_last_at` only advances to the max processed event time and the query selects events `> observed_last_at` for that edge only after the first run; a replay of the same window therefore adds nothing (test below). Direction is never guessed: no heuristic "first erroring service is the callee".

## A4.6 Tenant isolation requirements

- Both service ids are resolved in the same tenant tx; a service of another org (or another project) is 404 and the composite FK rejects it at the database.
- The inference job reads `error_events` only for the one organization in its payload, tenant-scoped; `peer.service` values are matched by exact name against that project's services, so a customer cannot create edges to another tenant's services by naming them.
- Graph endpoints for another org's project: 404. Column-level grants stop the API from writing observed evidence and the worker from touching declared data.
- Observed attribute values are untrusted strings; stored only as service ids (no raw attribute text) in edges, trace ids in evidence samples (validated hex).

## A4.7 Test cases

1. Declare, dismiss, restore, remove-declaration state machine; self-edge rejected; duplicate -> 409; edge between services of different projects rejected.
2. Inference: `peer.service` attribute produces a directed observed edge; unknown peer name creates nothing; flood of 10,000 events in one minute counts as 1.
3. Co-occurrence: trace in two services -> undirected canonical pair; same pair in reverse order stored once; 3 distinct traces required for effectiveness.
4. **Idempotency/concurrency:** same job twice -> counters unchanged on the second run; two parallel jobs for one project -> no duplicate row (unique index), counters not double-counted beyond watermark semantics.
5. Dismissed observed edge stays dismissed after more observations; declared edge outlives the 7-day observed expiry.
6. Effective-edge predicate unit tests (boundary 2 vs 3 observations, 7 d edge, dismissed, undirected).
7. Isolation: org B cannot read org A's graph (404); identical service names in two orgs never link; `nexus_app` cannot UPDATE `observed_count`; `nexus_worker` cannot UPDATE `declared` / `status`.
8. RBAC matrix rows: `GET /orgs/:orgId/projects/:projectId/service-graph` project.read; `POST /orgs/:orgId/projects/:projectId/service-dependencies` project.manage; `PATCH .../service-dependencies/:depId` project.manage; `DELETE ...` project.manage; `GET /orgs/:orgId/projects/:projectId/services/:serviceId/dependencies` project.read.
9. Frontend: graph layout determinism snapshot (same edges -> same coordinates), a11y list fallback.

## A4.8 Acceptance criteria

- A declared edge appears in the graph within 1 request; an observed edge becomes effective only after 3 distinct observations (test boundary).
- Re-running the inference job over the same window changes no row (idempotent) in 100 repetitions.
- Every edge in the API response has provenance (`declared` and/or `observed_via` + up to 5 evidence samples) and the effective flag; no edge without provenance (CHECK constraint).
- Graph for 50 services / 200 edges returns in < 300 ms p95 (local reference environment).

## A4.9 Dependencies

Phase 1 `services` (auto-registration, cap 50 per project per ADR-004), `error_events` attributes/trace index; Phase 2 `project.manage`; A3 consumes effective edges; Phase 6 spans will add directed observed edges (`observed_via='span_parent'` reserved by relaxing the CHECK in a later migration).

---

# Interfaces Part B can rely on (contract summary)

| Direction | Name | Payload / columns | Guarantee |
|---|---|---|---|
| B -> A | `rule-fast-path` (kind `deployment_failed`) | `{organizationId, kind, subjectId: deploymentId, occurredAt}`; B enqueues inside its ingest tx | A re-derives project/env/service from the deployment row **through a port**: because `rules` may not import B's table, the job payload additionally carries `projectId, environmentId, serviceId\|null` and the handler treats them as filters only after verifying the rule scope with the tenant-scoped rule rows; mismatch with deployment data is B's responsibility. At-least-once, dedup `deployment_failed:{id}` |
| B -> A | `link-deployment` | A3.4 | idempotent, unique link per `(incident, 'deployment', deployment_id)` |
| A -> B | `incident-domain-event` | `{organizationId, incidentId, incidentEventId, kind, suppressed}` | at-least-once; B dedups on `incidentEventId`; kinds listed in A1.6; `suppressed=true` means do not send |
| A -> B | `rule-notify` | `{organizationId, firingId, ruleId, incidentId\|null, suppressed}` | at-least-once; B dedups on `firingId` (+ channel) |
| tables B may SELECT | `rules (id, organization_id, project_id, environment_id, service_id, name, severity, actions, enabled)`, `rule_firings`, `incidents`, `incident_events` | read-only under B's own `withTenant`; B must not write them; `rules.actions.notify.channel_ids` are soft refs to `notification_channels.id` (B tolerates dangling ids) |
| shared constants | `packages/shared/src/incidents.ts` | severity ranks, statuses, event kinds (B maps kinds to templates) |
| ownership | A owns `rules`, `rule_state`, `rule_firings`, `incidents`, `incident_*`, `service_dependencies`, `incident_counters`; B owns `log_events`, `deployments`, `notification_channels`, `notification_deliveries` | no module writes another module's tables (ADR-001 section 5 note on shared-database coupling) |

Because the matrix forbids `rules` importing the table of another module, deployments reach A only through jobs, and `rules` never reads `deployments`.

---

# Open questions / assumptions

| ID | Question or assumption | Default taken in this plan |
|---|---|---|
| Q1 | Tenant enumeration: new `nexus_system` BYPASSRLS role (ADR-003 3.1) vs `SECURITY DEFINER` id-only function | Definer function `list_rule_tenants()` (smaller attack surface; amend ADR-003) |
| Q2 | Rules per environment (`environment_id NOT NULL`) vs project-wide (DATABASE.md has no environment on rules) | Per environment (needed for the correlation key); UI offers "copy to environment" |
| Q3 | Who builds derived service health (PRD Phase 3 overview)? Not assigned to A or B | A exposes `/incidents/summary` and per-service open counts; the health formula/overview is unassigned |
| Q4 | Who owns metrics storage (`metric_series`, `metric_points`) required by `metric_threshold`? | Not A; A defines the evaluator interface and ships the condition disabled until the tables exist |
| Q5 | Permission for changing error group status (`incident.manage` reuse vs new `error.manage`) | Reuse `incident.manage` |
| Q6 | `error_events` project-wide window index (needs owner `nexus_partitioner` via `SET ROLE` in migration 0009) | Measure first; only service-scoped rules are guaranteed index-supported |
| Q7 | Stale open incident (no signal > 30 min) keeps blocking? ARCH 7.4 says "create new"; the old stays open | New incident + "possible duplicate" marker; auto-close and merge are out of scope (merge P1) |
| Q8 | Cross-project service relationships | Not modeled; project is the boundary |
| Q9 | Retention of unreferenced observed edges (DELETE grant) | Prune daily, with a narrowly scoped worker DELETE policy; fallback: keep rows |
| A-A1 | `incidents.severity` automatic change is escalate-only; no auto-resolve ever | per PRD 4.5 / ARCH 7.2 |
| A-A2 | Correlation constants (30 min, 60 min, 15 min trace, 10 min dependency, >= 3 observations, 7 d expiry, 1 hop) are fixed in shared constants, not per-org configurable | revisit after Phase 4 evaluation |
| A-A3 | Resolutions `false_positive`/`duplicate`/`no_action` are not reopen-eligible | assumption |
| A-A4 | Manual attach only supports error groups in MVP; other link kinds are system-created | assumption |
| A-A5 | Zod vs hand-written validators follow whatever `apps/api` already depends on | decide at implementation |
| A-A6 | `incidents.number` may have gaps after rollbacks; never duplicates | accepted |
| A-A7 | Suppression and manual unsuppress do not hide incidents from lists/health | assumption |

# NOT in scope

- **AI investigation** (evidence packs, LLM, recommendations, `investigation_started`/`recommendation_decision` event kinds are only *reserved*); AI never sets severity, links or status.
- No microservices, no new deployables; modules `rules`, `incidents` live in `apps/api`, jobs run in the existing worker image (`rules` pool).
- No new infrastructure: no Redis, Kafka, search engine, graph database, websocket server (UI polls), cron service (pg-boss + `setInterval` as today), no new runtime packages (graph is inline SVG).
- Incident merging, auto-resolve, escalation policies, quiet hours, on-call schedules, ownership routing, per-org configurable correlation constants, cross-project dependencies, span-derived directed edges (Phase 6), transitive (multi-hop) correlation.
- Log-count rules (P1), Slack, notification delivery mechanics, channel management, deployment storage and the log explorer (all Part B).
- Reliability analytics (MTTR dashboards, P1), SLA metrics.

# Suggested build order (for the merged Phase 3 plan)

1. 0006 + error group lifecycle API + fast-path hook + `rule-fast-path` handler + rules CRUD (A2) with matrix and migration tests.
2. 0007 + incident engine/lifecycle API + `process-rule-firing` (A1) and Part B consumers in parallel (jobs queue up harmlessly until then).
3. 0008 + inference + graph API (A4), then A3 correlator (C1 first: no dependency on A4; C2 after A4).
4. `scheduled evaluate-rules` and `correlation-sweep` last (they reuse the same evaluators), then the failure-matrix tests (ADR-004) for the new queues and the Phase 3 scenarios 2, 3, 7, 9, 11, 14 as non-owner roles.
