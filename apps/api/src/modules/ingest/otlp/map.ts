// OTLP -> NEXUS envelope mapping (assumption A-10, ADR-005 section 3.2; S-2). Pure functions: the output is raw envelope objects that go
// through the existing accept() path (normalizeEvent, enablement gating, scrubbing, clock policy, idempotency, inbox + enqueue).
// Tenant, project and environment are NEVER read from OTLP data: resource attributes only supply service name, version and release.
import { createHash } from 'node:crypto';
import { LIMITS, scrubValue, truncateBytes } from '@nexus/shared';
import type { AttrValue, Attrs, DecodedLogs, DecodedMetrics, DecodedMetric } from './types.js';

export interface MapRejection { count: number; message: string }
export interface MappedBatch {
  /** Raw envelope events, in request order (rejected records leave no event). */
  events: unknown[];
  /** Records rejected before acceptance (logs: log records; metrics: data points). */
  rejections: MapRejection[];
  /** Total records seen (accepted candidates plus rejected). */
  total: number;
}

const SERVICE_MISSING = 'service.name missing: set the service.name resource attribute on the exporter (for example OTEL_SERVICE_NAME)';
/** Resource attributes that identify the service or release (never copied as plain attributes). Environment attributes are ignored: the environment comes from the key. */
const RESOURCE_IDENTITY = new Set(['service.name', 'service.version', 'nexus.release', 'deployment.environment', 'deployment.environment.name']);
const ATTR_STRING_CAP = LIMITS.maxAttributeValueBytes + 1; // one byte over the limit so the shared bounds flag the truncation
const MESSAGE_CAP = 2 * LIMITS.maxMessageBytes;

/** Deterministic UUID (version 5 layout) from sha256(`${requestKey}:${position}`): a retried identical request maps to the same ids. */
export function deriveEventId(requestKey: string, position: number): string {
  const h = createHash('sha256').update(`${requestKey}:${position}`).digest();
  h[6] = (h[6]! & 0x0f) | 0x50;
  h[8] = (h[8]! & 0x3f) | 0x80;
  const x = h.toString('hex', 0, 16);
  return `${x.slice(0, 8)}-${x.slice(8, 12)}-${x.slice(12, 16)}-${x.slice(16, 20)}-${x.slice(20, 32)}`;
}

export function severityName(num: number, text: string): 'debug' | 'info' | 'warn' | 'error' | 'fatal' {
  if (num >= 1 && num <= 8) return 'debug';
  if (num >= 9 && num <= 12) return 'info';
  if (num >= 13 && num <= 16) return 'warn';
  if (num >= 17 && num <= 20) return 'error';
  if (num >= 21 && num <= 24) return 'fatal';
  switch (text.trim().toLowerCase()) {
    case 'trace': case 'debug': case 'verbose': return 'debug';
    case 'warn': case 'warning': return 'warn';
    case 'error': case 'err': return 'error';
    case 'fatal': case 'critical': case 'emergency': case 'alert': return 'fatal';
    default: return 'info';
  }
}

/** Nanoseconds since the epoch to a valid ISO timestamp; undefined for 0 or values outside the Date range. */
export function nsToIso(ns: bigint | undefined): string | undefined {
  if (ns === undefined || ns === 0n) return undefined;
  const ms = ns / 1_000_000n;
  if (ms > 8_640_000_000_000_000n) return undefined;
  const d = new Date(Number(ms));
  return Number.isNaN(d.getTime()) ? undefined : d.toISOString();
}

const asString = (v: AttrValue | undefined): string | undefined => (typeof v === 'string' && v.trim() !== '' ? v : undefined);
const find = (attrs: Attrs, key: string): AttrValue | undefined => attrs.find(([k]) => k === key)?.[1];

/**
 * JSON text of a composite value, bounded: used for non-string log bodies and composite attributes. The value is scrubbed STRUCTURALLY
 * first (key denylist and value patterns): once flattened to text, the key-based rules of the server-side scrubber could no longer see
 * keys such as `password`, so a secret would survive inside `message` or an attribute string.
 */
function jsonText(v: AttrValue, cap: number): string {
  let s: string;
  try { s = JSON.stringify(scrubValue(v, { redacted: false })) ?? ''; } catch { s = ''; }
  return truncateBytes(s, cap);
}

/** Plain attribute object: scalars as-is, arrays and objects as JSON text, bounded in count and size (the shared envelope bounds apply on top). */
function toAttributes(own: Attrs, resource: Attrs): Record<string, string | number | boolean> {
  const out: Record<string, string | number | boolean> = {};
  let n = 0;
  const add = (k: string, v: AttrValue, overwrite: boolean): void => {
    if (v === null || (!overwrite && Object.prototype.hasOwnProperty.call(out, k))) return;
    if (n > LIMITS.maxAttributeKeys) return; // one over the limit so the shared bounds flag attributes_truncated
    const val = typeof v === 'string' ? truncateBytes(v, ATTR_STRING_CAP) : typeof v === 'number' || typeof v === 'boolean' ? v : jsonText(v, ATTR_STRING_CAP);
    if (!Object.prototype.hasOwnProperty.call(out, k)) n++;
    out[k] = val;
  };
  for (const [k, v] of own) add(k, v, true);
  for (const [k, v] of resource) if (!RESOURCE_IDENTITY.has(k)) add(k, v, false);
  return out;
}

interface ServiceInfo { name: string; version?: string; release?: string }
function serviceOf(resource: Attrs): ServiceInfo | undefined {
  const name = asString(find(resource, 'service.name'));
  if (!name) return undefined;
  const version = asString(find(resource, 'service.version'));
  const release = asString(find(resource, 'nexus.release')) ?? version;
  return { name, ...(version ? { version: version.slice(0, 200) } : {}), ...(release ? { release: release.slice(0, 200) } : {}) };
}

