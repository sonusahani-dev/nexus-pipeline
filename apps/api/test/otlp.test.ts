// Tasks 3.3 / 3.3a: the shared OTLP/HTTP receiver (logs and metrics, tier 1) through real HTTP and PostgreSQL.
// Fake writers are registered on the booted app's EventWriterRegistry and ALWAYS unregistered in finally. Every test uses its own tenant.
// Bytes come from test/otlp-encoder.ts (independent of the production decoder).
import { Agent, request as httpRequest } from 'node:http';
import type { AddressInfo } from 'node:net';
import { gzipSync } from 'node:zlib';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { Test } from '@nestjs/testing';
import { schema, withTenant } from '@nexus/database';
import type { EventType } from '@nexus/shared';
import { AppModule } from '../src/app.module.js';
import { configureApp } from '../src/bootstrap.js';
import { ADMISSION_CONFIG, DEFAULT_ADMISSION_CONFIG } from '../src/modules/ingest/admission.config.js';
import { OtlpDecoder } from '../src/modules/ingest/otlp/otlp.service.js';
import { deriveEventId } from '../src/modules/ingest/otlp/map.js';
import { EventWriterRegistry } from '../src/modules/telemetry/index.js';
import { createSession, createUser, dbs, inboxRows, pools, tenant, type SeededTenant } from './helpers.js';
import * as E from './otlp-encoder.js';

let url: string;
let registry: EventWriterRegistry;
let decoder: OtlpDecoder;
let close: () => Promise<void>;
const ROOMY = {
  projectEventsPerSecond: 1_000_000, projectBurst: 1_000_000, orgEventsPerSecond: 1_000_000, orgBurst: 1_000_000,
  requestsPerSecond: 1_000_000, requestBurst: 1_000_000, ipRequestsPerSecond: 1_000_000, ipBurst: 1_000_000, defaultMonthlyEvents: 1_000_000_000, maxInFlight: 1_000, poolWaitingThreshold: 100_000, random: () => 0,
};
beforeAll(async () => {
  const mod = await Test.createTestingModule({ imports: [AppModule] }).overrideProvider(ADMISSION_CONFIG).useValue({ ...DEFAULT_ADMISSION_CONFIG, ...ROOMY, usageFlushIntervalMs: 60_000 }).compile();
  const app = mod.createNestApplication({ bodyParser: false, logger: false });
  configureApp(app);
  await app.listen(0, '127.0.0.1');
  url = `http://127.0.0.1:${(app.getHttpServer().address() as AddressInfo).port}`;
  registry = app.get(EventWriterRegistry);
  decoder = app.get(OtlpDecoder);
  close = () => app.close();
});
afterAll(async () => { await close(); await Promise.all(Object.values(pools).map((p) => p.end())); });
afterEach(() => { vi.restoreAllMocks(); });

// ------------------------------------------------------------------------------------------------------------- helpers
const PB = 'application/x-protobuf';
interface SendOpts { key?: string | null; ct?: string | null; headers?: Record<string, string>; gzip?: boolean; method?: string }
async function send(t: SeededTenant | undefined, signal: 'logs' | 'metrics', body: Buffer | string, o: SendOpts = {}) {
  const payload = o.gzip ? gzipSync(typeof body === 'string' ? Buffer.from(body) : body) : body;
  const key = o.key === null ? undefined : (o.key ?? t?.apiKey);
  const res = await fetch(`${url}/api/v1/otlp/v1/${signal}`, {
    method: o.method ?? 'POST',
    headers: { ...(o.ct === null ? {} : { 'content-type': o.ct ?? PB }), ...(key ? { authorization: `Bearer ${key}` } : {}), ...(o.gzip ? { 'content-encoding': 'gzip' } : {}), ...o.headers },
    body: (o.method === 'GET' ? undefined : payload) as never,
    signal: AbortSignal.timeout(10_000),
  });
  const buf = Buffer.from(await res.arrayBuffer());
  let json: any; try { json = JSON.parse(buf.toString('utf8')); } catch { json = undefined; }
  return { status: res.status, headers: res.headers, buf, json, ps: res.headers.get('content-type')?.startsWith(PB) ? E.readPartialSuccess(buf) : undefined };
}
const sendJson = (t: SeededTenant, signal: 'logs' | 'metrics', doc: unknown, o: SendOpts = {}) => send(t, signal, JSON.stringify(doc), { ...o, ct: 'application/json' });

