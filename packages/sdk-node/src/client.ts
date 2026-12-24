import { parseV8Stack, type Frame } from './stack.js';
import { Redactor, type RedactOptions } from './redact.js';
import { Transport } from './transport.js';
import { uuidv7 } from './uuid.js';

export const SDK_NAME = '@nexus-monitor/node';
export const SDK_VERSION = '0.1.0';

export type Severity = 'debug' | 'info' | 'warn' | 'error' | 'fatal';

const FATAL_SETTLE_MS = 250;

export interface InitOptions {
  /** Project API key (Bearer credential). Identity (organization, project, environment) comes from it, never from the payload. */
  key: string;
  /** Base URL of the NEXUS API. */
  endpoint: string;
  service: string;
  serviceVersion?: string;
  release?: string;
  /** Used to make stack paths relative. Defaults to process.cwd(). */
  rootDir?: string;
  /** Opt-in: capture uncaughtException / unhandledRejection and preserve Node's crash semantics. */
  captureUncaught?: boolean;
  onFatal?: 'exit' | 'none';
  redact?: RedactOptions;
  /** Runs after redaction, for EXCEPTION events only (unchanged contract). Return null to drop. */
  beforeSend?: (event: ExceptionEnvelope) => ExceptionEnvelope | null;
  /** Runs after redaction, for log, metric and deployment events. Return null to drop. */
  beforeSendEvent?: (event: LogEnvelope | MetricEnvelope | DeploymentEnvelope) => LogEnvelope | MetricEnvelope | DeploymentEnvelope | null;
  maxQueueEvents?: number;
  maxQueueBytes?: number;
  flushIntervalMs?: number;
  maxBatchEvents?: number;
  requestTimeoutMs?: number;
  maxAttempts?: number;
  debug?: boolean;
  /** Test hooks (not part of the public contract). */
  fetch?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  random?: () => number;
  now?: () => number;
}

export interface CaptureContext {
  attributes?: Record<string, unknown>;
  severity?: Severity;
  handled?: boolean;
  fingerprint?: string[];
  traceId?: string;
  spanId?: string;
}

export interface ExceptionEnvelope {
  schema_version: 1;
  event_id: string;
  event_type: 'exception';
  occurred_at: string;
  service: { name: string; version?: string };
  release?: string;
  trace_id?: string;
  span_id?: string;
  severity: Severity;
  payload: { type: string; message: string; handled: boolean; stacktrace?: { frames: Frame[] }; fingerprint?: string[] };
  attributes?: Record<string, string | number | boolean>;
  sdk: { name: string; version: string };
}

export interface LogOptions { attributes?: Record<string, unknown>; body?: Record<string, unknown>; logger?: string; traceId?: string; spanId?: string }
export interface MetricOptions { unit?: string; attributes?: Record<string, unknown> }
export type DeploymentStatus = 'started' | 'succeeded' | 'failed' | 'rolled_back';
export interface DeploymentOptions { release?: string; status: DeploymentStatus; commitSha?: string; repository?: string; previousRelease?: string; url?: string; attributes?: Record<string, unknown> }

interface EnvelopeBase {
  schema_version: 1;
  event_id: string;
  occurred_at: string;
  service: { name: string; version?: string };
  release?: string;
  trace_id?: string;
  span_id?: string;
  attributes?: Record<string, string | number | boolean>;
  sdk: { name: string; version: string };
}
export interface LogEnvelope extends EnvelopeBase { event_type: 'log'; severity: Severity; payload: { message: string; body?: Record<string, unknown>; logger?: string } }
export interface MetricEnvelope extends EnvelopeBase { event_type: 'metric'; payload: { name: string; kind: 'gauge' | 'sum_delta'; value: number; unit?: string } }
export interface DeploymentEnvelope extends EnvelopeBase { event_type: 'deployment'; payload: { release: string; status: DeploymentStatus; commit_sha?: string; repository?: string; previous_release?: string; url?: string } }
export type SdkEnvelope = ExceptionEnvelope | LogEnvelope | MetricEnvelope | DeploymentEnvelope;

