import { isIPv4, isIPv6 } from 'node:net';

/**
 * Per-client-IP keying (docs/INGEST-ADMISSION.md, "Per-IP protection"). IPv4 is keyed exactly; IPv4-mapped IPv6 (::ffff:a.b.c.d)
 * collapses to its IPv4 form; every other IPv6 address is aggregated to its /64 (a single subscriber normally owns a whole /64,
 * so per-address keying would let one host rotate through 2^64 addresses and never hit a limit).
 * Returns undefined for anything that is not an IP.
 */
export function ipKey(ip: string | undefined): string | undefined {
  if (!ip) return undefined;
  const a = ip.trim().toLowerCase().split('%')[0]!;
  if (isIPv4(a)) return a;
  if (!isIPv6(a)) return undefined;
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(a);
  if (mapped && isIPv4(mapped[1]!)) return mapped[1]!;
  // Expand to 8 groups (an embedded dotted quad occupies the last two groups).
  let s = a;
  const quad = /(\d+\.\d+\.\d+\.\d+)$/.exec(s);
  if (quad) {
    const p = quad[1]!.split('.').map(Number);
    s = s.slice(0, s.length - quad[1]!.length) + ((p[0]! << 8) | p[1]!).toString(16) + ':' + ((p[2]! << 8) | p[3]!).toString(16);
  }
  const [head = '', tail] = s.split('::');
  const h = head ? head.split(':') : [];
  const t = tail === undefined ? [] : tail ? tail.split(':') : [];
  const groups = tail === undefined ? h : [...h, ...Array<string>(Math.max(0, 8 - h.length - t.length)).fill('0'), ...t];
  if (groups.length !== 8) return undefined;
  return `v6/${groups.slice(0, 4).map((g) => parseInt(g, 16).toString(16)).join(':')}`;
}

interface Entry { count: number; windowStart: number }

/**
 * Failed-authentication budget per key: at most `max` failures per fixed `windowMs` window. Once exhausted the key is blocked until the
 * window that holds its first failure ends (so the penalty never exceeds windowMs); blocked attempts do not extend it.
 * Bounded: expired windows are swept periodically and, when still over `maxEntries`, the least recently used entry is evicted.
 */
export class FailureBudget {
  private readonly entries = new Map<string, Entry>(); // Map order = recency
  private lastSweep = 0;

  constructor(private readonly max: number, private readonly windowMs: number, private readonly maxEntries: number, private readonly sweepMs: number) {}

  get size(): number { return this.entries.size; }

  /** Milliseconds until the key may attempt authentication again (0 = allowed). Does not consume anything. */
  blockedFor(key: string, now: number): number {
    this.sweep(now);
    const e = this.entries.get(key);
    if (!e) return 0;
    const left = e.windowStart + this.windowMs - now;
    if (left <= 0) { this.entries.delete(key); return 0; }
    return e.count >= this.max ? left : 0;
  }

  recordFailure(key: string, now: number): void {
    this.sweep(now);
    let e = this.entries.get(key);
    if (e && now - e.windowStart >= this.windowMs) e = undefined;
    this.entries.delete(key);
    if (!e) {
      e = { count: 0, windowStart: now };
      if (this.entries.size >= this.maxEntries) { const first = this.entries.keys().next(); if (!first.done) this.entries.delete(first.value); }
    }
    e.count++;
    this.entries.set(key, e);
  }

  private sweep(now: number): void {
    if (now - this.lastSweep < this.sweepMs) return;
    this.lastSweep = now;
    for (const [k, e] of this.entries) if (now - e.windowStart >= this.windowMs) this.entries.delete(k);
  }
}
