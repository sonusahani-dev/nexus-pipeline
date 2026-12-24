import { z } from 'zod';
import { LIMITS } from './limits.js';

/**
 * Canonical event envelope, exception type only in Phase 1 (SDK-SPEC 2.2/2.3; logs, metrics and deployments arrive in Phase 3).
 * Tenancy fields (organization_id, project_id, environment) are deliberately NOT part of the schema: identity comes from the
 * credential. Unknown fields are ignored (forward compatibility); tenancy fields are detected separately by findTenancyFields.
 */
const frame = z.object({
  function: z.string().max(500).optional(),
  filename: z.string().max(1000).optional(),
  module: z.string().max(500).optional(),
  lineno: z.number().int().nonnegative().optional(),
  colno: z.number().int().nonnegative().optional(),
  in_app: z.boolean(),
});

export type Frame = z.infer<typeof frame>;

export const ExceptionEnvelopeSchema = z.object({
  schema_version: z.literal(1),
  event_id: z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i),
  event_type: z.literal('exception'),
  occurred_at: z.iso.datetime({ offset: true }),
  service: z.object({ name: z.string().min(1).max(200), version: z.string().max(200).optional(), instance_id: z.string().max(200).optional() }),
  release: z.string().max(200).optional(),
  trace_id: z.string().regex(/^[0-9a-f]{32}$/).optional(),
  span_id: z.string().regex(/^[0-9a-f]{16}$/).optional(),
  severity: z.enum(['debug', 'info', 'warn', 'error', 'fatal']),
  payload: z.object({
    type: z.string().min(1).max(200),
    message: z.string(),
    handled: z.boolean(),
    stacktrace: z.object({ frames: z.array(frame) }).optional(),
    fingerprint: z.array(z.string().max(200)).max(10).optional(),
  }),
  attributes: z.record(z.string(), z.unknown()).optional(),
  sdk: z.object({ name: z.string().max(100), version: z.string().max(50) }).optional(),
});

export type ExceptionEnvelope = z.infer<typeof ExceptionEnvelopeSchema>;
export type EventFlag = 'message_truncated' | 'attributes_truncated' | 'attribute_value_truncated' | 'frames_truncated' | 'body_truncated' | 'redacted' | 'late' | 'clock_skew_clamped';

export interface NormalizedException {
  eventId: string;
  occurredAt: Date;
  service: string;
  serviceVersion?: string;
  release?: string;
  traceId?: string;
  spanId?: string;
  severity: ExceptionEnvelope['severity'];
  type: string;
  message: string;
  handled: boolean;
  frames: Frame[];
  fingerprintOverride?: string[];
  attributes: Record<string, string | number | boolean>;
  flags: EventFlag[];
}

/** The shape persisted in ingest_requests.payload.events (effective occurredAt fixed at acceptance, ADR-004 4.1). */
export type StoredEvent = Omit<NormalizedException, 'occurredAt'> & { occurredAt: string };

export type RejectionCode = 'schema_invalid' | 'payload_too_large' | 'unsupported_event_type' | 'timestamp_too_old' | 'service_cardinality_exceeded';
export interface Rejection { code: RejectionCode; message: string }

const TENANCY_FIELDS = ['organization_id', 'project_id', 'environment', 'environment_id'] as const;

/** Top-level tenancy fields a client tried to send (validated against the credential, never trusted). */
export function findTenancyFields(rawEvent: unknown): string[] {
  if (!rawEvent || typeof rawEvent !== 'object') return [];
  return TENANCY_FIELDS.filter((k) => k in (rawEvent as Record<string, unknown>));
}

export const bytes = (s: string) => Buffer.byteLength(s, 'utf8');
export const truncateBytes = (s: string, max: number): string => (bytes(s) <= max ? s : Buffer.from(s, 'utf8').subarray(0, max).toString('utf8').replace(/�+$/, ''));

/** Bounds free-form attributes (SDK-SPEC 2.4): at most 64 keys, key <= 128 chars, string values <= 4 KiB, no nested values. Pushes truncation flags. */
export function boundAttributes(raw: Record<string, unknown> | undefined, flags: EventFlag[]): Record<string, string | number | boolean> {
  const attributes: Record<string, string | number | boolean> = {};
  let n = 0;
  for (const [k, v] of Object.entries(raw ?? {})) {
    if (n >= LIMITS.maxAttributeKeys) { if (!flags.includes('attributes_truncated')) flags.push('attributes_truncated'); break; }
    if (k.length === 0 || k.length > LIMITS.maxAttributeKeyLength) continue;
    if (typeof v === 'string') {
      if (bytes(v) > LIMITS.maxAttributeValueBytes) { attributes[k] = truncateBytes(v, LIMITS.maxAttributeValueBytes); if (!flags.includes('attribute_value_truncated')) flags.push('attribute_value_truncated'); } else attributes[k] = v;
    } else if (typeof v === 'number' && Number.isFinite(v)) attributes[k] = v;
    else if (typeof v === 'boolean') attributes[k] = v;
    else continue; // nested values are not part of the contract
    n++;
  }
  return attributes;
}

/** Validates one raw event and applies the documented bounds. Over-long fields are truncated and flagged, not rejected. */
export function normalizeException(raw: unknown): { ok: true; event: NormalizedException } | { ok: false; rejection: Rejection } {
  if (raw && typeof raw === 'object' && (raw as { event_type?: unknown }).event_type !== 'exception' && 'event_type' in raw) {
    return { ok: false, rejection: { code: 'unsupported_event_type', message: `event_type ${String((raw as { event_type: unknown }).event_type)} is not supported yet` } };
  }
  let size: number;
  try { size = bytes(JSON.stringify(raw)); } catch { return { ok: false, rejection: { code: 'schema_invalid', message: 'event is not JSON-serializable' } }; }
  if (size > LIMITS.maxEventBytes) return { ok: false, rejection: { code: 'payload_too_large', message: `event exceeds ${LIMITS.maxEventBytes} bytes` } };
  const parsed = ExceptionEnvelopeSchema.safeParse(raw);
  if (!parsed.success) { const i = parsed.error.issues[0]; return { ok: false, rejection: { code: 'schema_invalid', message: `${i?.path.join('.') || 'event'}: ${i?.message ?? 'invalid'}` } }; }
  const e = parsed.data;
  const flags: EventFlag[] = [];
  let message = e.payload.message;
  if (bytes(message) > LIMITS.maxMessageBytes) { message = truncateBytes(message, LIMITS.maxMessageBytes); flags.push('message_truncated'); }
  let frames = e.payload.stacktrace?.frames ?? [];
  if (frames.length > LIMITS.maxFrames) { frames = frames.slice(0, LIMITS.maxFrames); flags.push('frames_truncated'); }
  const attributes = boundAttributes(e.attributes, flags);
  return {
    ok: true,
    event: {
      eventId: e.event_id.toLowerCase(),
      occurredAt: new Date(e.occurred_at),
      service: e.service.name,
      ...(e.service.version ? { serviceVersion: e.service.version } : {}),
      ...(e.release ? { release: e.release } : {}),
      ...(e.trace_id ? { traceId: e.trace_id } : {}),
      ...(e.span_id ? { spanId: e.span_id } : {}),
      severity: e.severity,
      type: e.payload.type,
      message,
      handled: e.payload.handled,
      frames,
      ...(e.payload.fingerprint?.length ? { fingerprintOverride: e.payload.fingerprint } : {}),
      attributes,
      flags,
    } as NormalizedException,
  };
}
