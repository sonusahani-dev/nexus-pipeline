import { Inject, Injectable, Optional } from '@nestjs/common';
import { and, desc, eq, inArray, isNull, sql, type SQL } from 'drizzle-orm';
import { isUuid, schema, withTenant, type Db, type TenantTx } from '@nexus/database';
import { RULE_CONDITION_TYPES, RULE_LIMITS, uuidv7, validateRuleParams, validateSchedule, isFastPathType, CURRENT_PARAMS_VERSION, type FieldError } from '@nexus/shared';
import { CLOCK, DB_APP, ProblemException, recordAudit, systemClock, type AuditEntry, type Clock } from '../platform/index.js';
import { CHANNEL_EXISTENCE, type ChannelExistence } from './channel-existence.js';
import { DryRunLimiter } from './dry-run-limiter.js';
import { EVALUATORS, type EvaluableRule } from './evaluators/index.js';
import { isUniqueViolation } from './http.js';
import type { ActionsInput, CreateRuleInput, TestRuleInput, UpdateRuleInput } from './rules.schemas.js';

/** Who performs a mutation: always from the validated session and membership (controller), never from the URL or the body. */
export interface Actor { userId: string; organizationId: string; audit: Pick<AuditEntry, 'requestId' | 'ip' | 'userAgent'> }

type RuleRow = typeof schema.rules.$inferSelect;
const R = schema.rules;
const RE = schema.ruleEnvironments;
const RS = schema.ruleState;

export const ruleNotFound = () => new ProblemException(404, 'not_found', 'resource not found');
const invalidParams = (errors: FieldError[]) => new ProblemException(422, 'invalid_params', 'rule parameters are invalid', {}, { errors });
const nameTaken = () => new ProblemException(409, 'name_taken', 'a rule with this name already exists in the project');
const versionConflict = () => new ProblemException(409, 'version_conflict', 'the rule was changed by someone else; reload and retry');
const badFilter = (path: string, message: string) => new ProblemException(400, 'validation_failed', 'invalid query parameter', {}, { errors: [{ path, message }] });
const UNIQUE_NAME = 'rules_name_uq';

export interface RuleView {
  id: string; project_id: string; service_id: string | null; name: string; description: string | null; enabled: boolean;
  condition_type: string; params: Record<string, unknown>; params_version: number; window_seconds: number | null; eval_interval_seconds: number | null;
  severity: string; correlation_scope: string; cooldown_seconds: number; actions: StoredActions; version: number; environment_ids: string[];
  created_by: string; created_at: string; updated_by: string | null; updated_at: string;
}
export interface StoredActions { open_incident: boolean; notify?: { channel_ids: string[] } }
const view = (r: RuleRow, environmentIds: string[]): RuleView => ({
  id: r.id, project_id: r.projectId, service_id: r.serviceId, name: r.name, description: r.description, enabled: r.enabled,
  condition_type: r.conditionType, params: r.params as Record<string, unknown>, params_version: r.paramsVersion, window_seconds: r.windowSeconds, eval_interval_seconds: r.evalIntervalSeconds,
  severity: r.severity, correlation_scope: r.correlationScope, cooldown_seconds: r.cooldownSeconds, actions: r.actions as StoredActions, version: r.version, environment_ids: [...environmentIds].sort(),
  created_by: r.createdBy, created_at: r.createdAt.toISOString(), updated_by: r.updatedBy, updated_at: r.updatedAt.toISOString(),
});