const svc = (name = 'payment-api'): Array<[string, Buffer]> => [['service.name', E.aStr(name)], ['service.version', E.aStr('1.4.2')]];
const rec = (over: E.LogSpec = {}): E.LogSpec => ({ timeNs: E.NS(Date.now()), sev: 17, sevText: 'ERROR', body: E.aStr('Database connection timeout'), ...over });
const logs = (specs: E.LogSpec[], res = svc(), scope: string | undefined = 'checkout') => E.logsRequest(E.resourceLogs(res, [E.scopeLogs(scope, specs.map(E.logRecord))]));
const metrics = (ms: Buffer[], res = svc()) => E.metricsRequest(E.resourceMetrics(res, [E.scopeMetrics(ms)]));
const gaugeM = (name = 'queue.depth', v = 42) => E.metric(name, 'items', E.gauge([E.numberPoint({ timeNs: E.NS(Date.now()), asDouble: v })]));

const storedEvents = async (t: SeededTenant) => (await inboxRows(t.organizationId)).flatMap((r) => (r.payload as { events: any[] }).events);

/**
 * The booted app may already have REAL writers registered (logs and metrics modules, tasks 3.14/3.15): this registry belongs to the
 * test app only, so each helper swaps the writers of `kinds` and ALWAYS restores exactly what was there.
 */
