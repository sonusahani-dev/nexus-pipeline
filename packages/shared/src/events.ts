// Event types beyond exceptions (task 3.2; SDK-SPEC 2.2 and 2.3): log, metric and deployment envelopes, the type-dispatching
// normalizer used at acceptance, and the stored shapes persisted in ingest_requests.payload.
//
// Compatibility contract (ADR-004 3.2, SDK-SPEC 2.2):
//  - Exception events keep their exact wire format and their normalized shape (normalizeException is unchanged).
//  - Events already persisted in the inbox by an older server have NO `eventType`: they are exceptions. storedEventType() encodes that rule.
//  - Tenancy fields are never part of any schema: identity comes from the credential (findTenancyFields rejects mismatches).
import { z } from 'zod';
import { LIMITS } from './limits.js';
import {
  ExceptionEnvelopeSchema, bytes, boundAttributes, normalizeException, truncateBytes,
  type EventFlag, type NormalizedException, type Rejection,
} from './envelope.js';
import { scrubAttributes, scrubString, scrubValue, stripControlChars, withRedactedFlag } from './scrub.js';

export const EVENT_TYPES = ['exception', 'log', 'metric', 'deployment'] as const;
export type EventType = (typeof EVENT_TYPES)[number];
export const isEventType = (v: unknown): v is EventType => typeof v === 'string' && (EVENT_TYPES as readonly string[]).includes(v);

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const common = {
  schema_version: z.literal(1),
  event_id: z.string().regex(UUID),
  occurred_at: z.iso.datetime({ offset: true }),
  service: z.object({ name: z.string().min(1).max(200), version: z.string().max(200).optional(), instance_id: z.string().max(200).optional() }),
  release: z.string().max(200).optional(),
  trace_id: z.string().regex(/^[0-9a-f]{32}$/).optional(),
  span_id: z.string().regex(/^[0-9a-f]{16}$/).optional(),
  attributes: z.record(z.string(), z.unknown()).optional(),
  sdk: z.object({ name: z.string().max(100), version: z.string().max(50) }).optional(),
};
const severity = z.enum(['debug', 'info', 'warn', 'error', 'fatal']);

export const LogEnvelopeSchema = z.object({
  ...common,
  event_type: z.literal('log'),
  severity,
  payload: z.object({ message: z.string(), body: z.record(z.string(), z.unknown()).optional(), logger: z.string().max(200).optional() }),
});

export const MetricEnvelopeSchema = z.object({
  ...common,
  event_type: z.literal('metric'),
  severity: severity.optional(),
  payload: z.object({ name: z.string().min(1).max(200), kind: z.enum(['gauge', 'sum_delta']), value: z.number().refine(Number.isFinite, 'value must be finite'), unit: z.string().max(50).optional() }),
});

