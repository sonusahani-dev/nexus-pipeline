// S-2 spike: OTLP/HTTP receiver + mapping into the canonical NEXUS event envelope (ADR-005, SDK-SPEC).
// Decoder: vendored protobufjs static code generated from the official OTLP protos (see vendor/README.txt).
import http from 'node:http';
import zlib from 'node:zlib';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';
import { z } from 'zod';

const require = createRequire(import.meta.url);
const root = require('./vendor/otlp-proto-root.cjs');
const P = root.opentelemetry.proto.collector;
export const LogsReq = P.logs.v1.ExportLogsServiceRequest;
export const LogsRes = P.logs.v1.ExportLogsServiceResponse;
export const MetricsReq = P.metrics.v1.ExportMetricsServiceRequest;
export const MetricsRes = P.metrics.v1.ExportMetricsServiceResponse;
export const TraceReq = P.trace.v1.ExportTraceServiceRequest;
export const TraceRes = P.trace.v1.ExportTraceServiceResponse;

export const LIMITS = {
  maxCompressedBytes: 1 * 1024 * 1024,
  maxDecompressedBytes: 5 * 1024 * 1024,
  maxMessageBytes: 8 * 1024,
  maxAttrKeys: 64,
  maxAttrKeyLen: 128,
  maxAttrValueBytes: 4 * 1024,
  maxEventBytes: 64 * 1024,
  maxMetricName: 200,
};

// ---------------------------------------------------------------- canonical envelope (SDK-SPEC 2.2 / 2.3) ----
const sev = z.enum(['debug', 'info', 'warn', 'error', 'fatal']);
const attrValue = z.union([z.string().max(LIMITS.maxAttrValueBytes), z.number().finite(), z.boolean()]);
const base = {
  schema_version: z.literal(1),
  event_id: z.string().uuid(),
  occurred_at: z.string().datetime(),
  service: z.object({ name: z.string().min(1).max(200), version: z.string().max(200).optional(), instance_id: z.string().max(200).optional() }),
  release: z.string().max(200).optional(),
  trace_id: z.string().regex(/^[0-9a-f]{32}$/).optional(),
  span_id: z.string().regex(/^[0-9a-f]{16}$/).optional(),
  attributes: z.record(z.string().min(1).max(LIMITS.maxAttrKeyLen), attrValue).refine((o) => Object.keys(o).length <= LIMITS.maxAttrKeys, 'too many attributes').optional(),
  sdk: z.object({ name: z.string(), version: z.string() }).optional(),
};
export const EnvelopeSchema = z.discriminatedUnion('event_type', [
  z.object({ ...base, event_type: z.literal('log'), severity: sev, payload: z.object({ message: z.string().max(LIMITS.maxMessageBytes), body: z.record(z.string(), z.unknown()).optional(), logger: z.string().max(200).optional() }) }),
  z.object({ ...base, event_type: z.literal('metric'), payload: z.object({ name: z.string().min(1).max(LIMITS.maxMetricName), kind: z.enum(['gauge', 'sum_delta']), value: z.number().finite(), unit: z.string().max(64).optional() }) }),
]);

// ---------------------------------------------------------------- helpers ----------------------------------------
const OTLP_SEVERITY = (n) => (n >= 21 ? 'fatal' : n >= 17 ? 'error' : n >= 13 ? 'warn' : n >= 9 ? 'info' : n >= 1 ? 'debug' : undefined);
const SEVERITY_TEXT = { trace: 'debug', debug: 'debug', info: 'info', information: 'info', notice: 'info', warn: 'warn', warning: 'warn', error: 'error', err: 'error', fatal: 'fatal', critical: 'fatal' };

const toBig = (v) => (v === undefined || v === null || v === '' ? 0n : typeof v === 'bigint' ? v : BigInt(typeof v === 'object' ? v.toString() : v));
const nsToIso = (ns) => new Date(Number(ns / 1_000_000n)).toISOString();
const zeroId = (h) => /^0+$/.test(h);

function idHex(v, bytes, source) {
  if (!v) return undefined;
  let hex = source === 'proto' ? Buffer.from(v, 'base64').toString('hex') : String(v).toLowerCase();
  if (hex.length !== bytes * 2 || !/^[0-9a-f]+$/.test(hex) || zeroId(hex)) return undefined;
  return hex;
}

