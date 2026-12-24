// Shared helpers for the task 3.7 tests (error status, regression flip, rule fast path). Direct owner statements always run under tenant context.
import { PgBoss } from 'pg-boss';
import { expect } from 'vitest';
import { requireEnv } from '@nexus/database';
import { uuidv7 } from '@nexus/shared';
import { dbs, event, inboxRows, pools, post, tenant, type Booted } from './helpers.js';
import { ownerQuery } from './catalog-util.js';
import { PgBossJobSender } from '../src/modules/platform/jobs.js';
import { RUNTIME_BOSS_OPTIONS } from '../src/modules/platform/queue.js';
import { TelemetryService } from '../src/modules/telemetry/telemetry.service.js';
import { ErrorGroupingService } from '../src/modules/errors/error-grouping.service.js';
import { processIngestRequest } from '../src/modules/telemetry/process-request.js';

export type Tenant = Awaited<ReturnType<typeof tenant>>;

/** A real pg-boss producer on the worker role (no consumers are started: jobs stay in the table for inspection). */
export async function startSender(): Promise<{ sender: PgBossJobSender; stop: () => Promise<void> }> {
  const boss = new PgBoss({ connectionString: requireEnv('DATABASE_URL_WORKER'), max: 2, application_name: 'nexus-test-sender', supervise: false, ...RUNTIME_BOSS_OPTIONS });
  boss.on('error', () => undefined);
  await boss.start();
  const sender = new PgBossJobSender();
  sender.setBoss(boss);
  return { sender, stop: async () => { sender.setBoss(undefined); await boss.stop({ graceful: true, timeout: 5000 }).catch(() => undefined); } };
}

export const telemetryWith = (sender?: PgBossJobSender) => new TelemetryService(new ErrorGroupingService(), undefined, sender);

/** An exception event with a fixed fingerprint per (type, fn). */
export const mk = (type: string, fn: string, over: Record<string, unknown> = {}, serviceName?: string) =>
  event({ ...(serviceName ? { service: { name: serviceName, version: '1' } } : {}), ...over }, { type, message: `${type} happened`, stacktrace: { frames: [{ function: fn, filename: `src/${fn}.ts`, lineno: 10, in_app: true }] } });

/** POST through the real ingest endpoint, then run the worker handler for the request with the given telemetry service. */
export async function ingestAndProcess(api: Booted, t: Tenant, evs: unknown[], telemetry: TelemetryService, apiKey = t.apiKey) {
  const r = await post(api.url, { key: apiKey, body: { schema_version: 1, events: evs } });
  expect(r.status).toBe(202);
  const row = (await inboxRows(t.organizationId)).find((x) => x.id === r.json.request_id)!;
  const job = { requestId: row.id, organizationId: t.organizationId, receivedAt: row.receivedAt.toISOString() };
  return { job, run: () => processIngestRequest(dbs.worker, telemetry, job) };
}

export interface JobRow { id: string; name: string; state: string; singleton_key: string | null; data: Record<string, unknown> }
export async function jobs(orgId: string, name: string): Promise<JobRow[]> {
  const r = await pools.owner.query(`SELECT id, name, state, singleton_key, data FROM pgboss.job WHERE name = $1 AND data->>'organizationId' = $2 ORDER BY created_on, id`, [name, orgId]);
  return r.rows as JobRow[];
}

export async function groupRow(orgId: string, id?: string) {
  const r = await ownerQuery(orgId, `SELECT * FROM error_groups WHERE organization_id = $1 ${id ? 'AND id = $2' : ''} ORDER BY created_at, id`, id ? [orgId, id] : [orgId]);
  return id ? r.rows[0] : r.rows;
}

/** Marks a group resolved `agoSeconds` ago through the owner role under tenant context (RLS stays on). */
export async function markResolved(orgId: string, groupId: string, agoSeconds: number): Promise<void> {
  await ownerQuery(orgId, `UPDATE error_groups SET status = 'resolved', resolved_at = now() - make_interval(secs => $2), regressed = false WHERE id = $1`, [groupId, agoSeconds]);
}

export async function addEnvironment(t: Tenant, name: 'staging' | 'development' | 'production'): Promise<string> {
  const id = uuidv7();
  await ownerQuery(t.organizationId, 'INSERT INTO environments (id, organization_id, project_id, name) VALUES ($1,$2,$3,$4)', [id, t.organizationId, t.projectId, name]);
  return id;
}

export interface RuleOpts { conditionType?: string; serviceId?: string | null; enabled?: boolean; deleted?: boolean; envIds?: string[]; params?: object; cooldown?: number; projectId?: string; name?: string }
/** Inserts a rule (and its environment targets) as the owner role. Fast-path types carry no window. */
export async function createRule(orgId: string, projectId: string, o: RuleOpts = {}): Promise<string> {
  const id = uuidv7();
  const pid = o.projectId ?? projectId;
  await ownerQuery(orgId, `INSERT INTO rules (id, organization_id, project_id, service_id, name, enabled, condition_type, params, severity, cooldown_seconds, actions, created_by, deleted_at)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb,'high',$9,'{"open_incident":true}'::jsonb,$10, ${o.deleted ? 'now()' : 'NULL'})`,
  [id, orgId, pid, o.serviceId ?? null, o.name ?? `rule-${id.slice(-8)}`, o.enabled ?? true, o.conditionType ?? 'new_error_group', JSON.stringify(o.params ?? {}), o.cooldown ?? 300, uuidv7()]);
  for (const env of o.envIds ?? []) await ownerQuery(orgId, 'INSERT INTO rule_environments (organization_id, rule_id, project_id, environment_id) VALUES ($1,$2,$3,$4)', [orgId, id, pid, env]);
  return id;
}

export const firings = async (orgId: string, ruleId?: string) =>
  (await ownerQuery(orgId, `SELECT * FROM rule_firings WHERE organization_id = $1 ${ruleId ? 'AND rule_id = $2' : ''} ORDER BY fired_at, id`, ruleId ? [orgId, ruleId] : [orgId])).rows as Array<Record<string, any>>;
