// Ingest admission settings (ADR-004 3.6). Read from process.env HERE (platform/config.ts is frozen); every value has a safe default
// and tests override the whole object through the ADMISSION_CONFIG provider.
export const ADMISSION_CONFIG = Symbol('ADMISSION_CONFIG');

export interface AdmissionConfig {
  /** Per-project event bucket (events/s sustained, burst). ADR-004 3.6. */
  projectEventsPerSecond: number;
  projectBurst: number;
  /** Per-organization event bucket across all of the organization's projects (noisy-neighbor protection). */
  orgEventsPerSecond: number;
  orgBurst: number;
  /** Cheap per-credential REQUEST gate applied before the body is read. */
  requestsPerSecond: number;
  requestBurst: number;
  /** Pre-authentication per-client-IP request bucket (all requests, before any key lookup). IPv6 is keyed by /64. */
  ipRequestsPerSecond: number;
  ipBurst: number;
  /** Failed authentications allowed per client IP per window; further attempts get 429 ip_rate_limited until the window ends. */
  ipAuthFailures: number;
  ipAuthWindowMs: number;
  /** Bound on tracked IPs (each of the two registries); idle entries are swept, then LRU eviction. */
  ipMaxEntries: number;
  /** Bucket registry bound (LRU eviction) and the idle sweep period. */
  maxBuckets: number;
  sweepIntervalMs: number;
  /** How long a quotas-table read is cached. */
  limitsCacheMs: number;
  /** Monthly event quota per organization when no quotas row exists. */
  defaultMonthlyEvents: number;
  usageFlushIntervalMs: number;
  /** Month-total cache refresh period (the quota check itself is O(1) on cached numbers). */
  usageRefreshMs: number;
  maxInFlight: number;
  /** pg pool waiting clients above which new requests get 503 instead of queueing. */
  poolWaitingThreshold: number;
  queueHighWater: number;
  queueLowWater: number;
  queueDepthCacheMs: number;
  /** Load-shedding warning log: at most once per this interval per reason. */
  warnIntervalMs: number;
  /** Retry-After jitter: the value is base + random integer in [0, ceil(base * fraction)]. */
  retryJitterFraction: number;
  random: () => number;
  /** Test hook: overrides the pg pool waiting-client reading (default: db.$client.waitingCount). */
  poolWaiting?: () => number;
}

export const DEFAULT_ADMISSION_CONFIG: AdmissionConfig = {
  projectEventsPerSecond: 50,
  projectBurst: 200,
  orgEventsPerSecond: 200,
  orgBurst: 800,
  requestsPerSecond: 20,
  requestBurst: 100,
  ipRequestsPerSecond: 200,
  ipBurst: 400,
  ipAuthFailures: 30,
  ipAuthWindowMs: 60_000,
  ipMaxEntries: 50_000,
  maxBuckets: 10_000,
  sweepIntervalMs: 30_000,
  limitsCacheMs: 45_000,
  defaultMonthlyEvents: 5_000_000,
  usageFlushIntervalMs: 2_000,
  usageRefreshMs: 5_000,
  maxInFlight: 64,
  poolWaitingThreshold: 10,
  queueHighWater: 5_000,
  queueLowWater: 2_500,
  queueDepthCacheMs: 1_500,
  warnIntervalMs: 30_000,
  retryJitterFraction: 0.5,
  random: Math.random,
};

const ENV: Record<string, keyof AdmissionConfig> = {
  NEXUS_INGEST_PROJECT_EPS: 'projectEventsPerSecond',
  NEXUS_INGEST_PROJECT_BURST: 'projectBurst',
  NEXUS_INGEST_ORG_EPS: 'orgEventsPerSecond',
  NEXUS_INGEST_ORG_BURST: 'orgBurst',
  NEXUS_INGEST_REQUESTS_PER_SECOND: 'requestsPerSecond',
  NEXUS_INGEST_REQUEST_BURST: 'requestBurst',
  NEXUS_INGEST_IP_REQUESTS_PER_SECOND: 'ipRequestsPerSecond',
  NEXUS_INGEST_IP_BURST: 'ipBurst',
  NEXUS_INGEST_IP_AUTH_FAILURES: 'ipAuthFailures',
  NEXUS_INGEST_IP_AUTH_WINDOW_MS: 'ipAuthWindowMs',
  NEXUS_INGEST_IP_MAX_ENTRIES: 'ipMaxEntries',
  NEXUS_INGEST_MAX_BUCKETS: 'maxBuckets',
  NEXUS_INGEST_LIMITS_CACHE_MS: 'limitsCacheMs',
  NEXUS_INGEST_DEFAULT_MONTHLY_EVENTS: 'defaultMonthlyEvents',
  NEXUS_INGEST_USAGE_FLUSH_MS: 'usageFlushIntervalMs',
  NEXUS_INGEST_USAGE_REFRESH_MS: 'usageRefreshMs',
  NEXUS_INGEST_MAX_IN_FLIGHT: 'maxInFlight',
  NEXUS_INGEST_POOL_WAITING_THRESHOLD: 'poolWaitingThreshold',
  NEXUS_INGEST_QUEUE_HIGH_WATER: 'queueHighWater',
  NEXUS_INGEST_QUEUE_LOW_WATER: 'queueLowWater',
  NEXUS_INGEST_QUEUE_DEPTH_CACHE_MS: 'queueDepthCacheMs',
};

/** Invalid or non-positive values fall back to the default (a typo must not disable protection). Low water is clamped below high water. */
export function loadAdmissionConfig(env: NodeJS.ProcessEnv = process.env): AdmissionConfig {
  const cfg: Record<string, unknown> = { ...DEFAULT_ADMISSION_CONFIG };
  for (const [name, key] of Object.entries(ENV)) {
    const raw = env[name];
    if (raw === undefined || raw === '') continue;
    const n = Number(raw);
    if (Number.isFinite(n) && n > 0) cfg[key] = n;
  }
  const c = cfg as unknown as AdmissionConfig;
  if (c.queueLowWater >= c.queueHighWater) c.queueLowWater = Math.max(1, Math.floor(c.queueHighWater / 2));
  return c;
}
