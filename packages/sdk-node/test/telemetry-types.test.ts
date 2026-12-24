import { afterEach, describe, expect, it, vi } from 'vitest';
import { NexusClient, type InitOptions } from '../src/index.js';
import { accept, startServer, status, type Responder } from './helpers.js';
// Contract proof: the SERVER schemas (test-time only; the SDK has no runtime dependency on shared).
import { normalizeEvent } from '../../shared/src/events.js';

const open: NexusClient[] = [];
const servers: Array<() => Promise<void>> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(open.splice(0).map((c) => c.close(500)));
  await Promise.all(servers.splice(0).map((c) => c()));
});

async function setup(responder: Responder = accept, extra: Partial<InitOptions> = {}) {
  const s = await startServer(responder);
  servers.push(s.close);
  const sleeps: number[] = [];
  const client = new NexusClient({ key: 'nxs_production_abc12345_secret', endpoint: s.url, service: 'payment-api', release: 'v1.4.2', flushIntervalMs: 60_000, sleep: async (ms) => { sleeps.push(ms); }, random: () => 1, ...extra });
  open.push(client);
  return { s, client, sleeps };
}
const events = (s: { received: Array<{ json: { events: Record<string, any>[] } }> }) => s.received.flatMap((r) => r.json.events);
const boom = () => { try { (undefined as unknown as { x: number }).x = 1; } catch (e) { return e as Error; } return new Error('x'); };
const SECRETS = ['hunter2-secret-value', 'AKIAIOSFODNN7EXAMPLE', 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U', '4111 1111 1111 1111', 'sk-live-planted-token-123'];

describe('envelopes are accepted by the server schemas', () => {
  it('log, metric (gauge and sum_delta) and deployment envelopes pass normalizeEvent', async () => {
    const { s, client } = await setup();
    client.captureLog('warn', 'pool nearly exhausted', { logger: 'db.pool', body: { waiting: 12, nested: { a: 1 } }, attributes: { endpoint: '/pay', status_code: 503, retry: true }, traceId: '4bf92f3577b34da6a3ce929d0e0e4736', spanId: '00f067aa0ba902b7' });
    client.gauge('pool.in_use', 9, { unit: 'connections', attributes: { pool: 'main' } });
    client.count('payments.failed', 3, { unit: '1' });
    expect(client.recordDeployment({ status: 'succeeded', commitSha: 'ABCDEF1234567', repository: 'github.com/acme/payments', previousRelease: 'v1.4.1', url: 'https://ci.example.com/run/42', attributes: { runner: 'gha' } })).toBe(true);
    client.captureException(boom());
    expect(await client.flush(3000)).toBe(true);
    expect(s.received).toHaveLength(1); // exceptions and the new types share one batch
    const ev = events(s);
    expect(ev.map((e) => e.event_type)).toEqual(['log', 'metric', 'metric', 'deployment', 'exception']);
    for (const e of ev) {
      const r = normalizeEvent(e);
      expect(r.ok, JSON.stringify(r)).toBe(true);
      expect(e.sdk).toEqual({ name: '@nexus-monitor/node', version: expect.any(String) });
      expect(e.event_id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-7/);
      expect('project_id' in e || 'organization_id' in e || 'environment' in e).toBe(false);
    }
    expect(ev[0]).toMatchObject({ severity: 'warn', release: 'v1.4.2', trace_id: '4bf92f3577b34da6a3ce929d0e0e4736', span_id: '00f067aa0ba902b7', payload: { message: 'pool nearly exhausted', logger: 'db.pool', body: { waiting: 12 } } });
    expect(ev[1]).toMatchObject({ payload: { name: 'pool.in_use', kind: 'gauge', value: 9, unit: 'connections' }, attributes: { pool: 'main' } });
    expect('severity' in ev[1]!).toBe(false); // optional for metric and deployment
    expect(ev[2]).toMatchObject({ payload: { name: 'payments.failed', kind: 'sum_delta', value: 3 } });
    expect(ev[3]).toMatchObject({ release: 'v1.4.2', payload: { release: 'v1.4.2', status: 'succeeded', commit_sha: 'ABCDEF1234567', repository: 'github.com/acme/payments', previous_release: 'v1.4.1', url: 'https://ci.example.com/run/42' } });
    expect('severity' in ev[3]!).toBe(false);
  });

  it('NEXUS_RELEASE is the release fallback when init has none; an explicit release wins; neither means the deployment is dropped (no throw)', async () => {
    const prev = process.env['NEXUS_RELEASE'];
    try {
      process.env['NEXUS_RELEASE'] = 'env-rel-9';
      const a = await setup(accept, { release: undefined });
      a.client.recordDeployment({ status: 'started' });
      a.client.recordDeployment({ status: 'failed', release: 'explicit-1' });
      await a.client.flush(3000);
      expect(events(a.s).map((e) => e.payload.release)).toEqual(['env-rel-9', 'explicit-1']);
      delete process.env['NEXUS_RELEASE'];
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const b = await setup(accept, { release: undefined });
      expect(b.client.recordDeployment({ status: 'started' })).toBe(false);
      expect(b.client.stats().droppedByReason['invalid_argument']).toBe(1);
      expect(b.client.stats().queued).toBe(0);
      expect(warn).toHaveBeenCalledTimes(1);
    } finally { if (prev === undefined) delete process.env['NEXUS_RELEASE']; else process.env['NEXUS_RELEASE'] = prev; }
  });
});

describe('redaction before queueing (bytes the server receives)', () => {
  it('planted secrets in message, body, attributes, logger, deployment fields never leave the process', async () => {
    const { s, client } = await setup();
    client.captureLog('error', `login failed Bearer ${SECRETS[4]} card ${SECRETS[3]} key ${SECRETS[1]} jwt ${SECRETS[2]}`, {
      logger: `svc Bearer ${SECRETS[4]}`,
      body: { password: SECRETS[0], user: { api_key: SECRETS[0], note: `x ${SECRETS[1]}` }, list: [{ token: SECRETS[0] }], deep: { a: { b: { c: { d: { e: { f: { password: SECRETS[0] } } } } } } } },
      attributes: { authorization: SECRETS[4], safe: 'ok', session_id: SECRETS[0], text: `AKIA ${SECRETS[1]}` },
    });
    client.gauge('m', 1, { attributes: { secret: SECRETS[0], note: SECRETS[3] } });
    client.recordDeployment({ status: 'started', repository: `https://user:pw@github.com/a/b Bearer ${SECRETS[4]}`, previousRelease: `v1 ${SECRETS[1]}`, url: `https://ci.example.com/x?t=Bearer ${SECRETS[4]}`, attributes: { token: SECRETS[0] } });
    await client.flush(3000);
    const wire = s.received.map((r) => r.raw.toString('utf8')).join('\n');
    for (const secret of [SECRETS[0], SECRETS[1], SECRETS[2], SECRETS[3], SECRETS[4]]) expect(wire).not.toContain(secret!);
    const [log] = events(s);
    expect(log!.payload.body.password).toBe('[REDACTED]');
    expect(log!.attributes.safe).toBe('ok');
    expect(wire).toContain('[REDACTED]');
  });

  it('beforeSendEvent runs AFTER redaction and can drop or mutate; beforeSend stays exception-only', async () => {
    const seen: string[] = [];
    let exceptionHookCalls = 0;
    const { s, client } = await setup(accept, {
      beforeSend: (e) => { exceptionHookCalls++; return e; },
      beforeSendEvent: (e) => { seen.push(JSON.stringify(e.payload)); if (e.event_type === 'metric' && e.payload.name === 'drop.me') return null; if (e.event_type === 'log') e.attributes = { ...(e.attributes ?? {}), tagged: true }; return e; },
    });
    client.captureLog('info', `Bearer ${SECRETS[4]}`);
    client.gauge('drop.me', 1);
    client.gauge('keep.me', 2);
    await client.flush(3000);
    expect(seen.join('|')).not.toContain(SECRETS[4]!);
    expect(events(s).map((e) => e.event_type)).toEqual(['log', 'metric']);
    expect(events(s)[0]!.attributes.tagged).toBe(true);
    expect(exceptionHookCalls).toBe(0);
    client.captureException(boom());
    expect(exceptionHookCalls).toBe(1);
  });
});

describe('bounds', () => {
  it('log message is truncated to 8 KiB (UTF-8 bytes) and stays valid; the server accepts it', async () => {
    const { s, client } = await setup();
    client.captureLog('info', 'é'.repeat(6000)); // 12 000 bytes
    client.captureLog('info', 'a'.repeat(100_000));
    await client.flush(3000);
    for (const e of events(s)) { expect(Buffer.byteLength(e.payload.message)).toBeLessThanOrEqual(8192); expect(normalizeEvent(e).ok).toBe(true); }
    expect(events(s)[0]!.payload.message).not.toContain('�');
  });

  it('attributes: at most 64 keys, key 128, value 4 KiB; no nesting; non-finite numbers become strings', async () => {
    const { s, client } = await setup();
    const attrs: Record<string, unknown> = {};
    for (let i = 0; i < 100; i++) attrs[`k${i}`] = i;
    attrs['x'.repeat(300)] = 'v';
    attrs['big'] = 'z'.repeat(10_000);
    attrs['nan'] = NaN;
    client.captureLog('info', 'm', { attributes: attrs });
    client.gauge('g', 1, { attributes: attrs });
    await client.flush(3000);
    for (const e of events(s)) {
      expect(Object.keys(e.attributes).length).toBeLessThanOrEqual(64);
      for (const [k, v] of Object.entries(e.attributes)) { expect(k.length).toBeLessThanOrEqual(128); if (typeof v === 'string') expect(v.length).toBeLessThanOrEqual(4096); }
      expect(normalizeEvent(e).ok).toBe(true);
    }
  });

  it('log body: depth 6 limited, an oversized body is trimmed so the 64 KiB event cap is respected, invalid body ignored', async () => {
    const { s, client } = await setup();
    let deep: Record<string, unknown> = { leaf: 'x' };
    for (let i = 0; i < 20; i++) deep = { n: deep };
    client.captureLog('info', 'deep', { body: deep });
    client.captureLog('info', 'huge', { body: { blob: 'q'.repeat(200_000) } });
    client.captureLog('info', 'bad', { body: [1, 2] as unknown as Record<string, unknown> });
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    await client.flush(3000);
    const [deepE, hugeE, badE] = events(s);
    expect(JSON.stringify(deepE!.payload.body)).toContain('[Truncated]');
    expect(hugeE!.payload.body).toBeUndefined();
    expect(badE!.payload.body).toBeUndefined();
    for (const e of [deepE!, hugeE!, badE!]) expect(normalizeEvent(e).ok).toBe(true);
    expect(client.stats().dropped).toBe(0);
  });

  it('metric: name max 200, value must be finite, unit max 50 (field omitted when invalid), logger max 200', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { s, client } = await setup();
    client.gauge('n'.repeat(200), 1);
    client.gauge('n'.repeat(201), 1);
    client.gauge('', 1);
    client.gauge('ok', NaN);
    client.gauge('ok', Infinity);
    client.count('ok', -Infinity);
    client.count('ok', '5' as unknown as number);
    client.gauge('u', 1, { unit: 'u'.repeat(51) });
    client.captureLog('info', 'l', { logger: 'L'.repeat(500) });
    await client.flush(3000);
    const ev = events(s);
    expect(ev).toHaveLength(3);
    expect(ev[1]!.payload.unit).toBeUndefined();
    expect(ev[2]!.payload.logger).toHaveLength(200);
    for (const e of ev) expect(normalizeEvent(e).ok).toBe(true);
    expect(client.stats().droppedByReason['invalid_argument']).toBe(6);
    expect(warn.mock.calls.length).toBeLessThanOrEqual(4); // rate limited per API per minute
  });

  it('deployment: url must be http(s), commit_sha hex 7 to 64, status enum; invalid optional fields are omitted, invalid status drops', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { s, client } = await setup();
    expect(client.recordDeployment({ status: 'succeeded', url: 'javascript:alert(1)', commitSha: 'xyz' })).toBe(true);
    expect(client.recordDeployment({ status: 'succeeded', url: 'ftp://x/y' })).toBe(true);
    expect(client.recordDeployment({ status: 'nope' as never })).toBe(false);
    expect(client.recordDeployment({ status: 'rolled_back', commitSha: 'a'.repeat(64), url: 'HTTP://ci.example.com/' })).toBe(true);
    await client.flush(3000);
    const ev = events(s);
    expect(ev).toHaveLength(3);
    expect(ev[0]!.payload.url).toBeUndefined();
    expect(ev[0]!.payload.commit_sha).toBeUndefined();
    expect(ev[1]!.payload.url).toBeUndefined();
    expect(ev[2]!.payload.url).toBe('HTTP://ci.example.com/');
    for (const e of ev) expect(normalizeEvent(e).ok).toBe(true);
    expect(client.stats().droppedByReason['invalid_argument']).toBe(1);
  });

  it('log levels: all five accepted, anything else dropped', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { s, client } = await setup();
    for (const l of ['debug', 'info', 'warn', 'error', 'fatal'] as const) client.captureLog(l, l);
    client.captureLog('trace' as never, 'x');
    client.captureLog(undefined as never, 'x');
    await client.flush(3000);
    expect(events(s).map((e) => e.severity)).toEqual(['debug', 'info', 'warn', 'error', 'fatal']);
    expect(client.stats().droppedByReason['invalid_argument']).toBe(2);
  });
});

