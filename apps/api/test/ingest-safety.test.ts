// Ingestion production safety (Phase 2, workstream C): rate limits, quotas, overload protection, monitoring.
// Real HTTP + PostgreSQL (non-owner roles); small injected limits and a fake clock keep the tests fast and deterministic.
import { request as httpRequest } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { Test } from '@nestjs/testing';
import { eq } from 'drizzle-orm';
import { schema, withTenant } from '@nexus/database';
import { uuidv7 } from '@nexus/shared';
import { AppModule } from '../src/app.module.js';
import { configureApp } from '../src/bootstrap.js';
import { CLOCK, INGEST_QUEUE } from '../src/modules/platform/tokens.js';
import type { IngestQueue } from '../src/modules/platform/queue.js';
import { generateApiKey } from '../src/modules/catalog/api-key.js';
import { ADMISSION_CONFIG, DEFAULT_ADMISSION_CONFIG, type AdmissionConfig } from '../src/modules/ingest/admission.config.js';
import { TokenBuckets } from '../src/modules/ingest/token-buckets.js';
import { dbs, event, inboxRows, pools, post, tenant, type SeededTenant } from './helpers.js';

interface FakeClock { t: number; now(): number; advance(ms: number): void }
const fakeClock = (start = Date.now()): FakeClock => ({ t: start, now() { return this.t; }, advance(ms: number) { this.t += ms; } });

/** Limits so large that only the dimension under test can trigger. */
const ROOMY: Partial<AdmissionConfig> = {
  projectEventsPerSecond: 1_000_000, projectBurst: 1_000_000, orgEventsPerSecond: 1_000_000, orgBurst: 1_000_000,
  requestsPerSecond: 1_000_000, requestBurst: 1_000_000, defaultMonthlyEvents: 1_000_000_000, maxInFlight: 1_000, poolWaitingThreshold: 100_000, random: () => 0,
};

interface Boot { url: string; clock: FakeClock; close: () => Promise<void> }
const open: Boot[] = [];
async function boot(cfg: Partial<AdmissionConfig> = {}, o: { clock?: FakeClock; queue?: IngestQueue } = {}): Promise<Boot> {
  const clock = o.clock ?? fakeClock();
  let b = Test.createTestingModule({ imports: [AppModule] })
    .overrideProvider(ADMISSION_CONFIG).useValue({ ...DEFAULT_ADMISSION_CONFIG, ...ROOMY, usageFlushIntervalMs: 60_000, ...cfg })
    .overrideProvider(CLOCK).useValue(clock);
  if (o.queue) b = b.overrideProvider(INGEST_QUEUE).useValue(o.queue);
  const mod = await b.compile();
  const app = mod.createNestApplication({ bodyParser: false, logger: false });
  configureApp(app);
  await app.listen(0, '127.0.0.1');
  const out: Boot = { url: `http://127.0.0.1:${(app.getHttpServer().address() as AddressInfo).port}`, clock, close: () => app.close() };
  open.push(out);
  return out;
}
afterEach(async () => { await Promise.all(open.splice(0).map((b) => b.close().catch(() => undefined))); });
afterAll(async () => { await Promise.all(Object.values(pools).map((p) => p.end())); });

const ev = (clock: FakeClock, n = 1) => Array.from({ length: n }, () => event({ occurred_at: new Date(clock.now()).toISOString() }));
const send = (b: Boot, key: string, n = 1) => post(b.url, { key, body: { schema_version: 1, events: ev(b.clock, n) } });

/** A second project (own environment and key) inside an existing organization. */
async function addProject(t: SeededTenant): Promise<SeededTenant> {
  const projectId = uuidv7(); const environmentId = uuidv7(); const apiKeyId = uuidv7();
  const key = generateApiKey('production');
  await withTenant(dbs.owner, t.organizationId, async (tx) => {
    await tx.insert(schema.projects).values({ id: projectId, organizationId: t.organizationId, name: 'second', slug: `second-${projectId.slice(-6)}` });
    await tx.insert(schema.environments).values({ id: environmentId, organizationId: t.organizationId, projectId, name: 'production' });
    await tx.insert(schema.apiKeys).values({ id: apiKeyId, organizationId: t.organizationId, projectId, environmentId, name: 'second key', prefix: key.prefix, secretHash: key.secretHash });
  });
  return { organizationId: t.organizationId, projectId, environmentId, apiKeyId, apiKey: key.key, prefix: key.prefix };
}

