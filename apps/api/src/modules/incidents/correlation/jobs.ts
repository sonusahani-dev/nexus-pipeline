import { Inject, Injectable, type OnModuleInit } from '@nestjs/common';
import { and, asc, eq, gte, inArray, lte, sql } from 'drizzle-orm';
import { z } from 'zod';
import { isUuid, schema, withTenant, type Db } from '@nexus/database';
import { CORRELATION_WINDOW_S, OPEN_INCIDENT_STATUSES } from '@nexus/shared';
import { JOB_QUEUES, JobHandlerRegistry, PoisonError, tickJobRetention, type JobContext, type JobHandler, type PeriodicTask } from '../../platform/index.js';
import { attachSubject, lockProjectEnvironment } from './attach-subject.js';
import { correlateAndAttach, loadSubject, type CorrelateResult } from './correlator.js';
import { CORRELATOR_VERSION } from './decide.js';

/**
 * Background side of A3 (plan A3.7, task 3.11). All handlers run as nexus_worker inside `withTenant(payload.organizationId)`: the payload's organization
 * id only SELECTS the RLS context, every row is re-read under it (a row that is not visible is a PoisonError: dead-letter on the first failure).
 * Payloads carry ids and timestamps only.
 */
const uuid = z.string().refine(isUuid, 'must be a UUID');
const correlatePayload = z.strictObject({ organizationId: uuid, groupId: uuid });
const sweepPayload = z.strictObject({ organizationId: uuid, tickAt: z.string().datetime({ offset: true }).optional() });
const linkDeploymentPayload = z.object({
  organizationId: uuid, deploymentId: uuid, projectId: uuid, environmentId: uuid, serviceId: uuid.nullable(),
  occurredAt: z.string().datetime({ offset: true }), status: z.string().min(1).max(40), release: z.string().max(500),
});
export type CorrelateErrorGroupJob = z.infer<typeof correlatePayload>;
export type CorrelationSweepJob = z.infer<typeof sweepPayload>;
export type LinkDeploymentJob = z.infer<typeof linkDeploymentPayload>;

function parse<T>(schemaDef: z.ZodType<T>, data: unknown, what: string): T {
  const r = schemaDef.safeParse(data);
  if (!r.success) throw new PoisonError(`${what}: invalid job payload`);
  return r.data;
}

export const SWEEP_EVERY_MS = 60_000;
export const SWEEP_SINGLETON_SECONDS = 60;
export const SWEEP_ACTIVE_WINDOW_S = 300;      // groups with an event in the last 5 minutes
export const SWEEP_MAX_GROUPS = 200;           // per organization and tick
export const SWEEP_TENANT_PAGE = 500;
export const SWEEP_MAX_TENANT_PAGES = 200;
export const CORRELATE_SINGLETON_SECONDS = 30;
/** A deployment links to an open incident opened within this long AFTER it (plan A3.4 gives 30 min for a late deployment and 60 min for a late incident; the union is used). */
export const DEPLOYMENT_LINK_WINDOW_S = 3600;

/** `correlate-error-group` {organizationId, groupId}: idempotent (a group already active in an open incident is left alone; incident_links_uq). */
export async function runCorrelateErrorGroup(db: Db, data: unknown, now: Date = new Date()): Promise<CorrelateResult> {
  const p = parse(correlatePayload, data, 'correlate-error-group');
  return withTenant(db, p.organizationId, async (tx) => {
    const subject = await loadSubject(tx, p.organizationId, p.groupId);
    if (!subject) throw new PoisonError('correlate-error-group: group is not visible under the tenant context');
    return correlateAndAttach(tx, subject, now);
  });
}

export interface SweepResult { considered: number; attached: number; none: number; blocked: number; already: number }

/**
 * Re-evaluates recent ungrouped error groups (an event in the last 5 minutes, no active link to an open incident) that live in a (project, environment)
 * with an open incident, bounded to 200 per run, newest first. One short transaction per group, so locks are never held across groups.
 */