async function withWriters<T>(kinds: EventType[], fn: () => Promise<T>): Promise<T> {
  const saved = kinds.map((k) => registry.get(k));
  try {
    for (const k of kinds) registry.unregister(k);
    for (const k of kinds) registry.register({ kind: k, async store(_tx: unknown, _c: unknown, events: any[]) { return { received: events.length, inserted: events.length, duplicates: 0 }; } } as never);
    return await fn();
  } finally {
    for (const k of kinds) registry.unregister(k);
    for (const w of saved) if (w) registry.register(w);
  }
}
/** Raw HTTP (keeps full control of Content-Length and the socket). */
function raw(opts: { path: string; headers: Record<string, string>; body?: Buffer; agent?: Agent }): Promise<{ status: number; headers: Record<string, string | string[] | undefined>; text: string }> {
  const u = new URL(url);
  return new Promise((resolve, reject) => {
    const req = httpRequest({ host: u.hostname, port: u.port, method: 'POST', path: opts.path, headers: opts.headers, ...(opts.agent ? { agent: opts.agent } : {}) }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode!, headers: res.headers, text: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
    req.setTimeout(10_000, () => req.destroy(new Error('timeout')));
    req.end(opts.body);
  });
}

// ------------------------------------------------------------------------------------------------------ authentication
describe('authentication comes before any decoding', () => {
  it('no key, garbage key and a session cookie are 401 problem+json and the decoder is never called, even with a garbage body', async () => {
    const spyL = vi.spyOn(decoder, 'decodeLogs');
    const spyM = vi.spyOn(decoder, 'decodeMetrics');
    const garbage = Buffer.from([0xff, 0xff, 0xff, 0x0a, 0x99, 0x01]);
    const user = await createUser();
    const session = await createSession(user.id);
    for (const signal of ['logs', 'metrics'] as const) {
      const none = await send(undefined, signal, garbage, { key: null });
      expect(none.status).toBe(401);
      expect(none.headers.get('content-type')).toContain('application/problem+json');
      expect((await send(undefined, signal, garbage, { key: 'nxs_production_aaaaaaaaaaaa_' + 'x'.repeat(40) })).status).toBe(401);
      expect((await send(undefined, signal, garbage, { key: 'not-a-key' })).status).toBe(401);
      expect((await send(undefined, signal, garbage, { key: null, headers: { cookie: session.cookie, 'x-csrf-token': session.csrf } })).status).toBe(401);
    }
    expect(spyL).not.toHaveBeenCalled();
    expect(spyM).not.toHaveBeenCalled();
  });

  it('an unauthenticated request with an oversized declared Content-Length is 401 (not 413): nothing about the body is looked at before authentication', async () => {
    const r = await raw({ path: '/api/v1/otlp/v1/logs', headers: { 'content-type': PB, 'content-length': String(3 * 1024 * 1024) } });
    expect(r.status).toBe(401);
  });

  it('GET is not routed', async () => {
    const t = await tenant('otlp-get');
    expect([404, 405]).toContain((await send(t, 'logs', '', { method: 'GET' })).status);
  });
});

// ------------------------------------------------------------------------------------------- content type and hostile input
describe('content negotiation and hostile input', () => {
  it('wrong or missing content-type and unsupported content-encoding are 415', async () => {
    const t = await tenant('otlp-415');
    const body = logs([rec()]);
    for (const ct of ['text/plain', 'application/x-www-form-urlencoded', 'application/xml']) expect((await send(t, 'logs', body, { ct })).status, ct).toBe(415);
    expect((await send(t, 'logs', body, { ct: null })).status).toBe(415);
    const enc = await send(t, 'logs', body, { headers: { 'content-encoding': 'br' } });
    expect(enc.status).toBe(415);
    expect(enc.json.code).toBe('unsupported_encoding');
  });

  it('garbage bytes, invalid JSON and JSON of the wrong shape are 400 problem+json, never 500', async () => {
    const t = await tenant('otlp-400');
    for (const signal of ['logs', 'metrics'] as const) {
      for (const garbage of [Buffer.from('this is not protobuf at all'), Buffer.from([0xff, 0xff, 0xff, 0xff]), Buffer.from([0x0a, 0xff, 0xff, 0xff, 0xff, 0x0f]), Buffer.from([0x0b])]) {
        const r = await send(t, signal, garbage);
        expect(r.status).toBe(400);
        expect(r.json).toMatchObject({ code: 'malformed_otlp', status: 400 });
      }
      const wrong = signal === 'logs' ? '{"resourceLogs":5}' : '{"resourceMetrics":[1]}';
      for (const bad of ['{not json', '[]', '"x"', wrong]) {
        const r = await send(t, signal, bad, { ct: 'application/json' });
        expect(r.status, bad).toBe(400);
      }
    }
  });

  it('truncated protobuf at EVERY cut point: 200 or 400, never 500, never a hang (logs and metrics)', async () => {
    const t = await tenant('otlp-trunc');
    const cases = [
      ['logs', logs([rec({ attrs: [['k', E.aStr('v')], ['n', E.aInt(3)]], traceId: Buffer.alloc(16, 1), spanId: Buffer.alloc(8, 2) }), rec({ body: E.aKv(E.kv('a', E.aInt(1))) })])],
      ['metrics', metrics([gaugeM(), E.metric('c', '1', E.sum([E.numberPoint({ asInt: 5n })], 1)), E.metric('h', 'ms', E.histogram(2))])],
    ] as const;
    for (const [signal, full] of cases) {
      let ok = 0; let bad = 0;
      for (let cut = 0; cut <= full.length; cut++) {
        const r = await send(t, signal, full.subarray(0, cut));
        expect([200, 400], `${signal} cut ${cut}/${full.length}`).toContain(r.status);
        if (r.status === 400) { expect(r.json.code).toBe('malformed_otlp'); bad++; } else ok++;
      }
      expect(ok).toBe(2); // the empty prefix and the whole message are the only well-formed ones (single top-level field)
      expect(bad).toBe(full.length - 1);
    }
  });

  it('unknown protobuf fields and unknown JSON fields are ignored (200)', async () => {
    const t = await tenant('otlp-unknown');
    const junk = E.cat(E.vi(99, 1), E.fx64(98, 2n), E.ld(97, 'x'), E.fx32(96, 1));
    const r = await send(t, 'logs', E.cat(logs([rec({ extra: junk })]), junk));
    expect(r.status).toBe(200);
    expect((await sendJson(t, 'logs', { resourceLogs: [], brandNewField: { a: 1 } })).status).toBe(200);
  });

  it('empty request is valid: 200 with an empty message, in both encodings', async () => {
    const t = await tenant('otlp-empty');
    const p = await send(t, 'logs', Buffer.alloc(0));
    expect(p.status).toBe(200);
    expect(p.buf.length).toBe(0);
    expect(p.headers.get('content-type')).toContain(PB);
    const j = await sendJson(t, 'metrics', {});
    expect(j.status).toBe(200);
    expect(j.json).toEqual({});
    expect(await inboxRows(t.organizationId)).toHaveLength(0);
  });

  it('huge counts are 413 with an actionable message; deep nesting is 400', async () => {
    const t = await tenant('otlp-counts');
    const many = logs(Array.from({ length: 1001 }, () => rec()));
    const r = await send(t, 'logs', many);
    expect(r.status).toBe(413);
    expect(r.json.detail).toMatch(/batch size/);
    const pts = metrics([E.metric('h', 'ms', E.histogram(2001))]);
    expect((await send(t, 'metrics', pts)).status).toBe(413);
    let v = E.aStr('leaf');
    for (let i = 0; i < 40; i++) v = E.aArr(v);
    expect((await send(t, 'logs', logs([rec({ body: v })]))).status).toBe(400);
  });

  it('invalid UTF-8 is accepted with replacement characters (a bad byte must not drop the batch)', async () => {
    const t = await tenant('otlp-utf8');
    await withWriters(['log'], async () => {
      const r = await send(t, 'logs', logs([rec({ body: E.aStr(Buffer.from([0x6f, 0x6b, 0xff, 0xfe])) })]));
      expect(r.status).toBe(200);
      expect(r.ps).toBeUndefined();
      expect((await storedEvents(t))[0].message).toBe('ok��');
    });
  });

  it('int64 values: protobuf int_value and JSON intValue strings beyond 2^53 are kept as strings', async () => {
    const t = await tenant('otlp-int64');
    await withWriters(['log'], async () => {
      expect((await send(t, 'logs', logs([rec({ attrs: [['big', E.aInt(9223372036854775807n)], ['small', E.aInt(12)]] })]))).status).toBe(200);
      expect((await sendJson(t, 'logs', { resourceLogs: [{ resource: { attributes: [{ key: 'service.name', value: { stringValue: 'j' } }] }, scopeLogs: [{ logRecords: [{ timeUnixNano: String(BigInt(Date.now()) * 1_000_000n), body: { stringValue: 'json' }, attributes: [{ key: 'big', value: { intValue: '9223372036854775807' } }] }] }] }] })).status).toBe(200);
      const evs = await storedEvents(t);
      expect(evs).toHaveLength(2);
      for (const e of evs) expect(e.attributes.big).toBe('9223372036854775807');
      expect(evs.find((e) => e.attributes.small !== undefined).attributes.small).toBe(12);
    });
  });
});

// ------------------------------------------------------------------------------------------------------- size and encoding
describe('size caps, gzip and connection handling', () => {
  it('valid gzip is accepted; invalid gzip is 400; a decompression bomb (50 MiB of zeros) is 413; an oversized compressed body is 413', async () => {
    const t = await tenant('otlp-gzip');
    await withWriters(['log'], async () => {
      expect((await send(t, 'logs', logs([rec()]), { gzip: true })).status).toBe(200);
      expect((await send(t, 'logs', Buffer.from('not gzip at all'), { headers: { 'content-encoding': 'gzip' } })).status).toBe(400);
      const bomb = gzipSync(Buffer.alloc(50 * 1024 * 1024));
      expect(bomb.length).toBeLessThan(1024 * 1024);
      const b = await send(t, 'logs', bomb, { headers: { 'content-encoding': 'gzip' } });
      expect(b.status).toBe(413);
      expect(b.headers.get('connection')).toBe('close');
      const big = await send(t, 'logs', Buffer.alloc(1024 * 1024 + 1024, 7));
      expect(big.status).toBe(413);
    });
  });

  it('an oversized declared Content-Length is 413 BEFORE reading and closes the connection; the next request on the same agent works (no ECONNRESET)', async () => {
    const t = await tenant('otlp-keepalive');
    const agent = new Agent({ keepAlive: true, maxSockets: 1 });
    try {
      const first = await raw({ path: '/api/v1/otlp/v1/logs', agent, headers: { 'content-type': PB, authorization: `Bearer ${t.apiKey}`, 'content-length': String(2 * 1024 * 1024) } });
      expect(first.status).toBe(413);
      expect(String(first.headers.connection).toLowerCase()).toBe('close');
      const body = logs([rec()]);
      const second = await raw({ path: '/api/v1/otlp/v1/logs', agent, body, headers: { 'content-type': PB, authorization: `Bearer ${t.apiKey}`, 'content-length': String(body.length) } });
      expect(second.status).toBe(200);
    } finally { agent.destroy(); }
  });

  it('early 4xx (415, 400 bad idempotency key, 401) all carry Connection: close', async () => {
    const t = await tenant('otlp-close');
    expect((await send(t, 'logs', logs([rec()]), { ct: 'text/plain' })).headers.get('connection')).toBe('close');
    const bad = await send(t, 'logs', logs([rec()]), { headers: { 'idempotency-key': 'has space' } });
    expect(bad.status).toBe(400);
    expect(bad.headers.get('connection')).toBe('close');
    expect((await send(undefined, 'logs', logs([rec()]), { key: null })).headers.get('connection')).toBe('close');
  });
});

// ------------------------------------------------------------------------------------------------- not enabled / enabled
describe('writers not registered: per-record rejection as partialSuccess', () => {
  // This describe needs the NOT-ENABLED state: any real writer of the test app is removed for its duration and restored afterwards.
  const parked: unknown[] = [];
  beforeAll(() => { for (const k of ['log', 'metric'] as EventType[]) { const w = registry.get(k); if (w) parked.push(w); registry.unregister(k); } });
  afterAll(() => { for (const w of parked) registry.register(w as never); });
  it('logs: every record is rejected with the not-enabled message (protobuf and JSON responses); nothing is stored', async () => {
    const t = await tenant('otlp-notenabled-logs');
    expect(registry.has('log')).toBe(false);
    const p = await send(t, 'logs', logs([rec(), rec({ body: E.aStr('two') })]));
    expect(p.status).toBe(200);
    expect(p.headers.get('content-type')).toContain(PB);
    expect(p.ps).toEqual({ rejected: 2, message: 'log events are not enabled on this server yet (2 records)' });
    const j = await sendJson(t, 'logs', { resourceLogs: [{ resource: { attributes: [{ key: 'service.name', value: { stringValue: 's' } }] }, scopeLogs: [{ logRecords: [{ body: { stringValue: 'a' } }] }] }] });
    expect(j.status).toBe(200);
    expect(j.json).toEqual({ partialSuccess: { rejectedLogRecords: 1, errorMessage: 'log events are not enabled on this server yet' } });
    expect(await inboxRows(t.organizationId)).toHaveLength(0);
  });

  it('metrics: data points rejected as not enabled; histogram and cumulative sum add their own actionable reasons', async () => {
    const t = await tenant('otlp-notenabled-metrics');
    const body = metrics([gaugeM(), E.metric('h', 'ms', E.histogram(3)), E.metric('cum', '1', E.sum([E.numberPoint({ asInt: 1n })], 2))]);
    const r = await send(t, 'metrics', body);
    expect(r.status).toBe(200);
    expect(r.ps!.rejected).toBe(1 + 3 + 1);
    expect(r.ps!.message).toContain('histogram "h" is not supported yet');
    expect(r.ps!.message).toContain('OTEL_EXPORTER_OTLP_METRICS_TEMPORALITY_PREFERENCE=delta');
    expect(r.ps!.message).toContain('metric events are not enabled on this server yet');
    const j = await sendJson(t, 'metrics', { resourceMetrics: [{ resource: { attributes: [{ key: 'service.name', value: { stringValue: 's' } }] }, scopeMetrics: [{ metrics: [{ name: 'g', gauge: { dataPoints: [{ asDouble: 1 }] } }] }] }] });
    expect(j.json).toEqual({ partialSuccess: { rejectedDataPoints: 1, errorMessage: 'metric events are not enabled on this server yet' } });
  });

  it('service.name missing is a per-record rejection with an actionable message', async () => {
    const t = await tenant('otlp-nosvc');
    await withWriters(['log'], async () => {
      const r = await send(t, 'logs', logs([rec(), rec()], [['host', E.aStr('h')]]));
      expect(r.status).toBe(200);
      expect(r.ps!.rejected).toBe(2);
      expect(r.ps!.message).toContain('service.name missing');
      expect(await inboxRows(t.organizationId)).toHaveLength(0);
    });
  });
});

describe('with writers registered (fakes): accepted end to end through the existing accept() path', () => {
  it('logs: stored in the inbox with source otlp, mapped fields per A-10, tenant from the credential, job enqueued', async () => {
    const t = await tenant('otlp-logs-ok');
    await withWriters(['log'], async () => {
      const when = Date.now() - 5000;
      const trace = Buffer.alloc(16, 0xab);
      const r = await send(t, 'logs', logs([rec({ timeNs: E.NS(when), sev: 13, sevText: 'WARN', body: E.aStr('slow query'), attrs: [['endpoint', E.aStr('/pay')], ['retries', E.aInt(3)], ['ok', E.aBool(false)]], traceId: trace, spanId: Buffer.alloc(8, 0xcd) })]));
      expect(r.status).toBe(200);
      expect(r.buf.length).toBe(0);
      const rows = await inboxRows(t.organizationId);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ source: 'otlp', organizationId: t.organizationId, projectId: t.projectId, environmentId: t.environmentId, apiKeyId: t.apiKeyId, eventCount: 1 });
      const [e] = (rows[0]!.payload as { events: any[] }).events;
      expect(e).toMatchObject({
        eventType: 'log', severity: 'warn', message: 'slow query', service: 'payment-api', serviceVersion: '1.4.2', release: '1.4.2', logger: 'checkout',
        traceId: 'ab'.repeat(16), spanId: 'cd'.repeat(8), attributes: { endpoint: '/pay', retries: 3, ok: false },
      });
      expect(new Date(e.occurredAt).getTime()).toBe(when);
      expect(e.eventId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-5/);
      const jobs = await pools.owner.query(`SELECT count(*)::int AS n FROM pgboss.job WHERE name = 'process-ingest-request' AND data->>'requestId' = $1`, [rows[0]!.id]);
      expect(jobs.rows[0].n).toBe(1);
    });
  });

  it('metrics: gauge and delta sum stored as metric events; cumulative sum and histogram are rejected in the same request (partialSuccess)', async () => {
    const t = await tenant('otlp-metrics-ok');
    await withWriters(['metric'], async () => {
      const r = await send(t, 'metrics', metrics([
        gaugeM('queue.depth', 42),
        E.metric('requests', '1', E.sum([E.numberPoint({ asInt: 8n, attrs: [['route', E.aStr('/a')]] })], 1)),
        E.metric('cum', '1', E.sum([E.numberPoint({ asInt: 8n })], 2)),
        E.metric('lat', 'ms', E.histogram(2)),
      ], [...svc(), ['host.name', E.aStr('h1')]]));
      expect(r.status).toBe(200);
      expect(r.ps!.rejected).toBe(3);
      expect(r.ps!.message).not.toContain('not enabled');
      const evs = await storedEvents(t);
      expect(evs).toHaveLength(2);
      expect(evs[0]).toMatchObject({ eventType: 'metric', name: 'queue.depth', kind: 'gauge', value: 42, unit: 'items', service: 'payment-api', attributes: { 'host.name': 'h1' } });
      expect(evs[1]).toMatchObject({ name: 'requests', kind: 'sum_delta', value: 8, unit: '1', attributes: { route: '/a', 'host.name': 'h1' } });
      expect((await inboxRows(t.organizationId))[0]).toMatchObject({ source: 'otlp' });
    });
  });

  it('JSON requests (OTLP/JSON) are accepted and answered in JSON, gzip included', async () => {
    const t = await tenant('otlp-json-ok');
    await withWriters(['log', 'metric'], async () => {
      const doc = { resourceLogs: [{ resource: { attributes: [{ key: 'service.name', value: { stringValue: 'jsvc' } }] }, scopeLogs: [{ logRecords: [{ timeUnixNano: String(BigInt(Date.now()) * 1_000_000n), severityNumber: 9, body: { stringValue: 'hi' }, traceId: 'ab'.repeat(16) }] }] }] };
      const r = await sendJson(t, 'logs', doc, { gzip: true });
      expect(r.status).toBe(200);
      expect(r.json).toEqual({});
      expect(r.headers.get('content-type')).toContain('application/json');
      const m = await sendJson(t, 'metrics', { resourceMetrics: [{ resource: { attributes: [{ key: 'service.name', value: { stringValue: 'jsvc' } }] }, scopeMetrics: [{ metrics: [{ name: 'g', gauge: { dataPoints: [{ asDouble: 2.5 }] } }, { name: 'h', histogram: { dataPoints: [{}] } }] }] }] });
      expect(m.json.partialSuccess).toMatchObject({ rejectedDataPoints: 1 });
      const evs = await storedEvents(t);
      expect(evs.map((e) => e.eventType).sort()).toEqual(['log', 'metric']);
      expect(evs.find((e) => e.eventType === 'log')).toMatchObject({ service: 'jsvc', severity: 'info', traceId: 'ab'.repeat(16) });
    });
  });

  it('more than 100 records are stored in chunks of 100 (one inbox row each), all accepted', async () => {
    const t = await tenant('otlp-chunks');
    await withWriters(['log'], async () => {
      const r = await send(t, 'logs', logs(Array.from({ length: 250 }, (_, i) => rec({ body: E.aStr(`m${i}`) }))));
      expect(r.status).toBe(200);
      expect(r.buf.length).toBe(0);
      const rows = await inboxRows(t.organizationId);
      expect(rows.map((x) => x.eventCount).sort((a, b) => a - b)).toEqual([50, 100, 100]);
      expect(new Set((await storedEvents(t)).map((e) => e.eventId)).size).toBe(250);
    });
  });

  it('per-record rejections inside accept() (timestamp older than 24 h) are counted in partialSuccess while the rest is stored', async () => {
    const t = await tenant('otlp-old');
    await withWriters(['log'], async () => {
      const r = await send(t, 'logs', logs([rec(), rec({ timeNs: E.NS(Date.now() - 3 * 86400_000) })]));
      expect(r.status).toBe(200);
      expect(r.ps).toMatchObject({ rejected: 1, message: 'occurred_at is older than 24 hours' });
      expect(await storedEvents(t)).toHaveLength(1);
    });
  });
});