export interface SdkStats {
  captured: number; queued: number; sent: number; dropped: number; failedBatches: number; rateLimited: number;
  /** Events the server rejected per event (202 with rejected entries), never retried. */
  rejected: number;
  rejectedByCode: Record<string, number>;
  /** Why events were dropped client side: invalid_argument, rate_limited, queue_overflow, event_too_large, delivery_failed, internal_error. */
  droppedByReason: Record<string, number>;
}

const MAX_MESSAGE = 8 * 1024;
const MAX_EVENT_BYTES = 64 * 1024;
const MAX_ATTR_KEYS = 64;
const MAX_ATTR_VALUE = 4 * 1024;
const MAX_CAUSE_CHAIN = 4 * 1024;
const MAX_CAPTURES_PER_SECOND = 100;
const TRACE_ID = /^[0-9a-f]{32}$/;
const SPAN_ID = /^[0-9a-f]{16}$/;

interface Queued { event: SdkEnvelope; bytes: number }

const LOG_LEVELS: readonly string[] = ['debug', 'info', 'warn', 'error', 'fatal'];
const DEPLOY_STATUSES: readonly string[] = ['started', 'succeeded', 'failed', 'rolled_back'];
const COMMIT_SHA = /^[0-9a-fA-F]{7,64}$/;
const HTTP_URL = /^https?:\/\//i;
const MAX_METRIC_NAME = 200;
const MAX_UNIT = 50;
const MAX_LOGGER = 200;
const MAX_REPO = 500;
const MAX_RELEASE = 200;
const MAX_URL = 2000;
const WARN_INTERVAL_MS = 60_000;

export class NexusClient {
  private readonly queue: Queued[] = [];
  private queueBytes = 0;
  private readonly transport: Transport;
  private readonly redactor: Redactor;
  private readonly o: Required<Pick<InitOptions, 'maxQueueEvents' | 'maxQueueBytes' | 'flushIntervalMs' | 'maxBatchEvents'>> & InitOptions;
  private draining: Promise<void> | null = null;
  private timer: NodeJS.Timeout | null = null;
  private closed = false;
  private readonly abort = new AbortController();
  private droppedSinceLastEvent = 0;
  private readonly windows = new Map<string, { start: number; count: number }>();
  private readonly lastArgWarn = new Map<string, number>();
  private readonly now: () => number;
  readonly counters: SdkStats = { captured: 0, queued: 0, sent: 0, dropped: 0, failedBatches: 0, rateLimited: 0, rejected: 0, rejectedByCode: {}, droppedByReason: {} };
  private handlers: { uncaught?: (e: unknown) => void; rejection?: (r: unknown) => void } = {};

