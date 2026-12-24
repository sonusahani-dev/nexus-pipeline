import { Inject, Injectable, Logger } from '@nestjs/common';
import type { Db } from '@nexus/database';
import type { Credential } from '../catalog/index.js';
import { CLOCK, DB_APP, INGEST_QUEUE, ProblemException, type Clock, type IngestQueue } from '../platform/index.js';
import { ADMISSION_CONFIG, type AdmissionConfig } from './admission.config.js';
import { QuotaLimits } from './quota-limits.js';
import { FailureBudget, ipKey } from './ip-guard.js';
import { TokenBuckets, type BucketDecision } from './token-buckets.js';
import { UsageMeter, nextPeriodStart } from './usage-meter.js';

export type Reason = 'rate_limited' | 'quota_exceeded' | 'overloaded' | 'queue_overloaded' | 'unauthorized' | 'ip_rate_limited';
export const REASONS: Reason[] = ['rate_limited', 'quota_exceeded', 'overloaded', 'queue_overloaded', 'unauthorized', 'ip_rate_limited'];

/** What a successful event admission hands back so the controller can add RateLimit-* headers and settle usage after the outcome is known. */
export interface Admission {
  organizationId: string;
  projectId: string;
  /** Events reserved against the monthly quota (declared count). */
  reserved: number;
  headers: Record<string, string>;
}

export interface InFlightSlot { release(): void }

@Injectable()
export class AdmissionService {
  private readonly log = new Logger('IngestAdmission');
  private readonly buckets: TokenBuckets;
  private readonly ipBuckets: TokenBuckets;
  private readonly ipFailures: FailureBudget;
  private inFlight = 0;
  private lastWarn = new Map<string, number>();
  /** Aggregate counters only (no tenant identifiers): exposed by GET /health/ingest. */
  readonly counters = {
    /** Failed authentications charged to a client IP budget (the addresses themselves are never exposed). */
    ipAuthFailures: 0,
    requestsAccepted: 0,
    eventsAccepted: 0,
    requestsRejected: Object.fromEntries(REASONS.map((r) => [r, 0])) as Record<Reason, number>,
    eventsRejected: Object.fromEntries(REASONS.map((r) => [r, 0])) as Record<Reason, number>,
  };
  private queue = { depth: null as number | null, at: 0, overloaded: false, loading: undefined as Promise<void> | undefined, lastError: null as string | null };

  constructor(
    @Inject(ADMISSION_CONFIG) readonly cfg: AdmissionConfig,
    @Inject(CLOCK) private readonly clock: Clock,
    @Inject(DB_APP) private readonly db: Db,
    @Inject(INGEST_QUEUE) private readonly ingestQueue: IngestQueue,
    @Inject(QuotaLimits) private readonly limits: QuotaLimits,
    @Inject(UsageMeter) readonly usage: UsageMeter,
  ) {
    this.buckets = new TokenBuckets(cfg.maxBuckets, cfg.sweepIntervalMs);
    this.ipBuckets = new TokenBuckets(cfg.ipMaxEntries, cfg.sweepIntervalMs);
    this.ipFailures = new FailureBudget(cfg.ipAuthFailures, cfg.ipAuthWindowMs, cfg.ipMaxEntries, cfg.sweepIntervalMs);
  }

  get inFlightCount(): number { return this.inFlight; }
  get bucketCount(): number { return this.buckets.size; }
  get queueState(): { depth: number | null; overloaded: boolean; lastError: string | null } { return { depth: this.queue.depth, overloaded: this.queue.overloaded, lastError: this.queue.lastError }; }

  /** Number of tracked client IPs (both registries); a count only, never the addresses. */
  get ipEntryCount(): number { return this.ipBuckets.size + this.ipFailures.size; }

