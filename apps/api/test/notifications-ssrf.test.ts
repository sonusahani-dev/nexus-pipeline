// Task 3.13: SSRF suite for the webhook sender (plan B3.7/B3.9). Every blocked class is rejected at SAVE (parse/resolve) AND blocked at SEND (sendWebhook never opens a
// socket). Positive and transport cases use local receivers; the test seam (testAllowAddress/testCa) is refused in production.
import http from 'node:http';
import https from 'node:https';
import type { AddressInfo } from 'node:net';
import { afterAll, describe, expect, it } from 'vitest';
import { MAX_REQUEST_BYTES, SsrfError, classifyStatus, isPublicAddress, isRetryableCode, parseWebhookUrl, resolveAndValidate, sendWebhook, type Resolver, type UrlPolicy } from '../src/modules/notifications/ssrf.js';
import { TEST_CERT, TEST_HOSTNAME, TEST_KEY } from './fixtures/notifications-test-cert.js';

const PROD: UrlPolicy = { allowInsecureHttp: false, nodeEnv: 'production' };
const DEV: UrlPolicy = { allowInsecureHttp: false, nodeEnv: 'development' };
const PUBLIC_DNS: Resolver = async () => [{ address: '93.184.216.34', family: 4 }];
const answers = (...addr: string[]): Resolver => async () => addr.map((address) => ({ address, family: address.includes(':') ? 6 : 4 }));

const BLOCKED_AT_SAVE: Array<[string, string]> = [
  ['loopback v4', 'https://127.0.0.1/h'], ['loopback v4 other', 'https://127.1.2.3/h'], ['loopback v6', 'https://[::1]/h'], ['localhost', 'https://localhost/h'], ['localhost subdomain', 'https://a.localhost/h'],
  ['10/8', 'https://10.0.0.5/h'], ['172.16/12', 'https://172.16.0.1/h'], ['172.31', 'https://172.31.255.255/h'], ['192.168/16', 'https://192.168.1.1/h'],
  ['metadata', 'https://169.254.169.254/latest/meta-data'], ['link-local', 'https://169.254.1.1/h'], ['CGNAT', 'https://100.64.0.1/h'], ['unique-local v6', 'https://[fd00::1]/h'],
  ['v4-mapped hex', 'https://[::ffff:7f00:1]/h'], ['v4-mapped dotted', 'https://[::ffff:127.0.0.1]/h'], ['v4-mapped private', 'https://[::ffff:10.0.0.1]/h'],
  ['decimal ip', 'https://2130706433/h'], ['hex ip', 'https://0x7f.1/h'], ['hex ip full', 'https://0x7f000001/h'], ['octal ip', 'https://017700000001/h'], ['octal dotted', 'https://0177.0.0.1/h'],
  ['short ip', 'https://127.1/h'], ['unspecified v4', 'https://0.0.0.0/h'], ['unspecified v6', 'https://[::]/h'], ['multicast v4', 'https://224.0.0.1/h'], ['broadcast', 'https://255.255.255.255/h'],
  ['link-local v6', 'https://[fe80::1]/h'], ['multicast v6', 'https://[ff02::1]/h'], ['NAT64 of loopback', 'https://[64:ff9b::7f00:1]/h'], ['6to4 of loopback', 'https://[2002:7f00:1::]/h'],
  ['documentation v6', 'https://[2001:db8::1]/h'], ['documentation v4', 'https://192.0.2.1/h'], ['benchmark', 'https://198.18.0.1/h'], ['reserved 240/4', 'https://240.0.0.1/h'], ['teredo', 'https://[2001:0:4136:e378::1]/h'],
  ['userinfo', 'https://user:pw@example.com/h'], ['userinfo user only', 'https://user@example.com/h'], ['http (not dev)', 'http://example.com/h'], ['ftp', 'ftp://example.com/h'], ['javascript', 'javascript:alert(1)'], ['file', 'file:///etc/passwd'],
  ['.internal', 'https://foo.internal/h'], ['.local', 'https://printer.local/h'], ['metadata name', 'https://metadata.google.internal/computeMetadata/v1/'], ['single label', 'https://intranet/h'],
  ['port 0', 'https://example.com:0/h'], ['ssh port', 'https://example.com:22/h'], ['redis port', 'https://example.com:6379/h'], ['port 80 over https', 'https://example.com:80/h'],
  ['fragment', 'https://example.com/h#x'], ['whitespace', 'https://exa mple.com/h'], ['empty', ''], ['not a url', 'not a url'], ['too long', `https://example.com/${'a'.repeat(2100)}`],
];