  constructor(options: InitOptions) {
    this.o = { maxQueueEvents: 1000, maxQueueBytes: 5 * 1024 * 1024, flushIntervalMs: 5000, maxBatchEvents: 100, ...options };
    if (!this.o.release) { const env = readEnvRelease(); if (env) this.o.release = env; }
    this.now = options.now ?? Date.now;
    this.redactor = new Redactor(options.redact);
    this.transport = new Transport({
      endpoint: options.endpoint,
      key: options.key,
      timeoutMs: options.requestTimeoutMs ?? 5000,
      maxAttempts: options.maxAttempts ?? 5,
      baseDelayMs: 1000,
      maxDelayMs: 30_000,
      fetchImpl: options.fetch ?? fetch,
      sleep: options.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms))),
      random: options.random ?? Math.random,
      now: this.now,
      log: (m) => { try { console.warn(m); } catch { /* never throw */ } },
    });
    if (options.captureUncaught) this.installHandlers();
  }

  /** O(1) enqueue. NEVER throws, NEVER awaits the network. */
  captureException(error: unknown, ctx: CaptureContext = {}): void {
    try {
      if (this.closed) return;
      if (!this.admit('exception')) return;
      this.counters.captured++;
      let event = this.build(error, ctx);
      if (this.o.beforeSend) { const r = this.o.beforeSend(event); if (!r) return; event = r; }
      this.enqueue(event);
    } catch (e) {
      this.drop('internal_error');
      if (this.o.debug) { try { console.warn('nexus: capture failed', e); } catch { /* ignore */ } }
    }
  }

  /** Per-kind rate guard (100 captures per second per kind). Excess is dropped and counted. */
  private admit(kind: string): boolean {
    const t = this.now();
    let w = this.windows.get(kind);
    if (!w) { w = { start: 0, count: 0 }; this.windows.set(kind, w); }
    if (t - w.start >= 1000) { w.start = t; w.count = 0; }
    if (++w.count > MAX_CAPTURES_PER_SECOND) { this.counters.rateLimited++; this.drop('rate_limited'); return false; }
    return true;
  }

  private drop(reason: string, n = 1): void {
    this.counters.dropped += n;
    this.counters.droppedByReason[reason] = (this.counters.droppedByReason[reason] ?? 0) + n;
  }

  /** Invalid arguments: drop, count, and warn at most once a minute per API (never throws, never spams the host). */
  private invalid(api: string, why: string): void {
    this.drop('invalid_argument');
    try {
      const t = this.now();
      const last = this.lastArgWarn.get(api);
      if (last === undefined || t - last >= WARN_INTERVAL_MS) { this.lastArgWarn.set(api, t); console.warn(`nexus: ${api} dropped an invalid call (${why})`); }
    } catch { /* never throw */ }
  }

  /** Invalid OPTIONAL field: the field is omitted, the event is kept. Warned like invalid(), not counted as a dropped event. */
  private badField(api: string, why: string): void {
    try {
      const t = this.now();
      const key = `${api}:field`;
      const last = this.lastArgWarn.get(key);
      if (last === undefined || t - last >= WARN_INTERVAL_MS) { this.lastArgWarn.set(key, t); console.warn(`nexus: ${api} ignored an invalid option (${why})`); }
    } catch { /* never throw */ }
  }

  private base(): { schema_version: 1; event_id: string; occurred_at: string; service: { name: string; version?: string } } {
    return {
      schema_version: 1,
      event_id: uuidv7(this.now()),
      occurred_at: new Date(this.now()).toISOString(),
      service: { name: this.o.service, ...(this.o.serviceVersion ? { version: this.o.serviceVersion } : {}) },
    };
  }

  private finish(event: LogEnvelope | MetricEnvelope | DeploymentEnvelope): void {
    let e: LogEnvelope | MetricEnvelope | DeploymentEnvelope = event;
    if (this.o.beforeSendEvent) { const r = this.o.beforeSendEvent(e); if (!r) return; e = r; }
    this.enqueue(e);
  }

  /** Structured log event. O(1) enqueue; never throws; invalid input (bad level, non-string message) is dropped and counted. */
  captureLog(level: Severity, message: string, opts: LogOptions = {}): void {
    try {
      if (this.closed) return;
      if (typeof level !== 'string' || !LOG_LEVELS.includes(level)) return this.invalid('captureLog', 'level must be debug, info, warn, error or fatal');
      if (typeof message !== 'string') return this.invalid('captureLog', 'message must be a string');
      if (!this.admit('log')) return;
      this.counters.captured++;
      const o = (opts && typeof opts === 'object' ? opts : {}) as LogOptions;
      const payload: LogEnvelope['payload'] = { message: truncateBytes(this.redactor.string(message), MAX_MESSAGE) };
      const logger = o.logger;
      if (typeof logger === 'string' && logger) payload.logger = this.redactor.string(logger).slice(0, MAX_LOGGER);
      else if (logger !== undefined) this.badField('captureLog', 'logger must be a non-empty string');
      const body = o.body;
      if (body !== undefined) {
        if (body !== null && typeof body === 'object' && !Array.isArray(body)) { const rb = this.redactor.value(body); if (rb !== null && typeof rb === 'object' && !Array.isArray(rb)) payload.body = rb as Record<string, unknown>; else this.badField('captureLog', 'body is unreadable'); }
        else this.badField('captureLog', 'body must be a plain object');
      }
      const traceId = o.traceId; const spanId = o.spanId;
      const event: LogEnvelope = {
        ...this.base(),
        event_type: 'log',
        ...(this.o.release ? { release: this.o.release } : {}),
        ...(typeof traceId === 'string' && TRACE_ID.test(traceId) ? { trace_id: traceId } : {}),
        ...(typeof spanId === 'string' && SPAN_ID.test(spanId) ? { span_id: spanId } : {}),
        severity: level,
        payload,
        attributes: this.attributes(o.attributes),
        sdk: { name: SDK_NAME, version: SDK_VERSION },
      };
      this.finish(event);
    } catch (e) {
      this.drop('internal_error');
      if (this.o.debug) { try { console.warn('nexus: captureLog failed', e); } catch { /* ignore */ } }
    }
  }

  /** Gauge metric (latest value of a quantity). */
  gauge(name: string, value: number, opts: MetricOptions = {}): void { this.metric('gauge', 'gauge', name, value, opts); }

  /** Delta counter metric (sum_delta): `delta` is the amount to add, not a running total. */
  count(name: string, delta: number, opts: MetricOptions = {}): void { this.metric('count', 'sum_delta', name, delta, opts); }

  private metric(api: 'gauge' | 'count', kind: 'gauge' | 'sum_delta', name: unknown, value: unknown, opts: MetricOptions): void {
    try {
      if (this.closed) return;
      if (typeof name !== 'string' || !name || name.length > MAX_METRIC_NAME) return this.invalid(api, `name must be a non-empty string of at most ${MAX_METRIC_NAME} characters`);
      if (typeof value !== 'number' || !Number.isFinite(value)) return this.invalid(api, 'value must be a finite number');
      if (!this.admit('metric')) return;
      this.counters.captured++;
      const o = (opts && typeof opts === 'object' ? opts : {}) as MetricOptions;
      const payload: MetricEnvelope['payload'] = { name, kind, value };
      if (typeof o.unit === 'string' && o.unit && o.unit.length <= MAX_UNIT) payload.unit = o.unit;
      else if (o.unit !== undefined) this.badField(api, `unit must be a non-empty string of at most ${MAX_UNIT} characters`);
      const event: MetricEnvelope = {
        ...this.base(),
        event_type: 'metric',
        ...(this.o.release ? { release: this.o.release } : {}),
        payload,
        attributes: this.attributes(o.attributes),
        sdk: { name: SDK_NAME, version: SDK_VERSION },
      };
      this.finish(event);
    } catch (e) {
      this.drop('internal_error');
      if (this.o.debug) { try { console.warn(`nexus: ${api} failed`, e); } catch { /* ignore */ } }
    }
  }

  /**
   * Deployment marker. `release` defaults to the configured release (init option or NEXUS_RELEASE). Returns true when the event
   * was queued; false when it was dropped (missing release, invalid status, ...): it never throws. In a CI script call
   * `await client.flush()` (or `close()`) before the process exits, or use postDeployment().
   */
  recordDeployment(opts: DeploymentOptions): boolean {
    try {
      if (this.closed) return false;
      if (!opts || typeof opts !== 'object') { this.invalid('recordDeployment', 'options are required'); return false; }
      const release = opts.release ?? this.o.release;
      if (typeof release !== 'string' || !release) { this.invalid('recordDeployment', 'no release: pass one or configure init({ release }) / NEXUS_RELEASE'); return false; }
      if (typeof opts.status !== 'string' || !DEPLOY_STATUSES.includes(opts.status)) { this.invalid('recordDeployment', 'status must be started, succeeded, failed or rolled_back'); return false; }
      this.counters.captured++;
      const payload: DeploymentEnvelope['payload'] = { release: this.redactor.string(release).slice(0, MAX_RELEASE), status: opts.status };
      if (opts.commitSha !== undefined) { if (typeof opts.commitSha === 'string' && COMMIT_SHA.test(opts.commitSha)) payload.commit_sha = opts.commitSha; else this.badField('recordDeployment', 'commitSha must be 7 to 64 hex characters'); }
      if (opts.repository !== undefined) { if (typeof opts.repository === 'string' && opts.repository) payload.repository = this.redactor.string(opts.repository).slice(0, MAX_REPO); else this.badField('recordDeployment', 'repository must be a non-empty string'); }
      if (opts.previousRelease !== undefined) { if (typeof opts.previousRelease === 'string' && opts.previousRelease) payload.previous_release = this.redactor.string(opts.previousRelease).slice(0, MAX_RELEASE); else this.badField('recordDeployment', 'previousRelease must be a non-empty string'); }
      if (opts.url !== undefined) {
        const u = typeof opts.url === 'string' ? this.redactor.string(opts.url) : '';
        if (u && u.length <= MAX_URL && HTTP_URL.test(u)) payload.url = u; else this.badField('recordDeployment', 'url must be an http(s) URL of at most 2000 characters');
      }
      const event: DeploymentEnvelope = {
        ...this.base(),
        event_type: 'deployment',
        release: payload.release,
        payload,
        attributes: this.attributes(opts.attributes),
        sdk: { name: SDK_NAME, version: SDK_VERSION },
      };
      this.finish(event);
      return true;
    } catch (e) {
      this.drop('internal_error');
      if (this.o.debug) { try { console.warn('nexus: recordDeployment failed', e); } catch { /* ignore */ } }
      return false;
    }
  }

  private build(error: unknown, ctx: CaptureContext): ExceptionEnvelope {
    const isErr = error instanceof Error || (typeof error === 'object' && error !== null && 'message' in error && 'name' in error);
    const err = error as { name?: unknown; message?: unknown; stack?: unknown; cause?: unknown; errors?: unknown };
    const type = isErr && typeof err.name === 'string' && err.name ? err.name : 'NonErrorThrown';
    let message = this.redactor.string(isErr ? String(err.message ?? '') : safeString(error));
    if (message.length > MAX_MESSAGE) message = message.slice(0, MAX_MESSAGE);
    const frames = isErr ? parseV8Stack(err.stack, { rootDir: this.o.rootDir ?? process.cwd() }) : [];
    const attrs = this.attributes(ctx.attributes);
    const chain = isErr ? causeChain(err.cause) : '';
    if (chain) attrs['cause_chain'] = this.redactor.string(chain).slice(0, MAX_CAUSE_CHAIN);
    if (isErr && Array.isArray(err.errors)) attrs['aggregate_messages'] = this.redactor.string(err.errors.slice(0, 20).map((e) => safeString(e instanceof Error ? e.message : e)).join(' | ')).slice(0, MAX_CAUSE_CHAIN);
    const event: ExceptionEnvelope = {
      schema_version: 1,
      event_id: uuidv7(this.now()),
      event_type: 'exception',
      occurred_at: new Date(this.now()).toISOString(),
      service: { name: this.o.service, ...(this.o.serviceVersion ? { version: this.o.serviceVersion } : {}) },
      ...(this.o.release ? { release: this.o.release } : {}),
      ...(ctx.traceId && TRACE_ID.test(ctx.traceId) ? { trace_id: ctx.traceId } : {}),
      ...(ctx.spanId && SPAN_ID.test(ctx.spanId) ? { span_id: ctx.spanId } : {}),
      severity: ctx.severity ?? 'error',
      payload: { type, message, handled: ctx.handled ?? true, ...(frames.length ? { stacktrace: { frames } } : {}), ...(ctx.fingerprint?.length ? { fingerprint: ctx.fingerprint.map(String) } : {}) },
      attributes: attrs,
      sdk: { name: SDK_NAME, version: SDK_VERSION },
    };
    return event;
  }

  private attributes(input: Record<string, unknown> | undefined): Record<string, string | number | boolean> {
    const out: Record<string, string | number | boolean> = {};
    if (!input || typeof input !== 'object') return out;
    const red = this.redactor.value(input) as Record<string, unknown>;
    if (red === null || typeof red !== 'object') return out; // hostile input redacted to a marker string: no attributes
    for (const key of Object.keys(red).slice(0, MAX_ATTR_KEYS)) {
      const v = red[key];
      const k = key.slice(0, 128);
      if (typeof v === 'string') out[k] = v.slice(0, MAX_ATTR_VALUE);
      else if (typeof v === 'number') out[k] = Number.isFinite(v) ? v : String(v);
      else if (typeof v === 'boolean') out[k] = v;
      else if (v !== null && v !== undefined) out[k] = safeString(v).slice(0, MAX_ATTR_VALUE);
    }
    return out;
  }

  private enqueue(event: SdkEnvelope): void {
    let json = JSON.stringify(event);
    if (json.length > MAX_EVENT_BYTES) { // trim before giving up: frames (exception) or body (log) first, then attributes
      if (event.event_type === 'exception') {
        event.payload.stacktrace = event.payload.stacktrace ? { frames: event.payload.stacktrace.frames.slice(0, 20) } : undefined;
        if (!event.payload.stacktrace) delete event.payload.stacktrace;
      } else if (event.event_type === 'log') delete event.payload.body;
      json = JSON.stringify(event);
      if (json.length > MAX_EVENT_BYTES) { event.attributes = {}; json = JSON.stringify(event); }
      if (json.length > MAX_EVENT_BYTES) { this.drop('event_too_large'); this.droppedSinceLastEvent++; return; }
    }
    const bytes = json.length;
    this.queue.push({ event, bytes });
    this.queueBytes += bytes;
    while (this.queue.length > this.o.maxQueueEvents || this.queueBytes > this.o.maxQueueBytes) { // drop the OLDEST: recent events matter most in an incident
      const old = this.queue.shift();
      if (!old) break;
      this.queueBytes -= old.bytes;
      this.drop('queue_overflow');
      this.droppedSinceLastEvent++;
    }
    this.counters.queued = this.queue.length;
    if (this.queue.length >= this.o.maxBatchEvents) this.kick();
    else this.armTimer();
  }

  private armTimer(): void {
    if (this.timer || this.closed) return;
    this.timer = setTimeout(() => { this.timer = null; this.kick(); }, this.o.flushIntervalMs);
    this.timer.unref(); // never keep the host process alive
  }

  private kick(): void {
    if (this.draining || this.closed) return;
    this.draining = this.drainLoop().catch(() => undefined).finally(() => { this.draining = null; if (this.queue.length >= this.o.maxBatchEvents && !this.transport.isPaused()) this.kick(); });
  }

  private async drainLoop(): Promise<void> {
    while (this.queue.length && !this.closed && !this.transport.isPaused()) {
      const batch = this.queue.splice(0, this.o.maxBatchEvents);
      for (const b of batch) this.queueBytes -= b.bytes;
      this.counters.queued = this.queue.length;
      // Drop report (decision recorded in SDK-SPEC 5.1): the count rides as the nexus.sdk.dropped attribute on the first event of the
      // next batch, whatever its type, so it works even where log events are not enabled server side.
      if (this.droppedSinceLastEvent && batch[0]) {
        batch[0].event.attributes = { ...(batch[0].event.attributes ?? {}), 'nexus.sdk.dropped': this.droppedSinceLastEvent };
        this.droppedSinceLastEvent = 0;
      }
      const r = await this.transport.send(batch.map((b) => b.event), uuidv7(this.now()), this.abort.signal);
      if (r.outcome === 'accepted') {
        this.counters.sent += batch.length;
        if (r.rejected) {
          this.counters.rejected += r.rejected;
          for (const [code, n] of Object.entries(r.rejectedByCode ?? {})) this.counters.rejectedByCode[code] = (this.counters.rejectedByCode[code] ?? 0) + n;
        }
      } else { this.drop('delivery_failed', batch.length); this.counters.failedBatches++; }
    }
  }

  /** Resolves true when the queue drained; false on timeout (or when delivery is paused). Never throws. */
  async flush(timeoutMs = 5000): Promise<boolean> {
    try {
      if (this.timer) { clearTimeout(this.timer); this.timer = null; }
      this.kick();
      const deadline = this.now() + timeoutMs;
      const idle = async () => { while ((this.queue.length || this.draining) && !this.transport.isPaused()) { if (this.draining) await this.draining; else this.kick(); } };
      const timedOut = await Promise.race([idle().then(() => false), new Promise<boolean>((r) => { const t = setTimeout(() => r(true), Math.max(0, deadline - this.now())); t.unref(); })]);
      return !timedOut && this.queue.length === 0 && !this.draining;
    } catch { return false; }
  }

  async close(timeoutMs = 5000): Promise<boolean> {
    const ok = await this.flush(timeoutMs);
    this.closed = true;
    this.abort.abort();
    if (this.timer) { clearTimeout(this.timer); this.timer = null; }
    this.removeHandlers();
    return ok;
  }

  stats(): SdkStats { return { ...this.counters, queued: this.queue.length, rejectedByCode: { ...this.counters.rejectedByCode }, droppedByReason: { ...this.counters.droppedByReason } }; }

  // --- opt-in fatal handlers: capture, flush within a bound, then preserve Node's default crash semantics -------------------
  private installHandlers(): void {
    const onFatal = this.o.onFatal ?? 'exit';
    const finish = (err: unknown) => {
      void this.flush(2000).finally(() => {
        if (onFatal === 'exit' && process.listenerCount('uncaughtException') <= 1) {
          // Hand the error back to Node's own fatal path (stack on stderr, exit code 1) after a short settle delay.
          // Node 24 on Windows aborts with a libuv assertion (exit code 0xC0000409 instead of 1) when the process exits within
          // roughly 50-100 ms of a completed fetch on a reused keep-alive socket. Reproduced WITHOUT this SDK (two plain fetch
          // calls then process.exit); a 100 ms pause avoids it, so we wait 250 ms. The delay only applies while the app is crashing.
          setTimeout(() => {
            this.removeHandlers();
            process.exitCode = 1;
            throw err;
          }, FATAL_SETTLE_MS);
        }
      });
    };
    this.handlers.uncaught = (err) => {
      if (!(err as { __nexusCaptured?: boolean })?.__nexusCaptured) this.captureException(err, { severity: 'fatal', handled: false });
      finish(err);
    };
    this.handlers.rejection = (reason) => {
      const err = reason instanceof Error ? reason : new Error(`Unhandled rejection: ${safeString(reason)}`);
      (err as { __nexusCaptured?: boolean }).__nexusCaptured = true;
      this.captureException(err, { severity: 'fatal', handled: false });
      // Adding an 'unhandledRejection' listener suppresses Node's default throw: re-raise when nobody else listens.
      if (process.listenerCount('unhandledRejection') <= 1) process.nextTick(() => { throw err; });
    };
    process.on('uncaughtException', this.handlers.uncaught);
    process.on('unhandledRejection', this.handlers.rejection);
  }

  private removeHandlers(): void {
    if (this.handlers.uncaught) process.off('uncaughtException', this.handlers.uncaught);
    if (this.handlers.rejection) process.off('unhandledRejection', this.handlers.rejection);
    this.handlers = {};
  }
}

function readEnvRelease(): string | undefined {
  try { const v = process.env['NEXUS_RELEASE']; return v && v.trim() ? v.trim() : undefined; } catch { return undefined; }
}

/** Truncates to at most `max` UTF-8 bytes without leaving a broken trailing character. */
function truncateBytes(s: string, max: number): string {
  if (s.length * 3 <= max || Buffer.byteLength(s) <= max) return s;
  let out = Buffer.from(s).subarray(0, max).toString('utf8');
  if (out.endsWith('\uFFFD')) out = out.slice(0, -1);
  return out;
}

function safeString(v: unknown): string {
  try { if (typeof v === 'string') return v; if (v === undefined) return 'undefined'; const s = JSON.stringify(v); return s === undefined ? String(v) : s; } catch { try { return String(v); } catch { return '[Unprintable]'; } }
}

function causeChain(cause: unknown): string {
  const parts: string[] = [];
  let c: unknown = cause;
  for (let i = 0; i < 5 && c; i++) {
    const e = c as { name?: unknown; message?: unknown; cause?: unknown };
    parts.push(`${typeof e.name === 'string' ? e.name : 'Error'}: ${safeString(e.message ?? c)}`);
    c = e.cause;
  }
  return parts.join(' <- ');
}
