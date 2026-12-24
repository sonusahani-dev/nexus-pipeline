// Task 3.3a: unit tests of the hand-written OTLP protobuf decoder, the OTLP/JSON converter and the A-10 mapper, plus the seeded fuzz tests.
// The bytes are built by test/otlp-encoder.ts, an independent encoder (and one literal hand-computed byte string), so the decoder is not
// only tested against itself. No database is needed.
import { describe, expect, it } from 'vitest';
import { decodeLogsRequest, decodeMetricsRequest } from '../src/modules/ingest/otlp/decode.js';
import { OtlpDecodeError, OtlpLimitError } from '../src/modules/ingest/otlp/errors.js';
import { jsonLogsRequest, jsonMetricsRequest } from '../src/modules/ingest/otlp/json.js';
import { OTLP_LIMITS } from '../src/modules/ingest/otlp/limits.js';
import { deriveEventId, mapLogs, mapMetrics, nsToIso, severityName } from '../src/modules/ingest/otlp/map.js';
import { errorMessage, encodeProtobufResponse } from '../src/modules/ingest/otlp/response.js';
import { normalizeEvent } from '@nexus/shared';
import * as E from './otlp-encoder.js';

const svc = (name = 'svc'): Array<[string, Buffer]> => [['service.name', E.aStr(name)]];
const oneLog = (spec: E.LogSpec, res = svc()) => E.logsRequest(E.resourceLogs(res, [E.scopeLogs(undefined, [E.logRecord(spec)])]));
const oneMetric = (m: Buffer, res = svc()) => E.metricsRequest(E.resourceMetrics(res, [E.scopeMetrics([m])]));
const RECEIVED = new Date('2026-11-18T12:00:00.000Z');

/** A rich logs request exercising every decoded field. */
function richLogs(): Buffer {
  return E.logsRequest(
    E.resourceLogs([['service.name', E.aStr('payment-api')], ['service.version', E.aStr('1.4.2')], ['host', E.aStr('h1')]], [
      E.scopeLogs('auth-lib', [
        E.logRecord({ timeNs: E.NS(1_700_000_000_123), sev: 17, sevText: 'ERROR', body: E.aStr('boom'), attrs: [['n', E.aInt(5)], ['d', E.aDbl(1.5)], ['b', E.aBool(true)], ['arr', E.aArr(E.aStr('x'), E.aInt(2))], ['kv', E.aKv(E.kv('a', E.aInt(1)))]], traceId: Buffer.alloc(16, 0xab), spanId: Buffer.alloc(8, 0xcd) }),
        E.logRecord({ observedNs: E.NS(1_700_000_001_000), sev: 9, body: E.aKv(E.kv('message', E.aStr('hello')), E.kv('code', E.aInt(7))) }),
      ]),
    ]),
  );
}
function richMetrics(): Buffer {
  return E.metricsRequest(E.resourceMetrics([['service.name', E.aStr('payment-api')]], [E.scopeMetrics([
    E.metric('queue.depth', 'items', E.gauge([E.numberPoint({ timeNs: E.NS(1_700_000_000_000), asDouble: 42.5, attrs: [['q', E.aStr('a')]] }), E.numberPoint({ asInt: -3n })])),
    E.metric('requests', '1', E.sum([E.numberPoint({ asInt: 8n })], 1)),
    E.metric('latency', 'ms', E.histogram(3)),
  ])]));
}

describe('protobuf decoder: hand-computed bytes (independent of the test encoder)', () => {
  it('decodes a literal ExportLogsServiceRequest computed by hand from logs.proto', () => {
    // record: severity_number(2)=17, body(5)={string_value(1)="hi"}
    const record = '1011' + '2a04' + '0a026869';
    const scope = '1208' + record; // ScopeLogs.log_records(2)
    const key = Buffer.from('service.name').toString('hex');
    const kvHex = '0a0c' + key + '1205' + '0a03737663'; // KeyValue{key, value=AnyValue{string_value="svc"}}
    const resourceHex = '0a15' + kvHex; // Resource.attributes(1)
    const rl = '0a17' + resourceHex.slice(0) + '120a' + scope.slice(0);
    // sanity of the hand arithmetic: Resource is 23 bytes (0x17), ScopeLogs 10 bytes (0x0a)
    expect(Buffer.from(resourceHex, 'hex').length).toBe(23);
    expect(Buffer.from(scope, 'hex').length).toBe(10);
    const req = Buffer.from('0a25' + rl.slice(0), 'hex');
    expect(req.length).toBe(2 + 37);
    const d = decodeLogsRequest(req);
    expect(d.resources).toHaveLength(1);
    expect(d.resources[0]!.attrs).toEqual([['service.name', 'svc']]);
    expect(d.resources[0]!.records[0]).toMatchObject({ severityNumber: 17, hasBody: true, body: 'hi' });
  });

  it('decodes a literal gauge computed by hand from metrics.proto (as_double 1.5)', () => {
    // NumberDataPoint{ as_double(4)=1.5 }: tag 0x21 + IEEE754 LE of 1.5 = 000000000000f83f (9 bytes)
    const point = '21' + '000000000000f83f';
    const gaugeHex = '0a09' + point; // Gauge.data_points(1), 11 bytes
    const metricHex = '0a016d' + '2a0b' + gaugeHex; // Metric{name(1)="m", gauge(5)}, 16 bytes
    const scopeHex = '1210' + metricHex; // ScopeMetrics.metrics(2), 18 bytes
    const kvHex = '0a0c' + Buffer.from('service.name').toString('hex') + '1205' + '0a03737663';
    const resourceHex = '0a15' + kvHex; // Resource, 23 bytes
    const rmHex = '0a17' + resourceHex + '1212' + scopeHex; // ResourceMetrics: resource(1) + scope_metrics(2), 45 bytes
    expect(Buffer.from(scopeHex, 'hex').length).toBe(18);
    expect(Buffer.from(rmHex, 'hex').length).toBe(2 + 23 + 2 + 18);
    const req = Buffer.from('0a2d' + rmHex, 'hex');
    const d = decodeMetricsRequest(req);
    expect(d.resources[0]!.metrics[0]).toMatchObject({ name: 'm', kind: 'gauge', pointCount: 1 });
    expect(d.resources[0]!.metrics[0]!.points[0]!.value).toBe(1.5);
  });
});