// ---------------------------------------------------------------------------------------------------- idempotency / ids
describe('deterministic ids and idempotency', () => {
  it('the same body twice is a duplicate: one inbox row, one job, identical derived event ids; gzip of the same body is the same request', async () => {
    const t = await tenant('otlp-dup');
    await withWriters(['log'], async () => {
      const body = logs([rec({ timeNs: E.NS(Date.now() - 1000) }), rec({ timeNs: E.NS(Date.now() - 900), body: E.aStr('second') })]);
      const a = await send(t, 'logs', body);
      const b = await send(t, 'logs', body);
      const c = await send(t, 'logs', body, { gzip: true });
      expect([a.status, b.status, c.status]).toEqual([200, 200, 200]);
      expect(a.headers.get('x-nexus-duplicate')).toBeNull();
      expect(b.headers.get('x-nexus-duplicate')).toBe('true');
      expect(c.headers.get('x-nexus-duplicate')).toBe('true');
      const rows = await inboxRows(t.organizationId);
      expect(rows).toHaveLength(1);
      const ids = ((rows[0]!.payload as { events: any[] }).events).map((e) => e.eventId);
      expect(ids).toHaveLength(2);
      expect(new Set(ids).size).toBe(2);
      // the request key is a hash we do not expose; the ids must be pure functions of (key, position): reproducible from the stored row's own ids' shape
      expect(ids[0]).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
      expect(ids[0]).not.toBe(deriveEventId('other', 0));
    });
  });

  it('a different body is a different request; the same Idempotency-Key makes a changed body a duplicate; logs and metrics keys never collide', async () => {
    const t = await tenant('otlp-idem');
    await withWriters(['log', 'metric'], async () => {
      const one = await send(t, 'logs', logs([rec({ body: E.aStr('one') })]));
      const two = await send(t, 'logs', logs([rec({ body: E.aStr('two') })]));
      expect([one.headers.get('x-nexus-duplicate'), two.headers.get('x-nexus-duplicate')]).toEqual([null, null]);
      expect(await inboxRows(t.organizationId)).toHaveLength(2);
      const k1 = await send(t, 'logs', logs([rec({ body: E.aStr('k-a') })]), { headers: { 'idempotency-key': 'retry-key-1' } });
      const k2 = await send(t, 'logs', logs([rec({ body: E.aStr('k-b') })]), { headers: { 'idempotency-key': 'retry-key-1' } });
      expect([k1.headers.get('x-nexus-duplicate'), k2.headers.get('x-nexus-duplicate')]).toEqual([null, 'true']);
      const m = await send(t, 'metrics', metrics([gaugeM()]), { headers: { 'idempotency-key': 'retry-key-1' } });
      expect(m.headers.get('x-nexus-duplicate')).toBeNull();
      expect(await inboxRows(t.organizationId)).toHaveLength(4);
    });
  });

  it('ids are stable for the same bytes across requests of different tenants (a pure function of the body), but stored per tenant', async () => {
    const a = await tenant('otlp-ids-a');
    const b = await tenant('otlp-ids-b');
    await withWriters(['log'], async () => {
      const body = logs([rec({ timeNs: E.NS(Date.now() - 1000) })]);
      await send(a, 'logs', body);
      await send(b, 'logs', body);
      expect((await storedEvents(a))[0].eventId).toBe((await storedEvents(b))[0].eventId);
    });
  });
});