async function setQuota(organizationId: string, projectId: string | null, q: { eps?: number; burst?: number; monthly?: number }) {
  await withTenant(dbs.owner, organizationId, (tx) => tx.insert(schema.quotas).values({ id: uuidv7(), organizationId, projectId, eventsPerSecond: q.eps ?? null, burst: q.burst ?? null, monthlyEvents: q.monthly ?? null }));
}

const usageRows = (orgId: string) => withTenant(dbs.worker, orgId, (tx) => tx.select().from(schema.usageCounters));
const retryAfter = (h: Headers) => Number(h.get('retry-after'));

describe('per-project rate limit', () => {
  it('enforces the burst, answers 429 rate_limited with an integer Retry-After and RateLimit-* headers, and refills over time', async () => {
    const t = await tenant('rl');
    const b = await boot({ projectEventsPerSecond: 1, projectBurst: 5, random: () => 0.99 });
    const ok = [];
    for (let i = 0; i < 5; i++) ok.push(await send(b, t.apiKey));
    expect(ok.map((r) => r.status)).toEqual([202, 202, 202, 202, 202]);
    expect(ok[0]!.headers.get('ratelimit-limit')).toBe('5');
    expect(ok[0]!.headers.get('ratelimit-remaining')).toBe('4');
    expect(ok[4]!.headers.get('ratelimit-remaining')).toBe('0');

    const denied = await send(b, t.apiKey);
    expect(denied.status).toBe(429);
    expect(denied.json.code).toBe('rate_limited');
    expect(denied.headers.get('content-type')).toContain('application/problem+json');
    const ra = denied.headers.get('retry-after')!;
    expect(ra).toMatch(/^\d+$/);
    expect(retryAfter(denied.headers)).toBeGreaterThanOrEqual(1); // never earlier than the real refill (1 token at 1/s = 1 s)
    expect(retryAfter(denied.headers)).toBeLessThanOrEqual(2);     // jitter adds at most ceil(50%) + rounding
    expect(denied.headers.get('ratelimit-remaining')).toBe('0');
    expect(denied.headers.get('ratelimit-limit')).toBe('5');
    expect(Number(denied.headers.get('ratelimit-reset'))).toBeGreaterThanOrEqual(1);

    b.clock.advance(2_000); // 2 tokens
    expect((await send(b, t.apiKey)).status).toBe(202);
    expect((await send(b, t.apiKey)).status).toBe(202);
    expect((await send(b, t.apiKey)).status).toBe(429);

    // rejection happened BEFORE acknowledgement: exactly the 7 acknowledged requests are in the inbox, nothing else
    const rows = await inboxRows(t.organizationId);
    expect(rows).toHaveLength(7);
    expect(rows.every((r) => r.eventCount === 1)).toBe(true);
  });

  it('cost is the declared event count: a 3-event request needs 3 tokens', async () => {
    const t = await tenant('cost');
    const b = await boot({ projectEventsPerSecond: 1, projectBurst: 5 });
    expect((await send(b, t.apiKey, 3)).status).toBe(202);
    const r = await send(b, t.apiKey, 3);
    expect(r.status).toBe(429);
    expect(retryAfter(r.headers)).toBe(1); // 1 token short at 1/s
    expect((await send(b, t.apiKey, 2)).status).toBe(202);
  });

  it('quotas table overrides: the project row wins over the default (and burst defaults to 4x its eps)', async () => {
    const t = await tenant('ovr');
    await setQuota(t.organizationId, t.projectId, { eps: 1, burst: 2 });
    await setQuota(t.organizationId, null, { eps: 500, burst: 900 });
    const b = await boot({ projectBurst: 1000, projectEventsPerSecond: 1000 });
    expect((await send(b, t.apiKey)).status).toBe(202);
    expect((await send(b, t.apiKey)).status).toBe(202);
    expect((await send(b, t.apiKey)).status).toBe(429);
    const t2 = await tenant('ovr2');
    await setQuota(t2.organizationId, t2.projectId, { eps: 1 }); // burst derived: 4
    const b2 = await boot({ projectBurst: 1000 });
    const codes = [];
    for (let i = 0; i < 5; i++) codes.push((await send(b2, t2.apiKey)).status);
    expect(codes).toEqual([202, 202, 202, 202, 429]);
  });
});