describe('protobuf decoder: logs', () => {
  it('decodes every field', () => {
    const d = decodeLogsRequest(richLogs());
    expect(d.recordCount).toBe(2);
    const r0 = d.resources[0]!.records[0]!;
    expect(d.resources[0]!.attrs).toEqual([['service.name', 'payment-api'], ['service.version', '1.4.2'], ['host', 'h1']]);
    expect(r0).toMatchObject({ timeNs: E.NS(1_700_000_000_123), severityNumber: 17, severityText: 'ERROR', body: 'boom', traceId: 'ab'.repeat(16), spanId: 'cd'.repeat(8), scope: 'auth-lib' });
    expect(Object.fromEntries(r0.attributes)).toEqual({ n: 5, d: 1.5, b: true, arr: ['x', 2], kv: { a: 1 } });
    const r1 = d.resources[0]!.records[1]!;
    expect(r1.observedNs).toBe(E.NS(1_700_000_001_000));
    expect(r1.body).toEqual({ message: 'hello', code: 7 });
  });

  it('empty request decodes to nothing; an empty AnyValue or bytes body means no body', () => {
    expect(decodeLogsRequest(Buffer.alloc(0))).toEqual({ resources: [], recordCount: 0 });
    expect(decodeLogsRequest(oneLog({ body: Buffer.alloc(0) })).resources[0]!.records[0]!.hasBody).toBe(false);
    expect(decodeLogsRequest(oneLog({ body: E.aBytes(Buffer.from([1, 2])) })).resources[0]!.records[0]!.hasBody).toBe(false);
  });

  it('int64: values beyond 2^53 become decimal strings, negatives and the extremes survive', () => {
    const r = decodeLogsRequest(oneLog({ attrs: [['big', E.aInt(9223372036854775807n)], ['min', E.aInt(-9223372036854775808n)], ['neg', E.aInt(-5)], ['safe', E.aInt(9007199254740991n)], ['over', E.aInt(9007199254740993n)]] })).resources[0]!.records[0]!;
    expect(Object.fromEntries(r.attributes)).toEqual({ big: '9223372036854775807', min: '-9223372036854775808', neg: -5, safe: 9007199254740991, over: '9007199254740993' });
  });

  it('non-finite doubles become strings; trace/span ids of the wrong length or all zeros are dropped', () => {
    const r = decodeLogsRequest(oneLog({ attrs: [['nan', E.aDbl(NaN)], ['inf', E.aDbl(Infinity)]], traceId: Buffer.alloc(16), spanId: Buffer.alloc(7, 1) })).resources[0]!.records[0]!;
    expect(Object.fromEntries(r.attributes)).toEqual({ nan: 'NaN', inf: 'Infinity' });
    expect(r.traceId).toBeUndefined();
    expect(r.spanId).toBeUndefined();
  });

  it('unknown fields of every wire type are skipped at every nesting level', () => {
    const junk = E.cat(E.vi(99, 12345), E.fx64(98, 7n), E.fx32(97, 9), E.ld(96, 'unknown'));
    const rec = E.logRecord({ sev: 9, body: E.aStr('x'), extra: junk });
    const body = E.cat(E.aStr('x'), junk);
    const keyValue = E.cat(E.ld(1, 'service.name'), E.ld(2, E.cat(E.aStr('svc'), junk)), junk); // KeyValue + junk
    const resourceMsg = E.cat(E.ld(1, keyValue), junk); // Resource + junk
    const scopeLogsMsg = E.cat(E.ld(2, E.cat(rec, E.ld(5, body))), E.ld(1, junk), junk); // ScopeLogs + junk
    const resourceLogsMsg = E.cat(E.ld(1, resourceMsg), E.ld(2, scopeLogsMsg), junk); // ResourceLogs + junk
    const req = E.cat(E.ld(1, resourceLogsMsg), junk); // request + junk
    const d = decodeLogsRequest(req);
    expect(d.resources[0]!.records[0]).toMatchObject({ severityNumber: 9, body: 'x' });
    expect(d.resources[0]!.attrs).toEqual([['service.name', 'svc']]);
  });

  it('invalid UTF-8 is decoded with replacement characters, never an error', () => {
    const r = decodeLogsRequest(oneLog({ body: E.aStr(Buffer.from([0x68, 0x69, 0xff, 0xfe, 0xc3])) })).resources[0]!.records[0]!;
    expect(r.body).toBe('hi���');
  });

  it('bounds: strings are cut at 64 KiB, attributes at 128, array and kvlist entries at 64', () => {
    const big = 'x'.repeat(300_000);
    const attrs: Array<[string, Buffer]> = Array.from({ length: 500 }, (_, i) => [`k${i}`, E.aInt(i)]);
    const arr = E.aArr(...Array.from({ length: 200 }, (_, i) => E.aInt(i)));
    const r = decodeLogsRequest(oneLog({ body: E.aStr(big), attrs: [...attrs, ['arr', arr]] })).resources[0]!.records[0]!;
    expect((r.body as string).length).toBe(OTLP_LIMITS.maxStringBytes);
    expect(r.attributes).toHaveLength(OTLP_LIMITS.maxAttributesKept);
    const r2 = decodeLogsRequest(oneLog({ attrs: [['arr', arr]] })).resources[0]!.records[0]!;
    expect((r2.attributes[0]![1] as unknown[]).length).toBe(OTLP_LIMITS.maxCollectionKept);
  });

  it('nesting: 16 levels decode, 17 are rejected, 4000 levels are rejected without recursion trouble', () => {
    const nest = (n: number) => { let v = E.aStr('leaf'); for (let i = 0; i < n; i++) v = E.aArr(v); return v; };
    expect(() => decodeLogsRequest(oneLog({ attrs: [['deep', nest(15)]] }))).not.toThrow();
    expect(() => decodeLogsRequest(oneLog({ body: nest(OTLP_LIMITS.maxDepth + 3) }))).toThrow(OtlpDecodeError);
    expect(() => decodeLogsRequest(oneLog({ body: nest(4000) }))).toThrow(OtlpDecodeError);
  });

  it('counts: 1001 log records and 101 resources are limit errors (413); a flood of tiny unknown fields exhausts the field budget', () => {
    const rec = E.logRecord({ sev: 9, body: E.aStr('x') });
    const many = (n: number) => E.logsRequest(E.resourceLogs(svc(), [E.scopeLogs(undefined, Array.from({ length: n }, () => rec))]));
    expect(decodeLogsRequest(many(OTLP_LIMITS.maxLogRecords)).recordCount).toBe(OTLP_LIMITS.maxLogRecords);
    expect(() => decodeLogsRequest(many(OTLP_LIMITS.maxLogRecords + 1))).toThrow(OtlpLimitError);
    const rl = E.resourceLogs(svc(), []);
    expect(() => decodeLogsRequest(E.logsRequest(...Array.from({ length: 101 }, () => rl)))).toThrow(OtlpLimitError);
    const flood = Buffer.alloc(2 * (OTLP_LIMITS.maxFields + 10));
    for (let i = 0; i < flood.length; i += 2) { flood[i] = 0x18; flood[i + 1] = 0; } // field 3, varint 0, repeated
    expect(() => decodeLogsRequest(flood)).toThrow(OtlpLimitError);
  });

  it('malformed structure: groups, reserved wire types, field 0, wrong wire type of a known field, overlong varint, absurd length', () => {
    const cases: Record<string, Buffer> = {
      startGroup: Buffer.from([0x0b]), reservedWire6: Buffer.from([0x0e]), reservedWire7: Buffer.from([0x0f]), field0: Buffer.from([0x00, 0x00]),
      wrongWire: Buffer.from([0x08, 0x01]), // resource_logs (field 1) as a varint
      varint11: Buffer.from([0x0a, ...new Array(11).fill(0xff), 0x00]),
      hugeLen: E.cat(Buffer.from([0x0a]), E.varint(2n ** 40n)),
      lenBeyondEnd: Buffer.from([0x0a, 0x10, 0x01]),
      tagTooBig: Buffer.from([0xff, 0xff, 0xff, 0xff, 0xff, 0x7f]),
    };
    for (const [name, buf] of Object.entries(cases)) expect(() => decodeLogsRequest(buf), name).toThrow(OtlpDecodeError);
    expect(() => decodeLogsRequest(oneLog({ extra: E.vi(5, 3) }))).toThrow(OtlpDecodeError); // body (len-delimited) sent as varint
  });
});

