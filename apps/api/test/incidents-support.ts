// Shared fixtures for the incidents test files (task 3.9; not a test file itself). Everything is created with a UNIQUE tenant (rig()), seeded through the
// OWNER pool under tenant context (FORCE RLS applies to it too), and read back as the runtime roles. Never touches another test's rows.
import { eq, sql } from 'drizzle-orm';
import { PgBoss } from 'pg-boss';
import { requireEnv, schema, withTenant } from '@nexus/database';
import { uuidv7 } from '@nexus/shared';
import { RUNTIME_BOSS_OPTIONS } from '../src/modules/platform/queue.js';
import { PgBossJobSender } from '../src/modules/platform/jobs.js';
import { dbs, pools, tenant } from './helpers.js';

export interface Rig { orgId: string; projectId: string; envId: string; envId2: string; serviceId: string; serviceId2: string }

/** A tenant with one project, two environments (production, staging) and two services. */
export async function rig(label = 'inc'): Promise<Rig> {
  const t = await tenant(label);
  const envId2 = uuidv7();
  const serviceId = uuidv7();
  const serviceId2 = uuidv7();
  await withTenant(dbs.owner, t.organizationId, async (tx) => {
    await tx.insert(schema.environments).values({ id: envId2, organizationId: t.organizationId, projectId: t.projectId, name: 'staging' });
    await tx.insert(schema.services).values([
      { id: serviceId, organizationId: t.organizationId, projectId: t.projectId, name: 'payments' },
      { id: serviceId2, organizationId: t.organizationId, projectId: t.projectId, name: 'checkout' },
    ]);
  });
  return { orgId: t.organizationId, projectId: t.projectId, envId: t.environmentId, envId2, serviceId, serviceId2 };
}

export interface RuleOpts { name?: string; severity?: string; scope?: string; actions?: Record<string, unknown>; serviceId?: string | null; projectId?: string }
export async function addRule(r: Rig, o: RuleOpts = {}): Promise<string> {
  const id = uuidv7();
  await withTenant(dbs.owner, r.orgId, (tx) => tx.insert(schema.rules).values({
    id, organizationId: r.orgId, projectId: o.projectId ?? r.projectId, serviceId: o.serviceId ?? null, name: o.name ?? `rule-${id.slice(-8)}`, conditionType: 'new_error_group', params: {},
    severity: o.severity ?? 'high', correlationScope: o.scope ?? 'service', actions: o.actions ?? { open_incident: true, notify: { channel_ids: [] } }, createdBy: uuidv7(),
  }));
  return id;
}

export interface FiringOpts { environmentId?: string; subject?: { type: 'error_group'; id: string }; dedup?: string; observed?: number }
export async function addFiring(r: Rig, ruleId: string, o: FiringOpts = {}): Promise<string> {
  const id = uuidv7();
  await withTenant(dbs.owner, r.orgId, (tx) => tx.insert(schema.ruleFirings).values({
    id, organizationId: r.orgId, ruleId, environmentId: o.environmentId ?? r.envId, kind: 'fired', dedupKey: o.dedup ?? `${o.environmentId ?? r.envId}:new_error_group:${id}`,
    subjectType: o.subject?.type ?? null, subjectId: o.subject?.id ?? null, observedValue: o.observed ?? 1,
  }));
  return id;
}

export async function addGroup(r: Rig, serviceId = r.serviceId, type = 'DatabaseConnectionTimeout', environmentId = r.envId): Promise<string> {
  const id = uuidv7();
  const now = new Date();
  await withTenant(dbs.worker, r.orgId, (tx) => tx.insert(schema.errorGroups).values({
    id, organizationId: r.orgId, projectId: r.projectId, environmentId, serviceId, fingerprint: id.replace(/-/g, ''), fpVersion: 'v1', type, title: 'boom', firstSeenAt: now, lastSeenAt: now, occurrenceCount: 1,
  }));
  return id;
}

