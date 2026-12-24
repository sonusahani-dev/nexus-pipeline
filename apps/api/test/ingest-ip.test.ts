// Per-IP protection of the credential-scoped ingestion route (Phase 2 item 7): pre-authentication IP bucket and failed-authentication
// budget. Real HTTP + PostgreSQL; client IPs are injected through X-Forwarded-For with NEXUS_TRUST_PROXY=1 (SDK callers have no proxy secret).
import type { AddressInfo } from 'node:net';
import { afterAll, afterEach, describe, expect, it, vi, type Mock } from 'vitest';
import { Test } from '@nestjs/testing';
import { AppModule } from '../src/app.module.js';
import { configureApp } from '../src/bootstrap.js';
import { CLOCK } from '../src/modules/platform/tokens.js';
import { DEV_PROXY_SECRET } from '../src/modules/platform/config.js';
import { ApiKeyService } from '../src/modules/catalog/index.js';
import { ADMISSION_CONFIG, DEFAULT_ADMISSION_CONFIG, loadAdmissionConfig, type AdmissionConfig } from '../src/modules/ingest/admission.config.js';
import { AdmissionService } from '../src/modules/ingest/admission.service.js';
import { FailureBudget, ipKey } from '../src/modules/ingest/ip-guard.js';
import { event, pools, post, tenant } from './helpers.js';

interface FakeClock { t: number; now(): number; advance(ms: number): void }
const fakeClock = (): FakeClock => ({ t: Date.now(), now() { return this.t; }, advance(ms: number) { this.t += ms; } });

const ROOMY: Partial<AdmissionConfig> = {
  projectEventsPerSecond: 1_000_000, projectBurst: 1_000_000, orgEventsPerSecond: 1_000_000, orgBurst: 1_000_000,
  requestsPerSecond: 1_000_000, requestBurst: 1_000_000, defaultMonthlyEvents: 1_000_000_000, maxInFlight: 1_000, poolWaitingThreshold: 100_000, random: () => 0,
  usageFlushIntervalMs: 60_000, ipRequestsPerSecond: 1_000_000, ipBurst: 1_000_000, ipAuthFailures: 1_000_000,
};

interface Boot { url: string; clock: FakeClock; authenticate: Mock; admission: AdmissionService; close: () => Promise<void> }
const open: Boot[] = [];
async function boot(cfg: Partial<AdmissionConfig>, hops = 1): Promise<Boot> {
  const prev = process.env.NEXUS_TRUST_PROXY;
  process.env.NEXUS_TRUST_PROXY = String(hops);
  try {
    const clock = fakeClock();
    const mod = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(ADMISSION_CONFIG).useValue({ ...DEFAULT_ADMISSION_CONFIG, ...ROOMY, ...cfg })
      .overrideProvider(CLOCK).useValue(clock).compile();
    const app = mod.createNestApplication({ bodyParser: false, logger: false });
    configureApp(app); // reads NEXUS_TRUST_PROXY now
    await app.listen(0, '127.0.0.1');
    const authenticate = vi.spyOn(app.get(ApiKeyService), 'authenticate') as unknown as Mock;
    const b: Boot = { url: `http://127.0.0.1:${(app.getHttpServer().address() as AddressInfo).port}`, clock, authenticate, admission: app.get(AdmissionService), close: () => app.close() };
    open.push(b);
    return b;
  } finally {
    if (prev === undefined) delete process.env.NEXUS_TRUST_PROXY; else process.env.NEXUS_TRUST_PROXY = prev;
  }
}
afterEach(async () => { await Promise.all(open.splice(0).map((b) => b.close().catch(() => undefined))); });
afterAll(async () => { await Promise.all(Object.values(pools).map((p) => p.end())); });

const send = (b: Boot, key: string, ip?: string, extra: Record<string, string> = {}) =>
  post(b.url, { key, body: { schema_version: 1, events: [event({ occurred_at: new Date(b.clock.now()).toISOString() })] }, headers: { ...(ip ? { 'x-forwarded-for': ip } : {}), ...extra } });
const BAD = 'nxk_definitely-not-a-real-key';
const health = async (b: Boot) => (await fetch(`${b.url}/api/v1/health/ingest`)).json() as Promise<any>;

