// Decoded (intermediate) shape of the OTLP logs and metrics subset NEXUS accepts (task 3.3a, ADR-005 section 3.2 tier 1).
// The protobuf wire decoder and the OTLP/JSON converter both produce exactly these shapes; the mapper (map.ts) consumes only these.

/** A decoded AnyValue: bytes values are dropped, int64 beyond 2^53 are kept as decimal strings, non-finite doubles as strings. */
export type AttrValue = string | number | boolean | null | AttrValue[] | { [key: string]: AttrValue };
/** Ordered, bounded key/value list. */
export type Attrs = Array<[string, AttrValue]>;

export interface DecodedLogRecord {
  timeNs?: bigint;
  observedNs?: bigint;
  severityNumber: number;
  severityText: string;
  hasBody: boolean;
  body?: AttrValue;
  attributes: Attrs;
  /** Lowercase hex; absent when missing, all-zero or of the wrong length. */
  traceId?: string;
  spanId?: string;
  /** InstrumentationScope.name of the enclosing ScopeLogs. */
  scope?: string;
}
export interface DecodedResourceLogs { attrs: Attrs; records: DecodedLogRecord[] }
export interface DecodedLogs { resources: DecodedResourceLogs[]; recordCount: number }

export type MetricKind = 'gauge' | 'sum' | 'histogram' | 'exponential_histogram' | 'summary' | 'none';
export interface DecodedPoint { timeNs?: bigint; value?: number; attrs: Attrs; noValue: boolean }
export interface DecodedMetric {
  name: string;
  unit: string;
  kind: MetricKind;
  /** AggregationTemporality: 0 unspecified, 1 delta, 2 cumulative. */
  temporality: number;
  monotonic: boolean;
  /** Decoded number points (gauge and sum only). */
  points: DecodedPoint[];
  /** Number of data points of any kind (histogram, summary and exponential histogram points are counted, not decoded). */
  pointCount: number;
}
export interface DecodedResourceMetrics { attrs: Attrs; metrics: DecodedMetric[] }
export interface DecodedMetrics { resources: DecodedResourceMetrics[]; pointCount: number }