describe('never throws into the host', () => {
  it('hostile arguments for every new API', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { s, client } = await setup();
    const circular: Record<string, unknown> = { a: 1 }; circular['self'] = circular;
    const thrower = { get boom(): string { throw new Error('getter'); }, ok: 1 };
    const throwingOpts = { get attributes(): never { throw new Error('opts getter'); } };
    const proxy = new Proxy({}, { ownKeys() { throw new Error('proxy'); } });
    const calls: Array<() => unknown> = [
      () => client.captureLog(null as never, null as never),
      () => client.captureLog('info', null as never),
      () => client.captureLog('info', undefined as never),
      () => client.captureLog('info', 42 as never),
      () => client.captureLog('info', 'm', null as never),
      () => client.captureLog('info', 'm', { body: circular }),
      () => client.captureLog('info', 'm', { body: thrower as never, attributes: thrower as never }),
      () => client.captureLog('info', 'm', throwingOpts as never),
      () => client.captureLog('info', 'm', { body: proxy as never, attributes: proxy as never }),
      () => client.captureLog('info', 'x'.repeat(5_000_000)),
      () => client.gauge(null as never, null as never),
      () => client.gauge('g', NaN), () => client.gauge('g', Infinity), () => client.gauge('g', 10n as never),
      () => client.count('c', undefined as never, null as never),
      () => client.count({} as never, 1),
      () => client.gauge('g', 1, throwingOpts as never),
      () => client.recordDeployment(null as never),
      () => client.recordDeployment({} as never),
      () => client.recordDeployment({ status: 'started', attributes: circular }),
      () => client.recordDeployment(throwingOpts as never),
    ];
    for (const c of calls) expect(c).not.toThrow();
    expect(await client.flush(5000)).toBe(true);
    for (const e of events(s)) { const nr = normalizeEvent(e); expect(nr.ok, JSON.stringify([nr, e]).slice(0, 600)).toBe(true); }
    const st = client.stats();
    expect(st.dropped).toBeGreaterThan(8);
    expect(st.droppedByReason['invalid_argument']).toBeGreaterThan(8);
  });

  it('module-level API is a no-op before init and the counters are not touched', async () => {
    vi.resetModules();
    const sdk = await import('../src/index.js');
    expect(() => { sdk.captureLog('info', 'x'); sdk.gauge('g', 1); sdk.count('c', 1); }).not.toThrow();
    expect(sdk.recordDeployment({ status: 'started', release: 'r' })).toBe(false);
    expect(await sdk.flush(100)).toBe(true);
  });

  it('after close() the new APIs are no-ops', async () => {
    const { client } = await setup();
    await client.close(200);
    client.captureLog('info', 'x'); client.gauge('g', 1); client.count('c', 1);
    expect(client.recordDeployment({ status: 'started' })).toBe(false);
    expect(client.stats().queued).toBe(0);
  });
});

