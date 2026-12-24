import { beforeEach, describe, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { createElement } from 'react';
import type { ErrorDetail, ErrorGroup } from '../lib/api';

const mutate = vi.fn();
let failWith: Error | null = null;
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));
vi.mock('../lib/server', () => ({
  sessionMutate: async (...a: unknown[]) => { mutate(...a); if (failWith) throw failWith; return { data: {}, res: {} }; },
  run: async (fn: () => Promise<unknown>) => { try { return (await fn()) ?? {}; } catch (e) { return { error: (e as Error).message }; } },
}));

const NOW = Date.parse('2026-11-17T12:00:00Z');
const group = (over: Record<string, unknown> = {}): ErrorGroup => ({
  id: 'g1', title: 'boom', type: 'TypeError', culprit: null, status: 'unresolved', service: 'api', environment: 'production',
  firstSeenAt: '2026-11-17T11:00:00Z', lastSeenAt: '2026-11-17T11:59:00Z', occurrenceCount: 3, fingerprint: 'f', fpVersion: 'v1', ...over,
}) as ErrorGroup;
const detail = (over: Record<string, unknown> = {}): ErrorDetail => ({ group: group(over), events: [] });
const render = async (d: ErrorDetail, role?: string, orgId = 'org1') => {
  const { ErrorDetailView } = await import('../components/error-detail');
  return renderToStaticMarkup(createElement(ErrorDetailView, { detail: d, now: NOW, ...(role ? { role: role as never, orgId } : {}) }));
};
const fd = (o: Record<string, string>) => { const f = new FormData(); for (const [k, v] of Object.entries(o)) f.set(k, v); return f; };

describe('error detail status controls (task 3.7)', () => {
  beforeEach(() => { mutate.mockReset(); failWith = null; });

  it('buttons only for incident.manage (engineer and above); viewers and anonymous renders have none', async () => {
    for (const role of ['engineer', 'admin', 'owner']) {
      const html = await render(detail(), role);
      expect(html, role).toContain('>Resolve<');
      expect(html).toContain('>Ignore<');
      expect(html).toContain('name="resolvedInRelease"');
    }
    for (const html of [await render(detail(), 'viewer'), await render(detail())]) {
      expect(html).not.toContain('>Resolve<');
      expect(html).not.toContain('>Ignore<');
      expect(html).not.toContain('>Reopen<');
      expect(html).not.toContain('resolvedInRelease');
    }
  });

  it('shows Reopen (no release input) for resolved and ignored groups', async () => {
    for (const status of ['resolved', 'ignored']) {
      const html = await render(detail({ status, resolvedAt: '2026-11-17T11:00:00Z' }), 'engineer');
      expect(html).toContain('>Reopen<');
      expect(html).not.toContain('>Resolve<');
      expect(html).not.toContain('resolvedInRelease');
    }
  });

  it('regressed badge only while the group is unresolved and regressed; resolved release is displayed', async () => {
    expect(await render(detail({ regressed: true }), 'viewer')).toContain('Regressed');
    expect(await render(detail({ regressed: false }), 'viewer')).not.toContain('Regressed');
    expect(await render(detail({ regressed: true, status: 'resolved' }), 'viewer')).not.toContain('Regressed');
    expect(await render(detail({ status: 'resolved', resolvedInRelease: 'v2.0.1' }), 'viewer')).toContain('in release v2.0.1');
  });

  it('hostile release text is rendered inert', async () => {
    const html = await render(detail({ status: 'resolved', resolvedInRelease: '<script>alert(1)</script>' }), 'viewer');
    expect(html).not.toContain('<script');
    expect(html).toContain('&lt;script&gt;');
  });

  it('the server action PATCHes the status through sessionMutate (CSRF + origin handled there) with ids from the form and an optional release', async () => {
    const { setErrorStatusAction } = await import('../app/actions/errors');

    expect(await setErrorStatusAction({}, fd({ orgId: 'o 1', id: 'g1', status: 'resolved', resolvedInRelease: ' v9 ' }))).toEqual({ ok: 'Marked as resolved.' });
    expect(mutate).toHaveBeenLastCalledWith('/orgs/o%201/errors/g1', 'PATCH', { status: 'resolved', resolved_in_release: 'v9' });
    await setErrorStatusAction({}, fd({ orgId: 'o', id: 'g1', status: 'unresolved', resolvedInRelease: 'ignored-for-non-resolve' }));
    expect(mutate).toHaveBeenLastCalledWith('/orgs/o/errors/g1', 'PATCH', { status: 'unresolved' });
    expect(await setErrorStatusAction({}, fd({ orgId: 'o', id: 'g1', status: 'ignored' }))).toEqual({ ok: 'Ignored.' });
  });

  it('the server action rejects unknown statuses without calling the API and surfaces API errors as form messages', async () => {
    const { setErrorStatusAction } = await import('../app/actions/errors');
    expect(await setErrorStatusAction({}, fd({ orgId: 'o', id: 'g1', status: 'deleted' }))).toEqual({ error: 'Unknown status.' });
    expect(mutate).not.toHaveBeenCalled();
    failWith = new Error('Conflict');
    const r = await setErrorStatusAction({}, fd({ orgId: 'o', id: 'g1', status: 'resolved' })).catch((e) => ({ threw: String(e) }));
    expect(r).toEqual({ error: 'Conflict' });
  });
});
