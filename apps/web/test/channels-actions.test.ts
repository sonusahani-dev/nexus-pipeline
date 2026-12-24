// Task 3.13: server actions of the channel pages: validation before any request, CSRF and cookie forwarding through the shared request helper, the signing secret
// returned exactly once (create and rotate only), error mapping. next/headers dependent helpers are mocked.
import { beforeEach, describe, expect, it, vi } from 'vitest';

const calls: Array<{ url: string; method: string; headers: Record<string, string>; body?: string }> = [];
let respond: (url: string, method: string) => Response = () => new Response('{}', { status: 200 });
const revalidated: string[] = [];
const redirected: string[] = [];

vi.mock('next/cache', () => ({ revalidatePath: (p: string) => { revalidated.push(p); } }));
vi.mock('next/navigation', () => ({ redirect: (p: string) => { redirected.push(p); throw new Error('NEXT_REDIRECT'); } }));
vi.mock('../lib/server', () => ({
  assertSameOrigin: async () => undefined,
  sessionCookie: async () => 'nexus_session=abc',
  expiredRedirect: () => { throw new Error('REDIRECT_EXPIRED'); },
  sessionGet: async (path: string) => {
    calls.push({ url: path, method: 'GET', headers: {} });
    return { items: [{ id: 'd1', state: 'delivered', attempts: 1, last_error: null, last_http_status: 200, skip_reason: null }], next_cursor: null };
  },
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

const a = await import('../app/actions/channels');
const { emptyChannelForm } = await import('../app/orgs/[orgId]/channels/form-logic');
const valid = () => ({ ...emptyChannelForm(), name: 'Pager', url: 'https://hooks.example.com/x' });
const posts = () => calls.filter((c) => c.method !== 'GET' && !c.url.endsWith('/auth/me'));

beforeEach(() => { calls.length = 0; revalidated.length = 0; redirected.length = 0; respond = () => new Response('{}', { status: 200 }); });

describe('create', () => {
  it('invalid input never reaches the API; valid input is POSTed with CSRF and the cookie, and the signing secret is returned ONCE to the caller', async () => {
    const bad = await a.createChannelAction('o1', { ...valid(), url: 'http://insecure.example.com' });
    expect(bad.fields).toMatchObject({ url: expect.stringContaining('https') });
    expect(posts()).toHaveLength(0);
    respond = () => new Response(JSON.stringify({ id: 'c1', signing_secret: 'whsec_once' }), { status: 201 });
    const r = await a.createChannelAction('o1', valid());
    expect(r).toEqual({ ok: 'Channel created.', channelId: 'c1', signingSecret: 'whsec_once' });
    const p = posts()[0]!;
    expect(p.url).toBe('http://api.test/api/v1/orgs/o1/channels');
    expect(p.headers['X-Nexus-CSRF']).toBe('csrf-123');
    expect(p.headers.cookie).toBe('nexus_session=abc');
    expect(JSON.parse(p.body!)).toMatchObject({ type: 'webhook', name: 'Pager', url: 'https://hooks.example.com/x' });
    expect(Object.keys(JSON.parse(p.body!))).not.toContain('organization_id');
    expect(revalidated).toEqual(['/orgs/o1/channels']);
    expect(JSON.stringify(revalidated)).not.toContain('whsec_');
  });

  it('API errors become field errors: unsafe URL (422), duplicate name (409), no mail provider (409)', async () => {
    respond = () => new Response(JSON.stringify({ code: 'invalid_webhook_url', detail: 'x', errors: [{ path: 'url', message: 'the url must be a public https address' }] }), { status: 422 });
    expect((await a.createChannelAction('o1', valid())).fields?.url).toMatch(/public https/);
    respond = () => new Response(JSON.stringify({ code: 'channel_name_taken', detail: 'x' }), { status: 409 });
    expect((await a.createChannelAction('o1', valid())).fields?.name).toBeTruthy();
    respond = () => new Response(JSON.stringify({ code: 'email_provider_not_configured', detail: 'x' }), { status: 409 });
    expect((await a.createChannelAction('o1', { ...valid(), type: 'email', recipientUserIds: ['u1'] })).error).toMatch(/no mail provider/);
  });
});

describe('update, toggle, delete, test, rotate, status', () => {
  it('update PATCHes only what the form carries (an empty URL keeps the destination) and never returns a secret', async () => {
    const r = await a.updateChannelAction('o1', 'c1', { ...valid(), url: '' });
    expect(r).toEqual({ ok: 'Channel saved.' });
    const p = posts()[0]!;
    expect(p.method).toBe('PATCH');
    expect(JSON.parse(p.body!)).not.toHaveProperty('url');
    expect(revalidated).toContain('/orgs/o1/channels/c1');
    calls.length = 0;
    await a.updateChannelAction('o1', 'c1', { ...valid(), url: 'https://new.example.com/h' });
    expect(JSON.parse(posts()[0]!.body!)).toHaveProperty('url', 'https://new.example.com/h');
  });

  it('toggle sends only {enabled}; delete redirects to the list', async () => {
    expect(await a.toggleChannelAction('o1', 'c1', false)).toEqual({ ok: 'Channel disabled.' });
    expect(JSON.parse(posts()[0]!.body!)).toEqual({ enabled: false });
    await expect(a.deleteChannelAction('o1', 'c1')).rejects.toThrow('NEXT_REDIRECT');
    expect(redirected).toEqual(['/orgs/o1/channels']);
    expect(posts().at(-1)!.method).toBe('DELETE');
  });

  it('test send returns the delivery id; a rate limit is a readable message', async () => {
    respond = () => new Response(JSON.stringify({ delivery_id: 'd1' }), { status: 202 });
    expect(await a.testChannelAction('o1', 'c1')).toEqual({ ok: 'Test notification queued.', deliveryId: 'd1' });
    expect(posts()[0]!.url).toBe('http://api.test/api/v1/orgs/o1/channels/c1/test');
    respond = () => new Response(JSON.stringify({ code: 'test_rate_limited', detail: 'x' }), { status: 429 });
    expect((await a.testChannelAction('o1', 'c1')).error).toMatch(/Too many test sends/);
  });

  it('rotate returns the NEW secret once, the generic status poll never carries more than state fields', async () => {
    respond = () => new Response(JSON.stringify({ id: 'c1', signing_secret: 'whsec_new' }), { status: 200 });
    const r = await a.rotateSecretAction('o1', 'c1');
    expect(r.signingSecret).toBe('whsec_new');
    expect(r.ok).toMatch(/previous secret no longer works/);
    expect(await a.deliveryStatusAction('o1', 'c1', 'd1')).toEqual({ state: 'delivered', attempts: 1, lastError: null, lastHttpStatus: 200, skipReason: null });
    expect(await a.deliveryStatusAction('o1', 'c1', 'missing')).toBeNull();
  });

  it('a 403 from the API (role without channel.manage) is a permission message', async () => {
    respond = () => new Response(JSON.stringify({ code: 'forbidden', detail: 'x' }), { status: 403 });
    expect((await a.toggleChannelAction('o1', 'c1', true)).error).toMatch(/permission/);
  });
});