describe('protobuf decoder: metrics', () => {
  it('decodes gauge, delta sum and counts histogram points without decoding them', () => {
    const d = decodeMetricsRequest(richMetrics());
    const [g, s, h] = d.resources[0]!.metrics;
    expect(g).toMatchObject({ name: 'queue.depth', unit: 'items', kind: 'gauge', pointCount: 2 });
    expect(g!.points[0]).toMatchObject({ value: 42.5, timeNs: E.NS(1_700_000_000_000), noValue: false });
    expect(Object.fromEntries(g!.points[0]!.attrs)).toEqual({ q: 'a' });
    expect(g!.points[1]!.value).toBe(-3);
    expect(s).toMatchObject({ kind: 'sum', temporality: 1, monotonic: true, pointCount: 1 });
    expect(s!.points[0]!.value).toBe(8);
    expect(h).toMatchObject({ kind: 'histogram', pointCount: 3, points: [], temporality: 1 });
    expect(d.pointCount).toBe(6);
  });

  it('exponential histogram and summary are counted; no_recorded_value flag is surfaced; as_int beyond 2^53 loses precision but stays finite', () => {
    const d = decodeMetricsRequest(oneMetric(E.metric('a', undefined, E.expHistogram(2)))).resources[0]!.metrics[0]!;
    expect(d).toMatchObject({ kind: 'exponential_histogram', pointCount: 2 });
    expect(decodeMetricsRequest(oneMetric(E.metric('a', undefined, E.summary(4)))).resources[0]!.metrics[0]).toMatchObject({ kind: 'summary', pointCount: 4 });
    const p = decodeMetricsRequest(oneMetric(E.metric('a', undefined, E.gauge([E.numberPoint({ asInt: 9223372036854775807n, flags: 1 })])))).resources[0]!.metrics[0]!.points[0]!;
    expect(p.noValue).toBe(true);
    expect(Number.isFinite(p.value)).toBe(true);
  });

  it('counts: more than 2000 data points (including histogram points) are a limit error', () => {
    const pts = (n: number) => Array.from({ length: n }, () => E.numberPoint({ asDouble: 1 }));
    expect(decodeMetricsRequest(oneMetric(E.metric('a', undefined, E.gauge(pts(OTLP_LIMITS.maxDataPoints))))).pointCount).toBe(OTLP_LIMITS.maxDataPoints);
    expect(() => decodeMetricsRequest(oneMetric(E.metric('a', undefined, E.gauge(pts(OTLP_LIMITS.maxDataPoints + 1)))))).toThrow(OtlpLimitError);
    expect(() => decodeMetricsRequest(oneMetric(E.metric('a', undefined, E.histogram(OTLP_LIMITS.maxDataPoints + 1))))).toThrow(OtlpLimitError);
  });

  it('unknown fields are skipped inside metrics and data points', () => {
    const junk = E.cat(E.vi(90, 1), E.fx64(91, 2n), E.ld(92, 'x'), E.fx32(93, 4));
    const m = E.cat(E.metric('a', undefined, E.gauge([E.numberPoint({ asDouble: 2, extra: junk })])), junk);
    const d = decodeMetricsRequest(oneMetric(m)).resources[0]!.metrics[0]!;
    expect(d.points[0]!.value).toBe(2);
  });
});