describe('queue, retry and idempotency semantics are shared and unchanged', () => {
  it('a 503 is retried with the SAME Idempotency-Key and the SAME event_ids for a mixed batch', async () => {
    const { s, client, sleeps } = await setup(async (req, res, n, body) => { if (n === 1) return status(503)(req, res, n, body); return accept(req, res, n, body); });
    client.captureLog('info', 'a'); client.gauge('g', 1); client.recordDeployment({ status: 'started' }); client.captureException(boom());
    expect(await client.flush(5000)).toBe(true);
    expect(s.received).toHaveLength(2);
    expect(s.received[1]!.headers['idempotency-key']).toBe(s.received[0]!.headers['idempotency-key']);
    expect(s.received[1]!.json.events.map((e) => e.event_id)).toEqual(s.received[0]!.json.events.map((e) => e.event_id));
    expect(sleeps).toHaveLength(1);
    expect(client.stats()).toMatchObject({ sent: 4, dropped: 0 });
  });

  it('429 with Retry-After is honored; 400 is dropped without retry and counted by reason', async () => {
    const a = await setup(async (req, res, n, body) => { if (n === 1) return status(429, { 'retry-after': '7' })(req, res, n, body); return accept(req, res, n, body); });
    a.client.gauge('g', 1);
    await a.client.flush(5000);
    expect(a.sleeps).toEqual([7000]);
    const b = await setup(status(400));
    b.client.gauge('g', 1);
    await b.client.flush(3000);
    expect(b.s.received).toHaveLength(1);
    expect(b.client.stats().droppedByReason['delivery_failed']).toBe(1);
  });

  it('the queue drops the oldest across types and reports the count on the first event of the next batch, whatever its type', async () => {
    const { s, client } = await setup(accept, { maxQueueEvents: 5 });
    for (let i = 0; i < 8; i++) client.captureLog('info', `l${i}`);
    expect(client.stats()).toMatchObject({ queued: 5, dropped: 3 });
    expect(client.stats().droppedByReason['queue_overflow']).toBe(3);
    await client.flush(3000);
    const ev = events(s);
    expect(ev.map((e) => e.payload.message)).toEqual(['l3', 'l4', 'l5', 'l6', 'l7']);
    expect(ev[0]!.attributes['nexus.sdk.dropped']).toBe(3);
    expect(ev.slice(1).every((e) => e.attributes['nexus.sdk.dropped'] === undefined)).toBe(true);
  });

  it('rate guard is per kind: 100 per second each; excess dropped and counted', async () => {
    const { client } = await setup(accept, { now: () => 42 });
    for (let i = 0; i < 110; i++) client.captureLog('info', 'x');
    for (let i = 0; i < 110; i++) client.gauge('g', 1);
    for (let i = 0; i < 110; i++) client.captureException(boom());
    expect(client.stats().rateLimited).toBe(30);
    expect(client.stats().droppedByReason['rate_limited']).toBe(30);
  });
});

