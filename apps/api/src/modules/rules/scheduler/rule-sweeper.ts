import { Inject, Injectable, Optional } from '@nestjs/common';
import { sql } from 'drizzle-orm';
import { CLOCK, JOB_QUEUES, JobHandlerRegistry, systemClock, tickJobRetention, type Clock, type JobContext, type PeriodicTask } from '../../platform/index.js';
import { SWEEP_INTERVAL_MS, floorTick } from './schedule.js';

/** An evaluate-rules tick unprocessed after 5 minutes (10 ticks) is deleted by queue maintenance instead of piling up. */
export const TICK_RETENTION_SECONDS = 300;
export const SWEEP_PAGE_SIZE = 500;
/** Upper bound of organizations enqueued by one sweep (bounded work); the remainder is picked up by the next sweep, which pages from the start again. */
export const SWEEP_MAX_ORGANIZATIONS = 20_000;

export interface SweepResult { organizations: number; enqueued: number; suppressed: number; pages: number; truncated: boolean }

/**
 * One sweep: pages the organization ids returned by the id-only definer function `list_rule_tenants` (cursor = last id) and enqueues one
 * `evaluate-rules` job per organization, with singletonKey `eval:{orgId}` and singletonSeconds 30 so an organization never has two overlapping
 * evaluations. The sweeper sees ids only, never rule contents. The function lists organizations with scheduled rules (and, since 0007, with open
 * incidents, for the correlation sweep): the handler is a cheap no-op for the latter.
 */
export async function sweepRuleTenants(ctx: JobContext, nowMs: number, opts: { pageSize?: number; maxOrganizations?: number } = {}): Promise<SweepResult> {
  const pageSize = opts.pageSize ?? SWEEP_PAGE_SIZE;
  const max = opts.maxOrganizations ?? SWEEP_MAX_ORGANIZATIONS;
  const tickAt = new Date(floorTick(nowMs)).toISOString();
  const res: SweepResult = { organizations: 0, enqueued: 0, suppressed: 0, pages: 0, truncated: false };
  let after: string | null = null as string | null;
  for (;;) {
    const page: { rows: unknown[] } = await ctx.db.execute(sql`SELECT organization_id FROM public.list_rule_tenants(${after}::uuid, ${pageSize}::int)`);
    const ids: string[] = (page.rows as Array<{ organization_id: string }>).map((r) => r.organization_id);
    if (ids.length === 0) break;
    res.pages++;
    for (const organizationId of ids) {
      if (res.organizations >= max) { res.truncated = true; return res; }
      res.organizations++;
      const jobId = await ctx.sender.send(null, JOB_QUEUES.evaluateRules, { organizationId, tickAt }, { singletonKey: `eval:${organizationId}`, singletonSeconds: SWEEP_INTERVAL_MS / 1000, ...tickJobRetention(TICK_RETENTION_SECONDS) });
      if (jobId === null) res.suppressed++; else res.enqueued++;
    }
    after = ids[ids.length - 1]!;
    if (ids.length < pageSize) break;
  }
  return res;
}

/** Periodic task, every 30 s. The worker guarantees it never overlaps with itself inside one process; across processes the singleton keys deduplicate. */
@Injectable()
export class RuleSweeper implements PeriodicTask {
  readonly name = 'rule-sweeper';
  readonly everyMs = SWEEP_INTERVAL_MS;
  private readonly clock: Clock;

  constructor(@Inject(JobHandlerRegistry) registry: JobHandlerRegistry, @Optional() @Inject(CLOCK) clock?: Clock) {
    this.clock = clock ?? systemClock;
    registry.registerPeriodic(this);
  }

  async run(ctx: JobContext): Promise<void> {
    const r = await sweepRuleTenants(ctx, this.clock.now());
    if (r.truncated) ctx.log.warn(`rule sweep truncated at ${r.organizations} organizations`);
  }
}
