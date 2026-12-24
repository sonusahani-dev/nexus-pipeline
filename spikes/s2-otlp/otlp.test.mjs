// S-2: OTLP/HTTP decoding and mapping. Payload bytes come from the OFFICIAL OpenTelemetry JS exporters
// (JSON + protobuf, with and without gzip) talking to our receiver; malformed/edge payloads are crafted.
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { trace, ROOT_CONTEXT, diag, DiagLogLevel } from '@opentelemetry/api';
import { SeverityNumber } from '@opentelemetry/api-logs';
import { LoggerProvider, SimpleLogRecordProcessor } from '@opentelemetry/sdk-logs';
import { OTLPLogExporter as JsonLogExporter } from '@opentelemetry/exporter-logs-otlp-http';
import { OTLPLogExporter as ProtoLogExporter } from '@opentelemetry/exporter-logs-otlp-proto';
import { MeterProvider, PeriodicExportingMetricReader } from '@opentelemetry/sdk-metrics';
import { OTLPMetricExporter as JsonMetricExporter, AggregationTemporalityPreference } from '@opentelemetry/exporter-metrics-otlp-http';
import { OTLPMetricExporter as ProtoMetricExporter } from '@opentelemetry/exporter-metrics-otlp-proto';
import { resourceFromAttributes } from '@opentelemetry/resources';
import { createReceiver, LogsReq, applyClockPolicy, mapLogs, deriveEventId, LIMITS } from './otlp.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const results = {};
const batches = [];
const diagMsgs = [];
let server, base;

const AUTH = { Authorization: 'Bearer nxs_production_abcd1234_secret' };
const resource = resourceFromAttributes({ 'service.name': 'payment-api', 'service.version': '1.4.2', 'deployment.environment.name': 'production' });

before(async () => {
  const r = createReceiver({ environment: 'production', onBatch: (b) => batches.push(b) });
  server = r.server;
  results._stats = r.stats;
  await new Promise((res) => server.listen(0, '127.0.0.1', res));
  base = `http://127.0.0.1:${server.address().port}`;
  diag.setLogger({ error: (...a) => diagMsgs.push(['error', a.join(' ')]), warn: (...a) => diagMsgs.push(['warn', a.join(' ')]), info() {}, debug() {}, verbose() {} }, DiagLogLevel.WARN);
});
after(async () => {
  fs.mkdirSync(path.join(here, 'results'), { recursive: true });
  fs.writeFileSync(path.join(here, 'results', 'otlp-report.json'), JSON.stringify({ ...results, _stats: undefined, environment_mismatch_count: results._stats.environment_mismatch }, null, 2));
  await new Promise((res) => server.close(res));
});

async function sendLogs(Exporter, { compression } = {}) {
  const start = batches.length;
  const exporter = new Exporter({ url: `${base}/api/v1/otlp/v1/logs`, headers: AUTH, compression });
  const provider = new LoggerProvider({ resource, processors: [new SimpleLogRecordProcessor({ exporter })] });
  const logger = provider.getLogger('payments', '1.0.0');
  const ctx = trace.setSpanContext(ROOT_CONTEXT, { traceId: '4bf92f3577b34da6a3ce929d0e0e4736', spanId: '00f067aa0ba902b7', traceFlags: 1 });
  logger.emit({ severityNumber: SeverityNumber.ERROR, severityText: 'ERROR', body: 'Database connection timeout after 5000ms', attributes: { endpoint: '/api/payments', status_code: 500, duration_ms: 5000.5, retry: true, tags: ['a', 'b'] }, context: ctx });
  logger.emit({ severityNumber: SeverityNumber.INFO, body: { message: 'structured body', code: 7, nested: { a: 1 } }, attributes: {} });
  logger.emit({ severityNumber: SeverityNumber.FATAL2, body: 'fatal thing', attributes: {} });
  logger.emit({ body: 'no severity at all', severityText: 'warning', attributes: {} });
  await provider.forceFlush();
  await provider.shutdown();
  // SimpleLogRecordProcessor exports every record as its own request: merge them into one logical batch
  const got = batches.slice(start);
  return [{ source: got[0]?.source, requests: got.length, accepted: got.flatMap((b) => b.accepted), rejected: got.flatMap((b) => b.rejected) }];
}