describe('per-event rejections', () => {
  it('202 with rejected entries: counted per code, never retried, one warning per code per minute', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    let t = 1_000_000;
    const reject: Responder = (_req, res, _n, body) => {
      res.writeHead(202, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ request_id: 'r', accepted: body.events.length - 3, rejected: [
        { index: 0, code: 'unsupported_event_type', message: 'recognized but not enabled on this server yet' },
        { index: 1, code: 'unsupported_event_type', message: 'recognized but not enabled on this server yet' },
        { index: 2, code: 'schema_invalid', message: 'payload.value: invalid' },
      ] }));
    };
    const { s, client } = await setup(reject, { now: () => t });
    client.captureLog('info', 'a'); client.gauge('g', 1); client.recordDeployment({ status: 'started' }); client.captureException(boom());
    expect(await client.flush(3000)).toBe(true);
    expect(s.received).toHaveLength(1); // not retried
    expect(client.stats()).toMatchObject({ rejected: 3, rejectedByCode: { unsupported_event_type: 2, schema_invalid: 1 }, failedBatches: 0 });
    const codes = warn.mock.calls.map((c) => String(c[0])).filter((m) => m.includes('rejected'));
    expect(codes).toHaveLength(2);
    expect(codes.some((m) => m.includes('unsupported_event_type'))).toBe(true);
    // second batch within a minute: counted again, not logged again
    client.captureLog('info', 'b'); client.gauge('g', 2); client.recordDeployment({ status: 'failed' });
    await client.flush(3000);
    expect(client.stats().rejectedByCode['unsupported_event_type']).toBe(4);
    expect(warn.mock.calls.map((c) => String(c[0])).filter((m) => m.includes('rejected'))).toHaveLength(2);
    // after a minute the code is logged once more
    t += 61_000;
    client.captureLog('info', 'c'); client.gauge('g', 3); client.recordDeployment({ status: 'started' });
    await client.flush(3000);
    expect(warn.mock.calls.map((c) => String(c[0])).filter((m) => m.includes('unsupported_event_type'))).toHaveLength(2);
  });
});