// -------------------------------------------------------------------------------------------------------- scrubbing
describe('server-side scrubbing of OTLP-provided secrets (before the inbox insert)', () => {
  it('Bearer tokens in a string body, password-like attributes, secrets in structured bodies and AWS keys are redacted; the redacted flag is set', async () => {
    const t = await tenant('otlp-scrub');
    await withWriters(['log'], async () => {
      const secret = 'abcdefghijklmnopqrstuvwxyz0123456789';
      const r = await send(t, 'logs', logs([
        rec({ body: E.aStr(`calling api with Authorization: Bearer ${secret} now`), attrs: [['password', E.aStr('hunter2')], ['api_key', E.aStr('k-123')], ['note', E.aStr('AKIAABCDEFGHIJKLMNOP')]] }),
        rec({ body: E.aKv(E.kv('token', E.aStr('t0k3n')), E.kv('msg', E.aStr(`Bearer ${secret}`))) }),
      ]));
      expect(r.status).toBe(200);
      const [a, b] = await storedEvents(t);
      const dump = JSON.stringify([a, b]);
      expect(dump).not.toContain(secret);
      expect(dump).not.toContain('hunter2');
      expect(dump).not.toContain('k-123');
      expect(dump).not.toContain('t0k3n');
      expect(dump).not.toContain('AKIAABCDEFGHIJKLMNOP');
      expect(a.message).toContain('[REDACTED]');
      expect(a.flags).toContain('redacted');
      expect(b.flags).toContain('redacted');
      const [row] = await inboxRows(t.organizationId);
      expect(JSON.stringify(row!.payload)).not.toContain(secret);
    });
  });
});

