import { Inject, Injectable, Logger } from '@nestjs/common';
import { schema, withTenant, type Db } from '@nexus/database';
import { CLOCK, DB_APP, type Clock } from '../platform/index.js';
import { ADMISSION_CONFIG, type AdmissionConfig } from './admission.config.js';

export interface ResolvedLimits {
  projectEps: number;
  projectBurst: number;
  orgEps: number;
  orgBurst: number;
  /** Monthly cap for the whole organization (org quotas row, else the configured default). */
  orgMonthly: number;
  /** Optional monthly cap for this project alone (project quotas row only). */
  projectMonthly: number | null;
}

interface OrgRows {
  org?: { eps: number | null; burst: number | null; monthly: number | null };
  projects: Map<string, { eps: number | null; burst: number | null; monthly: number | null }>;
}

/**
 * Per-tenant overrides from the `quotas` table (tenant-scoped read, cached). Precedence: the project row wins for the project's
 * own bucket and monthly cap, the organization row applies to the organization bucket and monthly cap; anything missing falls
 * back to the configured default. Read failures fail OPEN to the defaults (rate limiting must not become an outage) and are
 * retried after a short pause.
 */
@Injectable()
export class QuotaLimits {
  private readonly log = new Logger('QuotaLimits');
  private readonly cache = new Map<string, { rows: OrgRows; expiresAt: number }>();
  private readonly loading = new Map<string, Promise<OrgRows>>();
  private static readonly MAX_ENTRIES = 5_000;

  constructor(@Inject(DB_APP) private readonly db: Db, @Inject(CLOCK) private readonly clock: Clock, @Inject(ADMISSION_CONFIG) private readonly cfg: AdmissionConfig) {}

  async resolve(organizationId: string, projectId: string): Promise<ResolvedLimits> {
    const rows = await this.load(organizationId);
    const p = rows.projects.get(projectId);
    const o = rows.org;
    const c = this.cfg;
    return {
      projectEps: p?.eps ?? c.projectEventsPerSecond,
      projectBurst: p?.burst ?? (p?.eps ? Math.max(p.eps, 1) * 4 : c.projectBurst),
      orgEps: o?.eps ?? c.orgEventsPerSecond,
      orgBurst: o?.burst ?? (o?.eps ? Math.max(o.eps, 1) * 4 : c.orgBurst),
      orgMonthly: o?.monthly ?? c.defaultMonthlyEvents,
      projectMonthly: p?.monthly ?? null,
    };
  }

  private async load(organizationId: string): Promise<OrgRows> {
    const now = this.clock.now();
    const hit = this.cache.get(organizationId);
    if (hit && hit.expiresAt > now) return hit.rows;
    let p = this.loading.get(organizationId);
    if (!p) {
      p = this.read(organizationId).finally(() => this.loading.delete(organizationId));
      this.loading.set(organizationId, p);
    }
    return p;
  }

  private async read(organizationId: string): Promise<OrgRows> {
    const rows: OrgRows = { projects: new Map() };
    let ttl = this.cfg.limitsCacheMs;
    try {
      const r = await withTenant(this.db, organizationId, (tx) => tx.select().from(schema.quotas));
      for (const q of r) {
        const v = { eps: q.eventsPerSecond ?? null, burst: q.burst ?? null, monthly: q.monthlyEvents === null || q.monthlyEvents === undefined ? null : Number(q.monthlyEvents) };
        if (q.projectId) rows.projects.set(q.projectId, v); else rows.org = v;
      }
    } catch (e) {
      ttl = Math.min(5_000, ttl);
      this.log.warn(`quotas read failed, using defaults for ${ttl} ms: ${(e as Error).message}`);
    }
    if (this.cache.size >= QuotaLimits.MAX_ENTRIES) this.cache.delete(this.cache.keys().next().value as string);
    this.cache.set(organizationId, { rows, expiresAt: this.clock.now() + ttl });
    return rows;
  }
}