describe('per-organization limit (noisy neighbor)', () => {
  it('is shared by all projects of the organization while another organization is unaffected', async () => {
    const a = await tenant('org-a');
    const a2 = await addProject(a);
    const other = await tenant('org-other');
    const b = await boot({ orgEventsPerSecond: 1, orgBurst: 6 });
    for (let i = 0; i < 3; i++) expect((await send(b, a.apiKey)).status).toBe(202);
    for (let i = 0; i < 3; i++) expect((await send(b, a2.apiKey)).status).toBe(202);
    const noisy = await send(b, a.apiKey);
    expect(noisy.status).toBe(429);
    expect(noisy.json.code).toBe('rate_limited');
    expect((await send(b, a2.apiKey)).status).toBe(429); // the neighbor project is limited too
    for (let i = 0; i < 6; i++) expect((await send(b, other.apiKey)).status).toBe(202); // other org: own bucket
  });

  it('a rejected project check does not consume organization tokens (atomic take)', async () => {
    const a = await tenant('atomic-rl');
    const a2 = await addProject(a);
    const b = await boot({ projectEventsPerSecond: 1, projectBurst: 2, orgEventsPerSecond: 1, orgBurst: 3 });
    expect((await send(b, a.apiKey, 2)).status).toBe(202);
    expect((await send(b, a.apiKey, 2)).status).toBe(429); // project empty; org would have had 1 left
    expect((await send(b, a2.apiKey, 1)).status).toBe(202); // the org token was not burned by the rejection
  });
});

describe('per-credential request gate (before the body is read)', () => {
  it('rejects a flood with 429 BEFORE reading the body: a declared 5 MB body that is never sent still gets a fast 429, not 413', async () => {
    const t = await tenant('gate');
    const b = await boot({ requestsPerSecond: 1, requestBurst: 2 });
    expect((await send(b, t.apiKey)).status).toBe(202);
    expect((await send(b, t.apiKey)).status).toBe(202);
    const started = Date.now();
    const status = await new Promise<{ status: number; code: string; retryAfter: string | undefined }>((resolve, reject) => {
      const req = httpRequest(`${b.url}/api/v1/ingest/events`, { method: 'POST', headers: { authorization: `Bearer ${t.apiKey}`, 'content-type': 'application/json', 'content-length': String(5 * 1024 * 1024) } }, (res) => {
        let text = ''; res.on('data', (c) => { text += c; });
        res.on('end', () => resolve({ status: res.statusCode!, code: JSON.parse(text).code, retryAfter: res.headers['retry-after'] as string | undefined }));
      });
      req.on('error', reject);
      req.write('{"schema_version":1,'); // headers + a few bytes; the rest of the declared 5 MB never arrives
    });
    expect(status.status).toBe(429);
    expect(status.code).toBe('rate_limited');
    expect(status.retryAfter).toMatch(/^\d+$/);
    expect(Date.now() - started).toBeLessThan(2_000);
    b.clock.advance(1_000);
    expect((await send(b, t.apiKey)).status).toBe(202); // refilled
  });
});