  /**
   * FIRST check of the credential route, before authenticate() (no key cache or DB access happens when it throws): the failed-auth
   * budget, then the per-IP request bucket. `ip` is req.clientIp; an unattributed request is not IP-gated.
   */
  admitIp(ip: string | undefined, source: string | undefined): void {
    const key = source === 'unattributed' ? undefined : ipKey(ip);
    if (!key) return;
    const now = this.clock.now();
    const blocked = this.ipFailures.blockedFor(key, now);
    if (blocked > 0) throw this.reject('ip_rate_limited', 429, 'ip_rate_limited', 'too many failed authentication attempts from this address; retry later', this.jitter(blocked / 1000), 0, { 'ratelimit-remaining': '0' });
    const d = this.ipBuckets.take([{ key, rate: this.cfg.ipRequestsPerSecond, burst: this.cfg.ipBurst }], 1, now);
    if (!d.ok) throw this.reject('ip_rate_limited', 429, 'ip_rate_limited', 'request rate limit exceeded for this address', this.jitter(d.waitMs / 1000), 0, { 'ratelimit-remaining': '0' });
  }

  /** authenticate() failed with 401: charge the client IP's failed-auth budget (successful authentication never does). */
  recordAuthFailure(ip: string | undefined, source: string | undefined): void {
    const key = source === 'unattributed' ? undefined : ipKey(ip);
    if (!key) return;
    this.counters.ipAuthFailures++;
    this.ipFailures.recordFailure(key, this.clock.now());
  }

  countUnauthorized(): void { this.counters.requestsRejected.unauthorized++; }

  /** Right after authentication: concurrency cap, then DB pool pressure. Both are O(1) and shed load with 503 + Retry-After. */
  enter(): InFlightSlot {
    if (this.inFlight >= this.cfg.maxInFlight) throw this.reject('overloaded', 503, 'overloaded', 'too many concurrent ingestion requests on this instance', this.jitter(1), 0);
    const waiting = this.poolWaiting();
    if (waiting > this.cfg.poolWaitingThreshold) throw this.reject('overloaded', 503, 'overloaded', 'database connection pool is saturated', this.jitter(2), 0);
    this.inFlight++;
    let released = false;
    return { release: () => { if (!released) { released = true; this.inFlight--; } } };
  }

  /** Before the body is read: queue high-water (with hysteresis) and the per-credential request gate. (The monthly quota is checked once the event count is known so events_rejected is exact.) */
  async preBody(cred: Credential): Promise<void> {
    await this.checkQueue();
    const now = this.clock.now();
    const gate = this.buckets.take([{ key: `c:${cred.keyId}`, rate: this.cfg.requestsPerSecond, burst: this.cfg.requestBurst }], 1, now);
    if (!gate.ok) throw this.rateLimited(gate, 'request rate limit exceeded for this credential', 0);
  }

  /** After the body is parsed and the event count is known: project + organization buckets (atomic) and the monthly quota reservation. */
  async admitEvents(cred: Credential, count: number): Promise<Admission> {
    const lim = await this.limits.resolve(cred.organizationId, cred.projectId);
    const now = this.clock.now();
    const d = this.buckets.take(
      [{ key: `p:${cred.projectId}`, rate: lim.projectEps, burst: lim.projectBurst }, { key: `o:${cred.organizationId}`, rate: lim.orgEps, burst: lim.orgBurst }],
      count, now,
    );
    if (!d.ok) throw this.rateLimited(d, 'event rate limit exceeded', count);
    // Quota: refresh the cached total (async, deduplicated), then check-and-reserve in one synchronous step.
    await this.usage.ensureFresh(cred.organizationId);
    if (!this.usage.tryReserve(cred.organizationId, cred.projectId, count, lim.orgMonthly, lim.projectMonthly)) {
      this.usage.record(cred.organizationId, cred.projectId, { rejected: count });
      throw this.quotaExceeded(count);
    }
    return { organizationId: cred.organizationId, projectId: cred.projectId, reserved: count, headers: this.rateHeaders(d) };
  }

  /** The request ended in 202: settle the reservation to the real number of stored events (duplicates and per-event rejections store fewer). */
  commit(adm: Admission, outcome: { accepted: number; rejected: number; duplicate: boolean; bytes: number }): void {
    const stored = outcome.duplicate ? 0 : outcome.accepted;
    if (stored !== adm.reserved) this.usage.adjust(adm.organizationId, adm.projectId, stored - adm.reserved);
    this.usage.record(adm.organizationId, adm.projectId, { accepted: stored, rejected: outcome.rejected, bytes: outcome.duplicate ? 0 : outcome.bytes });
    this.counters.requestsAccepted++;
    this.counters.eventsAccepted += stored;
  }

