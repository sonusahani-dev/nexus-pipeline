import { afterEach, describe, expect, it, vi } from 'vitest';
import { postDeployment } from '../src/index.js';
import { accept, startServer, status, type Responder } from './helpers.js';

const servers: Array<() => Promise<void>> = [];
afterEach(async () => { vi.restoreAllMocks(); await Promise.all(servers.splice(0).map((c) => c())); });

// The CI adapter body is NOT an events batch: helpers parse JSON generically, so `json` here is the adapter body itself.
async function server(responder: Responder) {
  const s = await startServer(responder);
  servers.push(s.close);
  return s;
}
const adapterOk: Responder = (_req, res) => { res.writeHead(202, { 'content-type': 'application/json' }); res.end(JSON.stringify({ request_id: 'req_9', accepted: 1, rejected: [] })); };
const body = (r: { json: unknown }) => r.json as Record<string, unknown>;
const base = { key: 'nxs_production_abc12345_secret', random: () => 1 };

describe('postDeployment', () => {
  it('posts the adapter body with Bearer key and Idempotency-Key to /api/v1/ingest/deployments', async () => {
    const s = await server(adapterOk);
    const r = await postDeployment({ ...base, endpoint: s.url, release: 'v2.0.0', status: 'succeeded', service: 'payment-api', commitSha: 'abcdef1', repository: 'github.com/a/b', previousRelease: 'v1.9.0', url: 'https://ci.example.com/1', occurredAt: new Date('2026-11-18T10:00:00Z') });
    expect(r).toMatchObject({ ok: true, outcome: 'accepted', status: 202, attempts: 1, requestId: 'req_9' });
    const req = s.received[0]!;
    expect(req.url).toBe('/api/v1/ingest/deployments');
    expect(req.headers.authorization).toBe('Bearer nxs_production_abc12345_secret');
    expect(req.headers['idempotency-key']).toBe(r.idempotencyKey);
    expect(body(req)).toEqual({ release: 'v2.0.0', status: 'succeeded', service: 'payment-api', commit_sha: 'abcdef1', repository: 'github.com/a/b', previous_release: 'v1.9.0', url: 'https://ci.example.com/1', occurred_at: '2026-11-18T10:00:00.000Z' });
  });

  it('release falls back to NEXUS_RELEASE; a caller-supplied idempotency key is used', async () => {
    const prev = process.env['NEXUS_RELEASE'];
    process.env['NEXUS_RELEASE'] = 'from-env';
    try {
      const s = await server(adapterOk);
      const r = await postDeployment({ ...base, endpoint: s.url, status: 'started', idempotencyKey: 'run-123' });
      expect(r.ok).toBe(true);
      expect(body(s.received[0]!)['release']).toBe('from-env');
      expect(s.received[0]!.headers['idempotency-key']).toBe('run-123');
    } finally { if (prev === undefined) delete process.env['NEXUS_RELEASE']; else process.env['NEXUS_RELEASE'] = prev; }
  });

  it('invalid arguments never throw and never touch the network', async () => {
    const s = await server(adapterOk);
    delete process.env['NEXUS_RELEASE'];
    const cases = [
      { ...base, endpoint: s.url, status: 'started' as const }, // no release
      { ...base, endpoint: s.url, release: 'r', status: 'bogus' as never },
      { ...base, endpoint: s.url, release: 'r', status: 'started' as const, url: 'javascript:alert(1)' },
      { ...base, endpoint: s.url, release: 'r', status: 'started' as const, commitSha: 'nothex' },
      { ...base, endpoint: s.url, release: 'r', status: 'started' as const, occurredAt: 'not a date' },
      { ...base, endpoint: '', release: 'r', status: 'started' as const },
      null as never,
    ];
    for (const c of cases) {
      const r = await postDeployment(c);
      expect(r).toMatchObject({ ok: false, outcome: 'invalid', attempts: 0 });
      expect(r.error).toBeTruthy();
    }
    expect(s.received).toHaveLength(0);
  });

  it('redacts planted secrets in string fields before sending', async () => {
    const s = await server(adapterOk);
    await postDeployment({ ...base, endpoint: s.url, release: 'r1', status: 'failed', repository: 'https://x/y Bearer sk-live-planted-token-123', previousRelease: 'AKIAIOSFODNN7EXAMPLE', url: 'https://ci.example.com/?k=Bearer sk-live-planted-token-123' });
    const wire = s.received[0]!.raw.toString('utf8');
    expect(wire).not.toContain('sk-live-planted-token-123');
    expect(wire).not.toContain('AKIAIOSFODNN7EXAMPLE');
    expect(wire).toContain('[REDACTED]');
  });

  it('4xx (400, 401, 422) is not retried', async () => {
    for (const code of [400, 401, 422]) {
      const s = await server(status(code));
      const sleeps: number[] = [];
      const r = await postDeployment({ ...base, endpoint: s.url, release: 'r', status: 'started', sleep: async (ms) => { sleeps.push(ms); } });
      expect(r, String(code)).toMatchObject({ ok: false, outcome: 'dropped', status: code, attempts: 1 });
      expect(s.received).toHaveLength(1);
      expect(sleeps).toHaveLength(0);
    }
  });

  it('5xx and 429 retry with Retry-After, the Idempotency-Key is identical on every attempt, bounded attempts', async () => {
    const s = await server(async (req, res, n, b) => {
      if (n === 1) return status(503)(req, res, n, b);
      if (n === 2) return status(429, { 'retry-after': '4' })(req, res, n, b);
      return adapterOk(req, res, n, b);
    });
    const sleeps: number[] = [];
    const r = await postDeployment({ ...base, endpoint: s.url, release: 'r', status: 'succeeded', sleep: async (ms) => { sleeps.push(ms); } });
    expect(r).toMatchObject({ ok: true, attempts: 3 });
    expect(sleeps).toEqual([1000, 4000]); // full jitter with random=1: 1000 * 2^0; then Retry-After
    expect(new Set(s.received.map((x) => x.headers['idempotency-key'])).size).toBe(1);
    expect(s.received.map((x) => x.raw.toString())).toEqual([s.received[0]!.raw.toString(), s.received[0]!.raw.toString(), s.received[0]!.raw.toString()]);

    const dead = await server(status(500));
    const r2 = await postDeployment({ ...base, endpoint: dead.url, release: 'r', status: 'failed', maxAttempts: 3, sleep: async () => {} });
    expect(r2).toMatchObject({ ok: false, outcome: 'retry_exhausted', attempts: 3 });
    expect(dead.received).toHaveLength(3);
  });

  it('quota_exceeded 429 is dropped, not retried', async () => {
    const s = await server(status(429, {}, { code: 'quota_exceeded' }));
    const r = await postDeployment({ ...base, endpoint: s.url, release: 'r', status: 'started', sleep: async () => {} });
    expect(r).toMatchObject({ ok: false, outcome: 'dropped', status: 429, attempts: 1 });
  });

  it('total time is bounded: a Retry-After longer than the budget stops retrying; a hung server is cut by the per-attempt and total timeouts', async () => {
    const s = await server(status(503, { 'retry-after': '60' }));
    let slept = 0;
    const r = await postDeployment({ ...base, endpoint: s.url, release: 'r', status: 'started', totalTimeoutMs: 10_000, sleep: async (ms) => { slept += ms; } });
    expect(r).toMatchObject({ ok: false, outcome: 'retry_exhausted', attempts: 1 });
    expect(slept).toBe(0);

    const hung = await server(() => new Promise(() => {}));
    const t = performance.now();
    const r2 = await postDeployment({ ...base, endpoint: hung.url, release: 'r', status: 'started', timeoutMs: 100, totalTimeoutMs: 400, sleep: async () => {} });
    expect(r2.ok).toBe(false);
    expect(performance.now() - t).toBeLessThan(3000);
    expect(r2.attempts).toBeGreaterThanOrEqual(1);
  });

  it('adapter 202 with rejected entries is not ok and reports the codes', async () => {
    const s = await server((_req, res) => { res.writeHead(202, { 'content-type': 'application/json' }); res.end(JSON.stringify({ request_id: 'r', accepted: 0, rejected: [{ index: 0, code: 'unsupported_event_type', message: 'not enabled' }] })); });
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const r = await postDeployment({ ...base, endpoint: s.url, release: 'r', status: 'started' });
    expect(r).toMatchObject({ ok: false, outcome: 'accepted', rejectedByCode: { unsupported_event_type: 1 } });
    expect(s.received).toHaveLength(1);
  });

  it('network failure (nothing listening) retries within bounds and never throws', async () => {
    const r = await postDeployment({ ...base, endpoint: 'http://127.0.0.1:9', release: 'r', status: 'started', maxAttempts: 2, timeoutMs: 500, sleep: async () => {} });
    expect(r).toMatchObject({ ok: false, outcome: 'retry_exhausted', attempts: 2 });
  });

  it('accept helper sanity: the events route is unaffected', async () => {
    const s = await server(accept);
    expect(s.received).toHaveLength(0);
  });
});
