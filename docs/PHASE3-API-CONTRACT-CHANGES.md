# Phase 3 API, SDK and shared-schema contract changes

- **Status:** documentation sync of 19 November 2026 (task 3.19). Describes what was built, not what was planned. Sources: `apps/api/test/matrix-routes/*.ts` (the route table that `security-matrix.test.ts` requires to be complete), the controllers under `apps/api/src/modules/`, `packages/shared/src`, `packages/sdk-node/src`, and `docs/phase3-evidence/*.md`. Statements I could not check in code are marked **(unverified)**. The task 3.18 integration gates had no evidence file at the time of writing; S-4 (3.4) evidence exists, the 3.4a decision is not recorded.
- **Conventions that did not change** (`ARCHITECTURE.md` section 10): `/api/v1`, tenant-aware URLs `/api/v1/orgs/{orgId}/...`, `application/problem+json` with `code` and `request_id`, cursor pagination, a child resource of another organization is 404, state-changing session requests need the `X-Nexus-CSRF` header and an allowed `Origin` (403 `csrf_failed`), body shape errors are `400 validation_failed`, `415 unsupported_media_type` for non-JSON bodies. Paths below omit the `/api/v1` prefix. The organization id always comes from the path (`req.org`), never from a body; unknown body fields are rejected (strict schemas).

## 1. New and changed HTTP routes

Permission column: the permission checked by `@OrgScoped(...)`, taken from the route tables. `credential` means Bearer project key, no session, no CSRF. New permissions (`packages/shared/src/rbac.ts`, 24 in total): `incident.moderate`, `rule.read`, `rule.manage`, `deployment.read`, `channel.read`, `channel.manage` (the six added by task 3.1). Role grants: viewer has `rule.read`, `deployment.read`, `incident.read`, `event.read`; engineer adds `incident.manage` and `channel.read`; admin adds `rule.manage`, `channel.manage`, `incident.moderate`; owner has all.

### 1.1 Error group status (task 3.7)

| Method | Path | Permission | Notes |
|---|---|---|---|
| PATCH | `/orgs/:orgId/errors/:id` | `incident.manage` | Body `{status: unresolved\|resolved\|ignored, resolved_in_release?, ignored_until?}`. `resolved_by`/`resolved_at` come from the session. `resolved_in_release` valid only with `resolved`; `ignored_until` must be in the future (400 `validation_failed`). Manual unresolve sets `regressed=false`, keeps `regressed_at`. 409 `invalid_group_transition` (for example ignored to resolved directly). Audit `error_group.status_changed` in the same transaction. Returns `{group}`. |
| GET | `/orgs/:orgId/errors`, `/errors/:id` (existing) | `error.read` | **Changed (additive):** `ErrorGroupView` gains lifecycle fields (`regressed`, `regressedAt`, `resolvedAt`, `resolvedBy`, `resolvedInRelease`, `ignoredUntil`) and `firstSeenRelease`, `lastSeenRelease` (null when none). Field-name casing follows the existing view **(unverified: casing not checked)**. The `incident:{id,number,status}` marker planned for the detail route is **not built**. |

### 1.2 Rules (tasks 3.8, 3.16)

| Method | Path | Permission | Notes |
|---|---|---|---|
| GET | `/orgs/:orgId/rules` | `rule.read` | Filters `project_id`, `environment_id`, `service_id`, `condition_type`, `enabled`, `limit`, `cursor` (microsecond-exact keyset). |
| POST | `/orgs/:orgId/rules` | `rule.manage` | 201. Condition types `error_count_threshold`, `new_error_group`, `error_regression`, `metric_threshold`, `deployment_failed`. Name unique per project case-insensitively; at most 100 live rules per project. No `Idempotency-Key`. At least one effective action: `open_incident: true` or non-empty `notify.channel_ids`. |
| GET | `/orgs/:orgId/rules/:ruleId` | `rule.read` | Includes stored `rule_state` per environment. |
| PATCH | `/orgs/:orgId/rules/:ruleId` | `rule.manage` | `expected_version` required (409 `version_conflict`). `environment_ids` replaced atomically (empty list = all environments). `condition_type` cannot change. Resets evaluation state (needs migration 0009 DELETE grant; otherwise stale-state detection covers it). |
| DELETE | `/orgs/:orgId/rules/:ruleId` | `rule.manage` | 204, soft delete, frees the name. |
| POST | `/orgs/:orgId/rules/:ruleId/test` | `rule.manage` | 200 dry run, never writes (read-only transaction, 5 s statement timeout), 10 per minute per organization per API process (429 `rate_limited` with `Retry-After`). Optional `environment_id` (400 if malformed, 404 if the rule does not apply to it). `metric_threshold` is **really evaluated since 3.16** (reason `metric_no_data` / `metric_insufficient_points` when there is no verdict; the earlier reason `metric_threshold_disabled` no longer exists). `deployment_failed` returns reason `deployment_evaluation_unavailable`. Fast-path previews look back 3600 s. |
| GET | `/orgs/:orgId/rules/:ruleId/firings` | `rule.read` | Keyset paged. |
| GET | `/orgs/:orgId/rules/:ruleId/channels` | `rule.read` | Ids only; union of `rule_channels` and `actions.notify.channel_ids`. |
| PUT | `/orgs/:orgId/rules/:ruleId/channels` | `channel.manage` | Replaces the rule-attached channel set. |

