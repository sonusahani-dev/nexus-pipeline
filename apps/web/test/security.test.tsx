import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { CLIENT_IP_HEADER, PROXY_AUTH_HEADER, call, mutate, proxySecret } from '../lib/api-core';
import { clientIpFrom, clientIpFromHeaders, trustedHops } from '../lib/client-ip';
import { safeNext } from '../lib/origin';
import { loginRedirect } from '../lib/auth-routes';

const DEV = 'dev-only-proxy-secret-do-not-use-in-production-0123456789';
const incoming = new Map<string, string>();
const fetchSpy = vi.fn();
vi.mock('next/headers', () => ({
  headers: async () => ({ get: (n: string) => incoming.get(n.toLowerCase()) ?? null }),
  cookies: async () => ({ get: () => undefined, has: () => false, set: () => undefined, delete: () => undefined }),
}));
vi.mock('next/navigation', () => ({ redirect: (u: string) => { throw new Error(`REDIRECT ${u}`); } }));
vi.mock('../app/actions/orgs', () => ({ acceptInvitationAction: async () => ({}) }));

const okRes = () => new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } });

beforeEach(() => {
  incoming.clear();
  fetchSpy.mockReset();
  fetchSpy.mockImplementation(async () => okRes());
  vi.stubGlobal('fetch', fetchSpy);
  vi.stubEnv('NEXUS_WEB_ORIGIN', 'http://localhost:3000');
});
afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); });

describe('client IP (hop count from the right)', () => {
  const table: [string, string | null, number, string | undefined][] = [
    ['trust 0 ignores XFF', '1.2.3.4', 0, undefined],
    ['no header', null, 1, undefined],
    ['empty header', '', 1, undefined],
    ['single entry, 1 hop', '203.0.113.9', 1, '203.0.113.9'],
    ['spoofed leftmost ignored (1 hop)', '6.6.6.6, 203.0.113.9', 1, '203.0.113.9'],
    ['spoofed leftmost ignored (2 hops)', '6.6.6.6, 198.51.100.7, 10.0.0.1', 2, '198.51.100.7'],
    ['N larger than list', '203.0.113.9', 2, undefined],
    ['malformed entry', 'not-an-ip', 1, undefined],
    ['malformed with port', '203.0.113.9:443', 1, undefined],
    ['bracketed v6 rejected', '[2001:db8::1]', 1, undefined],
    ['header injection attempt', '1.2.3.4\r\nx-evil: 1', 1, undefined],
    ['IPv6 lowercased', '1.1.1.1, 2001:DB8::1', 1, '2001:db8::1'],
    ['empty rightmost entry', '203.0.113.9,', 1, undefined],
    ['whitespace trimmed', '  203.0.113.9  ', 1, '203.0.113.9'],
  ];
  for (const [name, xff, n, want] of table) it(name, () => expect(clientIpFrom(xff, n)).toBe(want));

  it('x-real-ip is never trusted', () => {
    const h = new Map([['x-real-ip', '9.9.9.9']]);
    expect(clientIpFromHeaders((k) => h.get(k) ?? null, 0)).toBeUndefined();
    expect(clientIpFromHeaders((k) => h.get(k) ?? null, 1)).toBeUndefined();
  });
  it('NEXUS_WEB_TRUST_PROXY parsing', () => {
    expect(trustedHops(undefined)).toBe(0);
    expect(trustedHops('')).toBe(0);
    expect(trustedHops('3')).toBe(3);
    for (const bad of ['6', '-1', '1.5', 'abc']) expect(() => trustedHops(bad)).toThrow();
  });
});

