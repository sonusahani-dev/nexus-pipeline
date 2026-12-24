// Hand-written decoders for the OTLP/HTTP protobuf subset NEXUS accepts: ExportLogsServiceRequest and ExportMetricsServiceRequest
// (opentelemetry-proto v1.x field numbers; see docs/OTLP-DECODER-DECISION.md). Unknown fields are skipped by wire type.
import { OtlpDecodeError, OtlpLimitError } from './errors.js';
import { OTLP_LIMITS as L } from './limits.js';
import { Reader } from './wire.js';
import type { AttrValue, Attrs, DecodedLogRecord, DecodedLogs, DecodedMetric, DecodedMetrics, DecodedPoint, DecodedResourceLogs, DecodedResourceMetrics } from './types.js';

const SAFE = BigInt(Number.MAX_SAFE_INTEGER);
/** int64 as a number when exactly representable, else a decimal string (F-S2-4). */
export const int64Value = (v: bigint): number | string => { const s = BigInt.asIntN(64, v); return s <= SAFE && s >= -SAFE ? Number(s) : s.toString(); };
const finiteOrString = (n: number): number | string => (Number.isFinite(n) ? n : String(n));

/** Reads an AnyValue message; the caller has confined the reader to it (r.sub). */
function anyValue(r: Reader, depth: number): AttrValue | undefined {
  if (depth > L.maxDepth) throw new OtlpDecodeError(`AnyValue nesting deeper than ${L.maxDepth}`);
  let value: AttrValue | undefined;
  r.walk((f, wt) => {
    switch (f) {
      case 1: r.need(wt, 2, 'string_value'); value = r.string(); return true;
      case 2: r.need(wt, 0, 'bool_value'); value = r.varint() !== 0; return true;
      case 3: r.need(wt, 0, 'int_value'); value = int64Value(r.varintBig()); return true;
      case 4: r.need(wt, 1, 'double_value'); value = finiteOrString(r.double()); return true;
      case 5: {
        r.need(wt, 2, 'array_value');
        const arr: AttrValue[] = [];
        r.sub(() => r.walk((g, w) => {
          if (g !== 1) return false;
          r.need(w, 2, 'ArrayValue.values');
          if (arr.length >= L.maxCollectionKept) { r.skip(2); return true; }
          let v: AttrValue | undefined;
          r.sub(() => { v = anyValue(r, depth + 1); });
          if (v !== undefined) arr.push(v);
          return true;
        }));
        value = arr;
        return true;
      }
      case 6: {
        r.need(wt, 2, 'kvlist_value');
        const o = Object.create(null) as { [k: string]: AttrValue };
        let n = 0;
        r.sub(() => r.walk((g, w) => {
          if (g !== 1) return false;
          r.need(w, 2, 'KeyValueList.values');
          if (n >= L.maxCollectionKept) { r.skip(2); return true; }
          const kv = keyValue(r, depth + 1);
          if (kv) { o[kv[0]] = kv[1]; n++; }
          return true;
        }));
        value = o;
        return true;
      }
      case 7: r.need(wt, 2, 'bytes_value'); r.skip(2); value = undefined; return true; // bytes are dropped (S-2)
      default: return false;
    }
  });
  return value;
}

/** Reads one length-prefixed KeyValue; undefined when the key is empty/unsafe or the value is absent or dropped. */
function keyValue(r: Reader, depth: number): [string, AttrValue] | undefined {
  let key = '';
  let val: AttrValue | undefined;
  r.sub(() => r.walk((f, wt) => {
    if (f === 1) { r.need(wt, 2, 'KeyValue.key'); key = r.string(L.maxKeyBytes); return true; }
    if (f === 2) { r.need(wt, 2, 'KeyValue.value'); r.sub(() => { val = anyValue(r, depth); }); return true; }
    return false;
  }));
  if (key === '' || key === '__proto__' || val === undefined) return undefined;
  return [key, val];
}