describe('truncation: every cut point of valid messages', () => {
  for (const [name, buf, decode] of [['logs', richLogs(), decodeLogsRequest], ['metrics', richMetrics(), decodeMetricsRequest]] as const) {
    it(`${name}: all ${buf.length + 1} prefixes either decode or fail with OtlpDecodeError, quickly; every cut inside a length-delimited field fails`, () => {
      let failed = 0;
      let ok = 0;
      const t0 = performance.now();
      for (let cut = 0; cut <= buf.length; cut++) {
        try { decode(buf.subarray(0, cut)); ok++; } catch (e) { expect(e, `cut ${cut}`).toBeInstanceOf(OtlpDecodeError); failed++; }
      }
      expect(performance.now() - t0).toBeLessThan(2000);
      expect(failed + ok).toBe(buf.length + 1);
      // the single top-level field spans the whole message, so only the empty prefix and the full message are well-formed
      expect(ok).toBe(2);
      expect(failed).toBe(buf.length - 1);
    });
  }

  it('cuts of a message with SEVERAL top-level fields: boundary cuts decode (undetectable by design), all others fail', () => {
    const rl = (n: string) => E.resourceLogs(svc(n), [E.scopeLogs(undefined, [E.logRecord({ sev: 9, body: E.aStr('x') })])]);
    const parts = [rl('a'), rl('b'), rl('c')].map((r) => E.ld(1, r));
    const buf = E.cat(...parts);
    const boundaries = new Set([0, parts[0]!.length, parts[0]!.length + parts[1]!.length, buf.length]);
    for (let cut = 0; cut <= buf.length; cut++) {
      if (boundaries.has(cut)) expect(() => decodeLogsRequest(buf.subarray(0, cut)), `cut ${cut}`).not.toThrow();
      else expect(() => decodeLogsRequest(buf.subarray(0, cut)), `cut ${cut}`).toThrow(OtlpDecodeError);
    }
  });
});