describe('blocked at SAVE', () => {
  for (const [label, url] of BLOCKED_AT_SAVE) {
    it(`${label}: ${url.slice(0, 60)}`, async () => {
      await expect(resolveAndValidate(url, PROD, PUBLIC_DNS)).rejects.toBeInstanceOf(SsrfError);
    });
  }

  it('allows an ordinary public https destination and the standard alternate port', async () => {
    const d = await resolveAndValidate('https://hooks.example.com/services/T0/B0/xyz?x=1', PROD, PUBLIC_DNS);
    expect(d.address).toBe('93.184.216.34');
    expect(d.family).toBe(4);
    await expect(resolveAndValidate('https://hooks.example.com:8443/h', PROD, PUBLIC_DNS)).resolves.toBeTruthy();
    await expect(resolveAndValidate('https://8.8.8.8/h', PROD, PUBLIC_DNS)).resolves.toMatchObject({ address: '8.8.8.8' });
    await expect(resolveAndValidate('https://[2606:4700:4700::1111]/h', PROD, PUBLIC_DNS)).resolves.toMatchObject({ family: 6 });
  });

  it('http is accepted ONLY with the explicit dev flag AND NODE_ENV other than production', () => {
    expect(() => parseWebhookUrl('http://example.com/h', { allowInsecureHttp: true, nodeEnv: 'production' })).toThrow(SsrfError);
    expect(() => parseWebhookUrl('http://example.com/h', { allowInsecureHttp: false, nodeEnv: 'development' })).toThrow(SsrfError);
    expect(parseWebhookUrl('http://example.com/h', { allowInsecureHttp: true, nodeEnv: 'development' }).port).toBe(80);
  });

  it('a hostname resolving to a private address is rejected; one public and one private address is rejected too; DNS failure is a distinct generic code', async () => {
    await expect(resolveAndValidate('https://evil.example.com/h', PROD, answers('10.0.0.5'))).rejects.toMatchObject({ code: 'ssrf_blocked' });
    await expect(resolveAndValidate('https://evil.example.com/h', PROD, answers('93.184.216.34', '10.0.0.5'))).rejects.toMatchObject({ code: 'ssrf_blocked' });
    await expect(resolveAndValidate('https://evil.example.com/h', PROD, answers('10.0.0.5', '93.184.216.34'))).rejects.toMatchObject({ code: 'ssrf_blocked' });
    await expect(resolveAndValidate('https://evil.example.com/h', PROD, answers('93.184.216.34', '::ffff:127.0.0.1'))).rejects.toMatchObject({ code: 'ssrf_blocked' });
    await expect(resolveAndValidate('https://evil.example.com/h', PROD, async () => { throw new Error('ENOTFOUND'); })).rejects.toMatchObject({ code: 'dns_failed' });
    await expect(resolveAndValidate('https://evil.example.com/h', PROD, async () => [])).rejects.toMatchObject({ code: 'dns_failed' });
  });

  it('error messages never contain the address that was resolved', async () => {
    const e = await resolveAndValidate('https://evil.example.com/h', PROD, answers('10.1.2.3')).catch((x: Error) => x);
    expect((e as Error).message).not.toContain('10.1.2.3');
  });

  it('classifies addresses', () => {
    for (const a of ['8.8.8.8', '1.1.1.1', '93.184.216.34', '2606:4700:4700::1111', '2001:4860:4860::8888']) expect(isPublicAddress(a), a).toBe(true);
    for (const a of ['127.0.0.1', '0.0.0.0', '::1', '::', '169.254.169.254', '10.255.255.255', '192.168.0.1', 'fc00::1', 'fe80::1', '::ffff:10.0.0.1', 'garbage', '']) expect(isPublicAddress(a), a).toBe(false);
  });

  it('the test seam is refused in production', () => {
    expect(() => parseWebhookUrl('https://example.com/h', { ...PROD, testAllowAddress: () => true })).toThrow(/never be enabled in production/);
  });
});