### 1.3 Incidents (tasks 3.9, 3.11)

All paths under `/orgs/:orgId/incidents`; `incident.read` for reads, `incident.manage` for changes. Bodies are strict, snake_case. Every mutation takes the row `FOR UPDATE`, writes one `incident_events` row and one audit row, and enqueues `incident-domain-event` only for notifiable kinds, in one transaction.

| Method | Path | Permission | Notes |
|---|---|---|---|
| GET | `` (list) | `incident.read` | Filters (status, severity, environment, assignee, service, search), `sort` including `severity`, keyset on `(opened_at, id)` or `(severity_rank, opened_at, id)`; `limit` 1..100 (else 400), bad cursor 400 `invalid_cursor`. |
| POST | `` | `incident.manage` | 201 manual creation; `Idempotency-Key` replays. |
| GET | `/summary` | `incident.read` | Open-incident counts, optional `project_id`, `environment_id`. |
| GET | `/:id` | `incident.read` | |
| PATCH | `/:id` | `incident.manage` | `expected_version` required. A human may lower severity; rules only raise it. |
| POST | `/:id/transitions` | `incident.manage` | 200. 12 allowed edges of the shared `TRANSITIONS` table, otherwise 409 `invalid_transition` `{from,to,allowed}`. Resolving needs `resolution_type` and note (422). Postmortem needs content. |
| PUT | `/:id/assignee` | `incident.manage` | Assignee must be a member with `incident.manage` (422 `invalid_assignee`). |
| POST / DELETE | `/:id/suppression` | `incident.manage` | 200; `until` in the future and at most 24 h (422 `invalid_suppression`); expiry restores notifications at read time. |
| GET | `/:id/timeline` | `incident.read` | Keyset paged `incident_events`. |
| GET | `/:id/links` | `incident.read` | `kind`, `include_removed` filters. |
| POST | `/:id/links` | `incident.manage` | 201. Body `{kind: 'error_group', ref_id, note?, expected_version}`. 422 `invalid_link_kind`, 422 `subject_scope_mismatch` (other environment), 404 (group not visible or other project), 409 `incident_closed`, 409 `already_linked` (with `incident_id`, `incident_number`), 409 `version_conflict`. Re-adding the same group is an idempotent 201; adding a removed one clears the tombstone. |
| DELETE | `/:id/links/:linkId` | `incident.manage` | 204, idempotent; sets `removed_at`/`removed_by`, event `link_detached`; the origin `rule_fired` link may be removed. No `expected_version`. |
| GET | `/:id/related-candidates` | `incident.read` | `limit` default 20, max 50 (400 `invalid_limit`). Read-only; groups with onset within 60 s of the incident, reason `same_onset`. |
| GET | `/:id/comments` | `incident.read` | |
| POST | `/:id/comments` | `incident.manage` | 201; `Idempotency-Key`. |
| PATCH | `/:id/comments/:commentId` | `incident.manage` | Author only (else 403 `not_author`). Audit only, no timeline event. |
| DELETE | `/:id/comments/:commentId` | `incident.manage` + in-service rule | 204. Deleting another member's comment needs `incident.moderate` (engineer 403; admin and owner 204, audit `incident.comment_deleted_by_moderator`). Body erased to `[deleted]`, tombstone kept. |

### 1.4 Service dependencies (task 3.10)

All under `/orgs/:orgId/projects/:projectId`; no new permission.