describe('fuzz (seeded, deterministic): the decoders only ever throw OtlpDecodeError, in bounded time', () => {
  const seeds = [1, 2, 3, 4, 5];
  const corpus = [richLogs(), richMetrics(), oneLog({ body: E.aKv(E.kv('a', E.aArr(E.aStr('x'), E.aKv(E.kv('b', E.aInt(1))))))})];
  const run = (buf: Buffer, label: string) => {
    for (const decode of [decodeLogsRequest, decodeMetricsRequest]) {
      const t0 = performance.now();
      try { decode(buf); } catch (e) { expect(e, label).toBeInstanceOf(OtlpDecodeError); }
      expect(performance.now() - t0, label).toBeLessThan(250);
    }
  };

  it('random bytes (4000 inputs, 0-600 bytes)', () => {
    for (const seed of seeds) {
      const rnd = E.prng(seed);
      for (let i = 0; i < 800; i++) {
        const n = Math.floor(rnd() * 600);
        const buf = Buffer.alloc(n);
        for (let j = 0; j < n; j++) buf[j] = Math.floor(rnd() * 256);
        if (n > 0 && rnd() < 0.5) buf[0] = 0x0a; // bias toward a plausible first tag
        run(buf, `seed ${seed} #${i}`);
      }
    }
  });

  it('random mutations, splices, insertions, deletions and truncations of valid messages (5000 inputs)', () => {
    for (const seed of seeds) {
      const rnd = E.prng(100 + seed);
      for (let i = 0; i < 1000; i++) {
        let b = Buffer.from(corpus[Math.floor(rnd() * corpus.length)]!);
        const ops = 1 + Math.floor(rnd() * 4);
        for (let o = 0; o < ops && b.length > 0; o++) {
          const pos = Math.floor(rnd() * b.length);
          const op = Math.floor(rnd() * 5);
          if (op === 0) b[pos] = Math.floor(rnd() * 256);
          else if (op === 1) b = Buffer.concat([b.subarray(0, pos), Buffer.from([Math.floor(rnd() * 256)]), b.subarray(pos)]);
          else if (op === 2) b = Buffer.concat([b.subarray(0, pos), b.subarray(pos + 1)]);
          else if (op === 3) b = b.subarray(0, pos);
          else { const q = Math.floor(rnd() * b.length); b = Buffer.concat([b.subarray(0, pos), b.subarray(q)]); }
        }
        run(b, `seed ${seed} #${i}`);
      }
    }
  });

  it('adversarial: 5 MiB of nested/empty structures stays within the field budget and time', () => {
    const t0 = performance.now();
    const nested = Buffer.alloc(5 * 1024 * 1024 - 16);
    for (let i = 0; i < nested.length - 1; i += 2) { nested[i] = 0x0a; nested[i + 1] = 0x00; } // 2.6M empty resource_logs
    expect(() => decodeLogsRequest(nested)).toThrow(OtlpDecodeError);
    expect(performance.now() - t0).toBeLessThan(2000);
  });
});

