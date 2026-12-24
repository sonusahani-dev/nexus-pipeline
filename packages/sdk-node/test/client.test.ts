import { afterEach, describe, expect, it } from 'vitest';
import { NexusClient, type InitOptions } from '../src/index.js';
import { accept, startServer, status } from './helpers.js';

const open: NexusClient[] = [];
const servers: Array<() => Promise<void>> = [];
afterEach(async () => {
  await Promise.all(open.splice(0).map((c) => c.close(500)));
  await Promise.all(servers.splice(0).map((c) => c()));
});

async function setup(responder = accept, extra: Partial<InitOptions> = {}) {
  const s = await startServer(responder);
  servers.push(s.close);
  const sleeps: number[] = [];
  const client = new NexusClient({ key: 'nxs_production_abc12345_secret', endpoint: s.url, service: 'payment-api', release: 'v1.4.2', flushIntervalMs: 60_000, sleep: async (ms) => { sleeps.push(ms); }, random: () => 1, ...extra });
  open.push(client);
  return { s, client, sleeps };
}
const boom = () => { try { (undefined as unknown as { x: number }).x = 1; } catch (e) { return e as Error; } return new Error('unreachable'); };

describe('delivery contract', () => {
  it('sends one authenticated batch with the documented envelope', async () => {
    const { s, client } = await setup();
    client.captureException(boom(), { attributes: { endpoint: '/api/payments', status_code: 500 } });
    expect(await client.flush(3000)).toBe(true);
    const r = s.received[0]!;
    expect(r.url).toBe('/api/v1/ingest/events');
    expect(r.headers.authorization).toBe('Bearer nxs_production_abc12345_secret');
    expect(r.headers['content-type']).toBe('application/json');
    expect(r.headers['idempotency-key']).toMatch(/^[0-9a-f-]{36}$/);
    const e = r.json.events[0]!;
    expect(r.json.schema_version).toBe(1);
    expect(e).toMatchObject({ schema_version: 1, event_type: 'exception', severity: 'error', release: 'v1.4.2', service: { name: 'payment-api' }, sdk: { name: '@nexus-monitor/node' } });
    expect(e.event_id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-7/);
    expect(e.payload).toMatchObject({ type: 'TypeError', handled: true });
    expect(e.payload.stacktrace.frames[0]).toMatchObject({ in_app: true });
    expect(e.attributes).toMatchObject({ endpoint: '/api/payments', status_code: 500 });
    expect('project_id' in e || 'organization_id' in e || 'environment' in e).toBe(false); // identity comes from the credential only
    expect(client.stats()).toMatchObject({ captured: 1, sent: 1, dropped: 0 });
  });

  it('captureException is synchronous, non-blocking and fast even when the server never answers', async () => {
    const { client } = await setup(() => new Promise(() => {}));
    const t = performance.now();
    for (let i = 0; i < 50; i++) client.captureException(boom());
    expect(performance.now() - t).toBeLessThan(250);
    expect(client.stats().captured).toBe(50);
  });

  it('batches at 100 events per request with a fresh Idempotency-Key per batch; gzip above 1 KiB', async () => {
    const { s, client } = await setup(accept, { maxBatchEvents: 100, maxQueueEvents: 1000 });
    for (let i = 0; i < 90; i++) client.captureException(boom(), { attributes: { i } });
    expect(await client.flush(5000)).toBe(true);
    for (let i = 0; i < 250; i++) { client.captureException(boom()); }
    // 100-per-second rate guard: the rest are counted, not sent
    expect(await client.flush(5000)).toBe(true);
    expect(s.received.every((r) => r.json.events.length <= 100)).toBe(true);
    expect(new Set(s.received.map((r) => r.headers['idempotency-key'])).size).toBe(s.received.length);
    expect(s.received[0]!.headers['content-encoding']).toBe('gzip');
  });

  it('retries 503 with the SAME idempotency key and SAME event ids, backoff bounded by full jitter, then succeeds', async () => {
    let n = 0;
    const { s, client, sleeps } = await setup((req, res, _n, body) => { n++; if (n < 3) return status(503)(req, res, n, body); return accept(req, res, n, body); });
    client.captureException(boom());
    expect(await client.flush(5000)).toBe(true);
    expect(s.received).toHaveLength(3);
    expect(new Set(s.received.map((r) => r.headers['idempotency-key'])).size).toBe(1);
    expect(new Set(s.received.map((r) => r.json.events[0]!.event_id)).size).toBe(1);
    expect(sleeps).toEqual([1000, 2000]); // random() = 1 => ceiling of the full-jitter window: 1 s then 2 s
    expect(client.stats()).toMatchObject({ sent: 1, dropped: 0 });
  });

  it('honors Retry-After (seconds), capped at 60 s', async () => {
    let n = 0;
    const { client, sleeps } = await setup((req, res, _n, body) => { n++; if (n === 1) return status(429, { 'retry-after': '2' }, { code: 'rate_limited' })(req, res, n, body); if (n === 2) return status(429, { 'retry-after': '600' })(req, res, n, body); return accept(req, res, n, body); });
    client.captureException(boom());
    expect(await client.flush(5000)).toBe(true);
    expect(sleeps).toEqual([2000, 60_000]);
  });

  it('does NOT retry non-retryable responses: 400/413/415/422 and quota_exceeded drop the batch after exactly one request', async () => {
    for (const [code, body] of [[400, {}], [413, {}], [415, {}], [422, {}], [429, { code: 'quota_exceeded' }]] as const) {
      const { s, client } = await setup(status(code, {}, body));
      client.captureException(boom());
      await client.flush(3000);
      expect(s.received, String(code)).toHaveLength(1);
      expect(client.stats().dropped, String(code)).toBe(1);
      await client.close(200);
      await s.close();
    }
  });

  it('bounded retries: after maxAttempts the batch is dropped and counted; 5 consecutive failed batches pause delivery for 30 s', async () => {
    let now = 1_000_000;
    const { s, client } = await setup(status(503), { maxAttempts: 3, now: () => now, flushIntervalMs: 60_000 });
    for (let b = 0; b < 5; b++) { client.captureException(boom()); now += 2000; await client.flush(3000); }
    expect(s.received).toHaveLength(15); // 5 batches x 3 attempts, never more
    expect(client.stats().failedBatches).toBe(5);
    client.captureException(boom()); now += 1000;
    await client.flush(500);
    expect(s.received).toHaveLength(15); // paused: nothing sent
    now += 31_000;
    await client.flush(3000);
    expect(s.received.length).toBeGreaterThan(15); // resumed after the pause
  });

  it('401/403 pause delivery for 5 minutes; the events stay queued (bounded) instead of hammering the server', async () => {
    let now = 5_000_000;
    const { s, client } = await setup(status(401), { now: () => now });
    client.captureException(boom());
    await client.flush(2000);
    expect(s.received).toHaveLength(1);
    client.captureException(boom());
    expect(await client.flush(300)).toBe(false);
    expect(s.received).toHaveLength(1);
    expect(client.stats().queued).toBe(1);
  });

  it('the queue is bounded and drops the OLDEST first; the drop count is reported on the next event', async () => {
    const { s, client } = await setup(accept, { maxQueueEvents: 10, maxBatchEvents: 100 });
    for (let i = 0; i < 25; i++) client.captureException(boom(), { attributes: { i } });
    expect(client.stats()).toMatchObject({ queued: 10, dropped: 15 });
    expect(await client.flush(3000)).toBe(true);
    const sent = s.received.flatMap((r) => r.json.events);
    expect(sent.map((e) => e.attributes.i)).toEqual([15, 16, 17, 18, 19, 20, 21, 22, 23, 24]); // newest survive
    expect(sent[0]!.attributes['nexus.sdk.dropped']).toBe(15); // reported once, on the first event of the next delivery
    expect(sent.slice(1).every((e) => e.attributes['nexus.sdk.dropped'] === undefined)).toBe(true);
    client.captureException(boom());
    await client.flush(3000);
    expect(s.received.at(-1)!.json.events[0]!.attributes['nexus.sdk.dropped']).toBeUndefined(); // not repeated
  });

  it('flush honors its timeout when the server hangs, and close() aborts the in-flight request', async () => {
    const { client } = await setup(() => new Promise(() => {}));
    client.captureException(boom());
    const t = performance.now();
    expect(await client.flush(200)).toBe(false);
    expect(performance.now() - t).toBeLessThan(1500);
    const t2 = performance.now();
    await client.close(100);
    expect(performance.now() - t2).toBeLessThan(1500);
  });

  it('rate guard: more than 100 captures per second are dropped and counted (protects the host from error storms)', async () => {
    const { client } = await setup(accept, { now: () => 42 });
    for (let i = 0; i < 130; i++) client.captureException(boom());
    expect(client.stats().rateLimited).toBe(30);
  });
});

