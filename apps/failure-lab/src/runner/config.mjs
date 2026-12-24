// Runner configuration parser and validator (Milestone 2.1 - Offline Runner Foundation).
// Pure validation logic with no database connections or network activity.
import { assertLabOrganization, assertLabTarget } from '../safety.mjs';

export const SUPPORTED_SCENARIOS = Object.freeze([
  'elevated-500s',
  'db-pool-exhaustion',
  'slow-downstream',
  'failed-deployment',
  'queue-worker-outage',
  'baseline-quiet',
  'successful-deployment',
  'below-threshold-trickle',
  'delivery-chaos-only',
]);

export const SUPPORTED_NOISE = Object.freeze(['L0', 'L1', 'L2']);

export const PROHIBITED_DATABASES = Object.freeze([
  'nexus',
  'nexus_final_baseline_5016983e43',
  'nexus_final_baseline_1bb99467e7',
]);

export const ALLOWED_DB_PATTERN = /^nexus_lab_[0-9a-f]{8,16}$/;

export const CONFIG_DEFAULTS = Object.freeze({
  noise: 'L0',
  settleTimeoutMs: 90_000,
  pollIntervalMs: 1_000,
});

export const CONFIG_LIMITS = Object.freeze({
  settleTimeoutMinMs: 1_000,
  settleTimeoutMaxMs: 300_000,
  pollIntervalMinMs: 100,
  pollIntervalMaxMs: 10_000,
});

/**
 * Sanitizes connection strings and URLs by redacting passwords/credentials.
 */
export function sanitizeUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) return '';
  try {
    const u = new URL(rawUrl);
    if (u.password) u.password = '***';
    if (u.username) u.username = '***';
    return u.toString();
  } catch {
    return '[unparseable-url]';
  }
}

/**
 * Validates the database name against strict safety rules.
 * Throws immediately if prohibited or not matching the lab pattern.
 */
export function assertSafeDatabaseName(dbName) {
  if (typeof dbName !== 'string' || !dbName.trim()) {
    throw new Error('Runner configuration error: database name is required');
  }
  const cleanName = dbName.trim().toLowerCase();
  for (const prohibited of PROHIBITED_DATABASES) {
    if (cleanName === prohibited) {
      throw new Error(`Runner safety violation: database "${cleanName}" is strictly prohibited`);
    }
  }
  if (!ALLOWED_DB_PATTERN.test(cleanName)) {
    throw new Error(`Runner safety violation: database "${cleanName}" must match pattern nexus_lab_<hex>`);
  }
  return cleanName;
}

/**
 * Validates and normalizes raw runner options.
 * Throws on missing or invalid configuration. Never silently substitutes unsafe defaults.
 */
export function validateRunnerConfig(raw = {}, env = process.env) {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    throw new Error('Runner configuration error: options must be an object');
  }

  // 1. Production Mode Check (Fail Closed)
  if ((env.NODE_ENV ?? '').toLowerCase() === 'production') {
    throw new Error('Runner safety violation: Failure Lab refuses to run when NODE_ENV=production');
  }

  // 2. Scenario ID
  const scenarioId = raw.scenarioId;
  if (typeof scenarioId !== 'string' || !SUPPORTED_SCENARIOS.includes(scenarioId)) {
    throw new Error(`Runner configuration error: unsupported or missing scenarioId "${scenarioId}"`);
  }

  // 3. Seed
  const seed = raw.seed;
  if (!Number.isInteger(seed) || seed < 0) {
    throw new Error(`Runner configuration error: seed must be a non-negative integer, got ${seed}`);
  }

  // 4. Noise Level
  const noise = raw.noise ?? CONFIG_DEFAULTS.noise;
  if (!SUPPORTED_NOISE.includes(noise)) {
    throw new Error(`Runner configuration error: invalid noise level "${noise}", expected L0, L1, or L2`);
  }

  // 5. Target API URL (Strict Loopback)
  const apiUrl = raw.apiUrl;
  if (typeof apiUrl !== 'string' || !apiUrl.trim()) {
    throw new Error('Runner configuration error: apiUrl is required');
  }
  // Validate against safety rules (loopback only, http/https, no credentials)
  assertLabTarget(apiUrl, env);
  const parsedApiUrl = new URL(apiUrl);
  const host = parsedApiUrl.hostname.toLowerCase();
  const isLoopback = ['localhost', '127.0.0.1', '::1', '[::1]'].includes(host);
  if (!isLoopback) {
    throw new Error(`Runner safety violation: host "${host}" is not loopback; runner strictly requires loopback`);
  }

  // 6. Expected Disposable Database Name
  const expectDb = raw.expectDb;
  assertSafeDatabaseName(expectDb);

  // 7. Organization Slug Prefix
  const orgName = raw.orgName ?? `lab-${scenarioId}-${seed}-${Date.now().toString(36)}`;
  assertLabOrganization(orgName);

  // 8. Settle Timeout
  const settleTimeoutMs = raw.settleTimeoutMs ?? CONFIG_DEFAULTS.settleTimeoutMs;
  if (
    !Number.isInteger(settleTimeoutMs) ||
    settleTimeoutMs < CONFIG_LIMITS.settleTimeoutMinMs ||
    settleTimeoutMs > CONFIG_LIMITS.settleTimeoutMaxMs
  ) {
    throw new Error(
      `Runner configuration error: settleTimeoutMs must be between ${CONFIG_LIMITS.settleTimeoutMinMs} and ${CONFIG_LIMITS.settleTimeoutMaxMs} ms, got ${settleTimeoutMs}`
    );
  }

  // 9. Poll Interval
  const pollIntervalMs = raw.pollIntervalMs ?? CONFIG_DEFAULTS.pollIntervalMs;
  if (
    !Number.isInteger(pollIntervalMs) ||
    pollIntervalMs < CONFIG_LIMITS.pollIntervalMinMs ||
    pollIntervalMs > CONFIG_LIMITS.pollIntervalMaxMs
  ) {
    throw new Error(
      `Runner configuration error: pollIntervalMs must be between ${CONFIG_LIMITS.pollIntervalMinMs} and ${CONFIG_LIMITS.pollIntervalMaxMs} ms, got ${pollIntervalMs}`
    );
  }

  return Object.freeze({
    scenarioId,
    seed,
    noise,
    apiUrl: parsedApiUrl.origin,
    expectDb: expectDb.trim().toLowerCase(),
    orgName,
    settleTimeoutMs,
    pollIntervalMs,
  });
}