  /** The request failed after admission (503/500/validation): give the reservation back. */
  release(adm: Admission): void {
    this.usage.adjust(adm.organizationId, adm.projectId, -adm.reserved);
  }

  // ---------------------------------------------------------------------------------------------------------------- queue
  private async checkQueue(): Promise<void> {
    if (typeof this.ingestQueue.depth !== 'function') return;
    const now = this.clock.now();
    if (this.queue.depth === null || now - this.queue.at >= this.cfg.queueDepthCacheMs) {
      this.queue.loading ??= this.refreshQueue().finally(() => { this.queue.loading = undefined; });
      await this.queue.loading;
    }
    if (this.queue.overloaded) {
      // Time to drain to the low-water mark is unknown: a small jittered value spreads retries while depth is re-read every cache period.
      throw this.reject('queue_overloaded', 429, 'queue_overloaded', 'the ingestion queue is above its high-water mark; retry later', this.jitter(5), 0, { 'ratelimit-remaining': '0' });
    }
  }

  private async refreshQueue(): Promise<void> {
    try {
      const depth = await this.ingestQueue.depth!();
      this.queue.depth = depth;
      this.queue.lastError = null;
      if (!this.queue.overloaded && depth >= this.cfg.queueHighWater) this.queue.overloaded = true;
      else if (this.queue.overloaded && depth <= this.cfg.queueLowWater) this.queue.overloaded = false;
    } catch (e) {
      this.queue.lastError = (e as Error).message; // fail open: an unreadable signal must not stop ingestion; keep the last state
      this.log.warn(`queue depth unavailable: ${(e as Error).message}`);
    }
    this.queue.at = this.clock.now();
  }

  // ---------------------------------------------------------------------------------------------------------------- helpers
  private poolWaiting(): number {
    if (this.cfg.poolWaiting) return this.cfg.poolWaiting();
    return (this.db as unknown as { $client?: { waitingCount?: number } }).$client?.waitingCount ?? 0;
  }

  /** Integer seconds >= 1, jittered upward only (never earlier than the real refill time). */
  private jitter(baseSec: number): number {
    const base = Math.max(1, Math.ceil(baseSec));
    return base + Math.floor(this.cfg.random() * (Math.ceil(base * this.cfg.retryJitterFraction) + 1));
  }

  private rateHeaders(d: BucketDecision): Record<string, string> {
    return {
      'ratelimit-limit': String(d.limit),
      'ratelimit-remaining': String(d.remaining),
      'ratelimit-reset': String(d.resetSec),
      'ratelimit-policy': `${d.limit};w=${Math.max(1, Math.ceil(d.burst / d.rate))}`,
    };
  }

  private rateLimited(d: BucketDecision, detail: string, events: number): ProblemException {
    const headers = { ...this.rateHeaders(d), 'ratelimit-remaining': '0' };
    return this.reject('rate_limited', 429, 'rate_limited', detail, this.jitter(d.waitMs / 1000), events, headers);
  }

  private quotaExceeded(events: number): ProblemException {
    const now = this.clock.now();
    const seconds = Math.max(1, Math.ceil((nextPeriodStart(now) - now) / 1000)); // the real time to the next UTC month, never capped or jittered
    return this.reject('quota_exceeded', 429, 'quota_exceeded', 'the monthly event quota is exhausted; it resets at the start of the next UTC month', seconds, events, { 'ratelimit-remaining': '0', 'ratelimit-reset': String(seconds) });
  }

  private reject(reason: Reason, status: number, code: string, detail: string, retryAfter: number, events: number, extra: Record<string, string> = {}): ProblemException {
    this.counters.requestsRejected[reason]++;
    this.counters.eventsRejected[reason] += events;
    this.warnShed(reason, detail);
    return new ProblemException(status, code, detail, { 'retry-after': String(retryAfter), ...extra });
  }

  /** Load-shedding is logged at most once per interval per reason (a flood must not become a log flood). */
  private warnShed(reason: Reason, detail: string): void {
    const now = this.clock.now();
    if (now - (this.lastWarn.get(reason) ?? -Infinity) < this.cfg.warnIntervalMs) return;
    this.lastWarn.set(reason, now);
    this.log.warn(`shedding ingest load (${reason}): ${detail}; rejected since start: ${this.counters.requestsRejected[reason]}`);
  }
}
