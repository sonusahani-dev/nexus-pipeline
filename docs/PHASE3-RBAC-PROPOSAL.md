# Phase 3 RBAC proposal (task 3.1): permission matrix for approval

- **Status:** **APPROVED WITH AMENDMENTS (owner decision of 18 November 2026; see the decision record below).** The analysis in sections 1 to 9 is kept as the historical proposal; wherever it conflicts with the decision record (seven permissions, 25 total, `deployment.record`, the AND on `PUT /rules/:id/channels`, ids on `GET /rules/:id/channels`), the decision record wins and the section carries a "superseded" note. The proposal itself changed no code, test, migration or other document.
- **Date:** 18 November 2026. **Task:** 3.1 (`docs/PHASE3-IMPLEMENTATION-PLAN.md` line 36; plan section 2.2 item 11, line 108, "Open (to confirm at task 3.1)").
- **Authority order used:** `docs/SECURITY.md` section 4 (capability table, lines 52-58) is the authority; section 4.1 (lines 65-76) is the implemented subset; `packages/shared/src/rbac.ts` is the code truth; the plan proposes additions; the PRD gives the product intent.
- **Grounding rule:** every permission cites its source. Status values: `EXISTING` (in `rbac.ts` today), `PROPOSED-GROUNDED` (a source requires it), `UNGROUNDED` (no requirement; recommended for deferral or rejection). Capabilities that SECURITY.md 4 lists but that belong to Phase 4+ are `DEFERRED` and get no permission now.
- Line numbers for the plan are from the file as of today (the Read/Grep numbering). `rbac.ts` = `packages/shared/src/rbac.ts`.

## Owner decision record (18 November 2026)

The owner approved this proposal with the following final decisions. They supersede any conflicting statement in the analysis below.

**Resulting permission set: 24 active permissions (18 existing + 6 new).**