describe('pre-authentication per-IP request bucket', () => {
  it('rejects a flood with 429 ip_rate_limited BEFORE authenticate() (no key lookup, no DB), then refills', async () => {
    const t = await tenant('ipflood');
    const b = await boot({ ipRequestsPerSecond: 1, ipBurst: 5 });
    const ok = [];
    for (let i = 0; i < 5; i++) ok.push((await send(b, t.apiKey, '198.51.100.1')).status);
    expect(ok).toEqual([202, 202, 202, 202, 202]);
    expect(b.authenticate).toHaveBeenCalledTimes(5);

    const denied = await send(b, t.apiKey, '198.51.100.1');
    expect(denied.status).toBe(429);
    expect(denied.json.code).toBe('ip_rate_limited');
    expect(denied.headers.get('content-type')).toContain('application/problem+json');
    expect(Number.isInteger(retry(denied.headers)) && retry(denied.headers) >= 1).toBe(true);
    // garbage keys flooded from the same address never reach the key path either
    for (let i = 0; i < 20; i++) expect((await send(b, BAD, '198.51.100.1')).status).toBe(429);
    expect(b.authenticate).toHaveBeenCalledTimes(5);

    // another address is unaffected
    expect((await send(b, t.apiKey, '198.51.100.2')).status).toBe(202);
    b.clock.advance(3000);
    expect((await send(b, t.apiKey, '198.51.100.1')).status).toBe(202);
  });

  it('health counts the rejections and never exposes an address', async () => {
    const b = await boot({ ipRequestsPerSecond: 1, ipBurst: 2, ipAuthFailures: 2 });
    const ip = '203.0.113.77';
    await send(b, BAD, ip); await send(b, BAD, ip); // 2 x 401 (also 2 failures)
    await send(b, BAD, ip); // 429: budget exhausted
    await send(b, BAD, ip); // 429 (bucket empty or budget)
    const h = await health(b);
    expect(h.rejected.requests.ip_rate_limited).toBeGreaterThanOrEqual(2);
    expect(h.rejected.requests.unauthorized).toBe(2);
    expect(h.ipGate.authFailures).toBe(2);
    expect(h.ipGate.trackedAddresses).toBeGreaterThanOrEqual(1);
    const text = JSON.stringify(h);
    expect(text).not.toContain(ip);
    expect(text).not.toContain('127.0.0.1');
  });
});

describe('failed-authentication budget per IP', () => {
  it('N failures -> 429 for that address (even with a valid key, and without touching authenticate); other addresses work; window frees it; successes do not consume it', async () => {
    const t = await tenant('ipauth');
    const b = await boot({ ipAuthFailures: 3, ipAuthWindowMs: 60_000, random: () => 0 });
    const A = '192.0.2.10'; const B = '192.0.2.11';
    for (let i = 0; i < 3; i++) expect((await send(b, BAD, A)).status).toBe(401);
    expect(b.authenticate).toHaveBeenCalledTimes(3);

    const blocked = await send(b, BAD, A);
    expect(blocked.status).toBe(429);
    expect(blocked.json.code).toBe('ip_rate_limited');
    expect(retry(blocked.headers)).toBe(60);
    // documented tradeoff: a valid key from the penalized address is refused too (cheap, short, shared NAT pays)
    expect((await send(b, t.apiKey, A)).status).toBe(429);
    expect(b.authenticate).toHaveBeenCalledTimes(3);

    expect((await send(b, t.apiKey, B)).status).toBe(202);
    expect((await send(b, BAD, B)).status).toBe(401);

    b.clock.advance(30_000);
    expect(retry((await send(b, BAD, A)).headers)).toBe(30); // blocked attempts do not extend the window
    b.clock.advance(30_001);
    expect((await send(b, t.apiKey, A)).status).toBe(202);

    // successful authentications never consume the failure budget
    for (let i = 0; i < 12; i++) expect((await send(b, t.apiKey, '192.0.2.99')).status).toBe(202);
    expect((await send(b, BAD, '192.0.2.99')).status).toBe(401);
  });

  it('aggregates IPv6 by /64', async () => {
    const t = await tenant('ip6');
    const b = await boot({ ipAuthFailures: 3 });
    for (const a of ['2001:db8:1:2::1', '2001:db8:1:2:ffff::9', '2001:db8:1:2:0:0:0:abcd']) expect((await send(b, BAD, a)).status).toBe(401);
    expect((await send(b, t.apiKey, '2001:db8:1:2:1234:5678:9abc:def0')).status).toBe(429);
    expect((await send(b, t.apiKey, '2001:db8:1:3::1')).status).toBe(202); // different /64
    expect((await send(b, BAD, '198.51.100.9')).status).toBe(401); // IPv4 untouched
  });

  it('ignores a spoofed X-Forwarded-For when no proxy hops are trusted (keyed by the socket address)', async () => {
    const b = await boot({ ipAuthFailures: 3 }, 0);
    const codes = [];
    for (let i = 0; i < 5; i++) codes.push((await send(b, BAD, `10.9.8.${i}`)).status);
    expect(codes).toEqual([401, 401, 401, 429, 429]);
  });

  it('does not gate unattributed callers', async () => {
    const t = await tenant('ipun');
    const b = await boot({ ipAuthFailures: 2, ipBurst: 2, ipRequestsPerSecond: 1 }, 0);
    // valid proxy secret but no usable client-IP header -> source "unattributed"
    const h = { 'x-nexus-proxy-auth': DEV_PROXY_SECRET };
    for (let i = 0; i < 6; i++) expect((await send(b, BAD, undefined, h)).status).toBe(401);
    expect((await send(b, t.apiKey, undefined, h)).status).toBe(202);
    expect(b.admission.ipEntryCount).toBe(0);
  });
});