function anyValue(v) {
  if (!v) return { kind: 'none' };
  if (v.stringValue !== undefined) return { kind: 'string', value: v.stringValue };
  if (v.boolValue !== undefined) return { kind: 'bool', value: v.boolValue };
  if (v.intValue !== undefined) return { kind: 'int', value: toBig(v.intValue) };
  if (v.doubleValue !== undefined) return { kind: 'double', value: Number(v.doubleValue) };
  if (v.arrayValue) return { kind: 'array', value: (v.arrayValue.values ?? []).map(plain) };
  if (v.kvlistValue) return { kind: 'kvlist', value: Object.fromEntries((v.kvlistValue.values ?? []).map((kv) => [kv.key, plain(kv.value)])) };
  if (v.bytesValue !== undefined) return { kind: 'bytes' };
  return { kind: 'none' };
}
function plain(v) {
  const a = anyValue(v);
  if (a.kind === 'int') return a.value.toString();
  if (a.kind === 'bytes' || a.kind === 'none') return null;
  return a.value;
}

/** KeyValue[] -> bounded scalar attribute map. Returns { attrs, flags }. */
function flattenAttrs(kvs = []) {
  const attrs = {};
  const flags = new Set();
  let n = 0;
  for (const kv of kvs) {
    if (!kv?.key) continue;
    if (n >= LIMITS.maxAttrKeys) { flags.add('attributes_truncated'); break; }
    const key = kv.key.slice(0, LIMITS.maxAttrKeyLen);
    const a = anyValue(kv.value);
    let out;
    if (a.kind === 'string') out = a.value;
    else if (a.kind === 'bool') out = a.value;
    else if (a.kind === 'double') out = Number.isFinite(a.value) ? a.value : String(a.value);
    else if (a.kind === 'int') out = a.value >= -(2n ** 53n) + 1n && a.value <= 2n ** 53n - 1n ? Number(a.value) : a.value.toString(); // beyond 2^53 => string, never lossy
    else if (a.kind === 'array' || a.kind === 'kvlist') out = JSON.stringify(a.value);
    else continue; // bytes / none dropped
    if (typeof out === 'string' && Buffer.byteLength(out) > LIMITS.maxAttrValueBytes) { out = out.slice(0, LIMITS.maxAttrValueBytes); flags.add('attribute_value_truncated'); }
    attrs[key] = out; n++;
  }
  return { attrs, flags: [...flags] };
}

function resourceInfo(resource, ctx) {
  const { attrs } = flattenAttrs(resource?.attributes);
  const env = attrs['deployment.environment.name'] ?? attrs['deployment.environment'];
  if (env !== undefined && ctx.environment && env !== ctx.environment) ctx.metrics.environment_mismatch++;
  return {
    name: String(attrs['service.name'] ?? 'unknown_service'),
    version: attrs['service.version'] !== undefined ? String(attrs['service.version']) : undefined,
    instance: attrs['service.instance.id'] !== undefined ? String(attrs['service.instance.id']) : undefined,
    release: attrs['nexus.release'] !== undefined ? String(attrs['nexus.release']) : attrs['service.version'] !== undefined ? String(attrs['service.version']) : undefined,
  };
}

/** Deterministic event id from the request-level key + position (ADR-004 3.5): redelivery/retry => identical ids. */
export function deriveEventId(requestKey, ...pos) {
  const h = crypto.createHash('sha256').update(`${requestKey}:${pos.join(':')}`).digest();
  h[6] = (h[6] & 0x0f) | 0x80; // version 8 (custom)
  h[8] = (h[8] & 0x3f) | 0x80;
  const x = h.subarray(0, 16).toString('hex');
  return `${x.slice(0, 8)}-${x.slice(8, 12)}-${x.slice(12, 16)}-${x.slice(16, 20)}-${x.slice(20)}`;
}