export const incidentsOf = (orgId: string) => withTenant(dbs.worker, orgId, (tx) => tx.select().from(schema.incidents).orderBy(schema.incidents.number));
export const incidentById = async (orgId: string, id: string) => (await withTenant(dbs.worker, orgId, (tx) => tx.select().from(schema.incidents).where(eq(schema.incidents.id, id))))[0]!;
export const eventsOf = (orgId: string, incidentId: string) => withTenant(dbs.worker, orgId, (tx) => tx.select().from(schema.incidentEvents).where(eq(schema.incidentEvents.incidentId, incidentId)).orderBy(schema.incidentEvents.occurredAt, schema.incidentEvents.id));
export const linksOf = (orgId: string, incidentId: string) => withTenant(dbs.worker, orgId, (tx) => tx.select().from(schema.incidentLinks).where(eq(schema.incidentLinks.incidentId, incidentId)));
export const firingOf = async (orgId: string, firingId: string) => (await withTenant(dbs.worker, orgId, (tx) => tx.select().from(schema.ruleFirings).where(eq(schema.ruleFirings.id, firingId))))[0]!;
export const auditActionsOf = async (orgId: string, targetId?: string) => (await withTenant(dbs.owner, orgId, (tx) => tx.select().from(schema.auditLogs).where(eq(schema.auditLogs.organizationId, orgId))))
  .filter((a) => !targetId || a.targetId === targetId).map((a) => a.action);

/** Direct fixture change through the owner pool (backdating timestamps, forcing a status) under tenant context. */
export const ownerExec = (orgId: string, stmt: ReturnType<typeof sql>) => withTenant(dbs.owner, orgId, (tx) => tx.execute(stmt));

export interface JobRow { name: string; state: string; singleton_key: string | null; data: Record<string, unknown> }
/** Jobs of one queue for ONE tenant (other tests' jobs on the shared queue are never counted). */
export async function jobsOf(queue: string, orgId: string): Promise<JobRow[]> {
  const r = await pools.owner.query<JobRow>(`SELECT name, state, singleton_key, data FROM pgboss.job WHERE name = $1 AND data->>'organizationId' = $2 ORDER BY created_on, id`, [queue, orgId]);
  return r.rows;
}

/** A real pg-boss backed JobSender on the worker role: jobs are inserted INSIDE the caller's tenant transaction (transactional outbox). */
export async function startSender(): Promise<{ sender: PgBossJobSender; stop: () => Promise<void> }> {
  const boss = new PgBoss({ connectionString: requireEnv('DATABASE_URL_WORKER'), max: 3, application_name: 'nexus-test-incidents', supervise: false, ...RUNTIME_BOSS_OPTIONS });
  boss.on('error', () => undefined);
  await boss.start();
  const sender = new PgBossJobSender();
  sender.setBoss(boss);
  return { sender, stop: async () => { sender.setBoss(undefined); await boss.stop({ graceful: false, timeout: 5000 }).catch(() => undefined); } };
}

export const minutesAgo = (m: number, from = new Date()): Date => new Date(from.getTime() - m * 60_000);

export interface SeedIncident { status?: string; severity?: string; title?: string; openedAt?: Date; serviceId?: string | null; environmentId?: string; assignee?: string | null; number?: number; version?: number; suppressedUntil?: Date | null; resolutionType?: string }
/** Inserts an incident directly (owner fixture) in any status, honoring the resolved/postmortem CHECKs. Not created by the engine: no events, links or jobs. */
export async function seedIncident(r: Rig, o: SeedIncident = {}): Promise<string> {
  const id = uuidv7();
  const status = o.status ?? 'triggered';
  const closed = status === 'resolved' || status === 'postmortem';
  const number = o.number ?? (await withTenant(dbs.owner, r.orgId, (tx) => tx.execute(sql`INSERT INTO incident_counters (organization_id, last_number) VALUES (${r.orgId}, 1) ON CONFLICT (organization_id) DO UPDATE SET last_number = incident_counters.last_number + 1 RETURNING last_number`))).rows[0]!.last_number as number;
  await withTenant(dbs.owner, r.orgId, (tx) => tx.insert(schema.incidents).values({
    id, organizationId: r.orgId, projectId: r.projectId, environmentId: o.environmentId ?? r.envId, serviceId: o.serviceId === undefined ? r.serviceId : o.serviceId, number: Number(number),
    title: o.title ?? `incident ${id.slice(-6)}`, status, severity: o.severity ?? 'high', createdByType: 'rule', createdById: uuidv7(), correlationKey: `seed:${id}`, assigneeUserId: o.assignee ?? null,
    openedAt: o.openedAt ?? new Date(), firstSignalAt: o.openedAt ?? new Date(), lastSignalAt: o.openedAt ?? new Date(), version: o.version ?? 1, suppressedUntil: o.suppressedUntil ?? null,
    ...(closed ? { resolvedAt: new Date(), resolutionType: o.resolutionType ?? 'fixed', resolutionNote: 'done' } : {}), ...(status === 'postmortem' ? { postmortem: 'text', postmortemAt: new Date() } : {}),
  }));
  return id;
}
