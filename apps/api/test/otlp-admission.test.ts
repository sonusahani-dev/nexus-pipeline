// Task 3.3: the OTLP receiver reuses the existing admission pipeline (per-IP, per-credential, event buckets, quota, overload).
// Small injected limits and a fake clock keep these deterministic. Real HTTP + PostgreSQL.
import type { AddressInfo } from 'node:net';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { Test } from '@nestjs/testing';
import { AppModule } from '../src/app.module.js';
import { configureApp } from '../src/bootstrap.js';
import { ADMISSION_CONFIG, DEFAULT_ADMISSION_CONFIG, type AdmissionConfig } from '../src/modules/ingest/admission.config.js';
import { CLOCK } from '../src/modules/platform/tokens.js';
import { EventWriterRegistry } from '../src/modules/telemetry/index.js';
import { inboxRows, pools, tenant } from './helpers.js';
import * as E from './otlp-encoder.js';

interface FakeClock { t: number; now(): number; advance(ms: number): void }
const fakeClock = (): FakeClock => ({ t: Date.now(), now() { return this.t; }, advance(ms: number) { this.t += ms; } });
const ROOMY: Partial<AdmissionConfig> = {
  projectEventsPerSecond: 1_000_000, projectBurst: 1_000_000, orgEventsPerSecond: 1_000_000, orgBurst: 1_000_000,
  requestsPerSecond: 1_000_000, requestBurst: 1_000_000, ipRequestsPerSecond: 1_000_000, ipBurst: 1_000_000, defaultMonthlyEvents: 1_000_000_000, maxInFlight: 1_000, poolWaitingThreshold: 100_000, random: () => 0,
};

interface Boot { url: string; clock: FakeClock; registry: EventWriterRegistry; close: () => Promise<void> }
const open: Boot[] = [];
async function boot(cfg: Partial<AdmissionConfig> = {}): Promise<Boot> {
  const clock = fakeClock();
  const mod = await Test.createTestingModule({ imports: [AppModule] })
    .overrideProvider(ADMISSION_CONFIG).useValue({ ...DEFAULT_ADMISSION_CONFIG, ...ROOMY, usageFlushIntervalMs: 60_000, ...cfg })
    .overrideProvider(CLOCK).useValue(clock).compile();
  const app = mod.createNestApplication({ bodyParser: false, logger: false });
  configureApp(app);
  await app.listen(0, '127.0.0.1');
  const registry = app.get(EventWriterRegistry);
  // The app may already carry REAL writers (logs/metrics modules): swap in fakes on this test app's own registry and restore on close.
  const saved = (['log', 'metric'] as const).map((k) => registry.get(k));
  for (const k of ['log', 'metric'] as const) { registry.unregister(k); registry.register({ kind: k, async store(_tx: unknown, _c: unknown, events: unknown[]) { return { received: events.length, inserted: events.length, duplicates: 0 }; } } as never); }
  const b: Boot = { url: `http://127.0.0.1:${(app.getHttpServer().address() as AddressInfo).port}`, clock, registry, close: async () => { registry.unregister('log'); registry.unregister('metric'); for (const w of saved) if (w) registry.register(w); await app.close(); } };
  open.push(b);
  return b;
}
afterEach(async () => { await Promise.all(open.splice(0).map((b) => b.close().catch(() => undefined))); });
afterAll(async () => { await Promise.all(Object.values(pools).map((p) => p.end())); });

const body = (b: Boot, n = 1, tag = 'x') => E.logsRequest(E.resourceLogs([['service.name', E.aStr('svc')]], [E.scopeLogs(undefined, Array.from({ length: n }, (_, i) => E.logRecord({ timeNs: E.NS(b.clock.now()), sev: 9, body: E.aStr(`${tag}${i}`) })))]));
const post = async (b: Boot, key: string, buf: Buffer, signal = 'logs') => {
  const res = await fetch(`${b.url}/api/v1/otlp/v1/${signal}`, { method: 'POST', headers: { 'content-type': 'application/x-protobuf', authorization: `Bearer ${key}` }, body: buf as never });
  const text = await res.text();
  return { status: res.status, headers: res.headers, text };
};

