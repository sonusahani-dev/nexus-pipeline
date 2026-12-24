import { ProblemException } from '../platform/index.js';

export type HashPriority = 'high' | 'low';
export interface HashLimiterOptions { maxConcurrent?: number; maxQueue?: number }
export interface HashLimiterStats { running: number; peak: number; queued: number; rejected: number; started: Record<string, number> }

/**
 * Process-wide cap on concurrent scrypt operations (defect D3). Each hash costs about 330 ms and about 135 MB transient memory,
 * so unbounded concurrency lets anonymous traffic starve the process. At most `maxConcurrent` run (default 2); up to `maxQueue`
 * (default 20, counted per priority class) wait; beyond that the caller gets 503 + Retry-After. Waiters with priority 'high' (login, verification, session
 * holders) always run before 'low' (anonymous register / reset) ones, so logins stay responsive during a registration burst.
 */
export class HashLimiter {
  private maxConcurrent: number;
  private maxQueue: number;
  private running = 0;
  private peak = 0;
  private rejected = 0;
  private readonly started: Record<string, number> = {};
  private readonly high: Array<() => void> = [];
  private readonly low: Array<() => void> = [];

  constructor(o: HashLimiterOptions = {}) {
    this.maxConcurrent = o.maxConcurrent ?? 2;
    this.maxQueue = o.maxQueue ?? 20;
  }

  configure(o: HashLimiterOptions): void {
    if (o.maxConcurrent !== undefined) this.maxConcurrent = o.maxConcurrent;
    if (o.maxQueue !== undefined) this.maxQueue = o.maxQueue;
  }

  stats(): HashLimiterStats { return { running: this.running, peak: this.peak, queued: this.high.length + this.low.length, rejected: this.rejected, started: { ...this.started } }; }
  resetStats(): void { this.peak = this.running; this.rejected = 0; for (const k of Object.keys(this.started)) delete this.started[k]; }

  async run<T>(label: string, fn: () => Promise<T>, priority: HashPriority = 'low'): Promise<T> {
    if (this.running >= this.maxConcurrent) {
      const queue = priority === 'high' ? this.high : this.low; // each class has its own bound so a flood of anonymous work cannot refuse logins
      if (queue.length >= this.maxQueue) {
        this.rejected++;
        throw new ProblemException(503, 'busy', 'the server is busy, retry shortly', { 'retry-after': '2' }, { retry_after_seconds: 2 });
      }
      await new Promise<void>((resolve) => queue.push(resolve)); // the slot is handed over by release()
    } else {
      this.running++;
    }
    this.peak = Math.max(this.peak, this.running);
    this.started[label] = (this.started[label] ?? 0) + 1;
    try { return await fn(); } finally { this.release(); }
  }

  private release(): void {
    const next = this.high.shift() ?? this.low.shift();
    if (next) next(); // running stays the same: the slot passes to the next waiter
    else this.running--;
  }
}

/** The single instance used by AuthService (tests tune and inspect it; vitest isolates it per test file). */
export const hashLimiter = new HashLimiter();
