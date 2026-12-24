// Helpers of the task 3.16 tests (scheduled evaluation). Seeding goes through the owner role under tenant context (RLS stays on);
// the handler under test runs as nexus_worker (dbs.worker) with a real pg-boss producer (no consumers: jobs stay inspectable).
import { Logger } from '@nestjs/common';
import { uuidv7 } from '@nexus/shared';
import { dbs, tenant } from './helpers.js';
import { ownerQuery } from './catalog-util.js';
import { addEnvironment, addService, addGroup, addEvents } from './rules-util.js';
import { jobs } from './fast-path-util.js';
import { EvaluateRulesHandler } from '../src/modules/rules/scheduler/evaluate-rules.handler.js';
import { JOB_QUEUES } from '../src/modules/platform/job-queues.js';
import { JobHandlerRegistry, type JobContext, type JobSender } from '../src/modules/platform/jobs.js';

export { ownerQuery, tenant, jobs };
export type Tenant = Awaited<ReturnType<typeof tenant>>;

/** Tick grid base: aligned to 300 s (so up to ten 30 s ticks share one cooldown bucket of 300 s) and 50 minutes in the past (inside existing partitions). */
export const T0 = Math.floor((Date.now() - 50 * 60_000) / 300_000) * 300_000;
export const tickMs = (n: number): number => T0 + n * 30_000;
export const iso = (ms: number): string => new Date(ms).toISOString();

export interface World { t: Tenant; staging: string; svc: string; svcB: string; gProd: string; gStag: string }
export async function world(label: string): Promise<World> {
  const t = await tenant(label);
  const staging = await addEnvironment(t, t.projectId, 'staging');
  const svc = await addService(t, t.projectId, 'a');
  const svcB = await addService(t, t.projectId, 'b');
  const gProd = await addGroup(t, { projectId: t.projectId, environmentId: t.environmentId, serviceId: svc });
  const gStag = await addGroup(t, { projectId: t.projectId, environmentId: staging, serviceId: svc });
  return { t, staging, svc, svcB, gProd, gStag };
}

export interface SchedRule {
  conditionType?: 'error_count_threshold' | 'metric_threshold' | 'new_error_group'; params?: Record<string, unknown>; window?: number | null; interval?: number | null;
  cooldown?: number; serviceId?: string | null; envIds?: string[]; enabled?: boolean; deleted?: boolean; projectId?: string; updatedAgoS?: number;
}
/** Inserts a scheduled rule (back-dated by default so that ticks in the past see it) plus its environment targets. */
export async function mkRule(orgId: string, projectId: string, o: SchedRule = {}): Promise<string> {
  const id = uuidv7();
  const pid = o.projectId ?? projectId;
  const type = o.conditionType ?? 'error_count_threshold';
  const fast = type === 'new_error_group';
  const window = o.window === undefined ? (fast ? null : 60) : o.window;
  const interval = o.interval === undefined ? (fast ? null : 30) : o.interval;
  const ago = o.updatedAgoS ?? 7200;
  await ownerQuery(orgId, `INSERT INTO rules (id, organization_id, project_id, service_id, name, enabled, condition_type, params, window_seconds, eval_interval_seconds, severity, cooldown_seconds, actions, created_by, created_at, updated_at, deleted_at)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9,$10,'high',$11,'{"open_incident":true}'::jsonb,$12, now() - make_interval(secs => $13), now() - make_interval(secs => $13), ${o.deleted ? 'now()' : 'NULL'})`,
  [id, orgId, pid, o.serviceId ?? null, `rule-${id.slice(-8)}`, o.enabled ?? true, type, JSON.stringify(o.params ?? { threshold: 3 }), window, interval, o.cooldown ?? 300, uuidv7(), ago]);
  for (const env of o.envIds ?? []) await ownerQuery(orgId, 'INSERT INTO rule_environments (organization_id, rule_id, project_id, environment_id) VALUES ($1,$2,$3,$4)', [orgId, id, pid, env]);
  return id;
}

export const events = (w: World, environmentId: string, groupId: string, atMs: number[], serviceId = w.svc) =>
  addEvents(w.t, { projectId: w.t.projectId, environmentId, serviceId, groupId }, atMs.map((at) => ({ at: new Date(at) })));

export interface Harness {
  handler: EvaluateRulesHandler;
  registry: JobHandlerRegistry;
  clock: { now: number };
  warnings: string[];
  ctx: (sender: JobSender) => JobContext;
  /** Runs the handler for `orgId` with the clock at `atMs` and the tick at `tickMs ?? atMs`. */
  run: (orgId: string, atMs: number, sender: JobSender, tick?: number, opts?: { maxPairs?: number; maxMs?: number }) => ReturnType<EvaluateRulesHandler['run']>;
}
export function harness(): Harness {
  const clock = { now: Date.now() };
  const registry = new JobHandlerRegistry();
  const handler = new EvaluateRulesHandler(registry, { now: () => clock.now });
  const warnings: string[] = [];
  const log = new Logger('test');
  log.warn = (m: unknown) => { warnings.push(String(m)); };
  const ctx = (sender: JobSender): JobContext => ({ db: dbs.worker, log, sender });
  const run: Harness['run'] = (orgId, atMs, sender, tick, opts) => {
    clock.now = atMs;
    return handler.run({ organizationId: orgId, tickAt: iso(tick ?? atMs) }, ctx(sender), opts);
  };
  return { handler, registry, clock, warnings, ctx, run };
}

export const stateRows = async (orgId: string, ruleId: string) =>
  (await ownerQuery(orgId, 'SELECT * FROM rule_state WHERE organization_id = $1 AND rule_id = $2 ORDER BY environment_id', [orgId, ruleId])).rows as Array<Record<string, any>>;
export const stateOf = async (orgId: string, ruleId: string, envId: string) => (await stateRows(orgId, ruleId)).find((r) => r.environment_id === envId);
export const firingRows = async (orgId: string, ruleId?: string) =>
  (await ownerQuery(orgId, `SELECT * FROM rule_firings WHERE organization_id = $1 ${ruleId ? 'AND rule_id = $2' : ''} ORDER BY fired_at, dedup_key`, ruleId ? [orgId, ruleId] : [orgId])).rows as Array<Record<string, any>>;
export const firingJobs = (orgId: string) => jobs(orgId, JOB_QUEUES.processRuleFiring.name);
export const evalJobs = (orgId: string) => jobs(orgId, JOB_QUEUES.evaluateRules.name);