describe('admission is shared with POST /ingest/events', () => {
  it('per-credential request gate: the burst is enforced, 429 rate_limited carries an integer Retry-After and Connection: close, and it refills over time', async () => {
    const b = await boot({ requestsPerSecond: 1, requestBurst: 2 });
    const t = await tenant('otlp-rate');
    const r1 = await post(b, t.apiKey, body(b, 1, 'a'));
    const r2 = await post(b, t.apiKey, body(b, 1, 'b'));
    const r3 = await post(b, t.apiKey, body(b, 1, 'c'));
    expect([r1.status, r2.status, r3.status]).toEqual([200, 200, 429]);
    expect(JSON.parse(r3.text).code).toBe('rate_limited');
    expect(r3.headers.get('content-type')).toContain('application/problem+json');
    expect(Number.isInteger(Number(r3.headers.get('retry-after')))).toBe(true);
    expect(Number(r3.headers.get('retry-after'))).toBeGreaterThanOrEqual(1);
    expect(r3.headers.get('connection')).toBe('close');
    b.clock.advance(3000);
    expect((await post(b, t.apiKey, body(b, 1, 'd'))).status).toBe(200);
    expect(await inboxRows(t.organizationId)).toHaveLength(3); // the 429 stored nothing
  });

  it('admission is per chunk of 100: a batch larger than the burst keeps its first chunk and reports the rest as rejected records (200 partialSuccess); the next request on the drained bucket is a retryable 429', async () => {
    const b = await boot({ projectEventsPerSecond: 1, projectBurst: 150 });
    const t = await tenant('otlp-chunk-admission');
    const r = await post(b, t.apiKey, body(b, 250));
    expect(r.status).toBe(200);
    expect(r.text.length).toBeGreaterThan(0); // protobuf partialSuccess
    expect(await inboxRows(t.organizationId)).toHaveLength(1);
    expect((await inboxRows(t.organizationId))[0]!.eventCount).toBe(100);
    const msg = Buffer.from(r.text, 'latin1').toString('latin1');
    expect(msg).toContain('rate_limited');
    expect(msg).toContain('150 records were not accepted');
    // the drained bucket now refuses the next request outright (retryable, nothing stored)
    const next = await post(b, t.apiKey, body(b, 100, 'next'));
    expect(next.status).toBe(429);
    expect(Number(next.headers.get('retry-after'))).toBeGreaterThanOrEqual(1);
    expect(await inboxRows(t.organizationId)).toHaveLength(1);
  });

  it('event buckets: a request costing more than the burst passes a FULL bucket (cost is capped at the burst, as for /ingest/events), then the drained bucket answers 429; metrics share the buckets', async () => {
    const b = await boot({ projectEventsPerSecond: 1, projectBurst: 5 });
    const t = await tenant('otlp-events');
    expect((await post(b, t.apiKey, body(b, 6))).status).toBe(200);
    const denied = await post(b, t.apiKey, body(b, 1, 'more'));
    expect(denied.status).toBe(429);
    expect(Number(denied.headers.get('retry-after'))).toBeGreaterThanOrEqual(1);
    expect(denied.headers.get('ratelimit-remaining')).toBe('0');
    const m = await post(b, t.apiKey, E.metricsRequest(E.resourceMetrics([['service.name', E.aStr('svc')]], [E.scopeMetrics([E.metric('g', undefined, E.gauge([E.numberPoint({ asDouble: 1 })]))])])), 'metrics');
    expect(m.status).toBe(429);
    expect(await inboxRows(t.organizationId)).toHaveLength(1);
  });

  it('monthly quota: an exhausted quota is 429 quota_exceeded with the time to the next UTC month', async () => {
    const b = await boot({ defaultMonthlyEvents: 3 });
    const t = await tenant('otlp-quota');
    expect((await post(b, t.apiKey, body(b, 3))).status).toBe(200);
    const over = await post(b, t.apiKey, body(b, 1, 'over'));
    expect(over.status).toBe(429);
    expect(JSON.parse(over.text).code).toBe('quota_exceeded');
    expect(Number(over.headers.get('retry-after'))).toBeGreaterThan(60);
  });

  it('per-IP gate and failed-auth budget apply before the key lookup; a flood of bad keys blocks the address (OTLP and ingest share the budget)', async () => {
    const b = await boot({ ipAuthFailures: 3, ipAuthWindowMs: 60_000 });
    const t = await tenant('otlp-ip');
    const garbage = Buffer.from([1, 2, 3]);
    const codes: number[] = [];
    for (let i = 0; i < 5; i++) codes.push((await post(b, 'nxs_production_aaaaaaaaaaaa_' + 'y'.repeat(40), garbage)).status);
    expect(codes.slice(0, 3)).toEqual([401, 401, 401]);
    expect(codes.slice(3)).toEqual([429, 429]);
    const blocked = await post(b, t.apiKey, body(b, 1));
    expect(blocked.status).toBe(429);
    expect(JSON.parse(blocked.text).code).toBe('ip_rate_limited');
  });

  it('in-flight cap: overload is 503 + Retry-After before any decoding', async () => {
    const b = await boot({ maxInFlight: 0 });
    const t = await tenant('otlp-inflight');
    const r = await post(b, t.apiKey, Buffer.from([0xff, 0xff]));
    expect(r.status).toBe(503);
    expect(JSON.parse(r.text).code).toBe('overloaded');
    expect(Number(r.headers.get('retry-after'))).toBeGreaterThanOrEqual(1);
  });

  it('a request rejected after admission (malformed body) gives its quota reservation back', async () => {
    const b = await boot({ defaultMonthlyEvents: 2 });
    const t = await tenant('otlp-release');
    for (let i = 0; i < 5; i++) expect((await post(b, t.apiKey, Buffer.from([0x0b]))).status).toBe(400);
    expect((await post(b, t.apiKey, body(b, 2))).status).toBe(200);
  });
});
