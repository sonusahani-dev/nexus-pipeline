import { Redactor, type RedactOptions } from './redact.js';
import { Transport, type SendOutcome } from './transport.js';
import { uuidv7 } from './uuid.js';
import type { DeploymentStatus } from './client.js';

export interface PostDeploymentOptions {
  /** Base URL of the NEXUS API. */
  endpoint: string;
  /** Project API key (Bearer credential). */
  key: string;
  /** Defaults to the NEXUS_RELEASE environment variable. */
  release?: string;
  status: DeploymentStatus;
  service?: string;
  commitSha?: string;
  repository?: string;
  previousRelease?: string;
  /** http(s) only. */
  url?: string;
  /** When the deployment happened (default: now, set by the server). */
  occurredAt?: Date | string | number;
  /** Reused on every retry. Default: a fresh UUIDv7 per call (returned in the result so a script can re-run safely). */
  idempotencyKey?: string;
  redact?: RedactOptions;
  maxAttempts?: number;
  timeoutMs?: number;
  /** Upper bound for the whole call including retries and waits (default 30 000 ms). */
  totalTimeoutMs?: number;
  /** Test hooks. */
  fetch?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  random?: () => number;
  now?: () => number;
}

export interface PostDeploymentResult {
  /** True only when the server accepted the deployment and rejected nothing. */
  ok: boolean;
  outcome: SendOutcome | 'invalid';
  status?: number;
  attempts: number;
  requestId?: string;
  rejectedByCode?: Record<string, number>;
  idempotencyKey: string;
  /** Why the call was not sent (invalid arguments). */
  error?: string;
}

const STATUSES = ['started', 'succeeded', 'failed', 'rolled_back'];

/**
 * CI-friendly one-shot deployment marker: POST /api/v1/ingest/deployments with the project key, no long-lived client, no queue.
 * Retries are bounded exactly like the batch transport (network errors, timeouts, 429 except quota_exceeded, 5xx; backoff with
 * full jitter, Retry-After honored; other 4xx never retried), the Idempotency-Key is identical on every attempt, and the whole
 * call is bounded by `totalTimeoutMs`. Never throws: inspect `result.ok`. String fields pass through the SDK redaction layer.
 */
export async function postDeployment(options: PostDeploymentOptions): Promise<PostDeploymentResult> {
  const idempotencyKey = typeof options?.idempotencyKey === 'string' && options.idempotencyKey ? options.idempotencyKey.slice(0, 128) : uuidv7();
  const invalid = (error: string): PostDeploymentResult => ({ ok: false, outcome: 'invalid', attempts: 0, idempotencyKey, error });
  try {
    if (!options || typeof options !== 'object') return invalid('options are required');
    const o = options;
    if (typeof o.endpoint !== 'string' || !o.endpoint) return invalid('endpoint is required');
    if (typeof o.key !== 'string' || !o.key) return invalid('key is required');
    const release = o.release ?? process.env['NEXUS_RELEASE']?.trim();
    if (typeof release !== 'string' || !release) return invalid('release is required (option or NEXUS_RELEASE)');
    if (typeof o.status !== 'string' || !STATUSES.includes(o.status)) return invalid('status must be started, succeeded, failed or rolled_back');
    const red = new Redactor(o.redact);
    const body: Record<string, unknown> = { release: red.string(release).slice(0, 200), status: o.status };
    if (o.service !== undefined) { if (typeof o.service !== 'string' || !o.service) return invalid('service must be a non-empty string'); body['service'] = o.service.slice(0, 200); }
    if (o.commitSha !== undefined) { if (typeof o.commitSha !== 'string' || !/^[0-9a-fA-F]{7,64}$/.test(o.commitSha)) return invalid('commitSha must be 7 to 64 hex characters'); body['commit_sha'] = o.commitSha; }
    if (o.repository !== undefined) { if (typeof o.repository !== 'string' || !o.repository) return invalid('repository must be a non-empty string'); body['repository'] = red.string(o.repository).slice(0, 500); }
    if (o.previousRelease !== undefined) { if (typeof o.previousRelease !== 'string' || !o.previousRelease) return invalid('previousRelease must be a non-empty string'); body['previous_release'] = red.string(o.previousRelease).slice(0, 200); }
    if (o.url !== undefined) {
      const u = typeof o.url === 'string' ? red.string(o.url) : '';
      if (!u || u.length > 2000 || !/^https?:\/\//i.test(u)) return invalid('url must be an http(s) URL of at most 2000 characters');
      body['url'] = u;
    }
    if (o.occurredAt !== undefined) {
      const d = o.occurredAt instanceof Date ? o.occurredAt : new Date(o.occurredAt);
      if (Number.isNaN(d.getTime())) return invalid('occurredAt is not a valid date');
      body['occurred_at'] = d.toISOString();
    }
    const now = o.now ?? Date.now;
    const transport = new Transport({
      endpoint: o.endpoint,
      key: o.key,
      timeoutMs: o.timeoutMs ?? 5000,
      maxAttempts: o.maxAttempts ?? 5,
      baseDelayMs: 1000,
      maxDelayMs: 30_000,
      fetchImpl: o.fetch ?? fetch,
      sleep: o.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms))),
      random: o.random ?? Math.random,
      now,
      log: (m) => { try { console.warn(m); } catch { /* never throw */ } },
    });
    const total = typeof o.totalTimeoutMs === 'number' && o.totalTimeoutMs > 0 ? o.totalTimeoutMs : 30_000;
    const r = await transport.post('/api/v1/ingest/deployments', body, idempotencyKey, undefined, now() + total);
    return {
      ok: r.outcome === 'accepted' && !r.rejected,
      outcome: r.outcome,
      ...(r.status !== undefined ? { status: r.status } : {}),
      attempts: r.attempts,
      ...(r.requestId ? { requestId: r.requestId } : {}),
      ...(r.rejectedByCode ? { rejectedByCode: r.rejectedByCode } : {}),
      idempotencyKey,
    };
  } catch (e) {
    return { ok: false, outcome: 'invalid', attempts: 0, idempotencyKey, error: e instanceof Error ? e.message.slice(0, 200) : 'unexpected error' };
  }
}