export async function runCorrelationSweep(db: Db, data: unknown, now: Date = new Date()): Promise<SweepResult> {
  const p = parse(sweepPayload, data, 'correlation-sweep');
  const org = p.organizationId;
  const seenSince = new Date(now.getTime() - SWEEP_ACTIVE_WINDOW_S * 1000).toISOString();
  const incSince = new Date(now.getTime() - CORRELATION_WINDOW_S * 1000).toISOString();
  const open = sql.join(OPEN_INCIDENT_STATUSES.map((s) => sql`${s}`), sql`, `);
  const ids = await withTenant(db, org, async (tx) => {
    const res = await tx.execute(sql`
      SELECT g.id FROM error_groups g
      WHERE g.organization_id = ${org} AND g.last_seen_at > ${seenSince}::timestamptz AND g.last_seen_at <= ${now.toISOString()}::timestamptz
        AND EXISTS (SELECT 1 FROM incidents i WHERE i.organization_id = g.organization_id AND i.project_id = g.project_id AND i.environment_id = g.environment_id
                      AND i.status IN (${open}) AND i.last_signal_at > ${incSince}::timestamptz)
        AND NOT EXISTS (SELECT 1 FROM incident_links l JOIN incidents i2 ON i2.organization_id = l.organization_id AND i2.id = l.incident_id
                      WHERE l.organization_id = g.organization_id AND l.kind = 'error_group' AND l.ref_id = g.id AND l.removed_at IS NULL AND i2.status IN (${open}))
      ORDER BY g.last_seen_at DESC, g.id LIMIT ${SWEEP_MAX_GROUPS}`);
    return (res.rows as Array<{ id: string }>).map((r) => r.id);
  });
  const out: SweepResult = { considered: ids.length, attached: 0, none: 0, blocked: 0, already: 0 };
  for (const groupId of ids) {
    const r = await withTenant(db, org, async (tx) => {
      const subject = await loadSubject(tx, org, groupId);
      return subject ? correlateAndAttach(tx, subject, now) : ({ kind: 'none' } as CorrelateResult);
    });
    if (r.kind === 'attached') out.attached++; else if (r.kind === 'blocked') out.blocked++; else if (r.kind === 'already_linked') out.already++; else out.none++;
  }
  return out;
}

export interface DeploymentLinkResult { incidents: number; linked: number; existing: number; tombstoned: number }

/**
 * `link-deployment` consumer (plan A3.4). B's payload carries every fact (this module never reads the deployments table); the environment must belong to the
 * project under the tenant's RLS, else PoisonError. Links the deployment to every OPEN incident of (project, environment) opened in
 * [occurredAt, occurredAt + 60 min] (and, when the deployment names a service, whose service or active linked groups' services match it). Idempotent.
 */
export async function runLinkDeployment(db: Db, data: unknown): Promise<DeploymentLinkResult> {
  const p = parse(linkDeploymentPayload, data, 'link-deployment');
  const occurred = new Date(p.occurredAt);
  const until = new Date(occurred.getTime() + DEPLOYMENT_LINK_WINDOW_S * 1000);
  const release = p.release.slice(0, 200);
  return withTenant(db, p.organizationId, async (tx) => {
    const [env] = await tx.select({ id: schema.environments.id }).from(schema.environments)
      .where(and(eq(schema.environments.organizationId, p.organizationId), eq(schema.environments.id, p.environmentId), eq(schema.environments.projectId, p.projectId)));
    if (!env) throw new PoisonError('link-deployment: environment of the project is not visible under the tenant context');
    await lockProjectEnvironment(tx, p.organizationId, p.projectId, p.environmentId);
    const I = schema.incidents;
    const svc = p.serviceId;
    const rows = await tx.select({ id: I.id, openedAt: I.openedAt }).from(I)
      .where(and(eq(I.organizationId, p.organizationId), eq(I.projectId, p.projectId), eq(I.environmentId, p.environmentId), inArray(I.status, [...OPEN_INCIDENT_STATUSES]),
        gte(I.openedAt, occurred), lte(I.openedAt, until),
        svc ? sql`(${I.serviceId} = ${svc} OR EXISTS (SELECT 1 FROM incident_links l JOIN error_groups g ON g.organization_id = l.organization_id AND g.id = l.ref_id
              WHERE l.organization_id = ${I.organizationId} AND l.incident_id = ${I.id} AND l.kind = 'error_group' AND l.removed_at IS NULL AND g.service_id = ${svc}))` : undefined))
      .orderBy(asc(I.number)).limit(100);
    const out: DeploymentLinkResult = { incidents: rows.length, linked: 0, existing: 0, tombstoned: 0 };
    for (const inc of rows) {
      const evidence = {
        deployment_id: p.deploymentId, release, status: p.status, service_id: svc, deployed_at: occurred.toISOString(),
        incident_opened_at: inc.openedAt.toISOString(), delta_seconds: (inc.openedAt.getTime() - occurred.getTime()) / 1000,
      };
      const r = await attachSubject(tx, { id: inc.id, organizationId: p.organizationId, projectId: p.projectId, environmentId: p.environmentId }, { kind: 'deployment', id: p.deploymentId }, 'deployment_window', evidence,
        { correlator: 'deployment_window', correlatorVersion: CORRELATOR_VERSION, addedByType: 'system' });
      if (r.outcome === 'attached') out.linked++; else if (r.outcome === 'tombstoned') out.tombstoned++; else out.existing++;
    }
    return out;
  });
}