describe('memory bound and configuration', () => {
  it('tracked addresses stay within ipMaxEntries (per registry)', async () => {
    const b = await boot({ ipMaxEntries: 8, ipAuthFailures: 100 });
    for (let i = 0; i < 40; i++) await send(b, BAD, `192.0.2.${i + 1}`);
    expect(b.admission.ipEntryCount).toBeLessThanOrEqual(16);
    expect((await health(b)).ipGate.trackedAddresses).toBeLessThanOrEqual(16);
  });

  it('FailureBudget: window expiry, sweep and LRU eviction', () => {
    const f = new FailureBudget(2, 1000, 3, 500);
    f.recordFailure('a', 0); f.recordFailure('a', 1);
    expect(f.blockedFor('a', 2)).toBe(998);
    expect(f.blockedFor('a', 1000)).toBe(0);
    for (const k of ['b', 'c', 'd', 'e']) f.recordFailure(k, 2000);
    expect(f.size).toBe(3);
    f.recordFailure('x', 2000);
    expect(f.blockedFor('b', 2001)).toBe(0); // evicted
    expect(f.blockedFor('zzz', 4000)).toBe(0);
    expect(f.size).toBe(0); // swept
  });

  it('ipKey: IPv4, mapped IPv4, /64 aggregation, garbage', () => {
    expect(ipKey('203.0.113.5')).toBe('203.0.113.5');
    expect(ipKey('::ffff:203.0.113.5')).toBe('203.0.113.5');
    expect(ipKey('2001:DB8:0:0:1::1')).toBe(ipKey('2001:db8::ffff'));
    expect(ipKey('2001:db8::1')).not.toBe(ipKey('2001:db8:0:1::1'));
    expect(ipKey('::1')).toBe(ipKey('0:0:0:0:9::2'));
    expect(ipKey('not an ip')).toBeUndefined();
    expect(ipKey(undefined)).toBeUndefined();
  });

  it('NEXUS_INGEST_IP_* env vars override defaults; bad values fall back', () => {
    const c = loadAdmissionConfig({ NEXUS_INGEST_IP_REQUESTS_PER_SECOND: '7', NEXUS_INGEST_IP_BURST: '9', NEXUS_INGEST_IP_AUTH_FAILURES: '4', NEXUS_INGEST_IP_AUTH_WINDOW_MS: '1500', NEXUS_INGEST_IP_MAX_ENTRIES: 'abc' });
    expect([c.ipRequestsPerSecond, c.ipBurst, c.ipAuthFailures, c.ipAuthWindowMs, c.ipMaxEntries]).toEqual([7, 9, 4, 1500, 50_000]);
    const d = loadAdmissionConfig({});
    expect([d.ipRequestsPerSecond, d.ipBurst, d.ipAuthFailures, d.ipAuthWindowMs]).toEqual([200, 400, 30, 60_000]);
  });
});

function retry(h: Headers): number { return Number(h.get('retry-after')); }
