/**
 * In-memory token buckets (ADR-004 3.6). Single-threaded JS makes check-and-take atomic as long as it is synchronous.
 * Memory is bounded: an idle bucket that has fully refilled is indistinguishable from a new one, so the sweep drops those
 * losslessly; if the registry is still over `maxBuckets` the least recently used bucket is evicted.
 */
export interface BucketSpec { key: string; rate: number; burst: number }

interface Bucket { tokens: number; at: number; rate: number; burst: number }

export interface BucketDecision {
  ok: boolean;
  /** Milliseconds until `cost` tokens are available in every bucket (0 when ok). */
  waitMs: number;
  /** The most constrained bucket (lowest remaining fraction after the decision), for RateLimit-* headers. */
  limit: number;
  remaining: number;
  /** Seconds until the most constrained bucket is full again. */
  resetSec: number;
  burst: number;
  rate: number;
}

export class TokenBuckets {
  private readonly buckets = new Map<string, Bucket>(); // Map order = recency (touch re-inserts)
  private lastSweep = 0;

  constructor(private readonly maxBuckets: number, private readonly sweepIntervalMs: number) {}

  get size(): number { return this.buckets.size; }

  /** Atomically takes `cost` from EVERY bucket, or from none when any one lacks tokens. cost is capped at each burst so an oversized request can still pass a full bucket. */
  take(specs: BucketSpec[], cost: number, now: number): BucketDecision {
    this.sweep(now);
    const live = specs.map((s) => ({ s, b: this.touch(s, now) }));
    let waitMs = 0;
    for (const { s, b } of live) {
      const need = Math.min(cost, s.burst);
      if (b.tokens + 1e-9 < need) waitMs = Math.max(waitMs, Math.ceil(((need - b.tokens) / s.rate) * 1000));
    }
    const ok = waitMs === 0;
    if (ok) for (const { s, b } of live) b.tokens = Math.max(0, b.tokens - Math.min(cost, s.burst));
    let worst = live[0]!;
    for (const x of live) if (x.b.tokens / x.s.burst < worst.b.tokens / worst.s.burst) worst = x;
    return {
      ok, waitMs,
      limit: worst.s.burst,
      remaining: Math.floor(worst.b.tokens),
      resetSec: Math.ceil((worst.s.burst - worst.b.tokens) / worst.s.rate),
      burst: worst.s.burst,
      rate: worst.s.rate,
    };
  }

  private touch(s: BucketSpec, now: number): Bucket {
    let b = this.buckets.get(s.key);
    if (!b) {
      b = { tokens: s.burst, at: now, rate: s.rate, burst: s.burst };
      if (this.buckets.size >= this.maxBuckets) this.evictOldest();
    } else {
      this.buckets.delete(s.key);
      const elapsed = Math.max(0, now - b.at); // a clock that steps back must not mint tokens or throw
      b.tokens = Math.min(s.burst, b.tokens + (elapsed / 1000) * b.rate);
      b.at = now;
      b.rate = s.rate;
      b.burst = s.burst;
      b.tokens = Math.min(b.tokens, b.burst);
    }
    this.buckets.set(s.key, b);
    return b;
  }

  private evictOldest(): void {
    const first = this.buckets.keys().next();
    if (!first.done) this.buckets.delete(first.value);
  }

  private sweep(now: number): void {
    if (now - this.lastSweep < this.sweepIntervalMs) return;
    this.lastSweep = now;
    for (const [k, b] of this.buckets) {
      if (b.tokens + (Math.max(0, now - b.at) / 1000) * b.rate >= b.burst) this.buckets.delete(k);
    }
  }
}