async function sendMetrics(Exporter, temporalityPreference, { compression } = {}) {
  const start = batches.length;
  const exporter = new Exporter({ url: `${base}/api/v1/otlp/v1/metrics`, headers: AUTH, temporalityPreference, compression });
  const reader = new PeriodicExportingMetricReader({ exporter, exportIntervalMillis: 600000 });
  const provider = new MeterProvider({ resource, readers: [reader] });
  const meter = provider.getMeter('m');
  meter.createObservableGauge('db.pool.utilization', { unit: '1' }).addCallback((r) => r.observe(0.97, { pool: 'main' }));
  const counter = meter.createCounter('http.server.requests');
  counter.add(5, { route: '/pay' }); counter.add(3, { route: '/pay' });
  const hist = meter.createHistogram('http.server.duration', { unit: 'ms' });
  hist.record(120); hist.record(80);
  meter.createUpDownCounter('queue.depth').add(-2);
  await provider.forceFlush();
  await provider.shutdown();
  return batches.slice(start);
}

const strip = (e) => { const { event_id, occurred_at, sdk, _flags, ...rest } = e; return rest; };
const sortByMsg = (evs) => [...evs].sort((a, b) => a.payload.message.localeCompare(b.payload.message));

const post = (p, body, headers = {}) => fetch(`${base}${p}`, { method: 'POST', body, headers: { ...AUTH, ...headers } });

describe('S-2 official exporters -> receiver -> canonical envelope', () => {
  let protoLogs, jsonLogs;

  it('logs: official PROTOBUF exporter payload decodes and maps (severity, ids, attributes, body kinds, service/release)', async () => {
    const errs = diagMsgs.length;
    [protoLogs] = await sendLogs(ProtoLogExporter);
    assert.equal(diagMsgs.length, errs, `exporter reported problems: ${JSON.stringify(diagMsgs.slice(errs))}`);
    assert.equal(protoLogs.source, 'proto');
    assert.equal(protoLogs.rejected.length, 0);
    assert.equal(protoLogs.accepted.length, 4);
    const by = Object.fromEntries(protoLogs.accepted.map((e) => [e.payload.message, e]));
    const err = by['Database connection timeout after 5000ms'];
    assert.equal(err.severity, 'error');
    assert.equal(err.trace_id, '4bf92f3577b34da6a3ce929d0e0e4736');
    assert.equal(err.span_id, '00f067aa0ba902b7');
    assert.equal(err.service.name, 'payment-api');
    assert.equal(err.service.version, '1.4.2');
    assert.equal(err.release, '1.4.2');
    assert.equal(err.payload.logger, 'payments');
    assert.deepEqual(err.attributes, { endpoint: '/api/payments', status_code: 500, duration_ms: 5000.5, retry: true, tags: '["a","b"]' });
    assert.equal(by['fatal thing'].severity, 'fatal');
    assert.equal(by['no severity at all'].severity, 'warn', 'falls back to severityText when severityNumber is absent');
    const kv = protoLogs.accepted.find((e) => e.payload.body);
    assert.deepEqual(kv.payload.body, { message: 'structured body', code: '7', nested: { a: '1' } }, 'int64 inside kvlist becomes a string (never lossy)');
    assert.equal(kv.payload.message, 'structured body');
    assert.ok(!('trace_id' in by['fatal thing']), 'no trace context => no trace_id');
  });

  it('logs: official JSON exporter payload maps to the SAME envelopes as protobuf (modulo ids/timestamps)', async () => {
    [jsonLogs] = await sendLogs(JsonLogExporter);
    assert.equal(jsonLogs.source, 'json');
    assert.equal(jsonLogs.rejected.length, 0);
    assert.deepEqual(sortByMsg(jsonLogs.accepted).map(strip), sortByMsg(protoLogs.accepted).map(strip));
  });

  it('logs: gzip compression for protobuf and JSON (official exporters) decodes identically', async () => {
    const [p] = await sendLogs(ProtoLogExporter, { compression: 'gzip' });
    const [j] = await sendLogs(JsonLogExporter, { compression: 'gzip' });
    assert.deepEqual(sortByMsg(p.accepted).map(strip), sortByMsg(protoLogs.accepted).map(strip));
    assert.deepEqual(sortByMsg(j.accepted).map(strip), sortByMsg(protoLogs.accepted).map(strip));
  });

  for (const [name, Exporter] of [['protobuf', ProtoMetricExporter], ['JSON', JsonMetricExporter]]) {
    it(`metrics (${name}, DELTA): gauge + delta counter accepted; histogram and cumulative up-down counter rejected with partial_success`, async () => {
      const errs = diagMsgs.length;
      const [b] = await sendMetrics(Exporter, AggregationTemporalityPreference.DELTA);
      const kinds = b.accepted.map((e) => `${e.payload.name}:${e.payload.kind}:${e.payload.value}`).sort();
      assert.deepEqual(kinds, ['db.pool.utilization:gauge:0.97', 'http.server.requests:sum_delta:8']);
      assert.deepEqual(b.accepted.find((e) => e.payload.name === 'http.server.requests').attributes, { route: '/pay' });
      const codes = b.rejected.map((r) => r.code).sort();
      assert.deepEqual(codes, ['unsupported_metric_histogram', 'unsupported_temporality_cumulative']);
      const newDiag = diagMsgs.slice(errs);
      assert.ok(newDiag.every(([lvl]) => lvl === 'warn'), `no exporter ERROR (no retry storm) expected: ${JSON.stringify(newDiag)}`);
      results[`metrics_${name}_delta_partial_success_diag`] = newDiag.map((d) => d[1].slice(0, 160));
    });

    it(`metrics (${name}, CUMULATIVE default): only the gauge is accepted; counters and histogram rejected`, async () => {
      const [b] = await sendMetrics(Exporter, AggregationTemporalityPreference.CUMULATIVE);
      assert.deepEqual(b.accepted.map((e) => e.payload.name), ['db.pool.utilization']);
      assert.equal(b.rejected.length, 3);
      assert.ok(b.rejected.some((r) => r.message?.includes('OTEL_EXPORTER_OTLP_METRICS_TEMPORALITY_PREFERENCE=delta')));
    });
  }

  it('metrics: environment mismatch between resource attribute and credential is counted but never trusted', () => {
    assert.ok(results._stats.environment_mismatch === 0, 'all exporters declared production = credential environment');
  });
});

