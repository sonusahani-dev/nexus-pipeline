import { Inject, Injectable, type OnModuleInit } from '@nestjs/common';
import { sql } from 'drizzle-orm';
import { z } from 'zod';
import { isUuid, withTenant, type Db } from '@nexus/database';
import { JOB_QUEUES, JobHandlerRegistry, PoisonError, tickJobRetention, type JobContext, type JobHandler, type PeriodicTask } from '../../platform/index.js';
import {
  DEFAULT_LOOKBACK_MS, INFERENCE_STATEMENT_TIMEOUT_MS, INFER_SINGLETON_SECONDS, INFER_SWEEP_EVERY_MS, PRUNE_AFTER_DAYS, PRUNE_BATCH,
  PRUNE_SINGLETON_SECONDS, PRUNE_SWEEP_EVERY_MS, SWEEP_MAX_PAGES, SWEEP_PAGE,
} from './constants.js';
import { inferProjectDependencies, type InferResult } from './inference.js';

// Payloads carry ids and a timestamp only. organizationId is UNTRUSTED until the organization row is visible under that tenant's RLS context.
const inferPayload = z.object({ organizationId: z.string().refine(isUuid), projectId: z.string().refine(isUuid).optional(), since: z.string().datetime().optional() }).strict();
const prunePayload = z.object({ organizationId: z.string().refine(isUuid) }).strict();
export type InferServiceDependenciesJob = z.infer<typeof inferPayload>;
export type PruneServiceDependenciesJob = z.infer<typeof prunePayload>;

function parse<T>(schema: z.ZodType<T>, data: unknown): T {
  const r = schema.safeParse(data);
  if (!r.success) throw new PoisonError('invalid job payload');
  return r.data;
}

/**
 * The organization id of a payload is untrusted: it only selects the RLS context. The worker role cannot read `organizations`, so "visible" means the
 * tenant owns at least one service (every organization the sweeper enqueues has a project with >= 2). An unknown organization is a deterministic failure.
 */
async function requireLiveOrganization(db: Db, organizationId: string): Promise<void> {
  const seen = await withTenant(db, organizationId, async (tx) => (await tx.execute(sql`select 1 from services where organization_id = ${organizationId} limit 1`)).rows.length);
  if (seen === 0) throw new PoisonError('organization is not visible');
}

/** Infers observed edges for every project of the organization that has at least two services (or only `projectId` when given). */
export async function runInference(db: Db, data: InferServiceDependenciesJob, now: Date = new Date()): Promise<InferResult[]> {
  await requireLiveOrganization(db, data.organizationId);
  const since = data.since ? new Date(data.since) : new Date(now.getTime() - DEFAULT_LOOKBACK_MS);
  const projectIds = data.projectId ? [data.projectId] : await withTenant(db, data.organizationId, async (tx) =>
    (await tx.execute(sql`select project_id from services where organization_id = ${data.organizationId} group by project_id having count(*) >= 2 order by project_id limit 500`)).rows.map((r) => (r as { project_id: string }).project_id));
  const out: InferResult[] = [];
  for (const projectId of projectIds) out.push(await inferProjectDependencies(db, { organizationId: data.organizationId, projectId, since, until: now }));
  return out;
}

/** Deletes undeclared rows whose last observation is older than 30 days (the DELETE policy for nexus_worker also forbids declared rows). Returns the deleted count. */
export async function runPrune(db: Db, data: PruneServiceDependenciesJob): Promise<number> {
  await requireLiveOrganization(db, data.organizationId);
  return withTenant(db, data.organizationId, async (tx) => {
    await tx.execute(sql`select set_config('statement_timeout', ${String(INFERENCE_STATEMENT_TIMEOUT_MS)}, true)`);
    const r = await tx.execute(sql`
      delete from service_dependencies where id in (
        select id from service_dependencies
        where organization_id = ${data.organizationId} and not declared and observed_last_at < now() - make_interval(days => ${PRUNE_AFTER_DAYS})
        order by observed_last_at limit ${PRUNE_BATCH})`);
    return r.rowCount ?? 0;
  });
}

export const inferHandler: JobHandler<unknown> = {
  queue: JOB_QUEUES.inferServiceDependencies,
  async handle(data, ctx) {
    const job = parse(inferPayload, data);
    const results = await runInference(ctx.db, job);
    ctx.log.log(`infer-service-dependencies: projects=${results.length} edges=${results.reduce((n, r) => n + r.edgesWritten, 0)}`);
  },
};

export const pruneHandler: JobHandler<unknown> = {
  queue: JOB_QUEUES.pruneServiceDependencies,
  async handle(data, ctx) {
    const job = parse(prunePayload, data);
    const n = await runPrune(ctx.db, job);
    if (n > 0) ctx.log.log(`prune-service-dependencies: deleted=${n}`);
  },
};

/** Pages through the id-only tenant listing (list_dependency_tenants, nexus_worker only) and calls `each` with every organization id. Bounded. */
export async function forEachDependencyTenant(db: Db, each: (organizationId: string) => Promise<void>): Promise<number> {
  let after: string | null = null;
  let n = 0;
  for (let page = 0; page < SWEEP_MAX_PAGES; page++) {
    const r: { rows: unknown[] } = await db.execute(sql`select organization_id from public.list_dependency_tenants(${after}::uuid, ${SWEEP_PAGE}::int)`);
    const ids: string[] = r.rows.map((x) => (x as { organization_id: string }).organization_id);
    for (const id of ids) { await each(id); n++; }
    if (ids.length < SWEEP_PAGE) break;
    after = ids[ids.length - 1]!;
  }
  return n;
}

/** Every 5 minutes: one infer job per organization that has a project with >= 2 services. The singleton key makes overlapping sweeps (several workers) harmless. */
export const inferSweep: PeriodicTask = {
  name: 'infer-service-dependencies-sweep',
  everyMs: INFER_SWEEP_EVERY_MS,
  async run(ctx: JobContext) {
    const since = new Date(Date.now() - DEFAULT_LOOKBACK_MS).toISOString();
    await forEachDependencyTenant(ctx.db, async (organizationId) => {
      await ctx.sender.send(null, JOB_QUEUES.inferServiceDependencies, { organizationId, since }, { singletonKey: `infer-deps:${organizationId}`, singletonSeconds: INFER_SINGLETON_SECONDS, ...tickJobRetention(900) });
    });
  },
};

/** Hourly tick, once per day per organization (the singleton window is 23 h). */
export const pruneSweep: PeriodicTask = {
  name: 'prune-service-dependencies-sweep',
  everyMs: PRUNE_SWEEP_EVERY_MS,
  async run(ctx: JobContext) {
    await forEachDependencyTenant(ctx.db, async (organizationId) => {
      await ctx.sender.send(null, JOB_QUEUES.pruneServiceDependencies, { organizationId }, { singletonKey: `prune-deps:${organizationId}`, singletonSeconds: PRUNE_SINGLETON_SECONDS, ...tickJobRetention(3600) });
    });
  },
};

/** Registers the handlers and periodic tasks (worker-safe: needs only the global JobHandlerRegistry). */
@Injectable()
export class DependencyJobs implements OnModuleInit {
  constructor(@Inject(JobHandlerRegistry) private readonly registry: JobHandlerRegistry) {}
  onModuleInit(): void {
    this.registry.register(inferHandler);
    this.registry.register(pruneHandler);
    this.registry.registerPeriodic(inferSweep);
    this.registry.registerPeriodic(pruneSweep);
  }
}