describe('OTLP/JSON converter', () => {
  const doc = {
    resourceLogs: [{ resource: { attributes: [{ key: 'service.name', value: { stringValue: 'j' } }] }, scopeLogs: [{ scope: { name: 'lib' }, logRecords: [
      { timeUnixNano: '1700000000123456789', severityNumber: 'SEVERITY_NUMBER_WARN', body: { stringValue: 'w' }, traceId: 'AB'.repeat(16), spanId: '00'.repeat(8),
        attributes: [{ key: 'i', value: { intValue: '9223372036854775807' } }, { key: 'd', value: { doubleValue: 1.25 } }, { key: 'a', value: { arrayValue: { values: [{ stringValue: 'x' }] } } }, { key: 'bytes', value: { bytesValue: 'AAE=' } }] },
    ] }] }],
  };
  it('logs: names, hex ids, int64 strings, enum names, zero ids and bytes dropped', () => {
    const r = jsonLogsRequest(doc).resources[0]!.records[0]!;
    expect(r).toMatchObject({ timeNs: 1700000000123456789n, severityNumber: 13, body: 'w', traceId: 'ab'.repeat(16), scope: 'lib' });
    expect(r.spanId).toBeUndefined();
    expect(Object.fromEntries(r.attributes)).toEqual({ i: '9223372036854775807', d: 1.25, a: ['x'] });
  });
  it('metrics: gauge and sum with enum temporality, histogram points counted', () => {
    const d = jsonMetricsRequest({ resourceMetrics: [{ resource: {}, scopeMetrics: [{ metrics: [
      { name: 'g', gauge: { dataPoints: [{ asDouble: 1.5, timeUnixNano: '5' }, { asInt: '7' }] } },
      { name: 's', sum: { aggregationTemporality: 'AGGREGATION_TEMPORALITY_CUMULATIVE', isMonotonic: true, dataPoints: [{ asInt: 1 }] } },
      { name: 'h', histogram: { aggregationTemporality: 2, dataPoints: [{}, {}] } },
    ] }] }] }).resources[0]!.metrics;
    expect(d[0]).toMatchObject({ kind: 'gauge', pointCount: 2 });
    expect(d[0]!.points.map((p) => p.value)).toEqual([1.5, 7]);
    expect(d[1]).toMatchObject({ kind: 'sum', temporality: 2, monotonic: true });
    expect(d[2]).toMatchObject({ kind: 'histogram', pointCount: 2 });
  });
  it('shape errors are OtlpDecodeError; limits are OtlpLimitError; deep nesting is rejected; unknown fields ignored', () => {
    for (const bad of [[], 'x', 1, { resourceLogs: 5 }, { resourceLogs: [1] }, { resourceLogs: [{ scopeLogs: [{ logRecords: [{ timeUnixNano: 'abc' }] }] }] }, { resourceLogs: [{ scopeLogs: [{ logRecords: [{ body: { stringValue: 1 } }] }] }] }]) {
      expect(() => jsonLogsRequest(bad)).toThrow(OtlpDecodeError);
    }
    const rec = { body: { stringValue: 'x' } };
    expect(() => jsonLogsRequest({ resourceLogs: [{ scopeLogs: [{ logRecords: Array.from({ length: 1001 }, () => rec) }] }] })).toThrow(OtlpLimitError);
    let v: unknown = { stringValue: 'x' };
    for (let i = 0; i < 50_000; i++) v = { arrayValue: { values: [v] } };
    expect(() => jsonLogsRequest({ resourceLogs: [{ scopeLogs: [{ logRecords: [{ body: v }] }] }] })).toThrow(OtlpDecodeError);
    expect(jsonLogsRequest({ resourceLogs: [], somethingNew: { a: 1 } }).resources).toEqual([]);
  });
});