// ---------------------------------------------------------------- mapping ---------------------------------------
export function mapLogs(req, ctx) {
  const events = [];
  const rejected = [];
  (req.resourceLogs ?? []).forEach((rl, ri) => {
    const res = resourceInfo(rl.resource, ctx);
    (rl.scopeLogs ?? []).forEach((sl, si) => {
      (sl.logRecords ?? []).forEach((lr, li) => {
        const ns = toBig(lr.timeUnixNano) || toBig(lr.observedTimeUnixNano);
        const occurred_at = ns ? nsToIso(ns) : new Date(ctx.now).toISOString();
        const sn = Number(lr.severityNumber ?? 0);
        const severity = OTLP_SEVERITY(sn) ?? SEVERITY_TEXT[String(lr.severityText ?? '').toLowerCase()] ?? 'info';
        const b = anyValue(lr.body);
        let message = '';
        let body;
        if (b.kind === 'string') message = b.value;
        else if (b.kind === 'kvlist') { body = b.value; message = typeof b.value.message === 'string' ? b.value.message : typeof b.value.msg === 'string' ? b.value.msg : JSON.stringify(b.value); }
        else if (b.kind === 'int') message = b.value.toString();
        else if (b.kind === 'double' || b.kind === 'bool') message = String(b.value);
        else if (b.kind === 'array') message = JSON.stringify(b.value);
        const flags = [];
        if (Buffer.byteLength(message) > LIMITS.maxMessageBytes) { message = message.slice(0, LIMITS.maxMessageBytes); flags.push('message_truncated'); }
        const { attrs, flags: af } = flattenAttrs(lr.attributes);
        const ev = {
          schema_version: 1, event_id: deriveEventId(ctx.requestKey, 'l', ri, si, li), event_type: 'log', occurred_at,
          service: { name: res.name, ...(res.version && { version: res.version }), ...(res.instance && { instance_id: res.instance }) },
          ...(res.release && { release: res.release }),
          ...(idHex(lr.traceId, 16, ctx.source) && { trace_id: idHex(lr.traceId, 16, ctx.source) }),
          ...(idHex(lr.spanId, 8, ctx.source) && { span_id: idHex(lr.spanId, 8, ctx.source) }),
          severity, payload: { message, ...(body && { body }), ...(sl.scope?.name && { logger: sl.scope.name }) },
          attributes: attrs, sdk: { name: 'otlp', version: '1' },
        };
        finish(ev, [...flags, ...af], events, rejected, `${ri}.${si}.${li}`);
      });
    });
  });
  return { events, rejected };
}

export function mapMetrics(req, ctx) {
  const events = [];
  const rejected = [];
  (req.resourceMetrics ?? []).forEach((rm, ri) => {
    const res = resourceInfo(rm.resource, ctx);
    (rm.scopeMetrics ?? []).forEach((sm, si) => {
      (sm.metrics ?? []).forEach((m, mi) => {
        const reject = (code, message, count) => { for (let i = 0; i < count; i++) rejected.push({ code, message, where: `${ri}.${si}.${mi}` }); };
        let kind; let points;
        if (m.gauge) { kind = 'gauge'; points = m.gauge.dataPoints ?? []; }
        else if (m.sum) {
          points = m.sum.dataPoints ?? [];
          const t = Number(m.sum.aggregationTemporality ?? 0);
          if (t === 1) kind = 'sum_delta';
          else return reject('unsupported_temporality_cumulative', 'cumulative sums are not supported; set OTEL_EXPORTER_OTLP_METRICS_TEMPORALITY_PREFERENCE=delta', points.length);
        } else if (m.histogram) return reject('unsupported_metric_histogram', 'histograms are not supported in tier 1', (m.histogram.dataPoints ?? []).length);
        else if (m.exponentialHistogram) return reject('unsupported_metric_histogram', 'exponential histograms are not supported', (m.exponentialHistogram.dataPoints ?? []).length);
        else if (m.summary) return reject('unsupported_metric_summary', 'summary metrics are not supported', (m.summary.dataPoints ?? []).length);
        else return;
        points.forEach((dp, di) => {
          const v = dp.asDouble !== undefined ? Number(dp.asDouble) : dp.asInt !== undefined ? Number(toBig(dp.asInt)) : NaN;
          const ns = toBig(dp.timeUnixNano);
          const { attrs, flags } = flattenAttrs(dp.attributes);
          const ev = {
            schema_version: 1, event_id: deriveEventId(ctx.requestKey, 'm', ri, si, mi, di), event_type: 'metric',
            occurred_at: ns ? nsToIso(ns) : new Date(ctx.now).toISOString(),
            service: { name: res.name, ...(res.version && { version: res.version }) }, ...(res.release && { release: res.release }),
            payload: { name: m.name, kind, value: v, ...(m.unit && { unit: m.unit }) }, attributes: attrs, sdk: { name: 'otlp', version: '1' },
          };
          finish(ev, flags, events, rejected, `${ri}.${si}.${mi}.${di}`);
        });
      });
    });
  });
  return { events, rejected };
}