describe('proxy secret and header forwarding', () => {
  const hdrs = (i: number) => (fetchSpy.mock.calls[i]![1] as RequestInit).headers as Record<string, string>;

  it('dev default is the exact documented value', () => {
    expect(proxySecret({ NODE_ENV: 'development' })).toBe(DEV);
    expect(proxySecret({ NODE_ENV: 'test', NEXUS_PROXY_SECRET: 'x' })).toBe('x');
  });
  it('production refuses a missing or short secret and never returns the dev default', () => {
    expect(() => proxySecret({ NODE_ENV: 'production' })).toThrow(/NEXUS_PROXY_SECRET/);
    expect(() => proxySecret({ NODE_ENV: 'production', NEXUS_PROXY_SECRET: 'short' })).toThrow();
    expect(() => proxySecret({ NODE_ENV: 'production', NEXUS_PROXY_SECRET: DEV.slice(0, 31) })).toThrow();
    expect(proxySecret({ NODE_ENV: 'production', NEXUS_PROXY_SECRET: 'a'.repeat(32) })).toBe('a'.repeat(32));
  });
  it('call() throws before any request in production without a proper secret', async () => {
    vi.stubEnv('NODE_ENV', 'production');
    vi.stubEnv('NEXUS_PROXY_SECRET', '');
    const f = vi.fn(async () => okRes());
    await expect(call({ fetch: f as unknown as typeof fetch, base: 'http://api' }, { path: '/x' })).rejects.toThrow(/NEXUS_PROXY_SECRET/);
    expect(f).not.toHaveBeenCalled();
  });
  it('reads and mutations both carry the proxy secret and the client IP when known', async () => {
    const f = vi.fn(async (u: string | URL | Request) => (String(u).endsWith('/auth/me') ? new Response('{"csrfToken":"c"}', { status: 200 }) : okRes()));
    const deps = { fetch: f as unknown as typeof fetch, base: 'http://api', clientIp: '203.0.113.9' };
    await call(deps, { path: '/orgs', cookie: 'nexus_session=a' });
    await mutate(deps, { path: '/orgs', body: {}, cookie: 'nexus_session=a' });
    expect(f).toHaveBeenCalledTimes(3);
    for (const [, init] of f.mock.calls as unknown as [string, RequestInit][]) {
      const h = init.headers as Record<string, string>;
      expect(h[PROXY_AUTH_HEADER]).toBe(DEV);
      expect(h[CLIENT_IP_HEADER]).toBe('203.0.113.9');
    }
  });
  it('omits X-Nexus-Client-IP when the address is unknown', async () => {
    const f = vi.fn(async () => okRes());
    await call({ fetch: f as unknown as typeof fetch, base: 'http://api' }, { path: '/x' });
    const h = (f.mock.calls[0] as unknown as [string, RequestInit])[1].headers as Record<string, string>;
    expect(h[PROXY_AUTH_HEADER]).toBe(DEV);
    expect(CLIENT_IP_HEADER in h).toBe(false);
  });

  it('server helpers derive the IP from incoming headers on the shared path', async () => {
    const { publicPost, deps } = await import('../lib/server');
    incoming.set('origin', 'http://localhost:3000');
    incoming.set('x-forwarded-for', '6.6.6.6, 203.0.113.9');
    await publicPost('/auth/login', { email: 'a', password: 'b' });
    expect(hdrs(0)[CLIENT_IP_HEADER]).toBeUndefined(); // default trust 0: spoofable header ignored
    expect(hdrs(0)[PROXY_AUTH_HEADER]).toBe(DEV);
    vi.stubEnv('NEXUS_WEB_TRUST_PROXY', '1');
    await publicPost('/auth/login', { email: 'a', password: 'b' });
    expect(hdrs(1)[CLIENT_IP_HEADER]).toBe('203.0.113.9');
    expect((await deps()).clientIp).toBe('203.0.113.9');
  });
});