describe('monthly quota', () => {
  it('exhaustion -> 429 quota_exceeded with the real seconds to the next UTC month, counted as rejected, persisted on shutdown, reset next month', async () => {
    // Inbox partitions are daily and only exist around today, so the month is the REAL current one; only the clock is fake.
    const t = await tenant('quota');
    await setQuota(t.organizationId, null, { monthly: 5 });
    const clock = fakeClock();
    const d = new Date(clock.now());
    const monthStart = `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-01`;
    const nextMonth = Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1);
    const b = await boot({}, { clock });
    for (let i = 0; i < 5; i++) expect((await send(b, t.apiKey)).status).toBe(202);
    const r = await send(b, t.apiKey, 3);
    expect(r.status).toBe(429);
    expect(r.json.code).toBe('quota_exceeded');
    expect(retryAfter(r.headers)).toBe(Math.ceil((nextMonth - clock.now()) / 1000)); // exact: not capped, not jittered
    expect(r.headers.get('ratelimit-remaining')).toBe('0');
    expect(await usageRows(t.organizationId)).toEqual([]); // batched: nothing flushed yet
    await b.close(); // shutdown flush
    const rows = await usageRows(t.organizationId);
    expect(rows).toHaveLength(1);
    expect(String(rows[0]!.period)).toContain(monthStart);
    expect(Number(rows[0]!.eventsAccepted)).toBe(5);
    expect(Number(rows[0]!.eventsRejected)).toBe(3);
    expect(Number(rows[0]!.bytesAccepted)).toBeGreaterThan(0);

    // a fresh instance (restart) still sees the month exhausted because usage was persisted...
    const again = await boot({}, { clock: fakeClock(clock.now() + 10_000) });
    const still = await send(again, t.apiKey);
    expect(still.status).toBe(429);
    expect(retryAfter(still.headers)).toBe(Math.ceil((nextMonth - again.clock.now()) / 1000));
    // ...and the next UTC month starts clean. (Events older than 24 h are rejected per event, so the request needs no inbox
    // partition in a month that has none; a 202 here proves the quota gate opened.)
    again.clock.t = nextMonth + 1_000;
    const stale = await post(again.url, { key: t.apiKey, body: { schema_version: 1, events: [event({ occurred_at: new Date(nextMonth - 3 * 86_400_000).toISOString() })] } });
    expect(stale.status).toBe(202);
    expect(stale.json).toMatchObject({ accepted: 0 });
    await again.close();
    const after = await usageRows(t.organizationId);
    expect(after).toHaveLength(2);
    const april = after.find((x) => !String(x.period).includes(monthStart))!;
    expect(Number(april.eventsAccepted)).toBe(0);
    expect(Number(april.eventsRejected)).toBe(1);
    expect(await inboxRows(t.organizationId)).toHaveLength(5); // rejected requests left no inbox rows
  });

  it('an optional per-project monthly cap applies to that project only', async () => {
    const t = await tenant('pq');
    const p2 = await addProject(t);
    await setQuota(t.organizationId, t.projectId, { monthly: 2 });
    const b = await boot();
    expect((await send(b, t.apiKey)).status).toBe(202);
    expect((await send(b, t.apiKey)).status).toBe(202);
    expect((await send(b, t.apiKey)).json.code).toBe('quota_exceeded');
    expect((await send(b, p2.apiKey)).status).toBe(202);
  });

  it('concurrent burst never admits more than the limit (1-event requests) and is bounded by limit + one request otherwise', async () => {
    const t = await tenant('qrace');
    await setQuota(t.organizationId, null, { monthly: 7 });
    const b = await boot();
    const rs = await Promise.all(Array.from({ length: 30 }, () => send(b, t.apiKey)));
    const ok = rs.filter((r) => r.status === 202);
    expect(ok.length).toBe(7);
    expect(rs.filter((r) => r.status === 429).every((r) => r.json.code === 'quota_exceeded')).toBe(true);
    expect(await inboxRows(t.organizationId)).toHaveLength(7);

    const t2 = await tenant('qrace2');
    await setQuota(t2.organizationId, null, { monthly: 25 });
    const rs2 = await Promise.all(Array.from({ length: 12 }, () => send(b, t2.apiKey, 10)));
    const admitted = rs2.filter((r) => r.status === 202).length * 10;
    expect(admitted).toBeGreaterThanOrEqual(25);
    expect(admitted).toBeLessThanOrEqual(25 + 9); // overshoot < the events of the last admitted request
  });

  it('failed acceptance releases the reservation (a 503 does not eat quota)', async () => {
    const t = await tenant('qrel');
    await setQuota(t.organizationId, null, { monthly: 2 });
    let fail = true;
    const flaky: IngestQueue = { enqueueProcessRequest: async () => { if (fail) throw Object.assign(new Error('down'), { code: 'ECONNREFUSED' }); return 'job'; } };
    const b = await boot({}, { queue: flaky });
    for (let i = 0; i < 4; i++) expect((await send(b, t.apiKey)).status).toBe(503);
    fail = false;
    expect((await send(b, t.apiKey)).status).toBe(202);
    expect((await send(b, t.apiKey)).status).toBe(202);
    expect((await send(b, t.apiKey)).json.code).toBe('quota_exceeded');
  });
});