// ------------------------------------------------------------------------------------------------------------- tenancy
describe('tenant identity comes only from the credential', () => {
  it('two credentials: each request lands in its own organization; tenant-looking resource attributes and fields are plain data', async () => {
    const a = await tenant('otlp-tenant-a');
    const b = await tenant('otlp-tenant-b');
    await withWriters(['log', 'metric'], async () => {
      const evil: Array<[string, Buffer]> = [...svc(), ['organization_id', E.aStr(b.organizationId)], ['project_id', E.aStr(b.projectId)], ['environment_id', E.aStr(b.environmentId)], ['deployment.environment', E.aStr('staging')], ['environment', E.aStr('staging')]];
      expect((await send(a, 'logs', logs([rec({ body: E.aStr('from a') })], evil))).status).toBe(200);
      expect((await send(a, 'metrics', metrics([gaugeM()], evil))).status).toBe(200);
      expect((await send(b, 'logs', logs([rec({ body: E.aStr('from b') })]))).status).toBe(200);
      const rowsA = await inboxRows(a.organizationId);
      const rowsB = await inboxRows(b.organizationId);
      expect(rowsA).toHaveLength(2);
      expect(rowsB).toHaveLength(1);
      for (const r of rowsA) expect(r).toMatchObject({ organizationId: a.organizationId, projectId: a.projectId, environmentId: a.environmentId });
      expect(rowsB[0]).toMatchObject({ organizationId: b.organizationId, projectId: b.projectId });
      expect(JSON.stringify(rowsB[0]!.payload)).not.toContain('from a');
      for (const e of rowsA.flatMap((r) => (r.payload as { events: any[] }).events)) {
        expect(e.organizationId).toBeUndefined();
        expect(e.projectId).toBeUndefined();
        expect(e.attributes.organization_id).toBe(b.organizationId); // untrusted attribute data, never an identity
      }
      // RLS: tenant A's context sees nothing of B's
      const seen = await withTenant(dbs.worker, a.organizationId, (tx) => tx.select({ id: schema.ingestRequests.id, org: schema.ingestRequests.organizationId }).from(schema.ingestRequests));
      expect(seen.every((r) => r.org === a.organizationId)).toBe(true);
    });
  });

  it('a key of an unknown tenant or a revoked-looking key is 401 without touching the decoder', async () => {
    const spy = vi.spyOn(decoder, 'decodeLogs');
    const t = await tenant('otlp-tamper');
    const tampered = t.apiKey.slice(0, -2) + (t.apiKey.endsWith('aa') ? 'bb' : 'aa');
    expect((await send(undefined, 'logs', logs([rec()]), { key: tampered })).status).toBe(401);
    expect(spy).not.toHaveBeenCalled();
  });
});