describe('S-2 malformed and hostile requests', () => {
  let goodProto;
  before(async () => {
    const exporter = new ProtoLogExporter({ url: `${base}/api/v1/otlp/v1/logs`, headers: AUTH });
    void exporter; // payload bytes captured below by encoding the same shape with the generated encoder
    goodProto = Buffer.from(LogsReq.encode(LogsReq.create({ resourceLogs: [{ resource: { attributes: [{ key: 'service.name', value: { stringValue: 's' } }] }, scopeLogs: [{ logRecords: Array.from({ length: 20 }, (_, i) => ({ timeUnixNano: String(BigInt(Date.now()) * 1_000_000n), severityNumber: 9, body: { stringValue: `message number ${i}` } })) }] }] })).finish());
  });

  const protoH = { 'content-type': 'application/x-protobuf' };
  const jsonH = { 'content-type': 'application/json' };

  it('no/invalid credential -> 401 (before any decoding)', async () => {
    const r = await fetch(`${base}/api/v1/otlp/v1/logs`, { method: 'POST', body: goodProto, headers: protoH });
    assert.equal(r.status, 401);
  });

  it('unsupported content-type -> 415; unsupported encoding -> 415; wrong method -> 405; unknown path -> 404', async () => {
    assert.equal((await post('/api/v1/otlp/v1/logs', 'x', { 'content-type': 'text/plain' })).status, 415);
    assert.equal((await post('/api/v1/otlp/v1/logs', goodProto, { ...protoH, 'content-encoding': 'br' })).status, 415);
    assert.equal((await fetch(`${base}/api/v1/otlp/v1/logs`, { method: 'GET', headers: AUTH })).status, 405);
    assert.equal((await post('/api/v1/otlp/v1/nope', goodProto, protoH)).status, 404);
  });

  it('garbage / invalid JSON / JSON of the wrong shape -> 400, never 500', async () => {
    assert.equal((await post('/api/v1/otlp/v1/logs', crypto.randomBytes(200), protoH)).status, 400);
    assert.equal((await post('/api/v1/otlp/v1/logs', '{not json', jsonH)).status, 400);
    assert.equal((await post('/api/v1/otlp/v1/logs', '[1,2,3]', jsonH)).status, 400);
    assert.equal((await post('/api/v1/otlp/v1/logs', 'null', jsonH)).status, 400);
  });

  it('truncated protobuf: detected at most cut points, never a 500; boundary cuts are undetectable (measured)', async () => {
    const codes = [];
    for (let i = 1; i <= 12; i++) codes.push((await post('/api/v1/otlp/v1/logs', goodProto.subarray(0, Math.floor((goodProto.length * i) / 13)), protoH)).status);
    assert.ok(codes.every((c) => c === 200 || c === 400), `unexpected statuses ${codes}`);
    results.truncated_protobuf_statuses = codes;
    assert.ok(codes.filter((c) => c === 400).length >= 8, `expected most truncations rejected: ${codes}`);
  });

  it('invalid gzip -> 400; decompression bomb (50 MiB of zeros, ~50 KB on the wire) -> 413; oversize compressed body -> 413', async () => {
    assert.equal((await post('/api/v1/otlp/v1/logs', Buffer.from('not gzip'), { ...protoH, 'content-encoding': 'gzip' })).status, 400);
    const bomb = zlib.gzipSync(Buffer.alloc(50 * 1024 * 1024));
    assert.ok(bomb.length < LIMITS.maxCompressedBytes, `bomb is ${bomb.length} bytes`);
    assert.equal((await post('/api/v1/otlp/v1/logs', bomb, { ...protoH, 'content-encoding': 'gzip' })).status, 413);
    assert.equal((await post('/api/v1/otlp/v1/logs', crypto.randomBytes(1.5 * 1024 * 1024), protoH)).status, 413);
    results.bomb_wire_bytes = bomb.length;
  });

  it('forward compatibility: unknown protobuf fields and unknown JSON fields are ignored', async () => {
    const unknown = Buffer.concat([goodProto, Buffer.from([0x9a, 0x06, 0x03, 0x61, 0x62, 0x63])]); // field 99, len-delimited "abc"
    assert.equal((await post('/api/v1/otlp/v1/logs', unknown, protoH)).status, 200);
    const j = { futureTopLevel: 1, resourceLogs: [{ futureField: true, resource: { attributes: [{ key: 'service.name', value: { stringValue: 's' } }] }, scopeLogs: [{ logRecords: [{ body: { stringValue: 'hi' }, severityNumber: 9, timeUnixNano: String(BigInt(Date.now()) * 1_000_000n), futureRecordField: 'x' }] }] }] };
    const before = batches.length;
    assert.equal((await post('/api/v1/otlp/v1/logs', JSON.stringify(j), jsonH)).status, 200);
    assert.equal(batches[before].accepted.length, 1);
  });

  it('empty request is valid (200, nothing accepted); traces endpoint answers 200 with partial_success (tier 1 does not store spans)', async () => {
    assert.equal((await post('/api/v1/otlp/v1/logs', '{}', jsonH)).status, 200);
    assert.equal((await post('/api/v1/otlp/v1/logs', Buffer.alloc(0), protoH)).status, 200);
    const spans = { resourceSpans: [{ scopeSpans: [{ spans: [{ name: 'a' }, { name: 'b' }] }] }] };
    const r = await post('/api/v1/otlp/v1/traces', JSON.stringify(spans), jsonH);
    assert.equal(r.status, 200);
    assert.deepEqual((await r.json()).partialSuccess, { rejectedSpans: 2, errorMessage: 'traces are not supported in tier 1' });
  });

  it('responses follow the request encoding (protobuf in -> protobuf out) and carry X-Nexus-Server-Time', async () => {
    const r = await post('/api/v1/otlp/v1/logs', goodProto, protoH);
    assert.equal(r.headers.get('content-type'), 'application/x-protobuf');
    assert.ok(Date.parse(r.headers.get('x-nexus-server-time')));
  });
});