export interface ListFilters { projectId?: string; environmentId?: string; serviceId?: string; conditionType?: string; enabled?: string; limit?: string; cursor?: string }
const TS_KEY = (col: unknown): SQL<string> => sql<string>`to_char(${col} at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;
const CURSOR_RE = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z)\|([0-9a-f-]{36})$/i;
const encodeCursor = (key: string, id: string): string => Buffer.from(`${key}|${id}`).toString('base64url');
function decodeCursor(c: string | undefined): { key: string; id: string } | null {
  if (!c) return null;
  const m = CURSOR_RE.exec(Buffer.from(c, 'base64url').toString('utf8'));
  if (!m || !isUuid(m[2])) throw new ProblemException(400, 'invalid_cursor', 'cursor is not valid');
  return { key: m[1]!, id: m[2]! };
}
function parseLimit(v: string | undefined): number {
  if (v === undefined) return RULE_LIMITS.listDefault;
  const n = Number(v);
  if (!Number.isInteger(n) || n < 1 || n > RULE_LIMITS.listMax) throw new ProblemException(400, 'invalid_limit', `limit must be an integer between 1 and ${RULE_LIMITS.listMax}`);
  return n;
}

/** Normalised stored form of the actions object. At least one effective action is required (the DB CHECK needs an action key). */
function normaliseActions(a: ActionsInput): StoredActions | FieldError[] {
  const ids = [...new Set((a.notify?.channel_ids ?? []).map((i) => i.toLowerCase()))];
  const open = a.open_incident === true;
  if (!open && ids.length === 0) return [{ path: 'actions', message: 'at least one action is required: open_incident true or notify with channel_ids' }];
  return { open_incident: open, ...(ids.length ? { notify: { channel_ids: ids } } : {}) };
}

@Injectable()
export class RulesService {
  private readonly limiter = new DryRunLimiter();

  // The worker process composes RulesModule without the HTTP stack (no DB_APP/CLOCK providers): injections are optional so the worker
  // graph still resolves; any API call without a database handle fails loudly.
  constructor(
    @Optional() @Inject(DB_APP) private readonly appDb?: Db,
    @Optional() @Inject(CLOCK) private readonly clock: Clock = systemClock,
    @Optional() @Inject(CHANNEL_EXISTENCE) private readonly channels?: ChannelExistence,
  ) {}

  private get db(): Db {
    if (!this.appDb) throw new Error('RulesService used without a database handle (HTTP process only)');
    return this.appDb;
  }

  // ------------------------------------------------------------------------------------------------------------------ reads

  async list(orgId: string, f: ListFilters) {
    const limit = parseLimit(f.limit);
    const cursor = decodeCursor(f.cursor);
    const conds: SQL[] = [eq(R.organizationId, orgId), isNull(R.deletedAt)];
    if (f.projectId !== undefined) { if (!isUuid(f.projectId)) throw badFilter('project_id', 'must be a UUID'); conds.push(eq(R.projectId, f.projectId)); }
    if (f.serviceId !== undefined) { if (!isUuid(f.serviceId)) throw badFilter('service_id', 'must be a UUID'); conds.push(eq(R.serviceId, f.serviceId)); }
    if (f.conditionType !== undefined) { if (!(RULE_CONDITION_TYPES as readonly string[]).includes(f.conditionType)) throw badFilter('condition_type', 'unknown condition type'); conds.push(eq(R.conditionType, f.conditionType)); }
    if (f.enabled !== undefined) { if (f.enabled !== 'true' && f.enabled !== 'false') throw badFilter('enabled', 'must be true or false'); conds.push(eq(R.enabled, f.enabled === 'true')); }
    if (f.environmentId !== undefined) {
      if (!isUuid(f.environmentId)) throw badFilter('environment_id', 'must be a UUID');
      // Rules that APPLY to the environment: targeted at it, or untargeted (and in the environment's project).
      conds.push(sql`${R.projectId} = (select e.project_id from environments e where e.organization_id = ${orgId} and e.id = ${f.environmentId})`);
      conds.push(sql`(not exists (select 1 from rule_environments x where x.organization_id = ${R.organizationId} and x.rule_id = ${R.id}) or exists (select 1 from rule_environments x where x.organization_id = ${R.organizationId} and x.rule_id = ${R.id} and x.environment_id = ${f.environmentId}))`);
    }
    if (cursor) conds.push(sql`(${R.createdAt}, ${R.id}) < (${cursor.key}::timestamptz, ${cursor.id}::uuid)`);
    return withTenant(this.db, orgId, async (tx) => {
      const rows = await tx.select({ rule: R, key: TS_KEY(R.createdAt) }).from(R).where(and(...conds)).orderBy(desc(R.createdAt), desc(R.id)).limit(limit + 1);
      const page = rows.slice(0, limit);
      const ids = page.map((p) => p.rule.id);
      const envRows = ids.length ? await tx.select({ ruleId: RE.ruleId, environmentId: RE.environmentId }).from(RE).where(and(eq(RE.organizationId, orgId), inArray(RE.ruleId, ids))) : [];
      const stateRows = ids.length ? await tx.select({ ruleId: RS.ruleId, state: RS.state, lastFiredAt: RS.lastFiredAt }).from(RS).where(and(eq(RS.organizationId, orgId), inArray(RS.ruleId, ids))) : [];
      const items = page.map(({ rule }) => {
        const mine = stateRows.filter((s) => s.ruleId === rule.id);
        const fired = mine.map((s) => s.lastFiredAt?.getTime() ?? 0).reduce((a, b) => Math.max(a, b), 0);
        return {
          ...view(rule, envRows.filter((e) => e.ruleId === rule.id).map((e) => e.environmentId)),
          state: mine.some((s) => s.state === 'firing') ? 'firing' : 'ok',
          last_fired_at: fired > 0 ? new Date(fired).toISOString() : null,
        };
      });
      return { items, next_cursor: rows.length > limit ? encodeCursor(page[page.length - 1]!.key, page[page.length - 1]!.rule.id) : null };
    });
  }

  async get(orgId: string, ruleId: string) {
    if (!isUuid(ruleId)) throw ruleNotFound();
    return withTenant(this.db, orgId, async (tx) => {
      const rule = await this.loadRule(tx, orgId, ruleId);
      const targets = await this.targets(tx, orgId, ruleId);
      const envIds = targets.length ? targets : await this.projectEnvironmentIds(tx, orgId, rule.projectId);
      const states = envIds.length
        ? await tx.select().from(RS).where(and(eq(RS.organizationId, orgId), eq(RS.ruleId, ruleId), inArray(RS.environmentId, envIds)))
        : [];
      return {
        ...view(rule, targets),
        states: [...envIds].sort().map((environmentId) => {
          const s = states.find((x) => x.environmentId === environmentId);
          return {
            environment_id: environmentId, state: s?.state ?? 'ok', last_evaluated_at: s?.lastEvaluatedAt?.toISOString() ?? null,
            last_value: s?.lastValue ?? null, cooldown_until: s?.cooldownUntil?.toISOString() ?? null,
          };
        }),
      };
    });
  }

  async firings(orgId: string, ruleId: string, q: { environmentId?: string; limit?: string; cursor?: string }) {
    if (!isUuid(ruleId)) throw ruleNotFound();
    const limit = parseLimit(q.limit);
    const cursor = decodeCursor(q.cursor);
    if (q.environmentId !== undefined && !isUuid(q.environmentId)) throw badFilter('environment_id', 'must be a UUID');
    const F = schema.ruleFirings;
    return withTenant(this.db, orgId, async (tx) => {
      await this.loadRule(tx, orgId, ruleId);
      const conds: SQL[] = [eq(F.organizationId, orgId), eq(F.ruleId, ruleId)];
      if (q.environmentId) conds.push(eq(F.environmentId, q.environmentId));
      if (cursor) conds.push(sql`(${F.firedAt}, ${F.id}) < (${cursor.key}::timestamptz, ${cursor.id}::uuid)`);
      const rows = await tx.select({ f: F, key: TS_KEY(F.firedAt) }).from(F).where(and(...conds)).orderBy(desc(F.firedAt), desc(F.id)).limit(limit + 1);
      const page = rows.slice(0, limit);
      return {
        items: page.map(({ f }) => ({
          id: f.id, kind: f.kind, environment_id: f.environmentId, fired_at: f.firedAt.toISOString(), observed_value: f.observedValue,
          window_start: f.windowStart?.toISOString() ?? null, window_end: f.windowEnd?.toISOString() ?? null,
          subject_type: f.subjectType, subject_id: f.subjectId, incident_id: f.incidentId, details: f.details,
        })),
        next_cursor: rows.length > limit ? encodeCursor(page[page.length - 1]!.key, page[page.length - 1]!.f.id) : null,
      };
    });
  }

  // --------------------------------------------------------------------------------------------------------------- mutations

  async create(a: Actor, input: CreateRuleInput): Promise<RuleView & { state: 'ok' }> {
    const params = this.checkStatic(input.condition_type, input.params ?? {}, input.window_seconds, input.eval_interval_seconds);
    const actions = normaliseActions(input.actions);
    if (Array.isArray(actions)) throw invalidParams(actions);
    const envIds = [...new Set((input.environment_ids ?? []).map((i) => i.toLowerCase()))];
    const id = uuidv7();
    try {
      return await withTenant(this.db, a.organizationId, async (tx) => {
        const [project] = await tx.select({ id: schema.projects.id, archivedAt: schema.projects.archivedAt }).from(schema.projects).where(and(eq(schema.projects.organizationId, a.organizationId), eq(schema.projects.id, input.project_id.toLowerCase())));
        if (!project) throw ruleNotFound();
        if (project.archivedAt) throw new ProblemException(409, 'project_archived', 'archived projects cannot be modified');
        const projectId = project.id;
        await this.assertService(tx, a.organizationId, projectId, input.service_id ?? null);
        await this.assertEnvironments(tx, a.organizationId, projectId, envIds);
        await this.assertGroup(tx, a.organizationId, projectId, input.condition_type, params, envIds);
        await this.assertChannels(tx, actions);
        // Serialise creations per project so the 100-rule cap cannot be exceeded by concurrent requests.
        await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`rules:${projectId}`}, 0))`);
        const [{ n } = { n: 0 }] = await tx.select({ n: sql<number>`count(*)::int` }).from(R).where(and(eq(R.organizationId, a.organizationId), eq(R.projectId, projectId), isNull(R.deletedAt)));
        if (n >= RULE_LIMITS.maxLiveRulesPerProject) throw new ProblemException(409, 'rule_limit_reached', `a project can have at most ${RULE_LIMITS.maxLiveRulesPerProject} rules`);
        const fast = isFastPathType(input.condition_type);
        const [row] = await tx.insert(R).values({
          id, organizationId: a.organizationId, projectId, serviceId: input.service_id ?? null, name: input.name, description: input.description ?? null,
          enabled: input.enabled ?? true, conditionType: input.condition_type, params, paramsVersion: CURRENT_PARAMS_VERSION,
          windowSeconds: fast ? null : (input.window_seconds as number), evalIntervalSeconds: fast ? null : (input.eval_interval_seconds as number),
          severity: input.severity, correlationScope: input.correlation_scope ?? 'service', cooldownSeconds: input.cooldown_seconds ?? 300, actions,
          createdBy: a.userId, updatedBy: a.userId, createdAt: new Date(this.clock.now()), updatedAt: new Date(this.clock.now()),
        }).returning();
        if (envIds.length) await tx.insert(RE).values(envIds.map((environmentId) => ({ organizationId: a.organizationId, ruleId: id, projectId, environmentId })));
        await recordAudit(tx, {
          organizationId: a.organizationId, actorType: 'user', actorId: a.userId, action: 'rule.created', targetType: 'rule', targetId: id,
          data: { name: input.name, project_id: projectId, condition_type: input.condition_type, severity: input.severity, enabled: row!.enabled, environment_ids: envIds }, ...a.audit,
        });
        return { ...view(row!, envIds), state: 'ok' as const };
      });
    } catch (e) {
      if (isUniqueViolation(e, UNIQUE_NAME)) throw nameTaken();
      throw e;
    }
  }

  async update(a: Actor, ruleId: string, input: UpdateRuleInput): Promise<RuleView> {
    if (!isUuid(ruleId)) throw ruleNotFound();
    try {
      return await withTenant(this.db, a.organizationId, async (tx) => {
        const cur = await this.loadRule(tx, a.organizationId, ruleId);
        if (cur.version !== input.expected_version) throw versionConflict();
        if (input.condition_type !== undefined && input.condition_type !== cur.conditionType) throw new ProblemException(422, 'condition_type_immutable', 'condition_type cannot be changed; create a new rule');
        const curEnvIds = await this.targets(tx, a.organizationId, ruleId);
        const nextParamsRaw = input.params !== undefined ? input.params : cur.params;
        const nextWindow = input.window_seconds !== undefined ? input.window_seconds : cur.windowSeconds;
        const nextInterval = input.eval_interval_seconds !== undefined ? input.eval_interval_seconds : cur.evalIntervalSeconds;
        const params = this.checkStatic(cur.conditionType, nextParamsRaw, nextWindow, nextInterval);
        let actions: StoredActions = cur.actions as StoredActions;
        if (input.actions !== undefined) {
          const n = normaliseActions(input.actions);
          if (Array.isArray(n)) throw invalidParams(n);
          actions = n;
          await this.assertChannels(tx, actions);
        }
        const nextService = input.service_id !== undefined ? input.service_id : cur.serviceId;
        if (input.service_id !== undefined) await this.assertService(tx, a.organizationId, cur.projectId, nextService);
        const nextEnvIds = input.environment_ids !== undefined ? [...new Set(input.environment_ids.map((i) => i.toLowerCase()))] : curEnvIds;
        if (input.environment_ids !== undefined) await this.assertEnvironments(tx, a.organizationId, cur.projectId, nextEnvIds);
        await this.assertGroup(tx, a.organizationId, cur.projectId, cur.conditionType, params, nextEnvIds);
        const fast = isFastPathType(cur.conditionType);
        const set = {
          ...(input.name !== undefined ? { name: input.name } : {}),
          ...(input.description !== undefined ? { description: input.description } : {}),
          ...(input.enabled !== undefined ? { enabled: input.enabled } : {}),
          ...(input.service_id !== undefined ? { serviceId: nextService } : {}),
          ...(input.severity !== undefined ? { severity: input.severity } : {}),
          ...(input.correlation_scope !== undefined ? { correlationScope: input.correlation_scope } : {}),
          ...(input.cooldown_seconds !== undefined ? { cooldownSeconds: input.cooldown_seconds } : {}),
          ...(input.params !== undefined ? { params } : {}),
          ...(input.window_seconds !== undefined ? { windowSeconds: fast ? null : (nextWindow as number) } : {}),
          ...(input.eval_interval_seconds !== undefined ? { evalIntervalSeconds: fast ? null : (nextInterval as number) } : {}),
          ...(input.actions !== undefined ? { actions } : {}),
        };
        // Optimistic concurrency: the version predicate makes exactly one of two concurrent writers win (the loser re-reads the new
        // version after the row lock is released and updates zero rows).
        const [row] = await tx.update(R).set({ ...set, version: sql`${R.version} + 1`, updatedBy: a.userId, updatedAt: new Date(this.clock.now()) })
          .where(and(eq(R.organizationId, a.organizationId), eq(R.id, ruleId), eq(R.version, input.expected_version), isNull(R.deletedAt))).returning();
        if (!row) throw versionConflict();
        if (input.environment_ids !== undefined) {
          await tx.delete(RE).where(and(eq(RE.organizationId, a.organizationId), eq(RE.ruleId, ruleId)));
          if (nextEnvIds.length) await tx.insert(RE).values(nextEnvIds.map((environmentId) => ({ organizationId: a.organizationId, ruleId, projectId: cur.projectId, environmentId })));
        }
        const evaluationChanged = input.params !== undefined || input.window_seconds !== undefined || input.eval_interval_seconds !== undefined;
        if (evaluationChanged) await this.resetState(tx, a.organizationId, ruleId);

        const changed = Object.keys(input).filter((k) => k !== 'expected_version' && k !== 'enabled' && k !== 'condition_type');
        if (changed.length > 0) {
          await recordAudit(tx, { organizationId: a.organizationId, actorType: 'user', actorId: a.userId, action: 'rule.updated', targetType: 'rule', targetId: ruleId, data: { changed, version: row.version, ...(input.name !== undefined ? { name: { before: cur.name, after: row.name } } : {}) }, ...a.audit });
        }
        if (input.enabled !== undefined && input.enabled !== cur.enabled) {
          await recordAudit(tx, { organizationId: a.organizationId, actorType: 'user', actorId: a.userId, action: input.enabled ? 'rule.enabled' : 'rule.disabled', targetType: 'rule', targetId: ruleId, data: { version: row.version }, ...a.audit });
        }
        return view(row, nextEnvIds);
      });
    } catch (e) {
      if (isUniqueViolation(e, UNIQUE_NAME)) throw nameTaken();
      throw e;
    }
  }

  /** Soft delete: deleted_at set and enabled=false; firings and targeting rows are kept. The name becomes reusable (partial unique index). */
  async remove(a: Actor, ruleId: string): Promise<void> {
    if (!isUuid(ruleId)) throw ruleNotFound();
    await withTenant(this.db, a.organizationId, async (tx) => {
      const now = new Date(this.clock.now());
      const [row] = await tx.update(R).set({ deletedAt: now, enabled: false, updatedAt: now, updatedBy: a.userId, version: sql`${R.version} + 1` })
        .where(and(eq(R.organizationId, a.organizationId), eq(R.id, ruleId), isNull(R.deletedAt))).returning({ id: R.id, name: R.name, projectId: R.projectId });
      if (!row) throw ruleNotFound();
      await recordAudit(tx, { organizationId: a.organizationId, actorType: 'user', actorId: a.userId, action: 'rule.deleted', targetType: 'rule', targetId: ruleId, data: { name: row.name, project_id: row.projectId }, ...a.audit });
    });
  }

  // --------------------------------------------------------------------------------------------------------------- dry run

  /**
   * Read-only evaluation of the rule over its last window (fast-path types: the recent-groups preview). The transaction is declared READ
   * ONLY, so even a programming error could not write; no audit row is written either. Rate-limited per organization.
   */
  async test(orgId: string, ruleId: string, input: TestRuleInput) {
    if (!isUuid(ruleId)) throw ruleNotFound();
    return withTenant(this.db, orgId, async (tx) => {
      const rule = await this.loadRule(tx, orgId, ruleId);
      const targets = await this.targets(tx, orgId, ruleId);
      const applicable = targets.length ? targets : await this.projectEnvironmentIds(tx, orgId, rule.projectId);
      let envIds = applicable;
      if (input.environment_id !== undefined) {
        const wanted = input.environment_id.toLowerCase();
        if (!applicable.includes(wanted)) throw ruleNotFound();
        envIds = [wanted];
      }
      const hit = this.limiter.take(orgId, this.clock.now());
      if (!hit.ok) throw new ProblemException(429, 'rate_limited', 'too many rule tests; try again shortly', { 'retry-after': String(hit.retryAfterSeconds) });
      await tx.execute(sql`set transaction read only`);
      const evaluable: EvaluableRule = { organizationId: orgId, projectId: rule.projectId, serviceId: rule.serviceId, conditionType: rule.conditionType, params: rule.params as Record<string, unknown>, windowSeconds: rule.windowSeconds };
      const evaluator = EVALUATORS[rule.conditionType];
      if (!evaluator) throw new ProblemException(422, 'invalid_params', 'rule parameters are invalid', {}, { errors: [{ path: 'condition_type', message: 'unknown condition type' }] });
      const results = await evaluator(tx, evaluable, [...envIds].sort(), new Date(this.clock.now()));
      return {
        results: results.map((r) => ({
          environment_id: r.environmentId, would_fire: r.wouldFire, observed_value: r.observedValue, window_start: r.windowStart.toISOString(), window_end: r.windowEnd.toISOString(),
          sample_group_ids: r.sampleGroupIds.slice(0, RULE_LIMITS.dryRunSampleMax), ...(r.reason ? { reason: r.reason } : {}),
        })),
      };
    });
  }

  // ----------------------------------------------------------------------------------------------------------------- helpers

  private async loadRule(tx: TenantTx, orgId: string, ruleId: string): Promise<RuleRow> {
    const [r] = await tx.select().from(R).where(and(eq(R.organizationId, orgId), eq(R.id, ruleId), isNull(R.deletedAt)));
    if (!r) throw ruleNotFound();
    return r;
  }

  private async targets(tx: TenantTx, orgId: string, ruleId: string): Promise<string[]> {
    return (await tx.select({ id: RE.environmentId }).from(RE).where(and(eq(RE.organizationId, orgId), eq(RE.ruleId, ruleId)))).map((r) => r.id);
  }

  private async projectEnvironmentIds(tx: TenantTx, orgId: string, projectId: string): Promise<string[]> {
    return (await tx.select({ id: schema.environments.id }).from(schema.environments).where(and(eq(schema.environments.organizationId, orgId), eq(schema.environments.projectId, projectId)))).map((r) => r.id);
  }

  /** Static (no I/O) validation of params and schedule for the condition type. Returns the normalised params. */
  private checkStatic(conditionType: string, params: unknown, windowSeconds: unknown, evalIntervalSeconds: unknown): Record<string, unknown> {
    const p = validateRuleParams(conditionType, params);
    const errors: FieldError[] = [...(p.ok ? [] : p.errors), ...validateSchedule(conditionType, windowSeconds, evalIntervalSeconds)];
    if (errors.length) throw invalidParams(errors);
    return (p as { ok: true; params: Record<string, unknown> }).params;
  }

  private async assertService(tx: TenantTx, orgId: string, projectId: string, serviceId: string | null): Promise<void> {
    if (serviceId === null) return;
    const [s] = await tx.select({ id: schema.services.id }).from(schema.services).where(and(eq(schema.services.organizationId, orgId), eq(schema.services.projectId, projectId), eq(schema.services.id, serviceId.toLowerCase())));
    if (!s) throw ruleNotFound();
  }

  /** Every id must be an environment of THIS project in THIS tenant, otherwise 404 and nothing is written. */
  private async assertEnvironments(tx: TenantTx, orgId: string, projectId: string, envIds: string[]): Promise<void> {
    if (envIds.length === 0) return;
    const found = await tx.select({ id: schema.environments.id }).from(schema.environments).where(and(eq(schema.environments.organizationId, orgId), eq(schema.environments.projectId, projectId), inArray(schema.environments.id, envIds)));
    if (found.length !== envIds.length) throw ruleNotFound();
  }

  /** `params.group_id` must be a group of the rule's project (and of a targeted environment when the rule is targeted). */
  private async assertGroup(tx: TenantTx, orgId: string, projectId: string, conditionType: string, params: Record<string, unknown>, envIds: string[]): Promise<void> {
    if (conditionType !== 'error_count_threshold' || typeof params.group_id !== 'string') return;
    const g = schema.errorGroups;
    const [row] = await tx.select({ environmentId: g.environmentId }).from(g).where(and(eq(g.organizationId, orgId), eq(g.projectId, projectId), eq(g.id, params.group_id)));
    if (!row || (envIds.length > 0 && !envIds.includes(row.environmentId))) throw invalidParams([{ path: 'params.group_id', message: 'group_id must be an error group of the rule project and of a targeted environment' }]);
  }

  private async assertChannels(tx: TenantTx, actions: StoredActions): Promise<void> {
    const ids = actions.notify?.channel_ids ?? [];
    if (ids.length === 0) return;
    if (!this.channels) throw new ProblemException(422, 'unknown_channel', 'notification channels are not available yet', {}, { errors: [{ path: 'actions.notify.channel_ids', message: 'no notification channel exists for this id' }] });
    const missing = await this.channels.exist(tx, ids);
    if (missing.length > 0) throw new ProblemException(422, 'unknown_channel', 'one or more channels do not exist', {}, { errors: missing.map((id) => ({ path: 'actions.notify.channel_ids', message: `unknown channel ${id}` })) });
  }

  /**
   * Evaluation state restarts when params/window/interval change. nexus_app holds SELECT only on rule_state (migration 0006), so the reset
   * is performed only when the role has been granted DELETE (a later migration); until then the scheduled evaluator (3.16) must treat state
   * older than `rules.updated_at` as stale. Documented in docs/phase3-evidence/3.8.md.
   */
  private async resetState(tx: TenantTx, orgId: string, ruleId: string): Promise<void> {
    const r = await tx.execute(sql`select has_table_privilege(current_user, 'rule_state', 'DELETE') as ok`);
    if ((r.rows[0] as { ok?: boolean } | undefined)?.ok === true) await tx.delete(RS).where(and(eq(RS.organizationId, orgId), eq(RS.ruleId, ruleId)));
  }
}