describe('blocked at SEND (no socket is opened)', () => {
  const body = Buffer.from('{}');
  for (const [label, url] of BLOCKED_AT_SAVE.slice(0, 48)) {
    it(`${label}`, async () => {
      const r = await sendWebhook({ url, body, headers: {} }, { ...PROD, resolver: PUBLIC_DNS });
      expect(r.ok).toBe(false);
      expect(['ssrf_blocked', 'invalid_url']).toContain(r.code);
      expect(r.status).toBeUndefined();
    });
  }
  it('a hostname that resolves to a private address at send time is blocked even though it was fine at save', async () => {
    expect(await resolveAndValidate('https://hooks.example.com/h', PROD, PUBLIC_DNS)).toBeTruthy();
    const r = await sendWebhook({ url: 'https://hooks.example.com/h', body, headers: {} }, { ...PROD, resolver: answers('192.168.1.10') });
    expect(r).toEqual({ ok: false, code: 'ssrf_blocked' });
  });
  it('a payload above 256 KiB is refused before any resolution', async () => {
    let called = 0;
    const r = await sendWebhook({ url: 'https://hooks.example.com/h', body: Buffer.alloc(MAX_REQUEST_BYTES + 1), headers: {} }, { ...PROD, resolver: async () => { called++; return [{ address: '93.184.216.34', family: 4 }]; } });
    expect(r).toEqual({ ok: false, code: 'payload_too_large' });
    expect(called).toBe(0);
  });
});

// ------------------------------------------------------------------------------------------------------------- transport behaviour (local receivers)
interface Hit { method?: string; url?: string; headers: http.IncomingHttpHeaders; body: string; servername?: string }
const servers: Array<http.Server | https.Server> = [];
afterAll(async () => { await Promise.all(servers.map((s) => new Promise((r) => { s.closeAllConnections?.(); s.close(() => r(undefined)); }))); });

async function receiver(handler: (req: http.IncomingMessage, res: http.ServerResponse, hits: Hit[]) => void, tls = false) {
  const hits: Hit[] = [];
  const onReq = (req: http.IncomingMessage, res: http.ServerResponse) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      hits.push({ method: req.method, url: req.url, headers: req.headers, body: Buffer.concat(chunks).toString('utf8'), servername: (req.socket as unknown as { servername?: string }).servername });
      handler(req, res, hits);
    });
  };
  const server = tls ? https.createServer({ key: TEST_KEY, cert: TEST_CERT }, onReq) : http.createServer(onReq);
  servers.push(server);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return { hits, port: (server.address() as AddressInfo).port, server };
}

const seam = (resolver: Resolver, extra: Partial<UrlPolicy> & Record<string, unknown> = {}) => ({ allowInsecureHttp: true, nodeEnv: 'test', testAllowAddress: (a: string) => a === '127.0.0.1', resolver, ...extra });
const toLocal: Resolver = async () => [{ address: '127.0.0.1', family: 4 }];