describe('concurrent rate-limit burst', () => {
  it('N parallel requests never admit more than the burst (clock frozen), and every 202 has its inbox row', async () => {
    const t = await tenant('par');
    const b = await boot({ projectEventsPerSecond: 1, projectBurst: 10 });
    const rs = await Promise.all(Array.from({ length: 50 }, () => send(b, t.apiKey)));
    const ok = rs.filter((r) => r.status === 202);
    expect(ok).toHaveLength(10); // limit + burst with no refill (frozen clock) = burst exactly
    expect(rs.filter((r) => r.status === 429)).toHaveLength(40);
    const ids = new Set((await inboxRows(t.organizationId)).map((r) => r.id));
    expect(ids.size).toBe(10);
    for (const r of ok) expect(ids.has(r.json.request_id)).toBe(true);
  });
});

describe('overload protection', () => {
  const stubQueue = (state: { depth: number }): IngestQueue => ({ enqueueProcessRequest: async () => 'stub-job', depth: async () => state.depth });

  it('queue high-water -> 429 queue_overloaded + Retry-After; resumes only below the low-water mark (hysteresis); accepted data stays intact', async () => {
    const t = await tenant('queue');
    const state = { depth: 3 };
    const b = await boot({ queueHighWater: 10, queueLowWater: 4, queueDepthCacheMs: 1_000 }, { queue: stubQueue(state) });
    const first = await send(b, t.apiKey);
    expect(first.status).toBe(202);
    state.depth = 11; b.clock.advance(1_100);
    const shed = await send(b, t.apiKey);
    expect(shed.status).toBe(429);
    expect(shed.json.code).toBe('queue_overloaded');
    expect(retryAfter(shed.headers)).toBeGreaterThanOrEqual(1);
    state.depth = 7; b.clock.advance(1_100); // below high, above low: still shedding
    expect((await send(b, t.apiKey)).json.code).toBe('queue_overloaded');
    state.depth = 3; // not re-read yet (cache): decision unchanged within the cache window
    expect((await send(b, t.apiKey)).status).toBe(429);
    b.clock.advance(1_100);
    const resumed = await send(b, t.apiKey);
    expect(resumed.status).toBe(202);
    state.depth = 9; b.clock.advance(1_100); // below high: stays open (no flapping)
    expect((await send(b, t.apiKey)).status).toBe(202);
    const rows = await inboxRows(t.organizationId);
    expect(rows.map((r) => r.id)).toEqual(expect.arrayContaining([first.json.request_id, resumed.json.request_id]));
    expect(rows).toHaveLength(3); // 202, 202, 202; the shed requests wrote nothing
    const h = await (await fetch(`${b.url}/api/v1/health/ingest`)).json() as any;
    expect(h.rejected.requests.queue_overloaded).toBe(3);
    expect(h.queue).toMatchObject({ depth: 9, overloaded: false });
  });

  it('an unreadable queue depth fails open (keeps ingesting)', async () => {
    const t = await tenant('queue-open');
    const q: IngestQueue = { enqueueProcessRequest: async () => 'stub', depth: async () => { throw new Error('boom'); } };
    const b = await boot({}, { queue: q });
    expect((await send(b, t.apiKey)).status).toBe(202);
  });

  it('in-flight cap -> 503 overloaded with Retry-After; the requests already in flight still complete with 202', async () => {
    const t = await tenant('inflight');
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const slow: IngestQueue = { enqueueProcessRequest: async () => { await gate; return 'slow'; } };
    const b = await boot({ maxInFlight: 2 }, { queue: slow });
    const p1 = send(b, t.apiKey); const p2 = send(b, t.apiKey);
    await new Promise((r) => setTimeout(r, 500)); // both are parked inside the queue enqueue
    const third = await send(b, t.apiKey);
    expect(third.status).toBe(503);
    expect(third.json.code).toBe('overloaded');
    expect(retryAfter(third.headers)).toBeGreaterThanOrEqual(1);
    release();
    expect([(await p1).status, (await p2).status]).toEqual([202, 202]);
    expect((await send(b, t.apiKey)).status).toBe(202); // slots were released
  });

  it('DB pool pressure -> 503 overloaded instead of queueing unbounded', async () => {
    const t = await tenant('pool');
    let waiting = 0;
    const b = await boot({ poolWaitingThreshold: 3, poolWaiting: () => waiting });
    expect((await send(b, t.apiKey)).status).toBe(202);
    waiting = 4;
    const r = await send(b, t.apiKey);
    expect(r.status).toBe(503);
    expect(r.json.code).toBe('overloaded');
    expect(r.headers.get('retry-after')).toMatch(/^\d+$/);
    waiting = 0;
    expect((await send(b, t.apiKey)).status).toBe(202);
  });

  it('infrastructure errors still return 503 + Retry-After: 5', async () => {
    const t = await tenant('infra');
    const down: IngestQueue = { enqueueProcessRequest: async () => { throw Object.assign(new Error('x'), { code: 'ECONNREFUSED' }); } };
    const b = await boot({}, { queue: down });
    const r = await send(b, t.apiKey);
    expect(r.status).toBe(503);
    expect(r.headers.get('retry-after')).toBe('5');
  });
});