| New permission | Roles | Decision |
|---|---|---|
| `rule.read` | viewer and up | APPROVED |
| `deployment.read` | viewer and up | APPROVED |
| `channel.read` | engineer and up | APPROVED, **metadata only, never secrets** (no URL, signing secret, config or recipients) |
| `rule.manage` | admin and up | APPROVED |
| `channel.manage` | admin and up | APPROVED |
| `incident.moderate` | admin and up | APPROVED (delete other authors' incident comments; edit stays author-only) |
| `deployment.record` | (proposed engineer and up) | **REJECTED / DEFERRED, not added.** Manual deployment recording is not sufficiently grounded in the PRD (PRD 4.8 requires receiving deployments through the ingestion API). Deployment ingestion remains the supported path: the credential-scoped `deployment` event type via `/ingest/events` and any thin CI adapter that uses the same accept path and project credential. There is no human-session manual deployment route (no `POST /orgs/:orgId/deployments`) and no manual-record permission for now; revisit only with an explicit PRD-grounded requirement. |

Role effect: viewer 6 to 8 (adds `rule.read`, `deployment.read`); engineer 7 to 10 (adds those two plus `channel.read`); admin 16 to 22 (adds `rule.manage`, `channel.manage`, `incident.moderate` on top); owner 18 to 24 (no owner-only addition). Strict nesting viewer < engineer < admin < owner is preserved.

**Resolution of the open questions (section 7):**

| Q | Resolution |
|---|---|
| Q1 | Approved with amendment: six permissions, not seven (`deployment.record` removed); total 24, not 25. |
| Q2 | Approved: error group status changes (`PATCH /errors/:id`) reuse `incident.manage`; no `error.manage`. |
| Q3 | Approved: `channel.read` for engineer and up, metadata only. |
| Q4 | Resolved by rejecting/deferring `deployment.record` and the manual deployment route (ingestion only). |
| Q5 | Approved: logs and metrics use `event.read`; no `log.read` or `metric.read`. |
| Q6 | Confirmed: `incident.moderate`, admin and up, as named (part of the six). |
| Q7 | Approved: `GET /rules/:id/channels` returns channel ids only (`rule.read`); `PUT /rules/:id/channels` requires `channel.manage` ONLY (the AND with `rule.manage` is dropped; admin and owner hold both). Channel secrets are never exposed anywhere. |
| Q8 | Approved: a test parses `docs/SECURITY.md` section 4.1 and asserts its permission/role mapping equals `ROLE_PERMISSIONS` (and that the 4.1 heading count equals the number of permissions). This test is the consistency mechanism; documents do not hard-code the claim. |
| Q9 | Approved: ownership-transfer behavior and owner-touches-owner behavior are UNCHANGED. |

**Other decisions.** The 16 ungrounded candidate permissions stay deferred (`error.manage`, `log.read`, `metric.read`, `service.manage`, `environment.manage`, `apikey.rotate`, `incident.create`, `incident.assign`, `incident.suppress`, `incident.comment`, `rule.test`, `rule.delete`, `channel.test`, `deployment.manage`, `notification.read`, `audit.export`). The 20 resource-level rules R1 to R20 (section 5) stay as written, except that R15 (manual deployment record) is void because that route does not exist (its tenant checks apply to the ingestion path). Task 3.1 scope: the RBAC additions, the `Mailer` port relocation into `platform`, and the approved module skeletons (`logs`, `metrics`, `deployments`, each with a public `index.ts`). `platform/crypto.ts` is not part of 3.1 (it moves to task 3.13, where channel secrets need it). There are no route-table rows to scaffold in 3.1: route rows are added by the tasks that introduce routes (from 3.8). Tasks 3.2 and later are not started by this decision. Recorded in `docs/PHASE3-IMPLEMENTATION-PLAN.md` as FD-12.

---

## 1. Summary and decision requested

> **Superseded by the decision record above** where it differs: six permissions (no `deployment.record`), 24 active, and no manual deployment route. The text below is the historical proposal.

**Headline proposal.** Add exactly **7** permissions (all named in plan item 11 and cross-checked against SECURITY 4 and the PRD), reuse existing ones everywhere else, and add **no** permission for logs, metrics, services, investigations, recommendations, integrations or billing.

| Group | Proposal |
|---|---|
| Rules | add `rule.read` (viewer+), `rule.manage` (admin+) |
| Incidents | add `incident.moderate` (admin+: delete other authors' comments). Keep `incident.read` / `incident.manage` |
| Deployments | add `deployment.read` (viewer+), `deployment.record` (engineer+, plan only; see Q4) |
| Notification channels | add `channel.read` (engineer+, metadata only), `channel.manage` (admin+) |
| Logs, metrics | reuse `event.read` (viewer+); no new permission (plan 1004-1006, 1496-1498) |
| Error group status `PATCH /errors/:id` | reuse `incident.manage` (plan Q5, line 863) |
| Services, dependencies | reuse `project.read` / `project.manage` (plan 783-789) |
| Audit | reuse `audit.read` (admin+), no change |
| Investigations, recommendations, integrations, billing | DEFER, no permission |

Result (proposal; **superseded: 24 after the decision record, `deployment.record` rejected**): `PERMISSIONS` goes from 18 to **25**. Strict nesting viewer < engineer < admin < owner is preserved, which the existing test requires (`security-matrix.test.ts` lines 128-133).

**Decision requested from the owner:** approve or amend the 7 permissions and their role columns (section 3), the resolution of the 8 contradictions in section 6, and the answers to the 9 open questions in section 7. Task 3.1 stays blocked on this decision for the permission part (plan line 108 says "to confirm at task 3.1"). The checklist is in section 9.

## 2. Current state (verified in code)

### 2.1 The 18 existing permissions (`rbac.ts` lines 13-38)

| Permission | Viewer | Engineer | Admin | Owner | Guards today (routes) |
|---|---|---|---|---|---|
| `org.read` | yes | yes | yes | yes | GET org, activate, leave |
| `org.settings.update` | no | no | yes | yes | PATCH org |
| `org.delete` | no | no | no | yes | DELETE org |
| `org.ownership.transfer` | no | no | no | yes | POST ownership-transfer |
| `member.read` | yes | yes | yes | yes | GET members |
| `member.invite` | no | no | yes | yes | POST/GET/DELETE invitations |
| `member.role.update` | no | no | yes | yes | PATCH member |
| `member.remove` | no | no | yes | yes | DELETE member |
| `project.read` | yes | yes | yes | yes | GET projects, GET project |
| `project.manage` | no | no | yes | yes | POST/PATCH/archive project |
| `apikey.read` | no | no | yes | yes | GET api-keys |
| `apikey.create` | no | no | yes | yes | POST api-keys, POST rotate |
| `apikey.revoke` | no | no | yes | yes | POST revoke |
| `error.read` | yes | yes | yes | yes | GET errors, GET errors/:id (class level) |
| `event.read` | yes | yes | yes | yes | **no route today** |
| `incident.read` | yes | yes | yes | yes | **no route today** |
| `incident.manage` | no | yes | yes | yes | **no route today** |
| `audit.read` | no | no | yes | yes | GET audit-logs |

Role sets: `rbac.ts` lines 35-38 (VIEWER 6, ENGINEER 7, ADMIN 16, OWNER 18). Guard: `@OrgScoped(permission)` = AuthGuard + OrgGuard (`apps/api/src/modules/platform/authz.ts:97`); non-member or unknown org is 404, missing permission is 403 (`authz.ts:81-89`); the role is read from membership on every request (ADR-008 section 6, line 79).

### 2.2 Current route to permission table (all `/api/v1`)

| Route | Method | Permission | File:line |
|---|---|---|---|
| `/orgs` | GET, POST | session only | `tenancy/tenancy.controller.ts:35,38` |
| `/invitations/accept` | POST | session only | `tenancy.controller.ts:41` |
| `/orgs/:orgId` | GET | `org.read` | `tenancy.controller.ts:45` |
| `/orgs/:orgId` | PATCH | `org.settings.update` | `tenancy.controller.ts:48` |
| `/orgs/:orgId` | DELETE | `org.delete` | `tenancy.controller.ts:51` |
| `/orgs/:orgId/activate` | POST | `org.read` | `tenancy.controller.ts:54` |
| `/orgs/:orgId/members` | GET | `member.read` | `tenancy.controller.ts:58` |
| `/orgs/:orgId/members/:userId` | PATCH | `member.role.update` | `tenancy.controller.ts:61` |
| `/orgs/:orgId/members/:userId` | DELETE | `member.remove` | `tenancy.controller.ts:67` |
| `/orgs/:orgId/leave` | POST | `org.read` | `tenancy.controller.ts:70` |
| `/orgs/:orgId/ownership-transfer` | POST | `org.ownership.transfer` | `tenancy.controller.ts:73` |
| `/orgs/:orgId/invitations` | POST, GET | `member.invite` | `tenancy.controller.ts:77,80` |
| `/orgs/:orgId/invitations/:id` | DELETE | `member.invite` | `tenancy.controller.ts:83` |
| `/orgs/:orgId/audit-logs` | GET | `audit.read` | `tenancy.controller.ts:87` |
| `/orgs/:orgId/projects` | GET / POST | `project.read` / `project.manage` | `catalog/catalog.controller.ts:16,19` |
| `/orgs/:orgId/projects/:projectId` | GET / PATCH | `project.read` / `project.manage` | `catalog.controller.ts:22,25` |
| `/orgs/:orgId/projects/:projectId/archive` | POST | `project.manage` | `catalog.controller.ts:28` |
| `/orgs/:orgId/projects/:projectId/api-keys` | GET / POST | `apikey.read` / `apikey.create` | `catalog.controller.ts:36,40` |
| `.../api-keys/:keyId/revoke` | POST | `apikey.revoke` | `catalog.controller.ts:46` |
| `.../api-keys/:keyId/rotate` | POST | `apikey.create` | `catalog.controller.ts:49` |
| `/orgs/:orgId/errors`, `/errors/:id` | GET | `error.read` (class-level) | `errors/errors.controller.ts:11,15,20` |
| `/auth/*` (12 routes), `/health/*` (3) | various | public or session only | `identity/auth.controller.ts`, `platform/health.controller.ts`, `ingest/ingest-health.controller.ts` |
| `/ingest/events` | POST | API key credential (no session) | `ingest/ingest.controller.ts:17,21` |

The same table is hand-maintained in `apps/api/test/security-matrix.test.ts` lines 34-56 (`ROUTES`).

### 2.3 Hierarchy and resource-level rules implemented today

| Rule | Where | Behavior |
|---|---|---|
| Member hierarchy | `rbac.ts:54-60` `canManageMember`; used in `tenancy/members.service.ts:34` (change role) and `:51` (remove) | Never grant `owner`; owner may touch anyone; otherwise actor must strictly outrank the target's current role, may grant only up to its own rank, and needs `member.role.update`. Done under member-row locks (`lockMembers`, `tenancy/locks.ts`). Web uses the same helper to hide controls (`apps/web/app/orgs/[orgId]/members/page.tsx:37-38,67`). |
| Role cap on invitations | `tenancy/invitations.service.ts:36` | `ROLE_RANK[role] > ROLE_RANK[actor.role]` is 403. `INVITABLE_ROLES` = viewer, engineer, admin (`rbac.ts:11`); acceptance rejects `owner` (`invitations.service.ts:94`). Invitation revoke has no hierarchy check (`:75-86`). |
| Last owner | `members.service.ts:36` (demote), `:52` (remove), `:65` (leave) | 409 `last_owner` when `locked.owners.length <= 1`. |
| Ownership transfer | `members.service.ts:73-89`; guard `org.ownership.transfer` | Caller must be owner (re-checked at `:81`); target must be a member (404), not self (400), not already owner (409); target becomes owner, caller becomes admin, atomically under lock, audited `org.ownership_transferred`. Target may hold any role (viewer allowed). |
| Org delete | `tenancy/organizations.service.ts:75-97` | owner only; soft delete plus revocation of invitations, sessions' active-org pointer and API keys through a registry. (SECURITY.md line 95 still says keys are not revoked; see section 6, C12.) |
| API key secret once | `catalog/api-keys-admin.service.ts:21-22,63,100` | full key returned only in create and rotate responses; only prefix and hash stored. |
| Cross-org 404 | `authz.ts:81-89`; `security-matrix.test.ts:161-179` | non-member and other-org members get 404, never 403. |

## 3. Proposed permission matrix

Legend. Roles: V viewer, E engineer, A admin, O owner. Scope: org / project / env (environment) / service / own (own resource). "Phase 3?" = required or deferrable, with the task. Routes marked `(planned)` come from the plan; the plan line numbers are for the route row.

### 3.1 Organization and membership (all EXISTING; no change proposed)

| Permission | Scope | Actions and routes | V | E | A | O | Resource-level checks beyond role | Phase 3? | Status | Sources | Implementation |
|---|---|---|---|---|---|---|---|---|---|---|---|
| `org.read` | org | read org, activate, leave | yes | yes | yes | yes | leave: last-owner check | exists | EXISTING | SECURITY 4.1 line 71; PRD 4.1 | `tenancy.controller.ts:45,54,70`; `members.service.ts:59-70` |
| `org.settings.update` | org | PATCH org (name) | no | no | yes | yes | none | exists | EXISTING | PRD roles line 278-279 (Admin "settings"); SECURITY 4.1 | `tenancy.controller.ts:48`; `organizations.service.ts:65-68` |
| `org.delete` | org | DELETE org | no | no | no | yes | revoke keys, invitations; plan FD-6 (line 145) adds rules, channels | exists; extended by 3.0b, 3.8, 3.13, 3.17 | EXISTING | SECURITY 4 line 58; plan 145 | `tenancy.controller.ts:51`; `organizations.service.ts:81-97` |
| `org.ownership.transfer` | org | POST ownership-transfer | no | no | no | yes | owner only; target member; caller becomes admin | exists | EXISTING | SECURITY 4 line 58; PRD line 275 | `tenancy.controller.ts:73`; `members.service.ts:73-89` |
| `member.read` | org | GET members | yes | yes | yes | yes | none | exists | EXISTING | SECURITY 4.1 | `tenancy.controller.ts:58` |
| `member.invite` | org | POST/GET/DELETE invitations | no | no | yes | yes | role cap (rank <= own); single-use hashed token; email match on accept | exists | EXISTING | SECURITY 4 line 62 | `tenancy.controller.ts:77-83`; `invitations.service.ts:36` |
| `member.role.update` | org | PATCH member | no | no | yes | yes | `canManageMember`; last owner | exists | EXISTING | SECURITY 4 line 57, 4.1 line 76 | `tenancy.controller.ts:61`; `members.service.ts:34-36` |
| `member.remove` | org | DELETE member | no | no | yes | yes | `canManageMember`; last owner | exists | EXISTING | same | `tenancy.controller.ts:67`; `members.service.ts:51-52` |
| `audit.read` | org | GET audit-logs | no | no | yes | yes | audit `data` must be secret-free (see 5, R16) | exists; plan audit rows need no new permission | EXISTING | PRD 4.1 line 268, 296; SECURITY 4.1 | `tenancy.controller.ts:87` |

### 3.2 Projects, services, environments, API keys

| Permission | Scope | Actions and routes | V | E | A | O | Resource-level checks | Phase 3? | Status | Sources | Implementation |
|---|---|---|---|---|---|---|---|---|---|---|---|
| `project.read` | project | list/get projects; `GET /projects/:id/service-graph`, `GET .../services/:sid/dependencies` (planned) | yes | yes | yes | yes | service belongs to project (404) | exists; graph by task A4 | EXISTING | SECURITY 4 line 54; plan 785, 789 | `catalog.controller.ts:16,22` |
| `project.manage` | project, service | create/patch/archive project; `POST/PATCH/DELETE /projects/:id/service-dependencies` (planned) | no | no | yes | yes | source and target service must be in the project (404); self-dependency 422 | exists; dependencies by task A4 | EXISTING | SECURITY 4 line 56 ("projects, services"); PRD 4.2; plan 786-788 | `catalog.controller.ts:19,25,28` |
| `apikey.read` | project/env | list keys (prefix, status) | no | no | yes | yes | secret never returned | exists | EXISTING | SECURITY 4 line 56; PRD 4.2 line 307 | `catalog.controller.ts:36` |
| `apikey.create` | project/env | create, rotate | no | no | yes | yes | secret returned once; key bound to a project environment of the same project; 24 h overlap | exists | EXISTING | SECURITY 5; PRD 4.2 | `catalog.controller.ts:40,49`; `api-keys-admin.service.ts:21,63,100` |
| `apikey.revoke` | project/env | revoke | no | no | yes | yes | idempotent; cache TTL 30 s | exists | EXISTING | SECURITY 5; `docs/API-KEY-REVOCATION-REVIEW.md` | `catalog.controller.ts:46` |

Services and environments have no create routes today and the plan adds none; PRD 4.2 (manual service registration) is covered by `project.manage` if it is ever built. No `service.*` or `environment.*` permission (UNGROUNDED, section 3.9).

### 3.3 Incidents (and error group status)

| Permission | Scope | Actions and routes (planned, plan lines) | V | E | A | O | Resource-level checks | Phase 3? | Status | Sources | Implementation |
|---|---|---|---|---|---|---|---|---|---|---|---|
| `incident.read` | project/env/service via filters | `GET /incidents` (527), `/incidents/summary` (528), `/incidents/:id` (530), `/timeline` (535), `/comments` (536 GET), `/links` (686), `/related-candidates` (689) | yes | yes | yes | yes | comment bodies of soft-deleted comments blanked | Required: 3.9+ (Part A A1), links task A3 | EXISTING | SECURITY 4 line 54; PRD 4.5; plan A1.4 line 551 | permission in `rbac.ts:29`; no route yet |
| `incident.manage` | project/env/service, own (comments) | `POST /incidents` (529), `PATCH /incidents/:id` (531), `POST /transitions` (532), `PUT /assignee` (533), `POST/DELETE /suppression` (534), `POST /comments` (536), `PATCH /comments/:cid` (537), `DELETE /comments/:cid` (538, author case), `POST/DELETE /links` (687-688), `PATCH /errors/:id` (353; plan Q5) | no | yes | yes | yes | comment edit author only (403 `not_author`); assignee must hold `incident.manage`; project/env/service ids belong together; transition table 409/422; `expected_version` | Required: Part A A1 tasks, 3.7 (error status) | EXISTING | SECURITY 4 line 55 (comment, status, assignment: engineer+); PRD 4.5, 7.2 line 752; plan 449, 533, 537, 863 | permission in `rbac.ts:30`; no route yet |
| `incident.moderate` | own-resource override | `DELETE /incidents/:id/comments/:cid` when the actor is not the author (538) | no | no | yes | yes | enforced in service (guard alone cannot know the author); audit `incident.comment_deleted_by_moderator` (plan 540) | Required: plan A1.4; task for comments (A1) | **PROPOSED-GROUNDED** | plan A1.4 line 550, F7 line 185, item 11 line 108, comment rules lines 537-538; **not in SECURITY 4 or PRD** (must be added) | none yet |

Capability rows "start investigations" and "decide on recommendations" (SECURITY 4 line 55) are Phase 5 (PRD 7.2 line 754, ADR-006): **DEFERRED**, section 3.10.

### 3.4 Rules and alerts

| Permission | Scope | Actions and routes (planned) | V | E | A | O | Resource-level checks | Phase 3? | Status | Sources | Implementation |
|---|---|---|---|---|---|---|---|---|---|---|---|
| `rule.read` | project (+ optional env targets) | `GET /rules` (346), `GET /rules/:id` (348), `GET /rules/:id/firings` (352), `GET /rules/:id/channels` (1250) | yes | yes | yes | yes | `GET /rules/:id/channels` must not return channel metadata to viewers (section 6, C4); `environment_id` filter returns targeted or untargeted rules | Required: task 3.8 | **PROPOSED-GROUNDED** | plan A1.4 line 548, F7 line 185, route rows 346-352, test row line 412 (viewer GET rule = 200); PRD 4.9 (rules) and Viewer "read-only" (PRD line 285) | none yet |
| `rule.manage` | project (+ env targets) | `POST /rules` (347), `PATCH /rules/:id` (349), `DELETE /rules/:id` (350), `POST /rules/:id/test` (351), `PUT /rules/:id/channels` (1249) | no | no | yes | yes | `environment_ids` must belong to the rule's project else 404 (FD-1, plan 124-127); `project_id`/`service_id` in tenant (RLS plus composite FK); `expected_version`; unique name 409; dry-run never writes; 10/min/org | Required: task 3.8; channel attach: task 3.13 | **PROPOSED-GROUNDED** | plan A1.4 line 549; SECURITY 4 line 56 ("Manage rules ... admin+"); PRD roles line 279 (Admin manages rules) | none yet |

Enable/disable is a `PATCH` and stays under `rule.manage` (plan 355: distinct audit action only).

### 3.5 Notification channels (plan Part B)

| Permission | Scope | Actions and routes (planned) | V | E | A | O | Resource-level checks | Phase 3? | Status | Sources | Implementation |
|---|---|---|---|---|---|---|---|---|---|---|---|
| `channel.read` | org (optional project routing) | `GET /notification-channels` (1241), `GET .../:id/deliveries` (1247), `GET /notification-deliveries?subject_type&subject_id` (1248) | no | yes | yes | yes | response is metadata only: never `url`, `secret`, `config`, never decrypted recipients (plan 1241); `config_encrypted` not selectable by `nexus_app` (plan test line 1308); delivery `error` is generic; `subject_id` must be in tenant | Required: task 3.13 | **PROPOSED-GROUNDED** | plan 0.2 lines 922, 925, route rows 1241-1248, test line 1309; PRD 4.9 (delivery history); SECURITY 4 line 56 is silent on read | none yet |
| `channel.manage` | org | `POST` (1242), `PATCH` (1243), `rotate-secret` (1244), `DELETE` (1245), `test` (1246) channels | no | no | yes | yes | SSRF validation of URL; `signing_secret` returned once; rotate invalidates old secret at once; test limited 5 per channel per 10 min; recipient ids must be org members with verified email; audit every mutation | Required: task 3.13 | **PROPOSED-GROUNDED** | plan 0.2 line 923; SECURITY 4 line 56 ("channels ... admin+"); PRD roles line 279 | none yet |

### 3.6 Logs and metrics

| Permission | Scope | Actions and routes (planned) | V | E | A | O | Resource-level checks | Phase 3? | Status | Sources | Implementation |
|---|---|---|---|---|---|---|---|---|---|---|---|
| `event.read` (logs) | project + env (both required) | `GET /logs` (1004), `GET /logs/:id?occurred_at=` (1005), `GET /logs/histogram` (1006) | yes | yes | yes | yes | `project` and `environment` required and must belong to the tenant; `from`/`to` required and bounded; DSL fields allowlisted; render as text | Required: task 3.14 | EXISTING (reuse) | plan 1004-1006, 1046 line "RBAC rows"; SECURITY 4 line 54 ("Read telemetry"); PRD 4.7 | permission `rbac.ts:28`; no route yet |
| `event.read` (metrics) | project + env | `GET /metrics/series` (1496), `GET /metrics/query` (1497) | yes | yes | yes | yes | project/env in tenant; range max 7 days; series cap and attribute allowlist | Required: metrics task | EXISTING (reuse) | plan line 1498 ("reuses `event.read`, no new RBAC permission"); SECURITY 4 line 54 | same |

Metric and log ingestion are API-key credential routes, not role-guarded (`/ingest/events`, `/otlp/v1/*`, `ingest.controller.ts:17,21`).

### 3.7 Deployments

| Permission | Scope | Actions and routes (planned) | V | E | A | O | Resource-level checks | Phase 3? | Status | Sources | Implementation |
|---|---|---|---|---|---|---|---|---|---|---|---|
| `deployment.read` | project/env/service | `GET /deployments` (1117), `/deployments/:id` (1118), `/deployments/:id/impact` (1119), `GET /releases` (1121) | yes | yes | yes | yes | linked incidents read through the `incidents` public interface (viewer has `incident.read`); cross-org 404 | Required: task 3.12 | **PROPOSED-GROUNDED** | plan 0.2 line 920; PRD 4.8 lines 506-507; SECURITY 4 line 54 (read telemetry) | none yet |
| `deployment.record` | project/env/service | `POST /orgs/:orgId/deployments` (1120, manual record) | no | yes | yes | yes | project, environment, service must belong together (composite FK, plan 1141); environment comes from the BODY here (unlike the key path), so validate it; server-assigned `event_id`; `Idempotency-Key`; audit; actor attributed (never `api_key`) | Deferrable (see Q4): task 3.12 UI only | **PROPOSED-GROUNDED (weak: plan only)** | plan 0.2 line 921; **PRD 4.8 only requires receiving events through the ingestion API (CI)**; no SECURITY 4 row | none yet |

> **Superseded:** `deployment.record` and `POST /orgs/:orgId/deployments` were rejected/deferred by the decision record; the row above is historical analysis only. R15 below is void accordingly.

The CI path (`POST /ingest/events` with `event_type:'deployment'`, `POST /ingest/deployments`, plan 1115-1116) is credential-scoped, needs no permission, and the environment comes from the key.

### 3.8 Capabilities that need no new permission (reconciliation of SECURITY 4)

| SECURITY 4 capability row (lines 54-58) | Permission identifiers after the proposal | Notes |
|---|---|---|
| Read telemetry, errors, incidents, investigations (all roles) | `error.read`, `event.read` (logs, metrics), `incident.read`, `deployment.read`, `rule.read`, `project.read`, `member.read`, `org.read` | "investigations" read: DEFERRED (Phase 5). |
| Comment, change status/assignment, start investigations, decide recommendations (engineer+) | `incident.manage` (comment, status, assignment, suppression, links, manual create, error group status); `deployment.record` (engineer+, plan only) | start investigations and decide recommendations: DEFERRED. |
| Manage rules, channels, projects, services, API keys (admin+) | `rule.manage`, `channel.manage`, `project.manage` (also services), `apikey.create`, `apikey.revoke` (`apikey.read`) | Reading channels is engineer+ (`channel.read`), which SECURITY 4 does not state (Q3). |
| Manage members and roles, integrations (admin+) | `member.invite`, `member.role.update`, `member.remove`; integrations DEFERRED (Phase 6) | `org.settings.update` also admin+ (PRD line 279). |
| Billing, ownership transfer, delete organization (owner) | `org.ownership.transfer`, `org.delete`; billing DEFERRED | No billing feature exists in PRD or plan (PRD line 275 only mentions it in the role table). |

### 3.9 UNGROUNDED candidates (recommend reject or defer; none are in the proposal)

| Candidate | Why it appears | Why UNGROUNDED | Recommendation |
|---|---|---|---|
| `error.manage` | plan Q5 alternative (line 863) | plan itself defaults to reuse; no PRD or SECURITY row for error status | Reject for Phase 3 (see Q2) |
| `log.read`, `metric.read` | symmetry with `deployment.read` | plan 1498 explicitly says no new permission for metrics; SECURITY 4 gives one "read telemetry" row | Reject |
| `service.manage`, `environment.manage` | PRD 4.2 "services ... manually" | no route planned; SECURITY 4 groups services under project management | Defer (reuse `project.manage` if built) |
| `apikey.rotate` | rotate is its own route | rotate uses `apikey.create` today (`catalog.controller.ts:49`); no requirement to split | Reject |
| `incident.create`, `incident.assign`, `incident.suppress`, `incident.comment` | finer split of `incident.manage` | SECURITY 4 line 55 gives them all to engineer+ in one row | Reject |
| `rule.test`, `rule.delete` | route-level splits | plan guards them with `rule.manage` (351, 350) | Reject |
| `channel.test` | route-level split | plan guards with `channel.manage` (1246) | Reject |
| `deployment.manage` | edit/delete of deployments | table is append-only (plan 1107 grants: no UPDATE/DELETE) | Reject |
| `notification.read` | PRD 7.2 `GET /notifications` (line 753) | plan folds it into `channel.read` (1248) | Reject (use `channel.read`) |
| `audit.export` | none | no export route anywhere | Reject |
| project-scoped variants (`incident.manage@project`) | PRD line 283 | PRD says per-project assignment is P1 ("organization-wide in the MVP") | Defer to P1 |
| `member.update` (generic) | none | duplicate of existing granular set | Reject |

Count: 16 ungrounded candidates listed (rows 1-12 expand to 16 identifiers: `error.manage`, `log.read`, `metric.read`, `service.manage`, `environment.manage`, `apikey.rotate`, `incident.create`, `incident.assign`, `incident.suppress`, `incident.comment`, `rule.test`, `rule.delete`, `channel.test`, `deployment.manage`, `notification.read`, `audit.export`); project-scoped variants and `member.update` are patterns, not counted.

### 3.10 DEFERRED capabilities (grounded in SECURITY 4 but Phase 4+; do NOT add permissions now)

| Capability | SECURITY 4 / PRD source | Phase | Possible future identifier (not to be added now) | Recommendation |
|---|---|---|---|---|
| Start investigations, read investigations | SECURITY 4 lines 54-55; PRD 7.2 line 754 | 5 | `investigation.read`, `investigation.start` | Defer. Phase 5 plan must propose them with the AI governance checks (AI-GOVERNANCE.md has no role rules; only approvals, line 169) |
| Decide on recommendations | SECURITY 4 line 55; PRD 7.2 line 754; AI-GOVERNANCE line 169 | 5 | `recommendation.decide` | Defer |
| Integrations (GitHub, Slack) | SECURITY 4 line 57; PRD 7.2 line 755 | 6 | `integration.manage` | Defer |
| Billing | SECURITY 4 line 58; PRD line 275 | none scheduled | `billing.manage` | Defer; no feature |

Phase 3 plan sections for these rows add none (grep of the plan finds no `investigation`, `recommendation`, `integration` or `billing` permission).

## 4. Role-by-role view after the proposal, and diff against today

> **Superseded by the decision record:** without `deployment.record` the totals are viewer 8, engineer 10, admin 22, owner 24 (24 permissions). The table and the diff below show the original seven-permission proposal.

| Role | Today (18 permissions) | After proposal (25 permissions) | Net change |
|---|---|---|---|
| Viewer (6 -> 9) | org, member, project, error, event, incident read | + `rule.read`, `deployment.read`; (`event.read` now also covers logs and metrics) | +2 read |
| Engineer (7 -> 11) | viewer + `incident.manage` | viewer + `incident.manage` + `deployment.record` + `channel.read` | +4 (2 read, 1 record, 1 channel read) |
| Admin (16 -> 21) | engineer + org.settings.update, member.*, project.manage, apikey.*, audit.read | engineer + the same + `rule.manage`, `channel.manage`, `incident.moderate` | +3 manage |
| Owner (18 -> 25) | admin + org.delete, org.ownership.transfer | admin + the same (no owner-only additions) | +7 total, same two owner-only |

Viewer can: read org, members, projects, errors, logs, metrics, incidents (and timeline, comments, links), rules (and firings), deployments and releases. Viewer cannot comment, change anything, read channels, API keys or audit logs.
Engineer can additionally: manage incidents (create, edit, transition, assign, suppress, link, comment, edit/delete own comments), change error group status, read notification channels (metadata) and delivery history, record deployments manually (if approved).
Admin can additionally: create/edit/delete rules, manage channels, delete other authors' incident comments, plus everything already admin today (members, invitations, projects, services, API keys, audit logs, settings).
Owner: everything, plus delete org and ownership transfer (unchanged).

Diff of `rbac.ts` (not applied): add 7 names to `PERMISSIONS`; `VIEWER += rule.read, deployment.read`; `ENGINEER += deployment.record, channel.read` (via `...VIEWER` spread plus own list); `ADMIN += rule.manage, channel.manage, incident.moderate`; `OWNER` unchanged (spreads ADMIN). Sizes remain non-decreasing, so the nesting test holds.

## 5. Resource-level and ownership rules to enforce in services

Guards (`@OrgScoped`) can only check one role permission per route (`authz.ts:97`, `security-matrix.test.ts:113,122`). Everything below must live in services under `withTenant`, and the generated matrix does NOT test them (it sends `{}` bodies and random ids, `security-matrix.test.ts:66,186`), so each needs a dedicated test.

| # | Rule | Enforced where | Status | Test needed |
|---|---|---|---|---|
| R1 | Incident comment edit: author only, `403 not_author` even for admin/owner | `incidents` comment service (planned, plan 537) | PLANNED | engineer A edits own = 200; engineer B edits A's = 403; admin edits A's = 403; author demoted to viewer then edits = 403 (guard) |
| R2 | Comment delete: author with `incident.manage`, or anyone with `incident.moderate` | comment service: `can(req.org.role,'incident.moderate')` when `author_id != userId` (plan 538) | PLANNED | engineer deletes other's = 403, admin = 204, author engineer = 204; deleted body never returned; audit `incident.comment_deleted_by_moderator` written in same tx |
| R3 | Assignee must be an org member with `incident.manage` (`can(role,'incident.manage')`) | `PUT /assignee` and manual create (plan 449, 533, test 10 line ~606) | PLANNED | viewer assignee 422 `invalid_assignee`; removed member 422; other-org user id 422/404, same body as unknown id (no oracle) |
| R4 | Rule `environment_ids` belong to the rule's project; foreign or cross-tenant id is 404 | `rules` service plus composite FKs (plan 124, 127, 130) | PLANNED | cross-project env 404 on create and PATCH; cross-tenant env 404; FK rejects mismatch even as `nexus_worker` |
| R5 | Rule `project_id`, `service_id`, `params.group_id` belong to the tenant (and group to a targeted environment, 422) | `rules` service, RLS | PLANNED | foreign ids 404; engineer POST rule 403 (plan line 412) |
| R6 | Channel config secrets never returned; `signing_secret` once at create and rotate; `url` never shown to `channel.read` | `notifications` service serializers; `config_encrypted` not granted to `nexus_app` | PLANNED | no response of any channel route contains `url`, `secret` or recipient ids (snapshot test over list, create, patch, rotate, deliveries); `SELECT config_encrypted` as `nexus_app` is permission denied (plan test 9); audit data secret-free |
| R7 | `GET /rules/:id/channels` returns ids only (or requires `channel.read` for details) | `notifications` controller (plan 1250) | **GAP in plan** (C4) | viewer gets 200 with no channel name, type or routing |
| R8 | API key secret returned once, never in list or logs | `catalog/api-keys-admin.service.ts:21-22,63,100` | EXISTING | keep existing key tests (`catalog-api-keys.test.ts` is named in `security-matrix.test.ts:8`); add: list response never contains `key` |
| R9 | Invitation role cap; no `owner` invitation | `invitations.service.ts:36,94` | EXISTING | keep tenancy-invitations tests; add explicit case admin invites admin = 201, engineer invite = 403 (guard) |
| R10 | Member hierarchy, grant ceiling, never grant owner | `members.service.ts:34,51` + `canManageMember` | EXISTING | keep tests; add nothing for Phase 3 |
| R11 | Last owner protection (demote, remove, leave) | `members.service.ts:36,52,65` | EXISTING | keep concurrency tests |
| R12 | Ownership transfer: owner only, caller becomes admin | `members.service.ts:73-89` | EXISTING | keep tests |
| R13 | Incident `project_id`/`environment_id`/`service_id` consistent; link error group must be in the incident's project | `incidents` service, composite FKs (plan 529, 687) | PLANNED | cross-project service 404; foreign group 404; `409 already_linked` |
| R14 | Error group status `PATCH`: group in tenant; transition table; `409 invalid_group_transition` | `errors` service (plan 353) | PLANNED | viewer 403, engineer 200, ignored-to-resolved 409 |
| R15 | Manual deployment record: environment in body belongs to project; service too; actor user; audit | `deployments` service (plan 1120, 1141) | PLANNED | staging key cannot record production (key path) and body env of another project 404 (manual path) |
| R16 | Audit rows secret-free; only `audit.read` reads `ip` and `user_agent` | `recordAudit` callers; `GET /audit-logs` | EXISTING pattern, new callers | for each new audit action, assert `data` has no `secret`, `url`, `token` |
| R17 | Logs and metrics: `project` + `environment` + time range mandatory; ids in tenant; histogram only if S-4 fits | `logs`, `metrics` services (plan 1004, 1497) | PLANNED | missing range 422; foreign project 404; viewer 200 |
| R18 | Deliveries listing by `subject_id` requires the subject in the tenant | `notifications` service (plan 1248) | PLANNED | other-org incident id returns empty/404, never other-tenant rows |
| R19 | Role change takes effect on the next request (new permissions included) | `OrgGuard` reads membership per request (ADR-008 line 79) | EXISTING pattern | engineer demoted to viewer immediately gets 403 on `incident.manage` routes |
| R20 | Org delete disables rules and channels (secrets made unusable) | org-deletion registry (plan 145; `organizations.service.ts:75-76`) | PLANNED | after delete, channel secrets undecryptable and no delivery occurs |

## 6. Contradictions found

> **Resolution status after the decision record:** C1 (union) resolved with six permissions; C2 keep names (Q2); C4 and C5 resolved by Q7 (ids only on GET; `PUT` guarded by `channel.manage` only, which supersedes the `rule.manage` only recommendation below); C6 resolved by rejecting `deployment.record`; C9 resolved by Q8; C10 unchanged (Q9). Counts quoted in this section (7, 25) are historical.

| # | Contradiction | Evidence | Options | Recommendation |
|---|---|---|---|---|
| C1 | Plan lists the new permissions in three places with different content: item 11 names 7, A1.4 names 3 (`rule.read`, `rule.manage`, `incident.moderate`), Part B 0.2 names 4 and "assumes Part A adds `rule.read`/`rule.manage`"; the rules UI note says "the 3 new permissions" | plan lines 108, 544-551, 916-925, 359 | (a) treat item 11 as the union (7); (b) land per stream | (a): add all 7 in task 3.1 so the route table never references a missing permission; after approval fix plan line 359 ("3" to "7") |
| C2 | `incident.manage` vs `incident.moderate` and reuse for non-incident things: error group status (plan Q5), suppression, links, assignee eligibility, manual create all hang on `incident.manage`; `incident.moderate` covers only comment deletion | plan 353, 534, 687-688, 863; `rbac.ts:30` | (a) keep and document scope; (b) rename `incident.comment.moderate`; (c) add `error.manage` | (a): keep names, state in SECURITY 4.1 that `incident.manage` covers error group status (Q5 default). Naming wart accepted; rename would diverge from the approved plan |
| C3 | SECURITY 4 has no row for moderating comments, error group status, deployments, rule/channel read; PRD roles table is coarse | `SECURITY.md:52-58`; `nexus-prd.md:272-285` | add rows | Add to SECURITY 4 and 4.1 in the same change that adds permissions (section 8) |
| C4 | `channel.read` is engineer+ but `GET /rules/:id/channels` is `rule.read` (viewer+) and would expose channel metadata to viewers; plan test says viewer is 403 on all channel routes | plan 1250 vs 922, 1309 | (a) ids only on that route; (b) require `channel.read`; (c) give viewers `channel.read` | (a): return `channel_ids` only to `rule.read`; details need `channel.read` |
| C5 | `PUT /rules/:id/channels` requires `rule.manage` AND `channel.read`, but guards take one permission, the route table stores one (`perm`), and admin/owner (the only `rule.manage` roles) already have `channel.read` | plan 1249, 925; `authz.ts:97`; `security-matrix.test.ts:32-33,122` | (a) register `rule.manage` only; (b) extend decorator to arrays | (a): drop the AND (redundant). Foreign channel ids stay 404 in the service |
| C6 | `deployment.record` for engineers vs PRD 4.8: deployments are received through the ingestion API (CI) only; no manual record requirement; no SECURITY 4 row | plan 921, 1120; `nexus-prd.md:506` | (a) engineer+ per plan; (b) admin+; (c) defer the manual route and permission | See Q4 (recommend (a) only if the owner wants the UI action; otherwise (c)) |
| C7 | `event.read` guards logs and metrics but its name says "event"; no route uses it today; error reads use `error.read` | `rbac.ts:27-28`; grep of `apps/api/src` shows only `audit.read` and `error.read` used outside `rbac.ts` | (a) reuse (plan); (b) `log.read`/`metric.read` | (a): reuse. Add a comment in `rbac.ts` that `event.read` means "logs, metrics and raw telemetry" |
| C8 | Counts and mirrors: three historical docs say "18 permissions"; plan says `apps/web/lib/rbac.ts` is "mirrored" but it is a pure re-export of the shared file (no copy to update); `packages/shared/dist/rbac.d.ts` is a stale build artifact listing 18 and the package `exports` point at `dist` | `PHASE2-REPORT.md:14`, `PHASE2-CLOSURE-REVIEW.md:58`, `_review/part1-closure-mapping.md:14`; `apps/web/lib/rbac.ts:1-3`; `packages/shared/package.json` exports; `packages/shared/dist/rbac.d.ts:8`; `apps/api/vitest.config.ts:13` (tests alias to `src`) | leave historical docs; rebuild dist | Leave historical reports (they describe Phase 2). No edit to the web helper is needed. Make sure the shared package is rebuilt in CI so dist matches |
| C9 | The existing "ROLE_PERMISSIONS matches SECURITY.md" test hard-codes its rows and does not read SECURITY.md, so docs can drift silently | `security-matrix.test.ts:135-143` | (a) leave; (b) new parse-based test | (b): section 8 test proposal |
| C10 | Ownership transfer: SECURITY 4 says "owner"; code allows the target to hold any role (even viewer) and the caller drops to admin; with `owner` never invitable or grantable, at most one owner can exist, so "owner may touch another owner" and some last-owner branches are only reachable for self-demotion | `members.service.ts:73-89`; `rbac.ts:52,54-56`; `SECURITY.md:63,76` | document as is; or restrict target to admin+ | Document as is; no change in task 3.1 (Q9) |
| C11 | Invitation revoke and list use `member.invite`; invitation revoke has no hierarchy check (an admin can revoke any pending invitation) while create has the role cap | `tenancy.controller.ts:80-83`; `invitations.service.ts:36,75-86` | add hierarchy to revoke; leave | Leave (admin may already create any role up to admin; revoking is not an escalation). Note in SECURITY 4.1 |
| C12 | SECURITY.md line 95 says org deletion does not revoke API keys or invitations, but the code does | `SECURITY.md:95`; `organizations.service.ts:75-97` | update doc | Out of scope for RBAC; flag to the owner so task 3.0b status is accurate |
| C13 | Viewer access to rules is not stated in SECURITY 4 (rules are "managed" by admin); PRD calls Viewer "read-only access" | `SECURITY.md:56`; `nexus-prd.md:285`; plan 185 | (a) viewer reads rules; (b) engineer+ | (a): consistent with "Read-only access" and with plan test line 412 |

Roles: all documents use viewer, engineer, admin, owner. No role-name mismatch was found (PRD lines 272-285; SECURITY 4; `rbac.ts:3`). `AI-GOVERNANCE.md` contains no role statements beyond "approve/reject" (line 169) and ADR-001/003/006/007 add no permission rules beyond ADR-003 line 100 ("RBAC is enforced in guards on the server; RLS handles tenancy, not roles"). `.claude/skills/nexus-api-conventions/SKILL.md:28` summarizes the same four-role split and needs no change.

## 7. Open questions for the owner

> **All nine questions were answered on 18 November 2026; see "Resolution of the open questions" in the decision record at the top.** The recommendations below are the historical ones (Q1 and Q4 differ from the final decision).

| # | Question | Options | Recommendation |
|---|---|---|---|
| Q1 | Approve the 7 new permissions and their role columns as proposed? | approve / amend per row | Approve |
| Q2 | Error group status change (`PATCH /errors/:id`): reuse `incident.manage` (plan Q5) or add `error.manage`? | reuse / new | Reuse; revisit if viewers or a future role need error triage without incident rights |
| Q3 | Should engineers read notification channels (`channel.read` engineer+) or admin only? SECURITY 4 does not specify read | engineer+ (plan) / admin only / viewer+ | Engineer+ with metadata only, so on-call engineers can confirm whether a notification went out; confirm no URL or recipient list is returned |
| Q4 | Manual deployment recording from the dashboard (`deployment.record`): which roles, or defer? PRD only requires CI ingestion | engineer+ (plan) / admin+ / defer permission and route | If the UI action is wanted, engineer+ (deployment facts feed AI evidence and the actor is attributed); otherwise defer both and ship the CI/SDK path only. Owner choice; low risk either way |
| Q5 | Keep logs and metrics under `event.read` (viewer+)? Raw telemetry may contain sensitive data despite redaction (SECURITY 1) | keep / separate `log.read` admin-only | Keep (SECURITY 4 line 54 gives viewers all telemetry reads); a stricter role would need a SECURITY 4 change |
| Q6 | `incident.moderate`: confirm admin+ and the name | confirm / rename `incident.comment.moderate` | Confirm as named |
| Q7 | Drop the AND on `PUT /rules/:id/channels` (C5) and return ids only on `GET /rules/:id/channels` (C4)? | yes / extend decorator to multiple permissions | Yes to both |
| Q8 | Add the "RBAC matrix consistency test" (section 8) in task 3.1 and fix the hard-coded test? | yes / defer | Yes; it makes SECURITY 4.1 mechanically authoritative |
| Q9 | Ownership transfer target restriction and the owner-touches-owner branch (C10): leave as is? | leave / require target admin+ | Leave; document |

## 8. Test and documentation impact if approved (NOT changed now)

> **Superseded counts:** read "add 7 names" as "add 6 names" and "25 permissions" as "24"; there is no `deployment.record` row, no manual deployment route row and no "record deployments" SECURITY 4 row. `PUT /rules/:id/channels` is registered with `channel.manage`. The consistency test of 8.1 is approved (Q8) and must be implemented as described (it parses SECURITY.md section 4.1).

| File | Change in task 3.1 |
|---|---|
| `packages/shared/src/rbac.ts` | add 7 names to `PERMISSIONS`; extend `VIEWER`, `ENGINEER`, `ADMIN` lists (section 4); comment that `event.read` covers logs and metrics; no change to `canManageMember` |
| `apps/web/lib/rbac.ts` | no change needed (re-export); only if a new helper is added |
| `docs/SECURITY.md` | section 4 table: split read rows (rules, deployments readable by viewer; channels readable by engineer+), add "moderate others' comments (admin+)" and "record deployments (engineer+)" rows; section 4.1 table: add the 7 names to the right rows; update the "implemented" wording to mark Phase 3 permissions as proposed until implemented; note C11 |
| `apps/api/test/security-matrix.test.ts` | add one `org(...)` row per new route in `ROUTES` (lines 34-56) using the plan route lists: rules 7 (+1 `GET /rules/:id/channels`), incidents about 19, links 4, service graph 5, deployments 5, channels 7 (+`PUT rules/:id/channels` with `rule.manage`), logs 3, metrics 2, `PATCH /errors/:id`; skeleton modules in 3.1 add no routes, so rows are added with each route task (the completeness test at lines 91-96 fails otherwise); replace the hard-coded rows at lines 136-141 with the new consistency test; the generated cells at 146-196 need no change |
| `apps/web/test/auth.test.ts` | add `can()` cases for the new permissions (lines 150-153 pattern) |
| `docs/PHASE3-IMPLEMENTATION-PLAN.md` | after approval: reconcile item 11 (line 108) to "Decided", fix line 359 ("3 new permissions" to 7), Q5 and F7, and the AND on line 1249 |
| ADRs | none required. Optional one-line note in ADR-008 section 6 (line 66) that the matrix grew to 25 permissions |
| Historical docs (PHASE2-REPORT, PHASE2-CLOSURE-REVIEW, `_review/part1-closure-mapping.md`) | leave unchanged ("18 permissions" was true for Phase 2) |
| Build | rebuild `packages/shared` so `dist/rbac.d.ts` stops listing 18 (C8) |

### 8.1 Proposed "RBAC matrix consistency test"

Location: `apps/api/test/rbac-matrix-consistency.test.ts` (pure unit test, no database). Behavior:

1. Read `docs/SECURITY.md`, locate the section "### 4.1", and parse the markdown table: each row is a backtick-separated list of permissions in column 1 and `yes`/`no` for Viewer, Engineer, Admin, Owner.
2. Assert every parsed permission exists in `PERMISSIONS` and every member of `PERMISSIONS` appears in exactly one row.
3. For every parsed permission and role, assert `ROLE_PERMISSIONS[role].has(p)` equals the documented value, and that no role has a permission the doc omits.
4. Assert strict nesting (already at `security-matrix.test.ts:128-133`) and that the declared count in the 4.1 heading text (add "25 permissions") equals `PERMISSIONS.length`.
5. Add a route-coverage assertion: every permission is guarded by at least one route in `ROUTES`, or is listed in an explicit allowlist with a reason (today `event.read`, `incident.read`, `incident.manage` are unused; the plan routes will use them).

## 9. Approve / amend checklist for the owner

> **Completed 18 November 2026 (approved with amendments).** Item 1: amended to six permissions (no `deployment.record`; total 24). Item 3: engineer gains `channel.read` only. Item 10: amended to `PUT /rules/:id/channels` guarded by `channel.manage` only. Items 2, 4 to 9 and 11 to 16 approved as written (item 15: the plan references are updated for six permissions and `channel.manage`). The `A / M` column below was not filled in; this note is the record.

Mark each line approve (A) or amend (M, with the change).

| # | Item | A / M |
|---|---|---|
| 1 | Add exactly 7 permissions: `rule.read`, `rule.manage`, `incident.moderate`, `deployment.read`, `deployment.record`, `channel.read`, `channel.manage` (total 25) | |
| 2 | Viewer gains `rule.read`, `deployment.read` only | |
| 3 | Engineer gains `deployment.record` and `channel.read` (metadata only) (Q3, Q4) | |
| 4 | Admin gains `rule.manage`, `channel.manage`, `incident.moderate`; owner has no new owner-only permission | |
| 5 | Logs and metrics reuse `event.read`; no `log.read` or `metric.read` (Q5) | |
| 6 | Error group status change reuses `incident.manage` (Q2) | |
| 7 | Services and dependencies reuse `project.read` / `project.manage` | |
| 8 | No permissions for investigations, recommendations, integrations, billing (Phase 5/6, not scheduled) | |
| 9 | Reject all 16 UNGROUNDED identifiers in section 3.9 | |
| 10 | `PUT /rules/:id/channels` guarded by `rule.manage` only; `GET /rules/:id/channels` returns ids only for `rule.read` (Q7) | |
| 11 | Resource-level rules R1-R20 (section 5) are mandatory acceptance criteria for the owning tasks | |
| 12 | `incident.moderate` name and admin+ level confirmed (Q6) | |
| 13 | Ownership transfer and owner/owner rules left unchanged (Q9) | |
| 14 | Add the RBAC matrix consistency test and replace the hard-coded SECURITY.md test (Q8) | |
| 15 | SECURITY.md sections 4 and 4.1, plan lines 108/359/1249 updated in the same change as the code | |
| 16 | Historical "18 permissions" reports left as is | |

Signature / date: ______________________
