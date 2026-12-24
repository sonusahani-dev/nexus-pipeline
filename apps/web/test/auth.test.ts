import { describe, expect, it, vi } from 'vitest';
import { ApiError, CSRF_HEADER, call, callJson, describeError, itemsOf, mutate, sessionCookieName } from '../lib/api-core';
import { parseSetCookie, relayCookies } from '../lib/cookies';
import { isSameOrigin, safeNext } from '../lib/origin';
import { isPublicPath, loginRedirect } from '../lib/auth-routes';
import { can, canManageMember } from '../lib/rbac';

const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });
const mkDeps = (impl: (url: string, init: RequestInit) => Response | Promise<Response>) => {
  const fetchMock = vi.fn(async (u: string | URL | Request, init?: RequestInit) => impl(String(u), init ?? {}));
  return { deps: { fetch: fetchMock as unknown as typeof fetch, base: 'http://api.test' }, fetchMock };
};

describe('set-cookie parsing and relay', () => {
  it('parses name, value (with =), max-age and expires', () => {
    const c = parseSetCookie('nexus_session=abc=def; Path=/; HttpOnly; SameSite=Lax; Max-Age=3600');
    expect(c).toEqual({ name: 'nexus_session', value: 'abc=def', maxAge: 3600 });
    expect(parseSetCookie('x=1; Expires=Wed, 01 Jan 2031 00:00:00 GMT')?.expires).toBe(Date.parse('2031-01-01T00:00:00Z'));
    expect(parseSetCookie('garbage')).toBeNull();
  });

  it('relays only the session cookie and forces HttpOnly, Lax, Path=/, no Domain, Secure in production', () => {
    const hdrs = ['__Host-nexus_session=tok; Path=/; Secure; HttpOnly; SameSite=Strict; Domain=evil.test; Max-Age=60', 'other=1; Path=/'];
    const prod = relayCookies(hdrs, '__Host-nexus_session', true);
    expect(prod).toHaveLength(1);
    expect(prod[0]).toMatchObject({ name: '__Host-nexus_session', value: 'tok', remove: false, options: { httpOnly: true, sameSite: 'lax', path: '/', secure: true, maxAge: 60 } });
    expect(Object.keys(prod[0]!.options)).not.toContain('domain');
    expect(relayCookies(['nexus_session=t; Path=/'], 'nexus_session', false)[0]!.options.secure).toBe(false);
    expect(relayCookies(['nexus_session=t'], '__Host-nexus_session', true)).toHaveLength(0); // wrong name ignored
  });

  it('treats empty value, Max-Age=0 and past Expires as removal', () => {
    const now = Date.parse('2026-11-17T00:00:00Z');
    expect(relayCookies(['nexus_session=; Max-Age=0'], 'nexus_session', false, now)[0]!.remove).toBe(true);
    expect(relayCookies(['nexus_session=x; Expires=Thu, 01 Jan 1970 00:00:00 GMT'], 'nexus_session', false, now)[0]!.remove).toBe(true);
    expect(relayCookies(['nexus_session=x; Max-Age=10'], 'nexus_session', false, now)[0]!.remove).toBe(false);
  });

  it('cookie name follows the environment', () => {
    expect(sessionCookieName(true)).toBe('__Host-nexus_session');
    expect(sessionCookieName(false)).toBe('nexus_session');
  });
});

describe('origin check', () => {
  it('accepts the app origin, rejects others and a missing Origin', () => {
    expect(isSameOrigin({ origin: 'http://localhost:3000', host: 'localhost:3000' })).toBe(true);
    expect(isSameOrigin({ origin: 'http://evil.test', host: 'localhost:3000' })).toBe(false);
    expect(isSameOrigin({ origin: null, host: 'localhost:3000' })).toBe(false);
    expect(isSameOrigin({ origin: 'not a url', host: 'localhost:3000' })).toBe(false);
    expect(isSameOrigin({ origin: 'http://evil.test', host: 'localhost:3000', forwardedHost: 'app.example' })).toBe(false);
  });
  it('honours forwarded host/proto and a configured origin', () => {
    expect(isSameOrigin({ origin: 'https://app.example', host: 'internal:3000', forwardedHost: 'app.example', forwardedProto: 'https' })).toBe(true);
    expect(isSameOrigin({ origin: 'http://app.example', host: 'internal:3000', forwardedHost: 'app.example', forwardedProto: 'https' })).toBe(false);
    expect(isSameOrigin({ origin: 'https://app.example', host: 'x', configured: 'https://app.example' })).toBe(true);
    expect(isSameOrigin({ origin: 'https://other.example', host: 'app.example', configured: 'https://app.example' })).toBe(false);
  });
  it('safeNext blocks open redirects', () => {
    expect(safeNext('/orgs/1/errors?x=1')).toBe('/orgs/1/errors?x=1');
    for (const bad of ['//evil.test', 'https://evil.test', '/\\evil', 'javascript:1', undefined, '/a\r\nb']) expect(safeNext(bad)).toBe('/');
  });
});