describe('authentication comes first', () => {
  it('a revoked key is rejected 401 before any admission state exists: no bucket, no usage, counted as unauthorized', async () => {
    const t = await tenant('revoked-adm');
    await withTenant(dbs.owner, t.organizationId, (tx) => tx.update(schema.apiKeys).set({ status: 'revoked', revokedAt: new Date() }).where(eq(schema.apiKeys.id, t.apiKeyId)));
    const b = await boot({ requestsPerSecond: 1, requestBurst: 1 });
    for (let i = 0; i < 3; i++) expect((await send(b, t.apiKey)).status).toBe(401); // a gate of 1 would have answered 429 had it been reached
    expect((await post(b.url, { body: { schema_version: 1, events: [] } })).status).toBe(401);
    const h = await (await fetch(`${b.url}/api/v1/health/ingest`)).json() as any;
    expect(h.buckets).toBe(0);
    expect(h.rejected.requests.unauthorized).toBe(4);
    expect(h.accepted.requests).toBe(0);
    await b.close();
    expect(await usageRows(t.organizationId)).toEqual([]);
  });
});

describe('operational monitoring: GET /api/v1/health/ingest', () => {
  it('returns aggregate counters only: no tenant identifiers, no keys', async () => {
    const t = await tenant('mon');
    const b = await boot({ projectBurst: 1, projectEventsPerSecond: 1 });
    expect((await send(b, t.apiKey, 1)).status).toBe(202);
    expect((await send(b, t.apiKey, 1)).status).toBe(429);
    await new Promise((r) => setTimeout(r, 10));
    const res = await fetch(`${b.url}/api/v1/health/ingest`);
    expect(res.status).toBe(200);
    const text = await res.text();
    for (const secret of [t.organizationId, t.projectId, t.apiKeyId, t.apiKey, t.prefix]) expect(text).not.toContain(secret);
    const h = JSON.parse(text);
    expect(h).toMatchObject({ status: 'ok', accepted: { requests: 1, events: 1 }, inFlight: 0, buckets: 3 }); // credential gate + project + org
    expect(h.rejected.requests.rate_limited).toBe(1);
    expect(h.rejected.events.rate_limited).toBe(1);
    expect(h.queue).toBeDefined();
    expect(h.usageFlush).toHaveProperty('lastError');
  });
});

describe('TokenBuckets (unit)', () => {
  it('memory is bounded: LRU eviction at the cap and lossless idle sweep of refilled buckets', () => {
    const tb = new TokenBuckets(100, 1_000);
    for (let i = 0; i < 1_000; i++) tb.take([{ key: `k${i}`, rate: 1, burst: 10 }], 1, 0);
    expect(tb.size).toBeLessThanOrEqual(100);
    tb.take([{ key: 'x', rate: 1, burst: 10 }], 1, 60_000); // all earlier buckets have refilled: swept
    expect(tb.size).toBe(1);
  });

  it('does not mint tokens when the clock steps backwards, and caps cost at burst', () => {
    const tb = new TokenBuckets(10, 1_000);
    const s = [{ key: 'a', rate: 1, burst: 5 }];
    expect(tb.take(s, 5, 10_000).ok).toBe(true);
    expect(tb.take(s, 1, 5_000).ok).toBe(false);
    expect(tb.take([{ key: 'big', rate: 1, burst: 5 }], 100, 0).ok).toBe(true); // oversized cost passes a full bucket once
    expect(tb.take([{ key: 'big', rate: 1, burst: 5 }], 100, 0).ok).toBe(false);
  });
});