describe('safeNext (D5)', () => {
  const hostile = ['/\t/evil.com', '/%09/evil.com', '/\\evil.com', '//evil.com', '/%2F/evil.com', '/%2f/evil.com', '/%5Cevil.com', 'https://evil.com', 'javascript:alert(1)',
    '/\n/evil.com', '/\r/evil.com', '/\0/evil.com', '/\x7f/evil.com', '/ /evil.com', '/ /evil.com', '/ /evil.com', '/..;/x', '/../x', '/%2e%2e/x', '/a/../b',
    '/%0d%0aSet-Cookie:x', '/%E0%A4%A', '', ' /x', 'x', '/' + 'a'.repeat(512), '/a\\b', '/a%5Cb', '/​/evil.com', 'data:text/html,x', '/a b'];
  for (const h of hostile) it(`rejects ${JSON.stringify(h).slice(0, 40)}`, () => expect(safeNext(h)).toBe('/'));
  it('rejects non-strings and honours the fallback', () => {
    for (const v of [undefined, null, 5, {}, ['/x']]) expect(safeNext(v, '/home')).toBe('/home');
  });
  for (const good of ['/', '/orgs/x/errors?cursor=a%3Db', '/invitations/accept?token=abc', '/account#sec', '/orgs/o1/errors/g1'])
    it(`accepts ${good}`, () => expect(safeNext(good)).toBe(good));
  it('exactly 512 chars is the maximum', () => {
    expect(safeNext('/' + 'a'.repeat(511))).toHaveLength(512);
  });
  it('middleware only emits a ?next= that passed validation', () => {
    expect(loginRedirect('/orgs/x/errors', '?cursor=a%3Db', false)).toBe('/login?next=' + encodeURIComponent('/orgs/x/errors?cursor=a%3Db'));
    expect(loginRedirect('/a/../b', '', false)).toBe('/login');
    expect(loginRedirect('/x', '?q=%0d%0a', false)).toBe('/login');
  });
});

describe('token pages have no side effects on render', () => {
  it('verify-email renders a confirm form and calls nothing', async () => {
    const { default: Page } = await import('../app/verify-email/page');
    const html = renderToStaticMarkup(await Page({ searchParams: Promise.resolve({ token: 'tok123' }) }));
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(html).toContain('type="password"');
    expect(html).toContain('Confirm email');
    expect(html).toContain('name="token"');
    expect(html).toContain('/login');
  });
  it('verify-email without token shows the generic failure and calls nothing', async () => {
    const { default: Page } = await import('../app/verify-email/page');
    const html = renderToStaticMarkup(await Page({ searchParams: Promise.resolve({}) }));
    expect(html).toContain('invalid, expired or the password does not match');
    expect(fetchSpy).not.toHaveBeenCalled();
  });
  it('reset-password and invitation pages only render forms', async () => {
    const reset = await import('../app/reset-password/page');
    const inv = await import('../app/invitations/accept/page');
    expect(renderToStaticMarkup(await reset.default({ searchParams: Promise.resolve({ token: 't' }) }))).toContain('Set password');
    expect(renderToStaticMarkup(await inv.default({ searchParams: Promise.resolve({ token: 't' }) }))).toContain('Accept invitation');
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});

describe('verifyEmailAction', () => {
  it('POSTs {token, password} to the API with proxy headers and reports success', async () => {
    const { verifyEmailAction } = await import('../app/actions/auth');
    incoming.set('origin', 'http://localhost:3000');
    const fd = new FormData(); fd.set('token', 'tok'); fd.set('password', 'pw-12345678');
    const r = await verifyEmailAction({}, fd);
    expect(r.ok).toContain('verified');
    const [url, init] = fetchSpy.mock.calls[0] as [string, RequestInit];
    expect(url).toContain('/api/v1/auth/verify-email');
    expect(init.method).toBe('POST');
    expect(JSON.parse(init.body as string)).toEqual({ token: 'tok', password: 'pw-12345678' });
    expect((init.headers as Record<string, string>)[PROXY_AUTH_HEADER]).toBe(DEV);
  });
  it('maps any API rejection to the same generic failure (no oracle)', async () => {
    const { verifyEmailAction } = await import('../app/actions/auth');
    incoming.set('origin', 'http://localhost:3000');
    const fd = new FormData(); fd.set('token', 'tok'); fd.set('password', 'bad');
    for (const status of [400, 401, 404, 410, 422]) {
      fetchSpy.mockResolvedValueOnce(new Response(JSON.stringify({ detail: 'Token expired specific', code: 'token_expired' }), { status }));
      const r = await verifyEmailAction({}, fd);
      expect(r.error).toBe('This link is invalid, expired or the password does not match.');
    }
  });
});
