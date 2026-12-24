import { gzip } from 'node:zlib';
import { promisify } from 'node:util';

const gzipAsync = promisify(gzip);

export type SendOutcome = 'accepted' | 'dropped' | 'retry_exhausted' | 'paused';
export interface SendResult {
  outcome: SendOutcome;
  status?: number;
  attempts: number;
  rejected?: number;
  /** Per-event rejection counts by server code (202 with rejected entries). Never retried. */
  rejectedByCode?: Record<string, number>;
  requestId?: string;
}

export interface TransportConfig {
  endpoint: string;
  key: string;
  timeoutMs: number;
  maxAttempts: number;
  baseDelayMs: number;
  maxDelayMs: number;
  fetchImpl: typeof fetch;
  sleep: (ms: number) => Promise<void>;
  random: () => number;
  now: () => number;
  log: (msg: string) => void;
}

const GZIP_THRESHOLD = 1024;
const MAX_RETRY_AFTER_MS = 60_000;

/**
 * HTTP delivery with BOUNDED retries (SDK-SPEC 5.2): retry network errors, timeouts, 429 (except quota_exceeded) and 5xx
 * with exponential backoff and full jitter, honoring Retry-After; never retry other 4xx. The Idempotency-Key is reused on
 * every attempt of a batch so the server de-duplicates.
 */
export class Transport {
  private pausedUntil = 0;
  private consecutiveFailedBatches = 0;
  private readonly lastWarn = new Map<string, number>();

  constructor(private readonly cfg: TransportConfig) {}

  isPaused(): boolean { return this.cfg.now() < this.pausedUntil; }

  private warn(msg: string, key = 'general'): void {
    const now = this.cfg.now();
    const last = this.lastWarn.get(key);
    if (last === undefined || now - last >= 60_000) { this.lastWarn.set(key, now); this.cfg.log(msg); } // at most once a minute per key: no log spam
  }

  async send(events: unknown[], idempotencyKey: string, signal?: AbortSignal): Promise<SendResult> {
    return this.post('/api/v1/ingest/events', { schema_version: 1, events }, idempotencyKey, signal);
  }

  /**
   * One JSON POST with the bounded retry policy above. `deadlineAt` (epoch ms, optional) bounds the TOTAL time: no retry is
   * started once the next delay would pass it, and each attempt's timeout is clamped to the remaining budget.
   */
  async post(path: string, payload: unknown, idempotencyKey: string, signal?: AbortSignal, deadlineAt?: number): Promise<SendResult> {
    if (this.isPaused()) return { outcome: 'paused', attempts: 0 };
    const raw = Buffer.from(JSON.stringify(payload));
    const gz = raw.length > GZIP_THRESHOLD;
    const body = gz ? await gzipAsync(raw) : raw;
    const url = `${this.cfg.endpoint.replace(/\/+$/, '')}${path}`;
    let attempts = 0;
    for (;;) {
      attempts++;
      let retryAfterMs: number | undefined;
      let retryable = false;
      const ctl = new AbortController();
      const attemptTimeout = deadlineAt === undefined ? this.cfg.timeoutMs : Math.max(1, Math.min(this.cfg.timeoutMs, deadlineAt - this.cfg.now()));
      const timer = setTimeout(() => ctl.abort(), attemptTimeout);
      const onAbort = () => ctl.abort();
      signal?.addEventListener('abort', onAbort, { once: true });
      try {
        const res = await this.cfg.fetchImpl(url, {
          method: 'POST',
          headers: {
            authorization: `Bearer ${this.cfg.key}`,
            'content-type': 'application/json',
            'idempotency-key': idempotencyKey,
            ...(gz ? { 'content-encoding': 'gzip' } : {}),
          },
          body,
          signal: ctl.signal,
        });
        const text = await res.text().catch(() => '');
        const parsed = safeJson(text);
        if (res.status === 202 || res.status === 200) {
          this.consecutiveFailedBatches = 0;
          const entries = Array.isArray(parsed?.rejected) ? parsed.rejected : [];
          const rejected = entries.length;
          const rejectedByCode: Record<string, number> = {};
          const firstMessage: Record<string, string> = {};
          for (const e of entries) {
            const code = typeof (e as { code?: unknown })?.code === 'string' ? (e as { code: string }).code.slice(0, 64) : 'unknown';
            rejectedByCode[code] = (rejectedByCode[code] ?? 0) + 1;
            const m = (e as { message?: unknown })?.message;
            if (firstMessage[code] === undefined && typeof m === 'string') firstMessage[code] = m.slice(0, 200);
          }
          for (const code of Object.keys(rejectedByCode)) this.warn(`nexus: ${rejectedByCode[code]} event(s) rejected by the server with code ${code}${firstMessage[code] ? ` (${firstMessage[code]})` : ''}; not retried`, `rejected:${code}`);
          return { outcome: 'accepted', status: res.status, attempts, rejected, ...(rejected ? { rejectedByCode } : {}), requestId: typeof parsed?.request_id === 'string' ? parsed.request_id : undefined };
        }
        if (res.status === 401 || res.status === 403) {
          this.pausedUntil = this.cfg.now() + 5 * 60_000;
          this.warn(`nexus: credential rejected (${res.status}); pausing delivery for 5 minutes`);
          return { outcome: 'dropped', status: res.status, attempts };
        }
        if (res.status === 429) {
          if (parsed?.code === 'quota_exceeded') { this.warn('nexus: quota exceeded; dropping batch'); return { outcome: 'dropped', status: 429, attempts }; }
          retryable = true;
          retryAfterMs = parseRetryAfter(res.headers.get('retry-after'));
        } else if (res.status >= 500) {
          retryable = true;
          retryAfterMs = parseRetryAfter(res.headers.get('retry-after'));
        } else {
          this.warn(`nexus: batch rejected with ${res.status}; dropping`);
          return { outcome: 'dropped', status: res.status, attempts };
        }
      } catch {
        if (signal?.aborted) return { outcome: 'dropped', attempts };
        retryable = true; // network error or timeout
      } finally {
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
      }
      if (!retryable || attempts >= this.cfg.maxAttempts) {
        this.consecutiveFailedBatches++;
        if (this.consecutiveFailedBatches >= 5) { this.pausedUntil = this.cfg.now() + 30_000; this.warn('nexus: repeated delivery failures; pausing for 30 seconds'); }
        return { outcome: 'retry_exhausted', attempts };
      }
      const backoff = this.cfg.random() * Math.min(this.cfg.maxDelayMs, this.cfg.baseDelayMs * 2 ** (attempts - 1));
      const delay = retryAfterMs !== undefined ? Math.min(retryAfterMs, MAX_RETRY_AFTER_MS) : backoff;
      if (deadlineAt !== undefined && this.cfg.now() + delay >= deadlineAt) return { outcome: 'retry_exhausted', attempts };
      await this.cfg.sleep(delay);
      if (signal?.aborted) return { outcome: 'dropped', attempts };
    }
  }
}

function safeJson(text: string): { rejected?: unknown[]; request_id?: unknown; code?: unknown } | undefined {
  try { const v = JSON.parse(text); return v && typeof v === 'object' ? v : undefined; } catch { return undefined; }
}

function parseRetryAfter(h: string | null): number | undefined {
  if (!h) return undefined;
  const s = Number(h);
  return Number.isFinite(s) && s >= 0 ? s * 1000 : undefined;
}
