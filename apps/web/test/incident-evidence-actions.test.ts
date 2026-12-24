// Server actions of the incident evidence UI (manual attach, remove link): CSRF + cookie through the shared helper, exact routes and bodies, 409 handling.
import { beforeEach, describe, expect, it, vi } from 'vitest';

const calls: Array<{ url: string; method: string; headers: Record<string, string>; body?: string }> = [];
let respond: (url: string, method: string) => Response = () => new Response('{}', { status: 200 });
const sameOrigin = vi.fn(async () => undefined);

vi.mock('next/cache', () => ({ revalidatePath: () => undefined }));
vi.mock('../lib/server', () => ({
  assertSameOrigin: () => sameOrigin(),
  sessionCookie: async () => 'nexus_session=abc',
  expiredRedirect: async () => { throw new Error('REDIRECT_EXPIRED'); },
  sessionGet: async () => ({ items: [] }),
  deps: async () => ({
    base: 'http://api.test',
    fetch: async (url: string, init: { method?: string; headers: Record<string, string>; body?: string }) => {
      calls.push({ url, method: init.method ?? 'GET', headers: init.headers, ...(init.body ? { body: init.body } : {}) });
      if (url.endsWith('/auth/me')) return new Response(JSON.stringify({ csrfToken: 'csrf-9' }), { status: 200 });
      return respond(url, init.method ?? 'GET');
    },
  }),
}));

const a = await import('../app/actions/incidents');
const mut = () => calls.find((c) => c.method !== 'GET')!;
const G = '0190aaaa-bbbb-7ccc-8ddd-eeeeeeeeeeee';

beforeEach(() => { calls.length = 0; sameOrigin.mockClear(); respond = () => new Response('{}', { status: 200 }); });

describe('attach and remove link actions', () => {
  it('attach: POST /links with kind, ref_id and expected_version, origin check, CSRF and cookie forwarded', async () => {
    expect(await a.attachLinkAction('o1', 'i1', 4, G)).toEqual({ ok: 'Error group attached.' });
    expect(sameOrigin).toHaveBeenCalledTimes(1);
    expect(mut().url).toBe('http://api.test/api/v1/orgs/o1/incidents/i1/links');
    expect(mut().method).toBe('POST');
    expect(mut().headers['X-Nexus-CSRF']).toBe('csrf-9');
    expect(mut().headers.cookie).toBe('nexus_session=abc');
    expect(JSON.parse(mut().body!)).toEqual({ kind: 'error_group', ref_id: G, expected_version: 4 });
  });

  it('attach: a malformed id never reaches the API; 409 version_conflict is the reload prompt; already_linked and subject_scope_mismatch show the API detail', async () => {
    expect((await a.attachLinkAction('o1', 'i1', 4, 'not-a-uuid')).error).toBeDefined();
    expect(calls).toHaveLength(0);
    respond = () => new Response(JSON.stringify({ code: 'version_conflict', detail: 'changed', current_version: 9 }), { status: 409 });
    const c = await a.attachLinkAction('o1', 'i1', 4, G);
    expect(c.conflict).toBe(true);
    expect(c.error).toMatch(/Reload/);
    respond = () => new Response(JSON.stringify({ code: 'already_linked', detail: 'the error group is active in incident #3' }), { status: 409 });
    expect(await a.attachLinkAction('o1', 'i1', 4, G)).toMatchObject({ error: 'the error group is active in incident #3', code: 'already_linked' });
    respond = () => new Response(JSON.stringify({ code: 'subject_scope_mismatch', detail: 'other environment' }), { status: 422 });
    expect((await a.attachLinkAction('o1', 'i1', 4, G)).error).toBe('other environment');
  });

  it('remove: DELETE /links/:linkId (204), the id is URL-encoded by construction, a 409 and a 403 are mapped', async () => {
    respond = () => new Response(null, { status: 204 });
    expect(await a.removeLinkAction('o1', 'i1', G)).toEqual({ ok: 'Link removed.' });
    expect(mut().url).toBe(`http://api.test/api/v1/orgs/o1/incidents/i1/links/${G}`);
    expect(mut().method).toBe('DELETE');
    expect(mut().headers['X-Nexus-CSRF']).toBe('csrf-9');
    calls.length = 0;
    expect((await a.removeLinkAction('o1', 'i1', '../x')).error).toBeDefined();
    expect(calls).toHaveLength(0);
    respond = () => new Response(JSON.stringify({ code: 'version_conflict', detail: 'x' }), { status: 409 });
    expect((await a.removeLinkAction('o1', 'i1', G)).conflict).toBe(true);
    respond = () => new Response(JSON.stringify({ code: 'forbidden', detail: 'no' }), { status: 403 });
    expect((await a.removeLinkAction('o1', 'i1', G)).error).toBe('You do not have permission to do that.');
  });
});
