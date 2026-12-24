import { RULE_LIMITS } from '@nexus/shared';

/**
 * In-memory sliding-window limiter for POST /rules/:id/test: at most `limit` dry runs per organization per `windowMs`.
 * Bounded: at most `maxKeys` organizations are tracked; expired entries are dropped first, then the oldest-inserted key, so memory cannot
 * grow with the number of tenants. Per process (the dry run is a convenience, not a security control; the statement timeout and read-only
 * transaction bound its cost).
 */
export class DryRunLimiter {
  private readonly hits = new Map<string, number[]>();

  constructor(private readonly limit: number = RULE_LIMITS.dryRunPerMinutePerOrg, private readonly windowMs: number = 60_000, private readonly maxKeys: number = 5000) {}

  /** Counts an attempt. ok=false carries the seconds until the oldest hit leaves the window. */
  take(key: string, nowMs: number): { ok: true } | { ok: false; retryAfterSeconds: number } {
    const cutoff = nowMs - this.windowMs;
    const mine = (this.hits.get(key) ?? []).filter((t) => t > cutoff);
    if (mine.length >= this.limit) {
      this.hits.set(key, mine);
      return { ok: false, retryAfterSeconds: Math.max(1, Math.ceil((mine[0]! + this.windowMs - nowMs) / 1000)) };
    }
    mine.push(nowMs);
    this.hits.delete(key); // re-insert so insertion order approximates recency
    this.hits.set(key, mine);
    if (this.hits.size > this.maxKeys) this.evict(cutoff);
    return { ok: true };
  }

  size(): number { return this.hits.size; }

  private evict(cutoff: number): void {
    for (const [k, v] of this.hits) if (v.every((t) => t <= cutoff)) this.hits.delete(k);
    while (this.hits.size > this.maxKeys) {
      const oldest = this.hits.keys().next().value as string | undefined;
      if (oldest === undefined) break;
      this.hits.delete(oldest);
    }
  }
}
