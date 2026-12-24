import { Inject, Injectable, Logger, type BeforeApplicationShutdown, type OnModuleInit } from '@nestjs/common';
import { sql } from 'drizzle-orm';
import { withTenant, type Db } from '@nexus/database';
import { CLOCK, DB_APP, type Clock } from '../platform/index.js';
import { ADMISSION_CONFIG, type AdmissionConfig } from './admission.config.js';

/** First day of the UTC month containing `ms`, as 'YYYY-MM-DD' (the usage_counters.period key). */
export function periodOf(ms: number): string {
  const d = new Date(ms);
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-01`;
}
/** Epoch ms of the start of the next UTC month. */
export function nextPeriodStart(ms: number): number {
  const d = new Date(ms);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1);
}

interface Acc { organizationId: string; projectId: string; period: string; accepted: number; rejected: number; bytes: number }
interface Usage { org: number; projects: Map<string, number>; refreshedAt: number }

export interface FlushStatus { lastFlushAt: number | null; lastError: string | null; lastErrorAt: number | null; pendingRows: number }

/**
 * Monthly usage metering (`usage_counters`).
 *
 * Checking: `used()` is O(1) on an in-memory estimate = (DB month total at the last refresh) + (what this instance has
 * counted but not yet flushed). Every admission adds to the estimate synchronously (reserve), so on ONE instance two racing
 * requests cannot both pass a limit that only has room for one: the overshoot is bounded by the events of the last admitted
 * request (<= maxEventsPerRequest) plus requests reserved but not yet committed at a refresh instant (<= maxInFlight x
 * maxEventsPerRequest). Across instances the estimate is only as fresh as `usageRefreshMs` (U-2).
 *
 * Writing: accumulators are flushed in batches (INSERT .. ON CONFLICT DO UPDATE) on an interval and at shutdown. A failed
 * flush keeps the data and retries; a hard crash loses at most one flush interval of COUNTER increments (never event data).
 */
@Injectable()
export class UsageMeter implements OnModuleInit, BeforeApplicationShutdown {
  private readonly log = new Logger('UsageMeter');
  private pending = new Map<string, Acc>();
  private readonly usage = new Map<string, Usage>(); // key: org|period
  private readonly refreshing = new Map<string, Promise<void>>();
  private timer?: NodeJS.Timeout;
  private flushing?: Promise<void>;
  private inFlush?: Map<string, Acc>; // batch being written right now: counted by refreshes (over- rather than under-count)
  readonly status: FlushStatus = { lastFlushAt: null, lastError: null, lastErrorAt: null, pendingRows: 0 };
  private static readonly MAX_USAGE_ENTRIES = 10_000;

  constructor(@Inject(DB_APP) private readonly db: Db, @Inject(CLOCK) private readonly clock: Clock, @Inject(ADMISSION_CONFIG) private readonly cfg: AdmissionConfig) {}

  onModuleInit(): void {
    this.timer = setInterval(() => { void this.flush(); }, this.cfg.usageFlushIntervalMs);
    this.timer.unref();
  }

  async beforeApplicationShutdown(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    await this.flush();
  }

  /** Makes sure the cached month totals for the org are fresh enough (at most one DB read per refresh interval per org). */
  async ensureFresh(organizationId: string): Promise<void> {
    const now = this.clock.now();
    const period = periodOf(now);
    const key = `${organizationId}|${period}`;
    const u = this.usage.get(key);
    if (!u || now - u.refreshedAt >= this.cfg.usageRefreshMs) await this.refresh(organizationId, period, key);
  }

  /**
   * Check-and-reserve in ONE synchronous step (no await between the read and the add), so concurrent requests cannot all
   * observe the same pre-reservation total. Returns false (nothing reserved) when the org or project cap is already reached.
   */
  tryReserve(organizationId: string, projectId: string, count: number, orgLimit: number, projectLimit: number | null): boolean {
    const key = `${organizationId}|${periodOf(this.clock.now())}`;
    const u = this.usage.get(key);
    const org = u?.org ?? 0;
    const project = u?.projects.get(projectId) ?? 0;
    if (org >= orgLimit || (projectLimit !== null && project >= projectLimit)) return false;
    this.adjust(organizationId, projectId, count);
    return true;
  }

  /** Synchronously adds `n` (may be negative) to the in-memory estimate. */
  adjust(organizationId: string, projectId: string, n: number): void {
    const key = `${organizationId}|${periodOf(this.clock.now())}`;
    let u = this.usage.get(key);
    if (!u) { u = { org: 0, projects: new Map(), refreshedAt: 0 }; this.setUsage(key, u); }
    u.org = Math.max(0, u.org + n);
    u.projects.set(projectId, Math.max(0, (u.projects.get(projectId) ?? 0) + n));
  }

  /** Records final counts for a request (accepted/rejected events, bytes) into the batched accumulators. */
  record(organizationId: string, projectId: string, d: { accepted?: number; rejected?: number; bytes?: number }): void {
    if (!d.accepted && !d.rejected && !d.bytes) return;
    const period = periodOf(this.clock.now());
    const k = `${organizationId}|${projectId}|${period}`;
    const a = this.pending.get(k) ?? { organizationId, projectId, period, accepted: 0, rejected: 0, bytes: 0 };
    a.accepted += d.accepted ?? 0; a.rejected += d.rejected ?? 0; a.bytes += d.bytes ?? 0;
    this.pending.set(k, a);
    this.status.pendingRows = this.pending.size;
  }

  /** Flushes accumulators now. Concurrent calls share one run; unflushed data survives failures. */
  flush(): Promise<void> {
    if (this.flushing) return this.flushing;
    this.flushing = this.doFlush().finally(() => { this.flushing = undefined; });
    return this.flushing;
  }

  private async doFlush(): Promise<void> {
    if (this.pending.size === 0) { this.status.lastFlushAt = this.clock.now(); return; }
    const batch = this.pending;
    this.pending = new Map();
    this.inFlush = batch;
    this.status.pendingRows = 0;
    const byOrg = new Map<string, Acc[]>();
    for (const a of batch.values()) byOrg.set(a.organizationId, [...(byOrg.get(a.organizationId) ?? []), a]);
    let failed = false;
    for (const [orgId, rows] of byOrg) {
      try {
        await withTenant(this.db, orgId, async (tx) => {
          for (const a of rows) {
            await tx.execute(sql`INSERT INTO usage_counters (organization_id, project_id, period, events_accepted, events_rejected, bytes_accepted, updated_at)
              VALUES (${a.organizationId}, ${a.projectId}, ${a.period}::date, ${a.accepted}, ${a.rejected}, ${a.bytes}, now())
              ON CONFLICT (organization_id, project_id, period) DO UPDATE SET
                events_accepted = usage_counters.events_accepted + EXCLUDED.events_accepted,
                events_rejected = usage_counters.events_rejected + EXCLUDED.events_rejected,
                bytes_accepted = usage_counters.bytes_accepted + EXCLUDED.bytes_accepted,
                updated_at = now()`);
          }
        });
      } catch (e) {
        failed = true;
        this.status.lastError = (e as Error).message;
        this.status.lastErrorAt = this.clock.now();
        this.log.warn(`usage flush failed for one organization (will retry): ${(e as Error).message}`);
        for (const a of rows) { // put the data back; merge with anything recorded meanwhile
          const k = `${a.organizationId}|${a.projectId}|${a.period}`;
          const cur = this.pending.get(k);
          if (cur) { cur.accepted += a.accepted; cur.rejected += a.rejected; cur.bytes += a.bytes; } else this.pending.set(k, a);
        }
        this.status.pendingRows = this.pending.size;
      }
    }
    this.inFlush = undefined;
    if (!failed) { this.status.lastFlushAt = this.clock.now(); this.status.lastError = null; }
  }

  private refresh(organizationId: string, period: string, key: string): Promise<void> {
    let p = this.refreshing.get(key);
    if (!p) {
      p = this.doRefresh(organizationId, period, key).finally(() => this.refreshing.delete(key));
      this.refreshing.set(key, p);
    }
    return p;
  }

  private async doRefresh(organizationId: string, period: string, key: string): Promise<void> {
    const now = this.clock.now();
    try {
      const res = await withTenant(this.db, organizationId, (tx) => tx.execute(sql`SELECT project_id, events_accepted FROM usage_counters WHERE period = ${period}::date`));
      const projects = new Map<string, number>();
      let org = 0;
      for (const r of res.rows as Array<{ project_id: string; events_accepted: string | number }>) { const n = Number(r.events_accepted); projects.set(r.project_id, n); org += n; }
      // Add what is counted locally but not yet in the database (unflushed accumulators).
      for (const a of [...this.pending.values(), ...(this.inFlush?.values() ?? [])]) if (a.organizationId === organizationId && a.period === period) { org += a.accepted; projects.set(a.projectId, (projects.get(a.projectId) ?? 0) + a.accepted); }
      this.setUsage(key, { org, projects, refreshedAt: now });
    } catch (e) {
      const prev = this.usage.get(key);
      const retryAt = now - this.cfg.usageRefreshMs + 1_000; // keep the last estimate, retry in ~1 s
      if (prev) prev.refreshedAt = retryAt; else this.setUsage(key, { org: 0, projects: new Map(), refreshedAt: retryAt });
      this.log.warn(`usage refresh failed (fail-open, keeping last estimate): ${(e as Error).message}`);
    }
  }

  private setUsage(key: string, u: Usage): void {
    if (!this.usage.has(key) && this.usage.size >= UsageMeter.MAX_USAGE_ENTRIES) this.usage.delete(this.usage.keys().next().value as string);
    this.usage.set(key, u);
  }
}
