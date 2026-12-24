// OTLP/HTTP JSON (ProtoJSON as specified by OTLP: lowerCamelCase names, hex trace/span ids, int64 as decimal strings or numbers, enums as
// integers or names) converted into the same decoded shapes as the protobuf decoder, under the same bounds.
import { int64Value } from './decode.js';
import { OtlpDecodeError, OtlpLimitError } from './errors.js';
import { OTLP_LIMITS as L } from './limits.js';
import type { AttrValue, Attrs, DecodedLogRecord, DecodedLogs, DecodedMetric, DecodedMetrics, DecodedPoint, DecodedResourceLogs, DecodedResourceMetrics, MetricKind } from './types.js';

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);
const bad = (what: string): never => { throw new OtlpDecodeError(`invalid OTLP JSON: ${what}`); };

/** Own property by lowerCamelCase name, with the snake_case spelling accepted too (parsers must accept both). */
function get(o: Obj, camel: string): unknown {
  if (Object.prototype.hasOwnProperty.call(o, camel)) return o[camel];
  const snake = camel.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`);
  return Object.prototype.hasOwnProperty.call(o, snake) ? o[snake] : undefined;
}
function list(o: Obj, name: string): unknown[] {
  const v = get(o, name);
  if (v === undefined || v === null) return [];
  if (!Array.isArray(v)) return bad(`${name} must be an array`);
  return v;
}
function str(v: unknown, max: number, what: string): string {
  if (v === undefined || v === null) return '';
  if (typeof v !== 'string') return bad(`${what} must be a string`);
  return v.length > max ? v.slice(0, max) : v;
}

const INT64 = /^-?\d{1,20}$/;
function int64(v: unknown, what: string): bigint | undefined {
  if (v === undefined || v === null) return undefined;
  if (typeof v === 'string') { if (!INT64.test(v)) return bad(`${what} must be an integer`); return BigInt.asIntN(64, BigInt(v)); }
  if (typeof v === 'number' && Number.isFinite(v)) return BigInt(Math.trunc(v));
  return bad(`${what} must be an integer`);
}
function uint64(v: unknown, what: string): bigint | undefined {
  const n = int64(v, what);
  if (n === undefined) return undefined;
  return BigInt.asUintN(64, n);
}

function anyValue(v: unknown, depth: number): AttrValue | undefined {
  if (depth > L.maxDepth) throw new OtlpDecodeError(`AnyValue nesting deeper than ${L.maxDepth}`);
  if (!isObj(v)) return bad('AnyValue must be an object');
  const s = get(v, 'stringValue');
  if (s !== undefined) return str(s, L.maxStringBytes, 'stringValue');
  const b = get(v, 'boolValue');
  if (b !== undefined) return typeof b === 'boolean' ? b : bad('boolValue must be a boolean');
  const i = get(v, 'intValue');
  if (i !== undefined) { const n = int64(i, 'intValue'); return n === undefined ? undefined : int64Value(n); }
  const d = get(v, 'doubleValue');
  if (d !== undefined) {
    if (typeof d === 'number') return Number.isFinite(d) ? d : String(d);
    if (d === 'NaN' || d === 'Infinity' || d === '-Infinity') return d;
    return bad('doubleValue must be a number');
  }
  const a = get(v, 'arrayValue');
  if (a !== undefined) {
    if (!isObj(a)) return bad('arrayValue must be an object');
    const out: AttrValue[] = [];
    for (const x of list(a, 'values')) { if (out.length >= L.maxCollectionKept) break; const e = anyValue(x, depth + 1); if (e !== undefined) out.push(e); }
    return out;
  }
  const k = get(v, 'kvlistValue');
  if (k !== undefined) {
    if (!isObj(k)) return bad('kvlistValue must be an object');
    const out = Object.create(null) as { [key: string]: AttrValue };
    let n = 0;
    for (const x of list(k, 'values')) {
      if (n >= L.maxCollectionKept) break;
      const kv = keyValue(x, depth + 1);
      if (kv) { out[kv[0]] = kv[1]; n++; }
    }
    return out;
  }
  return undefined; // bytesValue or an empty AnyValue: dropped
}

function keyValue(x: unknown, depth: number): [string, AttrValue] | undefined {
  if (!isObj(x)) return bad('attribute must be an object');
  const key = str(get(x, 'key'), L.maxKeyBytes, 'key');
  const value = get(x, 'value');
  if (key === '' || key === '__proto__' || value === undefined || value === null) return undefined;
  const v = anyValue(value, depth);
  return v === undefined ? undefined : [key, v];
}

function attrs(o: Obj): Attrs {
  const out: Attrs = [];
  for (const x of list(o, 'attributes')) {
    if (out.length >= L.maxAttributesKept) break;
    const kv = keyValue(x, 0);
    if (kv) out.push(kv);
  }
  return out;
}

const hexId = (v: unknown, len: number): string | undefined => {
  if (typeof v !== 'string' || v.length !== len * 2 || !/^[0-9a-fA-F]+$/.test(v) || /^0+$/.test(v)) return undefined;
  return v.toLowerCase();
};

const SEVERITY_NAMES = new Map<string, number>();
['TRACE', 'DEBUG', 'INFO', 'WARN', 'ERROR', 'FATAL'].forEach((n, i) => { SEVERITY_NAMES.set(`SEVERITY_NUMBER_${n}`, i * 4 + 1); for (let j = 2; j <= 4; j++) SEVERITY_NAMES.set(`SEVERITY_NUMBER_${n}${j}`, i * 4 + j); });
function severity(v: unknown): number {
  if (v === undefined || v === null) return 0;
  if (typeof v === 'number' && Number.isFinite(v)) return Math.trunc(v);
  if (typeof v === 'string') return SEVERITY_NAMES.get(v) ?? (/^-?\d{1,10}$/.test(v) ? Number(v) : 0);
  return bad('severityNumber must be a number or enum name');
}
function temporality(v: unknown): number {
  if (v === undefined || v === null) return 0;
  if (typeof v === 'number' && Number.isFinite(v)) return Math.trunc(v);
  if (v === 'AGGREGATION_TEMPORALITY_DELTA') return 1;
  if (v === 'AGGREGATION_TEMPORALITY_CUMULATIVE') return 2;
  if (v === 'AGGREGATION_TEMPORALITY_UNSPECIFIED') return 0;
  return bad('aggregationTemporality must be a number or enum name');
}

function logRecord(x: unknown): DecodedLogRecord {
  if (!isObj(x)) return bad('logRecord must be an object');
  const rec: DecodedLogRecord = { severityNumber: severity(get(x, 'severityNumber')), severityText: str(get(x, 'severityText'), 256, 'severityText'), hasBody: false, attributes: attrs(x) };
  const t = uint64(get(x, 'timeUnixNano'), 'timeUnixNano'); if (t !== undefined) rec.timeNs = t;
  const o = uint64(get(x, 'observedTimeUnixNano'), 'observedTimeUnixNano'); if (o !== undefined) rec.observedNs = o;
  const body = get(x, 'body');
  if (body !== undefined && body !== null) { const v = anyValue(body, 0); if (v !== undefined) { rec.body = v; rec.hasBody = true; } }
  const tr = hexId(get(x, 'traceId'), 16); if (tr) rec.traceId = tr;
  const sp = hexId(get(x, 'spanId'), 8); if (sp) rec.spanId = sp;
  return rec;
}

function resourceAttrs(o: Obj): Attrs {
  const r = get(o, 'resource');
  if (r === undefined || r === null) return [];
  return isObj(r) ? attrs(r) : bad('resource must be an object');
}

export function jsonLogsRequest(doc: unknown): DecodedLogs {
  if (!isObj(doc)) return bad('request must be a JSON object');
  const out: DecodedLogs = { resources: [], recordCount: 0 };
  for (const rl of list(doc, 'resourceLogs')) {
    if (!isObj(rl)) return bad('resourceLogs entries must be objects');
    if (out.resources.length >= L.maxResources) throw new OtlpLimitError(`more than ${L.maxResources} resources in one request`);
    const res: DecodedResourceLogs = { attrs: resourceAttrs(rl), records: [] };
    for (const sl of list(rl, 'scopeLogs')) {
      if (!isObj(sl)) return bad('scopeLogs entries must be objects');
      const sc = get(sl, 'scope');
      const scope = isObj(sc) ? str(get(sc, 'name'), 256, 'scope.name') : '';
      for (const lr of list(sl, 'logRecords')) {
        if (++out.recordCount > L.maxLogRecords) throw new OtlpLimitError(`more than ${L.maxLogRecords} log records in one request; lower the exporter batch size`);
        const rec = logRecord(lr);
        if (scope) rec.scope = scope;
        res.records.push(rec);
      }
    }
    out.resources.push(res);
  }
  return out;
}

function numberPoint(x: unknown): DecodedPoint {
  if (!isObj(x)) return bad('dataPoint must be an object');
  const p: DecodedPoint = { attrs: attrs(x), noValue: false };
  const t = uint64(get(x, 'timeUnixNano'), 'timeUnixNano'); if (t !== undefined) p.timeNs = t;
  const d = get(x, 'asDouble');
  const i = get(x, 'asInt');
  if (d !== undefined && d !== null) {
    if (typeof d === 'number') p.value = d;
    else if (d === 'NaN') p.value = Number.NaN;
    else if (d === 'Infinity') p.value = Number.POSITIVE_INFINITY;
    else if (d === '-Infinity') p.value = Number.NEGATIVE_INFINITY;
    else bad('asDouble must be a number');
  } else if (i !== undefined && i !== null) { const n = int64(i, 'asInt'); if (n !== undefined) p.value = Number(n); }
  const flags = get(x, 'flags');
  if (typeof flags === 'number') p.noValue = (flags & 1) === 1;
  return p;
}

export function jsonMetricsRequest(doc: unknown): DecodedMetrics {
  if (!isObj(doc)) return bad('request must be a JSON object');
  const out: DecodedMetrics = { resources: [], pointCount: 0 };
  for (const rm of list(doc, 'resourceMetrics')) {
    if (!isObj(rm)) return bad('resourceMetrics entries must be objects');
    if (out.resources.length >= L.maxResources) throw new OtlpLimitError(`more than ${L.maxResources} resources in one request`);
    const res: DecodedResourceMetrics = { attrs: resourceAttrs(rm), metrics: [] };
    for (const sm of list(rm, 'scopeMetrics')) {
      if (!isObj(sm)) return bad('scopeMetrics entries must be objects');
      for (const mx of list(sm, 'metrics')) {
        if (!isObj(mx)) return bad('metric must be an object');
        const m: DecodedMetric = { name: str(get(mx, 'name'), 1024, 'name'), unit: str(get(mx, 'unit'), 256, 'unit'), kind: 'none', temporality: 0, monotonic: false, points: [], pointCount: 0 };
        const kinds: Array<[string, MetricKind]> = [['gauge', 'gauge'], ['sum', 'sum'], ['histogram', 'histogram'], ['exponentialHistogram', 'exponential_histogram'], ['summary', 'summary']];
        for (const [field, kind] of kinds) {
          const body = get(mx, field);
          if (body === undefined || body === null) continue;
          if (!isObj(body)) return bad(`${field} must be an object`);
          m.kind = kind;
          m.temporality = temporality(get(body, 'aggregationTemporality'));
          m.monotonic = get(body, 'isMonotonic') === true;
          m.points = []; m.pointCount = 0;
          for (const dp of list(body, 'dataPoints')) {
            if (++out.pointCount > L.maxDataPoints) throw new OtlpLimitError(`more than ${L.maxDataPoints} data points in one request`);
            if (kind === 'gauge' || kind === 'sum') m.points.push(numberPoint(dp));
            else if (!isObj(dp)) return bad('dataPoint must be an object');
            m.pointCount++;
          }
        }
        res.metrics.push(m);
      }
    }
    out.resources.push(res);
  }
  return out;
}