/** Reads one attribute into `into`, keeping at most maxAttributesKept (the rest is skipped without allocation). */
function attribute(r: Reader, wt: number, into: Attrs): void {
  r.need(wt, 2, 'attributes');
  if (into.length >= L.maxAttributesKept) { r.skip(2); return; }
  const kv = keyValue(r, 0);
  if (kv) into.push(kv);
}

function resourceAttrs(r: Reader): Attrs {
  const attrs: Attrs = [];
  r.sub(() => r.walk((f, wt) => { if (f !== 1) return false; attribute(r, wt, attrs); return true; }));
  return attrs;
}

function scopeName(r: Reader): string | undefined {
  let name: string | undefined;
  r.sub(() => r.walk((f, wt) => { if (f !== 1) return false; r.need(wt, 2, 'scope.name'); name = r.string(256); return true; }));
  return name;
}

function logRecord(r: Reader): DecodedLogRecord {
  const rec: DecodedLogRecord = { severityNumber: 0, severityText: '', hasBody: false, attributes: [] };
  r.sub(() => r.walk((f, wt) => {
    switch (f) {
      case 1: r.need(wt, 1, 'time_unix_nano'); rec.timeNs = r.fixed64(); return true;
      case 11: r.need(wt, 1, 'observed_time_unix_nano'); rec.observedNs = r.fixed64(); return true;
      case 2: r.need(wt, 0, 'severity_number'); rec.severityNumber = Number(BigInt.asIntN(32, r.varintBig())); return true;
      case 3: r.need(wt, 2, 'severity_text'); rec.severityText = r.string(256); return true;
      case 5:
        r.need(wt, 2, 'body');
        r.sub(() => { const v = anyValue(r, 0); if (v !== undefined) { rec.body = v; rec.hasBody = true; } });
        return true;
      case 6: attribute(r, wt, rec.attributes); return true;
      case 9: r.need(wt, 2, 'trace_id'); { const h = r.hexId(16); if (h) rec.traceId = h; } return true;
      case 10: r.need(wt, 2, 'span_id'); { const h = r.hexId(8); if (h) rec.spanId = h; } return true;
      default: return false;
    }
  }));
  return rec;
}

/** ExportLogsServiceRequest. Throws OtlpDecodeError (400) or OtlpLimitError (413) only. */
export function decodeLogsRequest(buf: Buffer): DecodedLogs {
  const r = new Reader(buf);
  const out: DecodedLogs = { resources: [], recordCount: 0 };
  r.walk((f, wt) => {
    if (f !== 1) return false;
    r.need(wt, 2, 'resource_logs');
    if (out.resources.length >= L.maxResources) throw new OtlpLimitError(`more than ${L.maxResources} resources in one request`);
    const res: DecodedResourceLogs = { attrs: [], records: [] };
    r.sub(() => r.walk((g, w) => {
      if (g === 1) { r.need(w, 2, 'resource'); res.attrs = resourceAttrs(r); return true; }
      if (g !== 2) return false;
      r.need(w, 2, 'scope_logs');
      const batch: DecodedLogRecord[] = [];
      let scope: string | undefined;
      r.sub(() => r.walk((h, x) => {
        if (h === 1) { r.need(x, 2, 'scope'); scope = scopeName(r); return true; }
        if (h !== 2) return false;
        r.need(x, 2, 'log_records');
        if (++out.recordCount > L.maxLogRecords) throw new OtlpLimitError(`more than ${L.maxLogRecords} log records in one request; lower the exporter batch size`);
        batch.push(logRecord(r));
        return true;
      }));
      for (const rec of batch) { if (scope) rec.scope = scope; res.records.push(rec); }
      return true;
    }));
    out.resources.push(res);
    return true;
  });
  return out;
}

interface PointCtx { points: number }
const countPoint = (ctx: PointCtx): void => { if (++ctx.points > L.maxDataPoints) throw new OtlpLimitError(`more than ${L.maxDataPoints} data points in one request`); };