function finish(ev, flags, events, rejected, where) {
  if (Buffer.byteLength(JSON.stringify(ev)) > LIMITS.maxEventBytes) return rejected.push({ code: 'payload_too_large', where });
  const r = EnvelopeSchema.safeParse(ev);
  if (!r.success) return rejected.push({ code: 'schema_invalid', where, message: r.error.issues[0]?.message ?? 'invalid', path: r.error.issues[0]?.path?.join('.') });
  events.push({ ...r.data, ...(flags.length ? { _flags: flags } : {}) });
}

// ---------------------------------------------------------------- clock policy (ADR-004 3.7) ---------------------
export function applyClockPolicy(ev, receivedAtMs) {
  const t = Date.parse(ev.occurred_at);
  const flags = new Set(ev._flags ?? []);
  if (t > receivedAtMs + 5 * 60_000) { flags.add('clock_skew_clamped'); return { ev: { ...ev, occurred_at: new Date(receivedAtMs).toISOString(), _flags: [...flags] } }; }
  if (t < receivedAtMs - 24 * 3600_000) return { reject: { code: 'timestamp_too_old' } };
  if (receivedAtMs - t > 120_000) flags.add('late');
  return { ev: { ...ev, _flags: [...flags] } };
}

// ---------------------------------------------------------------- receiver --------------------------------------
class HttpError extends Error { constructor(status, code, message) { super(message); this.status = status; this.code = code; } }

async function readBody(req) {
  const declared = Number(req.headers['content-length']);
  // Finding F-S2-4: reject on Content-Length BEFORE reading, otherwise the client keeps uploading into a closed pipe.
  if (Number.isFinite(declared) && declared > LIMITS.maxCompressedBytes) throw new HttpError(413, 'payload_too_large', 'compressed body exceeds 1 MiB');
  const chunks = [];
  let n = 0;
  for await (const c of req) {
    n += c.length;
    if (n > LIMITS.maxCompressedBytes) throw new HttpError(413, 'payload_too_large', 'compressed body exceeds 1 MiB');
    chunks.push(c);
  }
  return Buffer.concat(chunks);
}

function inflate(buf, encoding) {
  if (!encoding || encoding === 'identity') {
    if (buf.length > LIMITS.maxDecompressedBytes) throw new HttpError(413, 'payload_too_large', 'body too large');
    return buf;
  }
  if (encoding !== 'gzip') throw new HttpError(415, 'unsupported_encoding', `content-encoding ${encoding} not supported`);
  try {
    return zlib.gunzipSync(buf, { maxOutputLength: LIMITS.maxDecompressedBytes });
  } catch (e) {
    if (e.code === 'ERR_BUFFER_TOO_LARGE') throw new HttpError(413, 'payload_too_large', 'decompressed body exceeds 5 MiB');
    throw new HttpError(400, 'bad_encoding', 'invalid gzip stream');
  }
}

const SIGNALS = {
  '/api/v1/otlp/v1/logs': { Req: LogsReq, Res: LogsRes, map: mapLogs, count: (r) => (r.resourceLogs ?? []).reduce((a, x) => a + (x.scopeLogs ?? []).reduce((b, s) => b + (s.logRecords ?? []).length, 0), 0), partial: (n, msg) => ({ rejectedLogRecords: n, errorMessage: msg }) },
  '/api/v1/otlp/v1/metrics': { Req: MetricsReq, Res: MetricsRes, map: mapMetrics, partial: (n, msg) => ({ rejectedDataPoints: n, errorMessage: msg }) },
  '/api/v1/otlp/v1/traces': { Req: TraceReq, Res: TraceRes, map: null, partial: (n, msg) => ({ rejectedSpans: n, errorMessage: msg }) },
};