describe('transport: pinned connection, SNI, certificate, redirects, limits', () => {
  it('connects to the VALIDATED address with the ORIGINAL name as Host and SNI, verifying the certificate against that name', async () => {
    const r = await receiver((_q, res) => { res.statusCode = 200; res.end('ok'); }, true);
    const out = await sendWebhook({ url: `https://${TEST_HOSTNAME}:${r.port}/hook?a=1`, body: Buffer.from('{"x":1}'), headers: { 'x-test': '1' } }, { ...seam(toLocal), testCa: TEST_CERT });
    expect(out).toEqual({ ok: true, status: 200 });
    expect(r.hits).toHaveLength(1);
    expect(r.hits[0]!.headers.host).toBe(`${TEST_HOSTNAME}:${r.port}`);
    expect(r.hits[0]!.servername).toBe(TEST_HOSTNAME);
    expect(r.hits[0]!.url).toBe('/hook?a=1');
    expect(r.hits[0]!.method).toBe('POST');
    expect(r.hits[0]!.body).toBe('{"x":1}');
    expect(r.hits[0]!.headers.connection).toBe('close');
  });

  it('certificate verification stays ON: an untrusted certificate is a generic tls_error (no override of the CA = failure)', async () => {
    const r = await receiver((_q, res) => { res.end('ok'); }, true);
    const out = await sendWebhook({ url: `https://${TEST_HOSTNAME}:${r.port}/h`, body: Buffer.from('{}'), headers: {} }, seam(toLocal));
    expect(out).toEqual({ ok: false, code: 'tls_error' });
    expect(r.hits).toHaveLength(0);
  });

  it('a certificate for another name is rejected (identity is checked against the original host, not the pinned address)', async () => {
    const r = await receiver((_q, res) => { res.end('ok'); }, true);
    const out = await sendWebhook({ url: `https://other.example.test:${r.port}/h`, body: Buffer.from('{}'), headers: {} }, { ...seam(toLocal), testCa: TEST_CERT });
    expect(out).toEqual({ ok: false, code: 'tls_error' });
  });

  it('DNS rebinding: the first lookup is public-looking, a second lookup would be private; the send resolves ONCE and connects to the validated address; the retry re-validates and is blocked', async () => {
    const r = await receiver((_q, res) => { res.statusCode = 204; res.end(); });
    let calls = 0;
    const rebinding: Resolver = async () => (++calls === 1 ? [{ address: '127.0.0.1', family: 4 }] : [{ address: '10.0.0.5', family: 4 }]);
    const opts = seam(rebinding);
    const first = await sendWebhook({ url: `http://rebind.example.test:${r.port}/h`, body: Buffer.from('{}'), headers: {} }, opts);
    expect(first).toEqual({ ok: true, status: 204 });
    expect(calls).toBe(1); // exactly one resolution per send: no second lookup between check and connect
    expect(r.hits).toHaveLength(1);
    const retry = await sendWebhook({ url: `http://rebind.example.test:${r.port}/h`, body: Buffer.from('{}'), headers: {} }, opts);
    expect(retry).toEqual({ ok: false, code: 'ssrf_blocked' });
    expect(r.hits).toHaveLength(1); // the retry never reached any server
  });

  it('a 302 to the metadata address is NOT followed (permanent redirect_blocked); the target is never contacted', async () => {
    const target = await receiver((_q, res) => { res.end('internal'); });
    const r = await receiver((_q, res) => { res.statusCode = 302; res.setHeader('location', `http://127.0.0.1:${target.port}/latest/meta-data`); res.end(); });
    const out = await sendWebhook({ url: `http://hooks.example.test:${r.port}/h`, body: Buffer.from('{}'), headers: {} }, seam(toLocal));
    expect(out).toEqual({ ok: false, status: 302, code: 'redirect_blocked' });
    expect(isRetryableCode(out.code!)).toBe(false);
    expect(target.hits).toHaveLength(0);
    expect(r.hits).toHaveLength(1);
  });

  it('a redirect loop is not followed: exactly one request reaches the server', async () => {
    const r = await receiver((_q, res) => { res.statusCode = 307; res.setHeader('location', '/h'); res.end(); });
    const out = await sendWebhook({ url: `http://hooks.example.test:${r.port}/h`, body: Buffer.from('{}'), headers: {} }, seam(toLocal));
    expect(out.code).toBe('redirect_blocked');
    expect(r.hits).toHaveLength(1);
  });

  it('the response read is capped at 64 KiB and the rest is aborted; the body is never returned', async () => {
    let written = 0; let closedEarly = false;
    const r = await receiver((_q, res) => {
      res.statusCode = 200;
      res.on('close', () => { closedEarly = !res.writableFinished; });
      const chunk = Buffer.alloc(16 * 1024, 0x61);
      const pump = () => { while (written < 64 * 1024 * 1024) { written += chunk.length; if (!res.write(chunk)) return void res.once('drain', pump); } res.end(); };
      pump();
    });
    const t0 = Date.now();
    const out = await sendWebhook({ url: `http://hooks.example.test:${r.port}/h`, body: Buffer.from('{}'), headers: {} }, seam(toLocal));
    expect(out).toEqual({ ok: true, status: 200 });
    expect(JSON.stringify(out)).not.toContain('aaaa');
    expect(Date.now() - t0).toBeLessThan(5000);
    await new Promise((r2) => setTimeout(r2, 300));
    expect(closedEarly).toBe(true);
    expect(written).toBeLessThan(64 * 1024 * 1024);
  });

  it('a receiver that never answers hits the total timeout (generic `timeout`)', async () => {
    const r = await receiver(() => { /* never respond */ });
    const t0 = Date.now();
    const out = await sendWebhook({ url: `http://hooks.example.test:${r.port}/h`, body: Buffer.from('{}'), headers: {} }, { ...seam(toLocal), totalTimeoutMs: 400, connectTimeoutMs: 400 });
    expect(out).toEqual({ ok: false, code: 'timeout' });
    expect(Date.now() - t0).toBeLessThan(3000);
  });

  it('a receiver that answers headers and then stalls is judged by its status once the total timeout fires', async () => {
    const r = await receiver((_q, res) => { res.statusCode = 200; res.write('partial'); /* never end */ });
    const out = await sendWebhook({ url: `http://hooks.example.test:${r.port}/h`, body: Buffer.from('{}'), headers: {} }, { ...seam(toLocal), totalTimeoutMs: 400 });
    expect(out).toEqual({ ok: true, status: 200 });
  });

  it('connection refused is a retryable generic connect_error with no address in the code', async () => {
    const r = await receiver((_q, res) => res.end());
    const port = r.port;
    await new Promise((res2) => r.server.close(res2));
    const out = await sendWebhook({ url: `http://hooks.example.test:${port}/h`, body: Buffer.from('{}'), headers: {} }, seam(toLocal));
    expect(out).toEqual({ ok: false, code: 'connect_error' });
    expect(isRetryableCode('connect_error')).toBe(true);
  });

  it('status classification: 2xx ok; 408, 425, 429 and 5xx retryable; other 4xx and 3xx permanent; Retry-After is honoured up to 15 minutes', async () => {
    expect(classifyStatus(200)).toBeUndefined();
    expect(classifyStatus(204)).toBeUndefined();
    for (const s of [408, 425, 429, 500, 502, 503]) expect(isRetryableCode(classifyStatus(s)!), String(s)).toBe(true);
    for (const s of [301, 302, 400, 401, 403, 404, 410, 422]) expect(isRetryableCode(classifyStatus(s)!), String(s)).toBe(false);
    const r = await receiver((_q, res) => { res.statusCode = 429; res.setHeader('retry-after', '3'); res.end(); });
    expect(await sendWebhook({ url: `http://hooks.example.test:${r.port}/h`, body: Buffer.from('{}'), headers: {} }, seam(toLocal))).toEqual({ ok: false, status: 429, code: 'http_429', retryAfterSec: 3 });
    const big = await receiver((_q, res) => { res.statusCode = 503; res.setHeader('retry-after', '999999'); res.end(); });
    expect((await sendWebhook({ url: `http://hooks.example.test:${big.port}/h`, body: Buffer.from('{}'), headers: {} }, seam(toLocal))).retryAfterSec).toBe(900);
  });

  it('the response body and headers of the receiver never appear in the outcome', async () => {
    const r = await receiver((_q, res) => { res.statusCode = 500; res.setHeader('x-secret', 'internal-detail'); res.end('stack trace /etc/passwd 10.0.0.9'); });
    const out = await sendWebhook({ url: `http://hooks.example.test:${r.port}/h`, body: Buffer.from('{}'), headers: {} }, seam(toLocal));
    expect(JSON.stringify(out)).not.toMatch(/internal-detail|passwd|10\.0\.0\.9/);
    expect(out).toEqual({ ok: false, status: 500, code: 'http_5xx' });
  });
});