| Method | Path | Permission | Notes |
|---|---|---|---|
| GET | `/service-graph?environment_id` | `project.read` | Nodes with open-incident count and max severity (read through a guarded raw query; any failure yields "no open incidents", never a 5xx), edges effective only. |
| POST | `/service-dependencies` | `project.manage` | 201; 409 `dependency_exists`, 422 `self_dependency`, 404 for a service of another project or tenant. |
| PATCH | `/service-dependencies/:depId` | `project.manage` | `{status: active\|dismissed, note?}`. |
| DELETE | `/service-dependencies/:depId` | `project.manage` | 204; 409 `not_declared`. Removes the declared flag; a row with no observations is deleted. |
| GET | `/services/:serviceId/dependencies` | `project.read` | `depends_on`, `depended_on_by`, plus `co_occurs_with` for undirected edges (a direction is never invented). |

Audit actions: `service_dependency.declared`, `.dismissed`, `.restored`, `.note_updated`, `.declaration_removed`.

### 1.5 Logs (task 3.14)

| Method | Path | Permission | Notes |
|---|---|---|---|
| GET | `/orgs/:orgId/logs` | `event.read` | Query `project`, `environment` (both validated, 404 if not in the organization), `from` and `to` (both required: 400 `time_range_required`; `window_too_large`; `invalid_window` when `to` is more than 5 min in the future), `q` (DSL, 512 chars, repeated `q` is 400), `limit`, `cursor` (HMAC-bound to the filter set, tamper or filter change is 400 `invalid_cursor`). Text terms are 400 `text_search_unavailable` (S-4 gate: evidence done, owner decision pending). Statement timeout gives 422 `query_too_expensive`. Chain cap 1000 rows then `truncated: true`, `next_cursor: null`. Unknown service returns the same empty 200 (no existence oracle). |
| GET | `/orgs/:orgId/logs/:id?occurred_at=` | `event.read` | Full body; `occurred_at` required (400 without); 404 cross-organization or expired. |

No histogram route.

### 1.6 Metrics (task 3.15)

| Method | Path | Permission | Notes |
|---|---|---|---|
| GET | `/orgs/:orgId/metrics/series` | `event.read` | `project` and `environment` required (404 if invalid), optional `service`, `name` prefix, `limit`, `cursor` (HMAC cursor). Attribute NUL in `service` is 400 `invalid_service`. |
| GET | `/orgs/:orgId/metrics/query` | `event.read` | Required `project`, `environment`, `name`, `from`, `to`, `step` (10s, 1m, 5m, 15m, 1h), `agg` (avg, min, max, sum, rate; rate only for `sum_delta`); optional `service` and at most 3 `attr.<key>` equality filters. Range at most 24 h, at most 20 series, at most 1000 points (`series x buckets`). 5 s statement timeout gives 422 `query_too_expensive`. Unknown series return an identical empty 200. Codes: `time_range_required`, `range_too_large`, `invalid_window`, `invalid_time`, `step_invalid`, `agg_invalid`, `name_required`, `invalid_name`, `too_many_filters`, `invalid_attribute_filter`, `step_too_small`, `too_many_series`, `too_many_points`. |

### 1.7 Deployments (tasks 3.12 and follow-ups)

| Method | Path | Permission | Notes |
|---|---|---|---|
| POST | `/ingest/deployments` | `credential` | CI adapter. 202. Thin body, strict, see `SDK-SPEC.md` 2.5a. 403 `credential_scope_mismatch`, 400 `malformed_request` for unknown fields, 400 `invalid_idempotency_key`, 415, per-event validation failures as 202 with `rejected`. |
| GET | `/orgs/:orgId/deployments` | `deployment.read` | Filters `project`, `environment`, `service`, `release`, `status`, `from`, `to`; newest first, `limit` default 50, max 200; foreign or malformed ids 404. |
| GET | `/orgs/:orgId/deployments/:id` | `deployment.read` | Plus linked incidents (empty list on any failure). |
| GET | `/orgs/:orgId/deployments/:id/impact` | `deployment.read` | `window_minutes` 5..120, default 30 (else 400). New and regressed groups, error counts before and after, per release; `events_expired` when the window predates the 30 day retention; text "Association by time and release, not causation.". |
| GET | `/orgs/:orgId/releases` | `deployment.read` | Added by the follow-ups. `project`, `environment`, `limit` (garbage falls back to 50, max 200), `cursor` (400 if bad). |

No write route exists on the deployments collection (a POST there is 404).

### 1.8 Notification channels (task 3.13)

