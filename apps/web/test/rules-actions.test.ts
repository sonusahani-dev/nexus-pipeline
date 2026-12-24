// Server-side request helper of the rules pages: CSRF, cookie forwarding, structured error bodies. next/headers dependent helpers are mocked.
import { beforeEach, describe, expect, it, vi } from 'vitest';

const calls: Array<{ url: string; method: string; headers: Record<string, string>; body?: string }> = [];
let respond: (url: string, method: string) => Response = () => new Response('{}', { status: 200 });
const expired = vi.fn(async () => { throw new Error('REDIRECT_EXPIRED'); });
const sameOrigin = vi.fn(async () => undefined);

vi.mock('../lib/server', () => ({
  assertSameOrigin: () => sameOrigin(),
  sessionCookie: async () => 'nexus_session=abc',
  expiredRedirect: () => expired(),
  sessionGet: async () => ({}),
  deps: async () => ({
    base: 'http://api.test',
    clientIp: '203.0.113.9',
    fetch: async (url: string, init: { method?: string; headers: Record<string, string>; body?: string }) => {
      calls.push({ url, method: init.method ?? 'GET', headers: init.headers, ...(init.body ? { body: init.body } : {}) });
      if (url.endsWith('/auth/me')) return new Response(JSON.stringify({ csrfToken: 'csrf-123' }), { status: 200 });
      return respond(url, init.method ?? 'GET');
    },
  }),
}));

const { ruleRequest } = await import('../app/orgs/[orgId]/rules/api');

beforeEach(() => { calls.length = 0; expired.mockClear(); sameOrigin.mockClear(); respond = () => new Response('{}', { status: 200 }); });

describe('ruleRequest (server actions of the rules pages)', () => {
  it('state-changing calls check the origin, fetch a fresh CSRF token server-side and forward it with the session cookie', async () => {
    respond = () => new Response(JSON.stringify({ id: 'r1' }), { status: 201 });
    const r = await ruleRequest('/orgs/o1/rules', 'POST', { name: 'x' });
    expect(r).toEqual({ ok: true, data: { id: 'r1' } });
    expect(sameOrigin).toHaveBeenCalledTimes(1);
    const post = calls.find((c) => c.method === 'POST')!;
    expect(post.url).toBe('http://api.test/api/v1/orgs/o1/rules');
    expect(post.headers['X-Nexus-CSRF']).toBe('csrf-123');
    expect(post.headers.cookie).toBe('nexus_session=abc');
    expect(post.headers['X-Nexus-Client-IP']).toBe('203.0.113.9');
    expect(post.headers['content-type']).toBe('application/json');
    expect(JSON.parse(post.body!)).toEqual({ name: 'x' });
  });

  it('keeps the problem+json body: invalid_params errors[] reach the form per field', async () => {
    respond = () => new Response(JSON.stringify({ code: 'invalid_params', detail: 'rule parameters are invalid', errors: [{ path: 'params.threshold', message: 'bad' }] }), { status: 422 });
    const r = await ruleRequest('/orgs/o1/rules', 'POST', {});
    expect(r).toEqual({ ok: false, status: 422, code: 'invalid_params', message: 'rule parameters are invalid', errors: [{ path: 'params.threshold', message: 'bad' }] });
  });

  it('a 401 from the API sends the user to the expired-session page', async () => {
    respond = () => new Response('{}', { status: 401 });
    await expect(ruleRequest('/orgs/o1/rules/r1', 'DELETE')).rejects.toThrow('REDIRECT_EXPIRED');
    expect(expired).toHaveBeenCalled();
  });

  it('a rejected origin never reaches the API', async () => {
    sameOrigin.mockRejectedValueOnce(new Error('origin_mismatch'));
    await expect(ruleRequest('/orgs/o1/rules', 'POST', {})).rejects.toThrow('origin_mismatch');
    expect(calls).toHaveLength(0);
  });

  it('DELETE sends no body and no content-type; a 204 is success', async () => {
    respond = () => new Response(null, { status: 204 });
    const r = await ruleRequest('/orgs/o1/rules/r1', 'DELETE');
    expect(r.ok).toBe(true);
    const del = calls.find((c) => c.method === 'DELETE')!;
    expect(del.body).toBeUndefined();
    expect(del.headers['content-type']).toBeUndefined();
    expect(del.headers['X-Nexus-CSRF']).toBe('csrf-123');
  });
});