const reject = (acc: MapRejection[], message: string, count = 1): void => {
  const hit = acc.find((r) => r.message === message);
  if (hit) hit.count += count; else acc.push({ count, message });
};

function envelopeHead(requestKey: string, position: number, occurredAt: string, svc: ServiceInfo, attributes: Record<string, string | number | boolean>) {
  return {
    schema_version: 1, event_id: deriveEventId(requestKey, position), occurred_at: occurredAt,
    service: { name: svc.name, ...(svc.version ? { version: svc.version } : {}) },
    ...(svc.release ? { release: svc.release } : {}), attributes,
  };
}

export function mapLogs(req: DecodedLogs, requestKey: string, receivedAt: Date): MappedBatch {
  const out: MappedBatch = { events: [], rejections: [], total: 0 };
  let position = 0;
  for (const res of req.resources) {
    const svc = serviceOf(res.attrs);
    for (const rec of res.records) {
      const pos = position++;
      out.total++;
      if (!svc) { reject(out.rejections, SERVICE_MISSING); continue; }
      const occurredAt = nsToIso(rec.timeNs) ?? nsToIso(rec.observedNs) ?? receivedAt.toISOString();
      let message = '';
      let body: Record<string, unknown> | undefined;
      if (rec.hasBody && rec.body !== undefined) {
        const b = rec.body;
        if (typeof b === 'string') message = truncateBytes(b, MESSAGE_CAP);
        else if (b !== null && typeof b === 'object' && !Array.isArray(b)) {
          body = b as Record<string, unknown>;
          const m = (b as Record<string, AttrValue>)['message'];
          message = typeof m === 'string' ? truncateBytes(m, MESSAGE_CAP) : jsonText(b, MESSAGE_CAP);
        } else message = jsonText(b, MESSAGE_CAP);
      }
      const logger = rec.scope ? rec.scope.slice(0, 200) : undefined;
      out.events.push({
        ...envelopeHead(requestKey, pos, occurredAt, svc, toAttributes(rec.attributes, res.attrs)),
        event_type: 'log', severity: severityName(rec.severityNumber, rec.severityText),
        ...(rec.traceId ? { trace_id: rec.traceId } : {}), ...(rec.spanId ? { span_id: rec.spanId } : {}),
        payload: { message, ...(body ? { body } : {}), ...(logger ? { logger } : {}) },
      });
    }
  }
  return out;
}

function unsupportedMessage(m: DecodedMetric): string {
  const name = truncateBytes(m.name, 80);
  switch (m.kind) {
    case 'histogram': return `histogram "${name}" is not supported yet: NEXUS accepts gauge and delta sum metrics only`;
    case 'exponential_histogram': return `exponential histogram "${name}" is not supported yet: NEXUS accepts gauge and delta sum metrics only`;
    case 'summary': return `summary "${name}" is not supported yet: NEXUS accepts gauge and delta sum metrics only`;
    default: return `metric "${name}" has an unsupported type`;
  }
}
const cumulativeMessage = (m: DecodedMetric): string =>
  `cumulative sum "${truncateBytes(m.name, 80)}" rejected: NEXUS accepts delta sums only; set OTEL_EXPORTER_OTLP_METRICS_TEMPORALITY_PREFERENCE=delta (or report the value as a gauge)`;
const unspecifiedMessage = (m: DecodedMetric): string =>
  `sum "${truncateBytes(m.name, 80)}" rejected: aggregation temporality is unspecified; NEXUS accepts delta sums only (OTEL_EXPORTER_OTLP_METRICS_TEMPORALITY_PREFERENCE=delta)`;

export function mapMetrics(req: DecodedMetrics, requestKey: string, receivedAt: Date): MappedBatch {
  const out: MappedBatch = { events: [], rejections: [], total: 0 };
  let position = 0;
  for (const res of req.resources) {
    const svc = serviceOf(res.attrs);
    for (const m of res.metrics) {
      const base = position;
      position += m.pointCount; // ids stay stable even when other metrics of the request are rejected
      out.total += m.pointCount;
      if (m.pointCount === 0) continue;
      if (!svc) { reject(out.rejections, SERVICE_MISSING, m.pointCount); continue; }
      let kind: 'gauge' | 'sum_delta';
      if (m.kind === 'gauge') kind = 'gauge';
      else if (m.kind === 'sum') {
        if (m.temporality === 1) kind = 'sum_delta';
        else { reject(out.rejections, m.temporality === 2 ? cumulativeMessage(m) : unspecifiedMessage(m), m.pointCount); continue; }
      } else { reject(out.rejections, unsupportedMessage(m), m.pointCount); continue; }
      const name = m.name.trim();
      if (name === '' || name.length > 200) { reject(out.rejections, name === '' ? 'metric name is empty' : `metric name "${truncateBytes(name, 40)}..." is longer than 200 characters`, m.pointCount); continue; }
      m.points.forEach((p, i) => {
        if (p.noValue || p.value === undefined) { reject(out.rejections, `data point of "${truncateBytes(name, 80)}" has no recorded value`); return; }
        if (!Number.isFinite(p.value)) { reject(out.rejections, `data point of "${truncateBytes(name, 80)}" has a non-finite value (NaN or infinity)`); return; }
        out.events.push({
          ...envelopeHead(requestKey, base + i, nsToIso(p.timeNs) ?? receivedAt.toISOString(), svc, toAttributes(p.attrs, res.attrs)),
          event_type: 'metric',
          payload: { name, kind, value: p.value, ...(m.unit.trim() ? { unit: m.unit.trim().slice(0, 50) } : {}) },
        });
      });
    }
  }
  return out;
}