export function decodeRequest(Req, contentType, buf) {
  const ct = String(contentType ?? '').split(';')[0].trim().toLowerCase();
  if (ct === 'application/x-protobuf') {
    try {
      const msg = Req.decode(buf);
      return { source: 'proto', obj: Req.toObject(msg, { longs: String, enums: Number, bytes: String, defaults: false, arrays: false, objects: false }), ct };
    } catch (e) { throw new HttpError(400, 'malformed_protobuf', `cannot decode protobuf: ${e.message}`); }
  }
  if (ct === 'application/json') {
    try { const obj = JSON.parse(buf.toString('utf8')); if (obj === null || typeof obj !== 'object' || Array.isArray(obj)) throw new Error('not an object'); return { source: 'json', obj, ct }; }
    catch (e) { throw new HttpError(400, 'malformed_json', `cannot parse JSON: ${e.message}`); }
  }
  throw new HttpError(415, 'unsupported_media_type', `content-type ${ct || '(none)'} not supported`);
}

/** Creates the receiver. opts.onBatch(info) is called with accepted events (stand-in for the durable inbox commit). */
export function createReceiver({ environment = 'production', onBatch = () => {}, now = () => Date.now() } = {}) {
  const stats = { environment_mismatch: 0 };
  const server = http.createServer(async (req, res) => {
    // Early 4xx rejections may leave an unread request body on a keep-alive socket: close the connection (finding F-S2-4).
    const reply = (status, ct, body) => { res.writeHead(status, { 'content-type': ct, 'x-nexus-server-time': new Date(now()).toISOString(), ...(status >= 400 ? { connection: 'close' } : {}) }); res.end(body); };
    const problem = (e) => reply(e.status ?? 500, 'application/problem+json', JSON.stringify({ code: e.code ?? 'internal', message: e.message }));
    try {
      if (req.method !== 'POST') throw new HttpError(405, 'method_not_allowed', 'POST only');
      const path = req.url.split('?')[0];
      const sig = SIGNALS[path];
      if (!sig) throw new HttpError(404, 'not_found', 'unknown OTLP path');
      if (!/^Bearer nxs_\S+$/.test(req.headers.authorization ?? '')) throw new HttpError(401, 'unauthorized', 'missing or invalid project key');
      const raw = await readBody(req);
      const body = inflate(raw, req.headers['content-encoding']);
      const { source, obj, ct } = decodeRequest(sig.Req, req.headers['content-type'], body);
      const requestKey = req.headers['idempotency-key'] ?? crypto.createHash('sha256').update(raw).digest('hex');
      const ctx = { source, now: now(), requestKey, environment, metrics: stats };
      let rejectedCount = 0; let errorMessage = '';
      const accepted = [];
      if (sig.map) {
        const { events, rejected } = sig.map(obj, ctx);
        for (const ev of events) { const c = applyClockPolicy(ev, now()); if (c.ev) accepted.push(c.ev); else rejected.push({ code: c.reject.code }); }
        rejectedCount = rejected.length;
        errorMessage = [...new Set(rejected.map((r) => r.message ?? r.code))].slice(0, 3).join('; ');
        onBatch({ path, source, requestKey, accepted, rejected });
      } else {
        rejectedCount = (obj.resourceSpans ?? []).reduce((a, x) => a + (x.scopeSpans ?? []).reduce((b, s) => b + (s.spans ?? []).length, 0), 0);
        errorMessage = 'traces are not supported in tier 1';
        onBatch({ path, source, requestKey, accepted: [], rejected: Array.from({ length: rejectedCount }, () => ({ code: 'unsupported_signal' })) });
      }
      const partial = rejectedCount ? sig.partial(rejectedCount, errorMessage) : undefined;
      if (ct === 'application/x-protobuf') {
        const msg = sig.Res.create(partial ? { partialSuccess: partial } : {});
        reply(200, 'application/x-protobuf', Buffer.from(sig.Res.encode(msg).finish()));
      } else {
        reply(200, 'application/json', JSON.stringify(partial ? { partialSuccess: partial } : {}));
      }
    } catch (e) {
      problem(e instanceof HttpError ? e : Object.assign(new HttpError(500, 'internal', e.message)));
    }
  });
  return { server, stats };
}