describe('event construction and safety', () => {
  it('redacts secrets in attributes and message BEFORE queueing; beforeSend runs after redaction and can drop events', async () => {
    let seen: unknown;
    const { s, client } = await setup(accept, { beforeSend: (e) => { seen = e.payload.message; return e.payload.type === 'DropMe' ? null : e; } });
    client.captureException(new Error('failed with Bearer abc.def.ghi for card 4111 1111 1111 1111'), { attributes: { password: 'hunter2', note: 'ok', nested: { authorization: 'x' } } });
    const dropMe = new Error('x'); dropMe.name = 'DropMe';
    client.captureException(dropMe);
    await client.flush(3000);
    expect(s.received.flatMap((r) => r.json.events)).toHaveLength(1);
    const e = s.received[0]!.json.events[0]!;
    expect(e.payload.message).toBe('failed with [REDACTED] for card [REDACTED]');
    expect(e.attributes.password).toBe('[REDACTED]');
    expect(e.attributes.note).toBe('ok');
    expect(JSON.stringify(e)).not.toMatch(/hunter2|abc\.def\.ghi|4111/);
    expect(seen).toBe('x'); // last beforeSend call saw the already-processed drop candidate
  });

  it('NEVER throws on hostile input: cycles, throwing getters/proxies, huge strings, bigint, symbols, null, undefined', async () => {
    const { s, client } = await setup();
    const cyc: Record<string, unknown> = { a: 1 }; cyc.self = cyc;
    const getter = { get boom(): never { throw new Error('g'); } };
    const proxy = new Proxy({}, { ownKeys() { throw new Error('p'); }, get() { throw new Error('p'); } });
    const evil = new Error('e');
    Object.defineProperty(evil, 'stack', { get(): never { throw new Error('stack getter'); } }); // defineProperty: Object.assign would invoke the getter here
    const inputs: unknown[] = [cyc, getter, proxy, 'x'.repeat(2_000_000), 10n, Symbol('s'), null, undefined, evil, { toString() { throw new Error('ts'); } }];
    for (const input of inputs) {
      expect(() => client.captureException(input, { attributes: { cyc, getter, proxy, big: 'y'.repeat(100_000) } as Record<string, unknown> })).not.toThrow();
    }
    expect(await client.flush(5000)).toBe(true);
    for (const r of s.received) for (const e of r.json.events) expect(JSON.stringify(e).length).toBeLessThanOrEqual(64 * 1024);
  });

  it('non-Error throws become NonErrorThrown without a stacktrace; AggregateError and cause chains are captured as bounded attributes', async () => {
    const { s, client } = await setup();
    client.captureException('user 5 rejected');
    client.captureException({ code: 42 });
    client.captureException(new AggregateError([new Error('a'), new Error('b')], 'All promises were rejected'));
    client.captureException(new Error('top', { cause: new TypeError('mid', { cause: new RangeError('root') }) }));
    await client.flush(3000);
    const ev = s.received.flatMap((r) => r.json.events);
    expect(ev[0]!.payload).toMatchObject({ type: 'NonErrorThrown', message: 'user 5 rejected' });
    expect(ev[0]!.payload.stacktrace).toBeUndefined();
    expect(ev[1]!.payload.message).toBe('{"code":42}');
    expect(ev[2]!.payload.type).toBe('AggregateError');
    expect(ev[2]!.attributes.aggregate_messages).toBe('a | b');
    expect(ev[3]!.attributes.cause_chain).toBe('TypeError: mid <- RangeError: root');
  });

  it('does not allow tenancy fields to be set through capture context (identity is the credential)', async () => {
    const { s, client } = await setup();
    client.captureException(boom(), { attributes: { organization_id: 'evil', project_id: 'evil' } });
    await client.flush(2000);
    const e = s.received[0]!.json.events[0]!;
    expect(e.organization_id).toBeUndefined();
    expect(e.project_id).toBeUndefined();
  });
});