| Method | Path | Permission | Notes |
|---|---|---|---|
| GET | `/orgs/:orgId/channels` | `channel.read` | Metadata only (masked host or recipient count), never ciphertext. |
| POST | `/orgs/:orgId/channels` | `channel.manage` | 201. Webhook (HTTPS, SSRF rules at save and at every send) or email. The signing secret is returned **once** (create and rotate). 422 `invalid_webhook_url` with `errors[]`, 422 `invalid_recipients`, 409 `channel_name_taken`, 409 `email_provider_not_configured`. |
| GET | `/orgs/:orgId/channels/:channelId` | `channel.read` | |
| PATCH | `/orgs/:orgId/channels/:channelId` | `channel.manage` | 409 `channel_unusable` for a wiped channel. |
| DELETE | `/orgs/:orgId/channels/:channelId` | `channel.manage` | 204; ciphertext and key references are NULLed (`wiped_at`). |
| POST | `/orgs/:orgId/channels/:channelId/test` | `channel.manage` | 202. 409 `channel_disabled`; 429 `test_rate_limited`. |
| POST | `/orgs/:orgId/channels/:channelId/rotate-secret` | `channel.manage` | 200, 409 `not_a_webhook`. |
| GET | `/orgs/:orgId/channels/:channelId/deliveries` | `channel.read` | Delivery history without payload. |

Not built: `GET /notification-deliveries?subject_type=&subject_id=` and the incident-page notifications tab (plan names `/notification-channels`; the built path is `/channels`).

### 1.9 OTLP receiver (tasks 3.3, 3.14, 3.15)

| Method | Path | Permission | Notes |
|---|---|---|---|
| POST | `/otlp/v1/logs` | `credential` | OTLP/HTTP protobuf or JSON (`application/x-protobuf`, `application/json`; other types 415), `Content-Encoding: gzip` supported. |
| POST | `/otlp/v1/metrics` | `credential` | Gauge and delta sum only; cumulative sums, histograms, exponential histograms, summaries rejected per data point. |

Behavior: key checked before decode; 413 for more than 1 MiB compressed, 5 MiB decompressed, 1000 log records, 2000 data points, 100 resources; `Connection: close` on early 4xx; `200 {}` or `200` with `partialSuccess` (`rejectedLogRecords` / `rejectedDataPoints`, `errorMessage`) in the request's encoding; 429 with integer `Retry-After` when the first chunk of 100 is rate-limited (later chunks hitting a limit are reported as rejected records); duplicate requests carry `x-nexus-duplicate`. `service.name` is required per record. Mapping: `docs/OTLP-DECODER-DECISION.md`.

### 1.10 Unchanged

`POST /ingest/events` behavior is unchanged except that `log`, `metric` and `deployment` events are now accepted (previously rejected per event with `unsupported_event_type`). Identity, tenancy, catalog and health routes were not changed by Phase 3 beyond the `org-deletion` participants described in `SECURITY.md`.

## 2. New error codes

Stable machine codes added by Phase 3 (HTTP status where it was confirmed in code or evidence). Existing codes (`validation_failed`, `csrf_failed`, `rate_limited`, `invalid_cursor`, `unsupported_media_type`, `idempotency_key_reused` 409) are reused.

| Area | Codes |
|---|---|
| Errors | 409 `invalid_group_transition` |
| Rules | 422 `invalid_params` (with `errors[]` of `{path,message}`), 422 `condition_type_immutable`, 422 `unknown_channel`, 409 `name_taken`, 409 `version_conflict`, 409 `rule_limit_reached`, 400 `invalid_limit`, 429 `rate_limited` (dry run) |
| Incidents | 409 `invalid_transition`, 409 `version_conflict` (with `current_version`), 422 `invalid_assignee`, 422 `invalid_suppression`, 422 `invalid_link_kind`, 422 `subject_scope_mismatch`, 409 `incident_closed`, 409 `already_linked`, 400 `invalid_limit`, 403 `not_author`, 422 for resolution without type or note (code not checked) |
| Dependencies | 409 `dependency_exists`, 422 `self_dependency`, 409 `not_declared` |
| Logs | 400 `time_range_required`, `window_too_large`, `invalid_window`, `invalid_time`, `text_search_unavailable`, 400 `invalid_query` (DSL parse error with `position`), 400 `invalid_limit`, 422 `query_too_expensive` |
| Metrics | the 13 query codes in 1.6, plus `invalid_service`, `invalid_cursor`, 422 `query_too_expensive` |
| Deployments | 400 for a bad `window_minutes` (code not checked) |
| Ingest | 403 `credential_scope_mismatch` (also on the adapter), 400 `malformed_request`, 400 `malformed_json`, 400 `invalid_idempotency_key` |
| Channels | 409 `channel_name_taken`, 409 `email_provider_not_configured`, 409 `channel_unusable`, 409 `channel_disabled`, 409 `not_a_webhook`, 422 `invalid_webhook_url`, 422 `invalid_recipients`, 429 `test_rate_limited` |
| Per-event rejection (ingest and OTLP) | `schema_invalid`, `unsupported_event_type`, `timestamp_too_old`, `service_cardinality_exceeded`, `payload_too_large`. `series_cardinality_exceeded` is **not** emitted (the cap is applied at write time) |

