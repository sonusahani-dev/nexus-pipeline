import { Inject, Injectable, Logger } from '@nestjs/common';
import { sql } from 'drizzle-orm';
import { z } from 'zod';
import { JOB_QUEUES, JobHandlerRegistry, PoisonError, type JobContext, type JobHandler, type PeriodicTask } from '../../platform/index.js';
import { ORG_PURGE_CONFIG, type OrgPurgeConfig } from './config.js';
import { purgeOrganization, type PurgeOptions } from './purge.js';

export const PURGE_SWEEP_EVERY_MS = 5 * 60_000;
export const PURGE_SWEEP_LIMIT = 50;

const payload = z.object({ organizationId: z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i) }).strict();

/** Periodic finder: with no configuration it does NOTHING (not even a query). Otherwise it lists due organizations (ids only) and enqueues one singleton job each. */
@Injectable()
export class OrgPurgeSweeper implements PeriodicTask {
  readonly name = 'org-purge-sweeper';
  readonly everyMs = PURGE_SWEEP_EVERY_MS;
  constructor(@Inject(JobHandlerRegistry) registry: JobHandlerRegistry, @Inject(ORG_PURGE_CONFIG) private readonly config: OrgPurgeConfig) { registry.registerPeriodic(this); }

  async run(ctx: Pick<JobContext, 'db' | 'sender'>): Promise<void> { await this.sweep(ctx); }

  async sweep(ctx: Pick<JobContext, 'db' | 'sender'>): Promise<number> {
    if (!this.config.enabled) return 0;
    const r = await ctx.db.execute(sql`select organization_id from public.list_purgeable_organizations(${this.config.retentionDays}::int, ${PURGE_SWEEP_LIMIT}::int)`);
    let n = 0;
    for (const row of r.rows as Array<{ organization_id: string }>) {
      const id = await ctx.sender.send(null, JOB_QUEUES.purgeOrganization, { organizationId: row.organization_id }, { singletonKey: `purge-org:${row.organization_id}`, singletonSeconds: 120 });
      if (id !== null) n++;
    }
    return n;
  }
}

/**
 * `purge-organization` consumer. The payload carries only the organization id, which is UNTRUSTED: every run re-validates in the database that the
 * organization exists, is soft-deleted and is past the configured retention (PoisonError otherwise; poison goes to the dead-letter queue on the
 * first failure). A disabled configuration is a no-op (the job completes without touching anything). Any other error retries with the queue backoff
 * and, because the organization row is stamped last, never leaves a half-purged organization looking finished.
 */
@Injectable()
export class PurgeOrganizationHandler implements JobHandler<unknown> {
  readonly queue = JOB_QUEUES.purgeOrganization;
  private readonly log = new Logger('OrgPurge');
  constructor(@Inject(JobHandlerRegistry) registry: JobHandlerRegistry, @Inject(ORG_PURGE_CONFIG) private readonly config: OrgPurgeConfig) { registry.register(this); }

  async handle(data: unknown, ctx: JobContext): Promise<void> {
    const p = payload.safeParse(data);
    if (!p.success) throw new PoisonError('purge-organization payload is malformed');
    if (!this.config.enabled) { this.log.warn('purge-organization job ignored: NEXUS_ORG_PURGE_RETENTION_DAYS is not set (purge disabled)'); return; }
    const r = await purgeOrganization(ctx.db, p.data.organizationId, { retentionDays: this.config.retentionDays });
    this.log.log(`purge-organization ${p.data.organizationId}: ${r.outcome}`);
  }

  /** Test seam with explicit options (retention, batch size, hooks). */
  run(db: JobContext['db'], organizationId: string, opts: PurgeOptions) { return purgeOrganization(db, organizationId, opts); }
}