describe('mapping A-10 (pure)', () => {
  const logsOf = (spec: E.LogSpec, res = svc()) => mapLogs(decodeLogsRequest(oneLog(spec, res)), 'k', RECEIVED);
  const ev = (spec: E.LogSpec, res = svc()) => logsOf(spec, res).events[0] as any;

  it('severity: every boundary of the number mapping, then severity_text fallback, then info', () => {
    const expected: Record<number, string> = { 1: 'debug', 4: 'debug', 5: 'debug', 8: 'debug', 9: 'info', 12: 'info', 13: 'warn', 16: 'warn', 17: 'error', 20: 'error', 21: 'fatal', 24: 'fatal' };
    for (const [n, s] of Object.entries(expected)) expect(severityName(Number(n), ''), n).toBe(s);
    expect(severityName(0, 'WARNING')).toBe('warn');
    expect(severityName(0, 'Critical')).toBe('fatal');
    expect(severityName(0, 'trace')).toBe('debug');
    expect(severityName(25, 'error')).toBe('error');
    expect(severityName(-1, '')).toBe('info');
    expect(severityName(0, 'gibberish')).toBe('info');
  });

  it('maps service, release, logger, severity, message, attributes, ids and the timestamp; envelope validates with the shared schema', () => {
    const batch = mapLogs(decodeLogsRequest(richLogs()), 'req', RECEIVED);
    expect(batch.rejections).toEqual([]);
    const e = batch.events[0] as any;
    expect(e).toMatchObject({ schema_version: 1, event_type: 'log', severity: 'error', service: { name: 'payment-api', version: '1.4.2' }, release: '1.4.2', trace_id: 'ab'.repeat(16), span_id: 'cd'.repeat(8), occurred_at: '2023-11-14T22:13:20.123Z', payload: { message: 'boom', logger: 'auth-lib' } });
    expect(e.attributes).toMatchObject({ n: 5, d: 1.5, b: true, arr: '["x",2]', kv: '{"a":1}', host: 'h1' });
    expect(e.attributes['service.name']).toBeUndefined();
    for (const x of batch.events) expect(normalizeEvent(x).ok, JSON.stringify(normalizeEvent(x))).toBe(true);
    // second record: structured body -> body object + message from body.message; time from observed_time
    const e1 = batch.events[1] as any;
    expect(e1.payload).toMatchObject({ message: 'hello', body: { message: 'hello', code: 7 } });
    expect(e1.occurred_at).toBe('2023-11-14T22:13:21.000Z');
  });

  it('timestamp fallbacks: time, then observed, then received; zero falls through', () => {
    expect(ev({ timeNs: E.NS(1000), observedNs: E.NS(2000) }).occurred_at).toBe('1970-01-01T00:00:01.000Z');
    expect(ev({ timeNs: 0n, observedNs: E.NS(2000) }).occurred_at).toBe('1970-01-01T00:00:02.000Z');
    expect(ev({}).occurred_at).toBe(RECEIVED.toISOString());
    expect(ev({ timeNs: 2n ** 64n - 1n }).occurred_at.startsWith('2554-')).toBe(true); // far future is kept here; accept() clamps it (clock policy)
    expect(nsToIso(1_700_000_000_123_456_789n)).toBe('2023-11-14T22:13:20.123Z');
  });

  it('message: string body, int/double/bool/array bodies as JSON text, empty body, long body bounded', () => {
    expect(ev({ body: E.aStr('plain') }).payload.message).toBe('plain');
    expect(ev({ body: E.aInt(42) }).payload.message).toBe('42');
    expect(ev({ body: E.aDbl(1.5) }).payload.message).toBe('1.5');
    expect(ev({ body: E.aBool(false) }).payload.message).toBe('false');
    expect(ev({ body: E.aArr(E.aStr('a'), E.aInt(1)) }).payload.message).toBe('["a",1]');
    expect(ev({}).payload.message).toBe('');
    expect(Buffer.byteLength(ev({ body: E.aStr('é'.repeat(50_000)) }).payload.message)).toBeLessThanOrEqual(16 * 1024);
    expect(ev({ body: E.aKv(E.kv('a', E.aInt(1))) }).payload.message).toBe('{"a":1}');
  });

  it('service identity: service.name missing or blank rejects the record; nexus.release overrides service.version; environment attributes are ignored', () => {
    const missing = logsOf({ body: E.aStr('x') }, [['host', E.aStr('h')]]);
    expect(missing.events).toEqual([]);
    expect(missing.rejections).toEqual([{ count: 1, message: expect.stringContaining('service.name missing') }]);
    expect(logsOf({}, [['service.name', E.aStr('  ')]]).rejections).toHaveLength(1);
    const e = ev({}, [['service.name', E.aStr('s')], ['service.version', E.aStr('1.0')], ['nexus.release', E.aStr('2026.11')], ['deployment.environment', E.aStr('staging')], ['deployment.environment.name', E.aStr('x')]]);
    expect(e.release).toBe('2026.11');
    expect(e.service.version).toBe('1.0');
    expect(Object.keys(e.attributes)).toEqual([]);
  });

  it('resource attributes never become tenancy fields and never override record attributes', () => {
    const e = ev({ attrs: [['k', E.aStr('record')]] }, [['service.name', E.aStr('s')], ['k', E.aStr('resource')], ['organization_id', E.aStr('evil')], ['project_id', E.aStr('evil')]]);
    expect(e.organization_id).toBeUndefined();
    expect(e.project_id).toBeUndefined();
    expect(e.attributes.k).toBe('record');
    expect(e.attributes.organization_id).toBe('evil'); // plain, untrusted attribute data
  });

  it('attribute bounds: 65 keys at most reach the shared bounds (which flag attributes_truncated); long strings are cut', () => {
    const attrs: Array<[string, Buffer]> = Array.from({ length: 100 }, (_, i) => [`k${i}`, E.aInt(i)]);
    const e = ev({ attrs });
    expect(Object.keys(e.attributes).length).toBe(65);
    const n = normalizeEvent(e);
    expect(n.ok && n.event.flags).toContain('attributes_truncated');
    expect(Buffer.byteLength(ev({ attrs: [['s', E.aStr('x'.repeat(20_000))]] }).attributes.s)).toBe(4097);
  });

  it('deterministic ids: sha256(requestKey:position) as a UUID; same key and position => same id; another key or position => different', () => {
    const a = deriveEventId('k', 0);
    expect(a).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(deriveEventId('k', 0)).toBe(a);
    expect(deriveEventId('k', 1)).not.toBe(a);
    expect(deriveEventId('j', 0)).not.toBe(a);
    const b1 = mapLogs(decodeLogsRequest(richLogs()), 'req', RECEIVED).events.map((x: any) => x.event_id);
    const b2 = mapLogs(decodeLogsRequest(richLogs()), 'req', new Date()).events.map((x: any) => x.event_id);
    expect(b1).toEqual(b2);
    expect(new Set(b1).size).toBe(2);
  });

  const metricsOf = (m: Buffer, res = svc()) => mapMetrics(decodeMetricsRequest(oneMetric(m, res)), 'k', RECEIVED);
  it('metrics: gauge -> gauge, delta sum -> sum_delta with name, unit, value, attributes (point + resource); others rejected per data point with actionable text', () => {
    const b = mapMetrics(decodeMetricsRequest(E.metricsRequest(E.resourceMetrics([['service.name', E.aStr('s')], ['host', E.aStr('h')]], [E.scopeMetrics([
      E.metric('g', 'items', E.gauge([E.numberPoint({ asDouble: 1.5, timeNs: E.NS(1_700_000_000_000), attrs: [['q', E.aStr('a')]] })])),
      E.metric('c', '1', E.sum([E.numberPoint({ asInt: 8n }), E.numberPoint({ asInt: 9n })], 1)),
      E.metric('cum', '1', E.sum([E.numberPoint({ asInt: 1n }), E.numberPoint({ asInt: 2n }), E.numberPoint({ asInt: 3n })], 2)),
      E.metric('unspec', '1', E.sum([E.numberPoint({ asInt: 1n })], 0)),
      E.metric('h', 'ms', E.histogram(4)),
      E.metric('eh', 'ms', E.expHistogram(2)),
      E.metric('sm', 'ms', E.summary(1)),
    ])]))), 'req', RECEIVED);
    const evs = b.events as any[];
    expect(evs).toHaveLength(3);
    expect(evs[0]).toMatchObject({ event_type: 'metric', payload: { name: 'g', kind: 'gauge', value: 1.5, unit: 'items' }, occurred_at: '2023-11-14T22:13:20.000Z', attributes: { q: 'a', host: 'h' } });
    expect(evs[1].payload).toMatchObject({ name: 'c', kind: 'sum_delta', value: 8 });
    expect(evs[2].payload.value).toBe(9);
    expect(evs[1].occurred_at).toBe(RECEIVED.toISOString());
    for (const x of evs) expect(normalizeEvent(x).ok).toBe(true);
    expect(b.total).toBe(1 + 2 + 3 + 1 + 4 + 2 + 1);
    const byMsg = Object.fromEntries(b.rejections.map((r) => [r.message.split(' ')[0] + ' ' + r.message.split(' ')[1], r.count]));
    expect(b.rejections.reduce((n, r) => n + r.count, 0)).toBe(3 + 1 + 4 + 2 + 1);
    expect(b.rejections.find((r) => r.message.startsWith('cumulative sum "cum"'))).toMatchObject({ count: 3 });
    expect(b.rejections.find((r) => r.message.includes('OTEL_EXPORTER_OTLP_METRICS_TEMPORALITY_PREFERENCE=delta'))).toBeDefined();
    expect(b.rejections.find((r) => r.message.startsWith('histogram "h"'))).toMatchObject({ count: 4 });
    expect(b.rejections.find((r) => r.message.startsWith('exponential histogram'))).toMatchObject({ count: 2 });
    expect(b.rejections.find((r) => r.message.startsWith('summary'))).toMatchObject({ count: 1 });
    void byMsg;
    // ids are positional over ALL data points, so a rejected metric does not shift later ids
    expect(evs[0].event_id).toBe(deriveEventId('req', 0));
    expect(evs[2].event_id).toBe(deriveEventId('req', 2));
  });

  it('metrics: no-value flag, NaN/infinity, missing value, unit trimmed/bounded, missing service.name', () => {
    const b = metricsOf(E.metric('g', ' ms ', E.gauge([E.numberPoint({ asDouble: 1, flags: 1 }), E.numberPoint({ asDouble: NaN }), E.numberPoint({ asDouble: Infinity }), E.numberPoint({}), E.numberPoint({ asDouble: 7 })])));
    expect(b.events).toHaveLength(1);
    expect((b.events[0] as any).payload).toMatchObject({ value: 7, unit: 'ms' });
    expect(b.rejections.reduce((n, r) => n + r.count, 0)).toBe(4);
    const noSvc = metricsOf(E.metric('g', undefined, E.gauge([E.numberPoint({ asDouble: 1 }), E.numberPoint({ asDouble: 2 })])), [['host', E.aStr('x')]]);
    expect(noSvc.events).toEqual([]);
    expect(noSvc.rejections).toEqual([{ count: 2, message: expect.stringContaining('service.name missing') }]);
  });
});

describe('responses', () => {
  it('protobuf partial_success bytes are exactly {1: {1: n, 2: message}} and empty on success', () => {
    expect(encodeProtobufResponse(undefined).length).toBe(0);
    const buf = encodeProtobufResponse({ rejected: 3, messages: [{ count: 3, message: 'abc' }] });
    const msg = Buffer.from('abc (3 records)');
    expect([...buf]).toEqual([0x0a, 2 + 2 + msg.length, 0x08, 0x03, 0x12, msg.length, ...msg]);
    expect(E.readPartialSuccess(buf)).toEqual({ rejected: 3, message: 'abc (3 records)' });
  });
  it('error message: counts, at most five distinct reasons, bounded length', () => {
    const many = Array.from({ length: 9 }, (_, i) => ({ count: 1, message: `reason ${i}` }));
    expect(errorMessage({ rejected: 9, messages: many })).toContain('and 4 more reasons');
    expect(errorMessage({ rejected: 1, messages: [{ count: 1, message: 'x'.repeat(5000) }] }).length).toBeLessThanOrEqual(1000);
  });
});