function numberPoint(r: Reader): DecodedPoint {
  const p: DecodedPoint = { attrs: [], noValue: false };
  r.sub(() => r.walk((f, wt) => {
    switch (f) {
      case 3: r.need(wt, 1, 'time_unix_nano'); p.timeNs = r.fixed64(); return true;
      case 4: r.need(wt, 1, 'as_double'); p.value = r.double(); return true;
      case 6: r.need(wt, 1, 'as_int'); p.value = Number(BigInt.asIntN(64, r.fixed64())); return true;
      case 7: attribute(r, wt, p.attrs); return true;
      case 8: r.need(wt, 0, 'flags'); p.noValue = (r.varint() & 1) === 1; return true;
      default: return false; // start_time_unix_nano (2), exemplars (5) and unknown fields
    }
  }));
  return p;
}

/** Body of gauge/sum/histogram/...: data_points are counted (and decoded for number points); temporality and monotonic read. */
function metricData(r: Reader, m: DecodedMetric, ctx: PointCtx, decodePoints: boolean, temporalityField: number | undefined, monotonicField: number | undefined): void {
  r.sub(() => r.walk((f, wt) => {
    if (f === 1) {
      r.need(wt, 2, 'data_points');
      countPoint(ctx);
      if (decodePoints) m.points.push(numberPoint(r)); else r.skip(2);
      m.pointCount++;
      return true;
    }
    if (f === temporalityField) { r.need(wt, 0, 'aggregation_temporality'); m.temporality = r.varint(); return true; }
    if (f === monotonicField) { r.need(wt, 0, 'is_monotonic'); m.monotonic = r.varint() !== 0; return true; }
    return false;
  }));
}

function metric(r: Reader, ctx: PointCtx): DecodedMetric {
  const m: DecodedMetric = { name: '', unit: '', kind: 'none', temporality: 0, monotonic: false, points: [], pointCount: 0 };
  r.sub(() => r.walk((f, wt) => {
    switch (f) {
      case 1: r.need(wt, 2, 'metric.name'); m.name = r.string(1024); return true;
      case 3: r.need(wt, 2, 'metric.unit'); m.unit = r.string(256); return true;
      case 5: r.need(wt, 2, 'gauge'); m.kind = 'gauge'; metricData(r, m, ctx, true, undefined, undefined); return true;
      case 7: r.need(wt, 2, 'sum'); m.kind = 'sum'; metricData(r, m, ctx, true, 2, 3); return true;
      case 9: r.need(wt, 2, 'histogram'); m.kind = 'histogram'; metricData(r, m, ctx, false, 2, undefined); return true;
      case 10: r.need(wt, 2, 'exponential_histogram'); m.kind = 'exponential_histogram'; metricData(r, m, ctx, false, 2, undefined); return true;
      case 11: r.need(wt, 2, 'summary'); m.kind = 'summary'; metricData(r, m, ctx, false, undefined, undefined); return true;
      default: return false;
    }
  }));
  return m;
}

/** ExportMetricsServiceRequest. Throws OtlpDecodeError (400) or OtlpLimitError (413) only. */
export function decodeMetricsRequest(buf: Buffer): DecodedMetrics {
  const r = new Reader(buf);
  const ctx: PointCtx = { points: 0 };
  const out: DecodedMetrics = { resources: [], pointCount: 0 };
  r.walk((f, wt) => {
    if (f !== 1) return false;
    r.need(wt, 2, 'resource_metrics');
    if (out.resources.length >= L.maxResources) throw new OtlpLimitError(`more than ${L.maxResources} resources in one request`);
    const res: DecodedResourceMetrics = { attrs: [], metrics: [] };
    r.sub(() => r.walk((g, w) => {
      if (g === 1) { r.need(w, 2, 'resource'); res.attrs = resourceAttrs(r); return true; }
      if (g !== 2) return false;
      r.need(w, 2, 'scope_metrics');
      r.sub(() => r.walk((h, x) => {
        if (h !== 2) return false;
        r.need(x, 2, 'metrics');
        res.metrics.push(metric(r, ctx));
        return true;
      }));
      return true;
    }));
    out.resources.push(res);
    return true;
  });
  out.pointCount = ctx.points;
  return out;
}