describe('middleware redirect logic', () => {
  it('redirects unauthenticated page requests to /login?next=', () => {
    expect(loginRedirect('/orgs/1/errors', '?cursor=a', false)).toBe('/login?next=%2Forgs%2F1%2Ferrors%3Fcursor%3Da');
    expect(loginRedirect('/', '', false)).toBe('/login');
    expect(loginRedirect('/invitations/accept', '?token=t', false)).toBe('/login?next=%2Finvitations%2Faccept%3Ftoken%3Dt');
  });
  it('lets public pages and cookie holders through', () => {
    for (const p of ['/login', '/register', '/verify-email', '/forgot-password', '/reset-password', '/session/expired']) {
      expect(isPublicPath(p)).toBe(true);
      expect(loginRedirect(p, '?token=1', false)).toBeNull();
    }
    expect(isPublicPath('/login-evil')).toBe(false);
    expect(loginRedirect('/account', '', true)).toBeNull();
  });
});

describe('API client: cookie, CSRF and 401 handling', () => {
  it('forwards the cookie on reads and maps 401/403/404/429 to typed ApiError', async () => {
    const { deps, fetchMock } = mkDeps(() => json(200, { items: [] }));
    await call(deps, { path: '/orgs', cookie: 'nexus_session=abc' });
    const init = fetchMock.mock.calls[0]![1] as RequestInit;
    expect((init.headers as Record<string, string>).cookie).toBe('nexus_session=abc');
    expect(fetchMock.mock.calls[0]![0]).toBe('http://api.test/api/v1/orgs');

    const cases: [number, Record<string, string>][] = [[401, {}], [403, {}], [404, {}], [429, { 'retry-after': '30' }]];
    for (const [status, h] of cases) {
      const d = mkDeps(() => json(status, { code: 'c', detail: `d${status}` }, h)).deps;
      const err = await call(d, { path: '/x' }).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(ApiError);
      expect((err as ApiError).status).toBe(status);
      expect((err as ApiError).message).toBe(`d${status}`);
      expect((err as ApiError).code).toBe('c');
    }
    const e429 = (await call(mkDeps(() => json(429, { detail: 'slow' }, { 'retry-after': '30' })).deps, { path: '/x' }).catch((e) => e)) as ApiError;
    expect(e429.retryAfter).toBe(30);
    expect(describeError(e429)).toContain('30 seconds');
    expect((await call(mkDeps(() => json(401, {})).deps, { path: '/x' }).catch((e) => e) as ApiError).unauthenticated).toBe(true);
  });

  it('unreachable API becomes a 503 ApiError', async () => {
    const deps = { fetch: (async () => { throw new Error('ECONNREFUSED'); }) as unknown as typeof fetch, base: 'http://api.test' };
    expect(((await call(deps, { path: '/x' }).catch((e) => e)) as ApiError).status).toBe(503);
  });

  it('mutations fetch the CSRF token from /auth/me and send it with the cookie', async () => {
    const { deps, fetchMock } = mkDeps((url) => (url.endsWith('/auth/me') ? json(200, { user: { id: 'u' }, csrfToken: 'csrf-123' }) : json(200, { ok: true })));
    await mutate(deps, { method: 'PATCH', path: '/orgs/o1/members/u2', body: { role: 'admin' }, cookie: 'nexus_session=abc' });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const [meUrl, meInit] = fetchMock.mock.calls[0]!;
    expect(String(meUrl)).toContain('/auth/me');
    expect((meInit as RequestInit).method).toBe('GET');
    const [url, init] = fetchMock.mock.calls[1]!;
    const h = (init as RequestInit).headers as Record<string, string>;
    expect(String(url)).toBe('http://api.test/api/v1/orgs/o1/members/u2');
    expect((init as RequestInit).method).toBe('PATCH');
    expect(h[CSRF_HEADER]).toBe('csrf-123');
    expect(h.cookie).toBe('nexus_session=abc');
    expect((init as RequestInit).body).toBe(JSON.stringify({ role: 'admin' }));
  });

  it('a 401 while fetching the CSRF token propagates (so the caller clears the cookie and redirects) and no mutation is sent', async () => {
    const { deps, fetchMock } = mkDeps(() => json(401, { code: 'unauthenticated', detail: 'no session' }));
    const err = (await mutate(deps, { path: '/auth/logout', cookie: 'nexus_session=dead' }).catch((e) => e)) as ApiError;
    expect(err.unauthenticated).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('login relays Set-Cookie headers readable from the response', async () => {
    const res = new Response(JSON.stringify({ user: { id: 'u' }, csrfToken: 't' }), { status: 200, headers: { 'set-cookie': 'nexus_session=zzz; Path=/; HttpOnly; Max-Age=100' } });
    const { deps } = mkDeps(() => res);
    const { res: r, data } = await callJson<{ csrfToken: string }>(deps, { method: 'POST', path: '/auth/login', body: { email: 'a', password: 'b' } });
    expect(data.csrfToken).toBe('t');
    expect(relayCookies(r.headers.getSetCookie(), 'nexus_session', false)[0]).toMatchObject({ value: 'zzz', remove: false });
  });

  it('itemsOf accepts arrays and {items}', () => {
    expect(itemsOf([1])).toEqual([1]);
    expect(itemsOf({ items: [2] })).toEqual([2]);
    expect(itemsOf(undefined)).toEqual([]);
  });
});

describe('rbac helpers used to hide controls', () => {
  it('admin may invite but viewer may not; admins cannot manage owners', () => {
    expect(can('admin', 'member.invite')).toBe(true);
    expect(can('viewer', 'member.invite')).toBe(false);
    expect(canManageMember('admin', 'owner')).toBe(false);
    expect(canManageMember('owner', 'admin', 'viewer')).toBe(true);
  });
});