export const DeploymentEnvelopeSchema = z.object({
  ...common,
  event_type: z.literal('deployment'),
  severity: severity.optional(),
  payload: z.object({
    release: z.string().min(1).max(128),
    status: z.enum(['started', 'succeeded', 'failed', 'rolled_back']),
    commit_sha: z.string().regex(/^[0-9a-f]{7,64}$/i).optional(),
    repository: z.string().max(256).optional(),
    previous_release: z.string().max(128).optional(),
    url: z.string().max(2048).refine((u) => /^https?:\/\//i.test(u), 'url must be http(s)').optional(),
  }),
});

export const EventEnvelopeSchema = z.discriminatedUnion('event_type', [ExceptionEnvelopeSchema, LogEnvelopeSchema, MetricEnvelopeSchema, DeploymentEnvelopeSchema]);
export type EventEnvelope = z.infer<typeof EventEnvelopeSchema>;

interface Common { eventId: string; occurredAt: Date; service: string; serviceVersion?: string; release?: string; traceId?: string; spanId?: string; attributes: Record<string, string | number | boolean>; flags: EventFlag[] }
export interface NormalizedLog extends Common { severity: 'debug' | 'info' | 'warn' | 'error' | 'fatal'; message: string; body?: Record<string, unknown>; logger?: string }
export interface NormalizedMetric extends Common { severity?: 'debug' | 'info' | 'warn' | 'error' | 'fatal'; name: string; kind: 'gauge' | 'sum_delta'; value: number; unit?: string }
export interface NormalizedDeployment extends Common {
  severity?: 'debug' | 'info' | 'warn' | 'error' | 'fatal';
  deployment: { release: string; status: 'started' | 'succeeded' | 'failed' | 'rolled_back'; commitSha?: string; repository?: string; previousRelease?: string; url?: string };
}

/** A normalized event tagged with its type. */
export type NormalizedEvent =
  | ({ eventType: 'exception' } & NormalizedException)
  | ({ eventType: 'log' } & NormalizedLog)
  | ({ eventType: 'metric' } & NormalizedMetric)
  | ({ eventType: 'deployment' } & NormalizedDeployment);

/** The shape persisted in ingest_requests.payload.events: `occurredAt` is the effective timestamp fixed at acceptance (ADR-004 4.1). */
export type StoredAnyEvent = NormalizedEvent extends infer E ? (E extends { occurredAt: Date } ? Omit<E, 'occurredAt'> & { occurredAt: string } : never) : never;
export type StoredOf<T extends EventType> = Extract<StoredAnyEvent, { eventType: T }>;

/** Events persisted before task 3.2 carry no `eventType`: they are exceptions. */
export const storedEventType = (e: { eventType?: unknown }): EventType => (e.eventType === undefined ? 'exception' : isEventType(e.eventType) ? e.eventType : (() => { throw new TypeError(`unknown stored event type ${String(e.eventType)}`); })());

export type NormalizeResult = { ok: true; event: NormalizedEvent } | { ok: false; rejection: Rejection };

const reject = (code: Rejection['code'], message: string): NormalizeResult => ({ ok: false, rejection: { code, message } });
const issueOf = (e: z.ZodError): string => { const i = e.issues[0]; return `${i?.path.join('.') || 'event'}: ${i?.message ?? 'invalid'}`; };

function depthLimited(v: unknown, depth: number): unknown {
  if (v === null || typeof v !== 'object') return typeof v === 'number' && !Number.isFinite(v) ? null : v;
  if (depth >= LIMITS.maxLogBodyDepth) return '[depth limit]';
  if (Array.isArray(v)) return v.map((x) => depthLimited(x, depth + 1));
  const out: Record<string, unknown> = {};
  for (const [k, x] of Object.entries(v as Record<string, unknown>)) out[k] = depthLimited(x, depth + 1);
  return out;
}

/**
 * Validates one raw event of ANY supported type and applies the documented bounds. Missing `event_type` is `schema_invalid`; an
 * unknown value (for example the reserved `span`) is `unsupported_event_type`. Whether a recognized type is currently ENABLED on
 * this server (a writer is registered) is the caller's decision (ingest), not this pure function's.
 */
export function normalizeEvent(raw: unknown): NormalizeResult {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return reject('schema_invalid', 'event: must be an object');
  const t = (raw as { event_type?: unknown }).event_type;
  if (t === undefined) return reject('schema_invalid', 'event_type: required');
  if (!isEventType(t)) return reject('unsupported_event_type', `event_type ${typeof t === 'string' ? t : typeof t} is not supported`);
  if (t === 'exception') { const r = normalizeException(raw); return r.ok ? { ok: true, event: { eventType: 'exception', ...r.event } } : r; }

  let size: number;
  try { size = bytes(JSON.stringify(raw)); } catch { return reject('schema_invalid', 'event is not JSON-serializable'); }
  if (size > LIMITS.maxEventBytes) return reject('payload_too_large', `event exceeds ${LIMITS.maxEventBytes} bytes`);

  const flags: EventFlag[] = [];
  if (t === 'log') {
    const p = LogEnvelopeSchema.safeParse(raw);
    if (!p.success) return reject('schema_invalid', issueOf(p.error));
    const e = p.data;
    let message = e.payload.message;
    if (bytes(message) > LIMITS.maxMessageBytes) { message = truncateBytes(message, LIMITS.maxMessageBytes); flags.push('message_truncated'); }
    let body: Record<string, unknown> | undefined;
    if (e.payload.body) {
      const limited = depthLimited(e.payload.body, 0) as Record<string, unknown>;
      if (bytes(JSON.stringify(limited)) > LIMITS.maxLogBodyBytes) flags.push('body_truncated'); else body = limited;
    }
    const attributes = boundAttributes(e.attributes, flags);
    return { ok: true, event: { eventType: 'log', ...head(e), severity: e.severity, message, ...(body ? { body } : {}), ...(e.payload.logger ? { logger: e.payload.logger } : {}), attributes, flags } };
  }
  if (t === 'metric') {
    const p = MetricEnvelopeSchema.safeParse(raw);
    if (!p.success) return reject('schema_invalid', issueOf(p.error));
    const e = p.data;
    const attributes = boundAttributes(e.attributes, flags);
    return { ok: true, event: { eventType: 'metric', ...head(e), ...(e.severity ? { severity: e.severity } : {}), name: e.payload.name, kind: e.payload.kind, value: e.payload.value, ...(e.payload.unit ? { unit: e.payload.unit } : {}), attributes, flags } };
  }
  const p = DeploymentEnvelopeSchema.safeParse(raw);
  if (!p.success) return reject('schema_invalid', issueOf(p.error));
  const e = p.data;
  const attributes = boundAttributes(e.attributes, flags);
  const d = e.payload;
  return { ok: true, event: { eventType: 'deployment', ...head(e), ...(e.severity ? { severity: e.severity } : {}),
    deployment: { release: d.release, status: d.status, ...(d.commit_sha ? { commitSha: d.commit_sha.toLowerCase() } : {}), ...(d.repository ? { repository: d.repository } : {}), ...(d.previous_release ? { previousRelease: d.previous_release } : {}), ...(d.url ? { url: d.url } : {}) },
    attributes, flags } };
}

function head(e: { event_id: string; occurred_at: string; service: { name: string; version?: string | undefined }; release?: string | undefined; trace_id?: string | undefined; span_id?: string | undefined }) {
  return {
    eventId: e.event_id.toLowerCase(), occurredAt: new Date(e.occurred_at), service: e.service.name,
    ...(e.service.version ? { serviceVersion: e.service.version } : {}), ...(e.release ? { release: e.release } : {}),
    ...(e.trace_id ? { traceId: e.trace_id } : {}), ...(e.span_id ? { spanId: e.span_id } : {}),
  };
}

/**
 * Server-side scrubbing (second layer, SDK-SPEC section 6): returns a NEW event; strings lose secret patterns, sensitive keys lose their
 * value, `message` loses control characters, and the `redacted` flag is set once when anything changed. Applied at acceptance, before
 * the inbox insert, to every event type.
 */
export function scrubEvent<T extends NormalizedEvent>(event: T): T {
  const state = { redacted: false };
  const attributes = scrubAttributes(event.attributes, state);
  const str = (s: string): string => { const r = scrubString(s); if (r.redacted) state.redacted = true; return r.value; };
  switch (event.eventType) {
    case 'exception': {
      const e = event as T & { eventType: 'exception' };
      return { ...e, message: str(stripControlChars(e.message)), attributes, flags: withRedactedFlag(e.flags, state) } as T;
    }
    case 'log': {
      const e = event as T & { eventType: 'log' };
      return { ...e, message: str(stripControlChars(e.message)), ...(e.body ? { body: scrubValue(e.body, state) as Record<string, unknown> } : {}), ...(e.logger ? { logger: str(e.logger) } : {}), attributes, flags: withRedactedFlag(e.flags, state) } as T;
    }
    case 'metric':
      return { ...event, attributes, flags: withRedactedFlag(event.flags, state) } as T;
    case 'deployment': {
      const e = event as T & { eventType: 'deployment' };
      const d = e.deployment;
      return { ...e, deployment: { ...d, ...(d.url ? { url: str(d.url) } : {}), ...(d.repository ? { repository: str(d.repository) } : {}) }, attributes, flags: withRedactedFlag(e.flags, state) } as T;
    }
  }
}