export const correlateErrorGroupHandler: JobHandler<unknown> = {
  queue: JOB_QUEUES.correlateErrorGroup,
  async handle(data, ctx) { await runCorrelateErrorGroup(ctx.db, data); },
};
export const correlationSweepHandler: JobHandler<unknown> = {
  queue: JOB_QUEUES.correlationSweep,
  async handle(data, ctx) {
    const r = await runCorrelationSweep(ctx.db, data);
    if (r.considered > 0) ctx.log.log(`correlation-sweep: considered=${r.considered} attached=${r.attached}`);
  },
};
export const linkDeploymentHandler: JobHandler<unknown> = {
  queue: JOB_QUEUES.linkDeployment,
  async handle(data, ctx) { await runLinkDeployment(ctx.db, data); },
};

/** Pages through the id-only tenant listing (list_rule_tenants, nexus_worker only). Bounded. */
export async function forEachCorrelationTenant(db: Db, each: (organizationId: string) => Promise<void>): Promise<number> {
  let after: string | null = null;
  let n = 0;
  for (let page = 0; page < SWEEP_MAX_TENANT_PAGES; page++) {
    const r: { rows: unknown[] } = await db.execute(sql`select organization_id from public.list_rule_tenants(${after}::uuid, ${SWEEP_TENANT_PAGE}::int)`);
    const ids: string[] = r.rows.map((x) => (x as { organization_id: string }).organization_id);
    for (const id of ids) { await each(id); n++; }
    if (ids.length < SWEEP_TENANT_PAGE) break;
    after = ids[ids.length - 1]!;
  }
  return n;
}

/** Every 60 s: one correlation-sweep job per organization; the singleton key makes overlapping ticks (several workers) harmless. */
export const correlationSweepTick: PeriodicTask = {
  name: 'correlation-sweep-tick',
  everyMs: SWEEP_EVERY_MS,
  async run(ctx: JobContext) {
    await forEachCorrelationTenant(ctx.db, async (organizationId) => {
      await ctx.sender.send(null, JOB_QUEUES.correlationSweep, { organizationId, tickAt: new Date().toISOString() }, { singletonKey: `cs:${organizationId}`, singletonSeconds: SWEEP_SINGLETON_SECONDS, ...tickJobRetention(300) });
    });
  },
};

/** Registers the handlers and the periodic tick (worker-safe: needs only the global JobHandlerRegistry). */
@Injectable()
export class CorrelationJobs implements OnModuleInit {
  constructor(@Inject(JobHandlerRegistry) private readonly registry: JobHandlerRegistry) {}
  onModuleInit(): void {
    this.registry.register(correlateErrorGroupHandler);
    this.registry.register(correlationSweepHandler);
    this.registry.register(linkDeploymentHandler);
    this.registry.registerPeriodic(correlationSweepTick);
  }
}
