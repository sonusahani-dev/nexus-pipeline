// Server actions of the incidents UI: CSRF + cookie forwarding through the shared request helper, problem+json mapping, version conflicts.
import { beforeEach, describe, expect, it, vi } from 'vitest';

const calls: Array<{ url: string; method: string; headers: Record<string, string>; body?: string }> = [];
let respond: (url: string, method: string) => Response = () => new Response('{}', { status: 200 });
const sameOrigin = vi.fn(async () => undefined);
let getResult: unknown = { items: [], next_cursor: null };
let getPath = '';

vi.mock('next/cache', () => ({ revalidatePath: () => undefined }));
vi.mock('../lib/server', () => ({
  assertSameOrigin: () => sameOrigin(),
  sessionCookie: async () => 'nexus_session=abc',
  expiredRedirect: async () => { throw new Error('REDIRECT_EXPIRED'); },
  sessionGet: async (p: string) => { getPath = p; if (getResult instanceof Error) throw getResult; return getResult; },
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

beforeEach(() => { calls.length = 0; sameOrigin.mockClear(); respond = () => new Response('{}', { status: 200 }); getResult = { items: [], next_cursor: null }; });

describe('incident server actions', () => {
  it('transition: origin check, fresh CSRF and cookie forwarded, exact URL and body with expected_version', async () => {
    const r = await a.transitionIncidentAction('o1', 'i1', 5, { to: 'resolved', resolutionType: 'fixed', resolutionNote: 'rolled back' });
    expect(r).toEqual({ ok: 'Status updated.' });
    expect(sameOrigin).toHaveBeenCalledTimes(1);
    expect(mut().url).toBe('http://api.test/api/v1/orgs/o1/incidents/i1/transitions');
    expect(mut().method).toBe('POST');
    expect(mut().headers['X-Nexus-CSRF']).toBe('csrf-9');
    expect(mut().headers.cookie).toBe('nexus_session=abc');
    expect(JSON.parse(mut().body!)).toEqual({ to: 'resolved', expected_version: 5, resolution_type: 'fixed', resolution_note: 'rolled back' });
  });

  it('resolve without a type never reaches the API', async () => {
    const r = await a.transitionIncidentAction('o1', 'i1', 5, { to: 'resolved', resolutionNote: 'x' });
    expect(r.error).toBe('Choose a resolution type.');
    expect(calls).toHaveLength(0);
  });

  it('409 version_conflict maps to the reload prompt', async () => {
    respond = () => new Response(JSON.stringify({ code: 'version_conflict', detail: 'changed', current_version: 9 }), { status: 409 });
    const r = await a.assignIncidentAction('o1', 'i1', 5, 'u1');
    expect(r.conflict).toBe(true);
    expect(r.error).toMatch(/Reload/);
    expect(JSON.parse(mut().body!)).toEqual({ user_id: 'u1', expected_version: 5 });
    expect(mut().method).toBe('PUT');
  });

  it('problem+json detail is surfaced inline (422 invalid_assignee, invalid_transition)', async () => {
    respond = () => new Response(JSON.stringify({ code: 'invalid_assignee', detail: 'assignee must be a member with incident.manage' }), { status: 422 });
    expect((await a.assignIncidentAction('o1', 'i1', 1, 'u9')).error).toBe('assignee must be a member with incident.manage');
    respond = () => new Response(JSON.stringify({ code: 'invalid_transition', detail: 'cannot change status from triggered to postmortem' }), { status: 409 });
    const r = await a.transitionIncidentAction('o1', 'i1', 1, { to: 'investigating' });
    expect(r).toMatchObject({ error: 'cannot change status from triggered to postmortem', code: 'invalid_transition' });
    expect(r.conflict).toBeUndefined();
  });

  it('unassign sends user_id null; severity and title use PATCH', async () => {
    expect(await a.assignIncidentAction('o1', 'i1', 2, null)).toEqual({ ok: 'Unassigned.' });
    expect(JSON.parse(mut().body!)).toEqual({ user_id: null, expected_version: 2 });
    calls.length = 0;
    await a.setSeverityAction('o1', 'i1', 2, 'low');
    expect(mut().method).toBe('PATCH');
    expect(JSON.parse(mut().body!)).toEqual({ severity: 'low', expected_version: 2 });
  });

  it('suppression: POST with until/reason/expected_version, DELETE with expected_version, reason required', async () => {
    expect((await a.suppressIncidentAction('o1', 'i1', 3, '2026-01-01T00:00:00.000Z', '  ')).error).toMatch(/reason/);
    expect(calls).toHaveLength(0);
    await a.suppressIncidentAction('o1', 'i1', 3, '2026-01-01T00:00:00.000Z', ' planned ');
    expect(JSON.parse(mut().body!)).toEqual({ until: '2026-01-01T00:00:00.000Z', reason: 'planned', expected_version: 3 });
    calls.length = 0;
    await a.unsuppressIncidentAction('o1', 'i1', 4);
    expect(mut().method).toBe('DELETE');
    expect(JSON.parse(mut().body!)).toEqual({ expected_version: 4 });
  });

  it('comments: post, edit and delete use the comment routes; ids are URL-encoded; empty bodies are rejected locally', async () => {
    expect((await a.addCommentAction('o1', 'i1', '  ')).error).toBeDefined();
    expect(calls).toHaveLength(0);
    await a.addCommentAction('o1', 'i1', ' hi ');
    expect(mut().url).toBe('http://api.test/api/v1/orgs/o1/incidents/i1/comments');
    expect(JSON.parse(mut().body!)).toEqual({ body: 'hi' });
    calls.length = 0;
    await a.editCommentAction('o1', 'i1', 'c/1', 'new');
    expect(mut().url).toBe('http://api.test/api/v1/orgs/o1/incidents/i1/comments/c%2F1');
    expect(mut().method).toBe('PATCH');
    calls.length = 0;
    respond = () => new Response(null, { status: 204 });
    expect(await a.deleteCommentAction('o1', 'i1', 'c1')).toEqual({ ok: 'Comment deleted.' });
    expect(mut().method).toBe('DELETE');
  });

  it('403 from the API (moderation denied) is shown as a permission message; a 401 goes to the expired page', async () => {
    respond = () => new Response(JSON.stringify({ code: 'forbidden', detail: 'nope' }), { status: 403 });
    expect((await a.deleteCommentAction('o1', 'i1', 'c1')).error).toMatch(/permission/);
    respond = () => new Response('{}', { status: 401 });
    await expect(a.deleteCommentAction('o1', 'i1', 'c1')).rejects.toThrow('REDIRECT_EXPIRED');
  });

  it('a rejected origin never reaches the API', async () => {
    sameOrigin.mockRejectedValueOnce(new Error('origin_mismatch'));
    await expect(a.addCommentAction('o1', 'i1', 'x')).rejects.toThrow('origin_mismatch');
    expect(calls).toHaveLength(0);
  });

  it('load more reads the next keyset page with the active filters and cursor', async () => {
    getResult = { items: [{ id: 'i2' }], next_cursor: null };
    const r = await a.loadMoreIncidentsAction('o1', { status: ['triggered'], assignee: 'me' }, 'CUR');
    expect(r.page?.items).toHaveLength(1);
    expect(getPath).toBe('/orgs/o1/incidents?status=triggered&assignee=me&limit=25&cursor=CUR');
    getResult = new Error('boom');
    expect((await a.loadMoreIncidentsAction('o1', {}, 'CUR')).error).toBe('Could not load more incidents.');
  });
});