## 3. SDK changes (`@nexus-monitor/node`, evidence `3.sdk.md`)

New: `captureLog(level, message, { attributes, body, logger, traceId, spanId })`, `gauge`, `count` (delta sum), `recordDeployment` (returns boolean), module-level equivalents, the `beforeSendEvent` hook (typed union for log, metric and deployment; `beforeSend` stays exception-only), `NEXUS_RELEASE` fallback for `release`, and `postDeployment(options)` (one-shot POST to `/api/v1/ingest/deployments`, Bearer key, stable `Idempotency-Key`, bounded retries and total time, never throws). Transport: `post(path, payload, key, signal, deadlineAt)` generalizes `send` (behavior of `send` unchanged); per-code rejection counting and once-a-minute warnings; client `stats()` gains `rejected`, `rejectedByCode`, `droppedByReason`. Dropped-event report stays the `nexus.sdk.dropped` attribute on the first event of the next batch (no synthetic log event). Zero runtime dependencies kept; 64 tests passing at the last recorded run.

**Known open mismatch:** the SDK still slices `release` and `previous_release` to 200 characters, `repository` to 500 and accepts `url` up to 2000, while the server now enforces 128 / 128 / 256 / 2048. Over-limit values are rejected by the server, not truncated. Needs a lead decision (align the constants or validate locally).

## 4. Shared schema changes (`packages/shared/src`)

- `events.ts`: `EVENT_TYPES` now `exception`, `log`, `metric`, `deployment` (`span` reserved, rejected as `unsupported_event_type`); `LogEnvelopeSchema`, `MetricEnvelopeSchema`, `DeploymentEnvelopeSchema`, `EventEnvelopeSchema` (discriminated union), `normalizeEvent` for any type, server scrubbing for every type. Deployment payload bounds: release 128 (was 200), previous_release 128 (was 200), repository 256 (was 500), url 2048 (was 2000), `commit_sha` hex 7..64. Top-level envelope `release` is still 200. Metric: name 1..200, `kind` `gauge` or `sum_delta`, finite `value`, `unit` at most 50. Log: `message`, `body` object (bounded to 16 KiB and depth 6), `logger` at most 200.
- `limits.ts`: `maxLogBodyBytes` (16 KiB), `maxLogBodyDepth` (6) added to `LIMITS`.
- `rbac.ts`: six new permissions (section 1) and their role grants; total 24.
- `rules.ts` (new): condition types, fast-path and scheduled type sets, `RULE_LIMITS`, `validateRuleParams`, `validateSchedule`, `conditionSummary`, metric aggregations (`avg`, `max`, `min`, `sum`) and operators (`gt`, `gte`, `lt`, `lte`), `RuleCorrelationScope` (named to avoid a clash).
- `incidents.ts` (new): statuses, `TRANSITIONS` (12 edges), `canTransition`, severities and rank, resolution types, event kinds, notifiable kinds, windows (`CORRELATION_WINDOW_S` 1800, `REOPEN_WINDOW_S` 3600, `TRACE_CORRELATION_WINDOW_S` 900, `DEPENDENCY_CORRELATION_WINDOW_S` 600, `RULE_LATENESS_S` 120, `REGRESSION_GRACE_S` 60, `SUPPRESSION_MAX_S` 86400), `correlationKey`, job payload types `IncidentDomainEventJob`, `RuleNotifyJob`.
- Fingerprint v1 (`fingerprint.ts`) is unchanged by Phase 3 (task 3.5 added only tests and corpus fixtures).

## 5. Contract points that depend on an open decision

- Logs have no text search until the S-4 gate is decided; clients must expect `text_search_unavailable`.
- `GET /errors/:groupId` has no incident marker and no producer of `correlate-error-group` exists (lead decision).
- `DELETE /incidents/:id/links/:linkId` has no `expected_version`.
- Dry-run rate limiting is per API process, so the effective limit is up to N times higher with N instances (consistent with U-2).