describe('S-2 mapping edge cases (crafted JSON)', () => {
  const mk = (rec, resAttrs = [{ key: 'service.name', value: { stringValue: 'svc' } }]) => ({ resourceLogs: [{ resource: { attributes: resAttrs }, scopeLogs: [{ scope: { name: 'x' }, logRecords: [rec] }] }] });
  const run = (rec, resAttrs, nowMs = Date.now()) => mapLogs(mk(rec, resAttrs), { source: 'json', now: nowMs, requestKey: 'k', environment: 'production', metrics: { environment_mismatch: 0 } });
  const nowNs = () => String(BigInt(Date.now()) * 1_000_000n);

  it('timestamps: time -> observedTime -> server time fallbacks; nanosecond precision survives as ms', () => {
    const a = run({ timeUnixNano: '1700000000123456789', body: { stringValue: 'a' } }, undefined, 1700000000500);
    assert.equal(a.events[0].occurred_at, '2023-11-14T22:13:20.123Z');
    const b = run({ timeUnixNano: '0', observedTimeUnixNano: '1700000001000000000', body: { stringValue: 'b' } });
    assert.equal(b.events[0].occurred_at, '2023-11-14T22:13:21.000Z');
    const c = run({ body: { stringValue: 'c' } }, undefined, 1700000002000);
    assert.equal(c.events[0].occurred_at, '2023-11-14T22:13:22.000Z');
  });

  it('timestamp given as a JSON NUMBER (spec allows string or number) also works', () => {
    const r = run({ timeUnixNano: 1700000000000000000, body: { stringValue: 'n' } });
    assert.equal(r.events.length, 1);
  });

  it('ids: all-zero trace/span ids are treated as absent; uppercase hex is lowercased; wrong length dropped', () => {
    const r = run({ timeUnixNano: nowNs(), body: { stringValue: 'x' }, traceId: '00000000000000000000000000000000', spanId: '0000000000000000' });
    assert.ok(!('trace_id' in r.events[0]) && !('span_id' in r.events[0]));
    const u = run({ timeUnixNano: nowNs(), body: { stringValue: 'x' }, traceId: '4BF92F3577B34DA6A3CE929D0E0E4736', spanId: 'short' });
    assert.equal(u.events[0].trace_id, '4bf92f3577b34da6a3ce929d0e0e4736');
    assert.ok(!('span_id' in u.events[0]));
  });

  it('severity: out-of-range numbers fall back to severityText then info; boundary values map correctly', () => {
    const f = (sn, st) => run({ timeUnixNano: nowNs(), severityNumber: sn, severityText: st, body: { stringValue: 'x' } }).events[0].severity;
    assert.deepEqual([1, 4, 5, 8, 9, 12, 13, 16, 17, 20, 21, 24].map((n) => f(n)), ['debug', 'debug', 'debug', 'debug', 'info', 'info', 'warn', 'warn', 'error', 'error', 'fatal', 'fatal']);
    assert.equal(f(99, 'ERROR'), 'fatal', 'severityNumber>=21 maps to fatal even when out of spec range (documented choice)');
    assert.equal(f(0, 'critical'), 'fatal');
    assert.equal(f(0, 'weird'), 'info');
  });

  it('attributes: int64 beyond 2^53 become strings, doubles stay numbers, arrays/kvlists JSON-encoded, bytes dropped, >64 keys and >4 KiB values truncated and flagged', () => {
    const attrs = [
      { key: 'big', value: { intValue: '9223372036854775807' } }, { key: 'small', value: { intValue: '42' } }, { key: 'd', value: { doubleValue: 1.5 } },
      { key: 'arr', value: { arrayValue: { values: [{ intValue: '1' }, { stringValue: 'x' }] } } }, { key: 'kv', value: { kvlistValue: { values: [{ key: 'a', value: { boolValue: true } }] } } },
      { key: 'bin', value: { bytesValue: 'AAEC' } }, { key: 'huge', value: { stringValue: 'y'.repeat(10000) } },
      ...Array.from({ length: 70 }, (_, i) => ({ key: `k${i}`, value: { stringValue: 'v' } })),
    ];
    const r = run({ timeUnixNano: nowNs(), body: { stringValue: 'x' }, attributes: attrs });
    const a = r.events[0].attributes;
    assert.equal(a.big, '9223372036854775807');
    assert.equal(a.small, 42);
    assert.equal(a.d, 1.5);
    assert.equal(a.arr, '["1","x"]');
    assert.equal(a.kv, '{"a":true}');
    assert.ok(!('bin' in a));
    assert.equal(a.huge.length, LIMITS.maxAttrValueBytes);
    assert.equal(Object.keys(a).length, LIMITS.maxAttrKeys);
    assert.ok(r.events[0]._flags.includes('attributes_truncated') && r.events[0]._flags.includes('attribute_value_truncated'));
  });

  it('message > 8 KiB is truncated and flagged; non-string bodies (int/double/bool/array) become messages; empty body is allowed', () => {
    const big = run({ timeUnixNano: nowNs(), body: { stringValue: 'm'.repeat(20000) } });
    assert.equal(big.events[0].payload.message.length, LIMITS.maxMessageBytes);
    assert.ok(big.events[0]._flags.includes('message_truncated'));
    const msg = (body) => run({ timeUnixNano: nowNs(), body }).events[0].payload.message;
    assert.equal(msg({ intValue: '12' }), '12');
    assert.equal(msg({ doubleValue: 2.5 }), '2.5');
    assert.equal(msg({ boolValue: true }), 'true');
    assert.equal(msg({ arrayValue: { values: [{ stringValue: 'a' }] } }), '["a"]');
    assert.equal(run({ timeUnixNano: nowNs() }).events[0].payload.message, '');
  });

  it('service identity: missing service.name -> unknown_service; nexus.release overrides service.version; environment mismatch counted', () => {
    const m = { environment_mismatch: 0 };
    const r = mapLogs(mk({ timeUnixNano: nowNs(), body: { stringValue: 'x' } }, [{ key: 'service.version', value: { stringValue: '9' } }, { key: 'nexus.release', value: { stringValue: 'r-7' } }, { key: 'deployment.environment', value: { stringValue: 'staging' } }]), { source: 'json', now: Date.now(), requestKey: 'k', environment: 'production', metrics: m });
    assert.equal(r.events[0].service.name, 'unknown_service');
    assert.equal(r.events[0].release, 'r-7');
    assert.equal(m.environment_mismatch, 1);
  });

  it('schema validation rejects individual records (not the whole request): oversized event and invalid service name', () => {
    const tooBig = mapLogs({ resourceLogs: [{ resource: { attributes: [{ key: 'service.name', value: { stringValue: 's' } }] }, scopeLogs: [{ logRecords: [
      { timeUnixNano: nowNs(), body: { stringValue: 'ok' } },
      { timeUnixNano: nowNs(), body: { kvlistValue: { values: Array.from({ length: 40 }, (_, i) => ({ key: `k${i}`, value: { stringValue: 'z'.repeat(3000) } })) } } },
    ] }] }] }, { source: 'json', now: Date.now(), requestKey: 'k', environment: 'production', metrics: { environment_mismatch: 0 } });
    assert.equal(tooBig.events.length, 1);
    assert.equal(tooBig.rejected[0].code, 'payload_too_large');
    const longName = run({ timeUnixNano: nowNs(), body: { stringValue: 'x' } }, [{ key: 'service.name', value: { stringValue: 's'.repeat(300) } }]);
    assert.equal(longName.events.length, 0);
    assert.equal(longName.rejected[0].code, 'schema_invalid');
  });

  it('deterministic event ids: same body => same ids (idempotent retry); different body or position => different ids', () => {
    assert.equal(deriveEventId('k', 'l', 0, 0, 0), deriveEventId('k', 'l', 0, 0, 0));
    assert.notEqual(deriveEventId('k', 'l', 0, 0, 0), deriveEventId('k', 'l', 0, 0, 1));
    assert.notEqual(deriveEventId('k1', 'l', 0, 0, 0), deriveEventId('k2', 'l', 0, 0, 0));
    assert.match(deriveEventId('k', 'l', 0), /^[0-9a-f]{8}-[0-9a-f]{4}-8[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  });

  it('clock policy (ADR-004 3.7): future >5 min clamped+flagged, >24 h old rejected, >120 s flagged late, in-window untouched', () => {
    const now = Date.parse('2026-11-17T12:00:00Z');
    const ev = (iso) => ({ occurred_at: iso });
    assert.equal(applyClockPolicy(ev('2026-11-17T12:10:00Z'), now).ev.occurred_at, '2026-11-17T12:00:00.000Z');
    assert.ok(applyClockPolicy(ev('2026-11-17T12:10:00Z'), now).ev._flags.includes('clock_skew_clamped'));
    assert.equal(applyClockPolicy(ev('2026-11-17T12:04:00Z'), now).ev.occurred_at, '2026-11-17T12:04:00Z');
    assert.equal(applyClockPolicy(ev('2026-11-16T11:59:59Z'), now).reject.code, 'timestamp_too_old');
    assert.ok(applyClockPolicy(ev('2026-11-17T11:50:00Z'), now).ev._flags.includes('late'));
    assert.deepEqual(applyClockPolicy(ev('2026-11-17T11:59:00Z'), now).ev._flags, []);
  });
});

describe('S-2 performance (decode + map, single thread, this machine)', () => {
  it('measure: 1000 log records (~protobuf vs JSON, median of 30 runs)', () => {
    const N = 1000;
    const recs = Array.from({ length: N }, (_, i) => ({ timeUnixNano: String(BigInt(Date.now()) * 1_000_000n), severityNumber: 17, severityText: 'ERROR', body: { stringValue: `Database connection timeout after ${i}ms on payment-api` }, attributes: [{ key: 'endpoint', value: { stringValue: '/api/payments' } }, { key: 'status_code', value: { intValue: '500' } }, { key: 'duration_ms', value: { doubleValue: 5000.5 } }], traceId: '4bf92f3577b34da6a3ce929d0e0e4736', spanId: '00f067aa0ba902b7' }));
    const resAttrs = [{ key: 'service.name', value: { stringValue: 'payment-api' } }, { key: 'service.version', value: { stringValue: '1.4.2' } }];
    const protoBuf = Buffer.from(LogsReq.encode(LogsReq.fromObject({ resourceLogs: [{ resource: { attributes: resAttrs }, scopeLogs: [{ scope: { name: 'p' }, logRecords: recs.map((r) => ({ ...r, traceId: Buffer.from(r.traceId, 'hex').toString('base64'), spanId: Buffer.from(r.spanId, 'hex').toString('base64') })) }] }] })).finish());
    const jsonBuf = Buffer.from(JSON.stringify({ resourceLogs: [{ resource: { attributes: resAttrs }, scopeLogs: [{ scope: { name: 'p' }, logRecords: recs }] }] }));
    const time = (fn) => { const xs = []; for (let i = 0; i < 30; i++) { const t = performance.now(); fn(); xs.push(performance.now() - t); } xs.sort((a, b) => a - b); return +xs[15].toFixed(2); };
    const ctx = { now: Date.now(), requestKey: 'k', environment: 'production', metrics: { environment_mismatch: 0 } };
    const protoMs = time(() => { const m = LogsReq.decode(protoBuf); const o = LogsReq.toObject(m, { longs: String, enums: Number, bytes: String, defaults: false, arrays: false, objects: false }); const r = mapLogs(o, { ...ctx, source: 'proto' }); if (r.events.length !== N) throw new Error(`mapped ${r.events.length}`); });
    const jsonMs = time(() => { const r = mapLogs(JSON.parse(jsonBuf.toString('utf8')), { ...ctx, source: 'json' }); if (r.events.length !== N) throw new Error(`mapped ${r.events.length}`); });
    const gz = zlib.gzipSync(protoBuf);
    results.perf_1000_log_records = { protobuf_bytes: protoBuf.length, protobuf_gzip_bytes: gz.length, json_bytes: jsonBuf.length, decode_map_protobuf_ms_median: protoMs, decode_map_json_ms_median: jsonMs, note: 'includes Zod validation of every envelope' };
    assert.ok(protoMs < 2000 && jsonMs < 2000);
  });
});
