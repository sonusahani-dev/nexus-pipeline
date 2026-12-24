// Read API: tenant-scoped error groups behind a session + membership + `error.read`. Real HTTP + PostgreSQL;
// data goes through the real ingest endpoint and worker handler.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { bootApp, createSession, createUser, dbs, event, inboxRows, pools, post, tenant, type Booted, type TestSession } from './helpers.js';
import { processIngestRequest, TelemetryService } from '../src/modules/telemetry/index.js';
import { ErrorGroupingService } from '../src/modules/errors/index.js';
import { uuidv7 } from '@nexus/shared';
import { actorIn, ownerQuery } from './catalog-util.js';

let api: Booted;
const telemetry = new TelemetryService(new ErrorGroupingService());

beforeAll(async () => { api = await bootApp(); });
afterAll(async () => { await api.close(); await Promise.all(Object.values(pools).map((p) => p.end())); });

async function ingest(t: Awaited<ReturnType<typeof tenant>>, evs: unknown[]) {
  const r = await post(api.url, { key: t.apiKey, body: { schema_version: 1, events: evs } });
  expect(r.status).toBe(202);
  const row = (await inboxRows(t.organizationId)).find((x) => x.id === r.json.request_id)!;
  await processIngestRequest(dbs.worker, telemetry, { requestId: row.id, organizationId: t.organizationId, receivedAt: row.receivedAt.toISOString() });
}
/** GET with the given session cookie (omitted = anonymous). */
const get = async (base: string, path: string, as?: TestSession) => {
  const r = await fetch(`${base}/api/v1${path}`, { headers: as ? { cookie: as.cookie } : {} });
  return { status: r.status, json: (await r.json()) as any, type: r.headers.get('content-type') };
};
const mk = (type: string, fn: string, over: Record<string, unknown> = {}) => event(over, { type, message: `${type} happened`, stacktrace: { frames: [{ function: fn, filename: `src/${fn}.ts`, lineno: 10, in_app: true }] } });

describe('errors read API', () => {
  it('lists groups newest-first with service, environment, counts, and detail shows plain-data events with frames', async () => {
    const t = await tenant('read1');
    const { session } = await actorIn(t.organizationId, 'viewer');
    await ingest(t, [mk('A', 'fa'), mk('A', 'fa'), mk('B', 'fb', { occurred_at: new Date(Date.now() - 600_000).toISOString() })]);
    const list = await get(api.url, `/orgs/${t.organizationId}/errors`, session);
    expect(list.status).toBe(200);
    expect(list.json.items.map((i: any) => [i.type, i.occurrenceCount])).toEqual([['A', 2], ['B', 1]]);
    expect(list.json.items[0]).toMatchObject({ service: 'payment-api', environment: 'production', status: 'unresolved', fpVersion: 'v1' });
    expect(list.json.nextCursor).toBeNull();
    const d = await get(api.url, `/orgs/${t.organizationId}/errors/${list.json.items[0].id}`, session);
    expect(d.status).toBe(200);
    expect(d.json.group.id).toBe(list.json.items[0].id);
    expect(d.json.events).toHaveLength(2);
    expect(d.json.events[0].frames[0]).toMatchObject({ function: 'fa', in_app: true });
  });

  it('cursor pagination walks all groups once, in order, without gaps or repeats', async () => {
    const t = await tenant('page');
    const { session } = await actorIn(t.organizationId, 'engineer');
    const now = Date.now();
    await ingest(t, Array.from({ length: 7 }, (_, i) => mk(`E${i}`, `f${i}`, { occurred_at: new Date(now - i * 1000).toISOString() })));
    const seen: string[] = [];
    let cursor: string | null = null;
    for (let i = 0; i < 10; i++) {
      const r: any = await get(api.url, `/orgs/${t.organizationId}/errors?limit=3${cursor ? `&cursor=${cursor}` : ''}`, session);
      expect(r.status).toBe(200);
      seen.push(...r.json.items.map((x: any) => x.type));
      cursor = r.json.nextCursor;
      if (!cursor) break;
    }
    expect(seen).toEqual(['E0', 'E1', 'E2', 'E3', 'E4', 'E5', 'E6']);
    expect((await get(api.url, `/orgs/${t.organizationId}/errors?cursor=garbage`, session)).status).toBe(400);
    expect((await get(api.url, `/orgs/${t.organizationId}/errors?status=bogus`, session)).status).toBe(400);
    expect((await get(api.url, `/orgs/${t.organizationId}/errors?status=resolved`, session)).json.items).toEqual([]);
  });

  it('tenant isolation: one org never sees another org groups; foreign group ids and unknown orgs are 404 (not 403)', async () => {
    const a = await tenant('iso-a');
    const b = await tenant('iso-b');
    const ua = await actorIn(a.organizationId, 'admin');
    const ub = await actorIn(b.organizationId, 'admin');
    await ingest(a, [mk('OnlyInA', 'fa')]);
    await ingest(b, [mk('OnlyInB', 'fb')]);
    const la = await get(api.url, `/orgs/${a.organizationId}/errors`, ua.session);
    const lb = await get(api.url, `/orgs/${b.organizationId}/errors`, ub.session);
    expect(la.json.items.map((i: any) => i.type)).toEqual(['OnlyInA']);
    expect(lb.json.items.map((i: any) => i.type)).toEqual(['OnlyInB']);
    // cross-tenant group id under the caller's OWN org: 404 and no leak
    const foreign = await get(api.url, `/orgs/${b.organizationId}/errors/${la.json.items[0].id}`, ub.session);
    expect(foreign.status).toBe(404);
    expect(JSON.stringify(foreign.json)).not.toContain('OnlyInA');
    expect(foreign.type).toContain('application/problem+json');
    // someone else's org id in the URL: not a member => 404 (indistinguishable from a missing org)
    expect((await get(api.url, `/orgs/${b.organizationId}/errors`, ua.session)).status).toBe(404);
    expect((await get(api.url, `/orgs/${b.organizationId}/errors/${lb.json.items[0].id}`, ua.session)).status).toBe(404);
    expect((await get(api.url, `/orgs/${uuidv7()}/errors`, ua.session)).status).toBe(404);
    expect((await get(api.url, `/orgs/not-a-uuid/errors`, ua.session)).status).toBe(404);
    expect((await get(api.url, `/orgs/${a.organizationId}/errors/not-a-uuid`, ua.session)).status).toBe(404);
  });

  it('every member role (viewer, engineer, admin, owner) can read', async () => {
    const t = await tenant('roles');
    await ingest(t, [mk('RoleErr', 'fr')]);
    for (const role of ['viewer', 'engineer', 'admin', 'owner'] as const) {
      const u = await actorIn(t.organizationId, role);
      const l = await get(api.url, `/orgs/${t.organizationId}/errors`, u.session);
      expect(l.status, role).toBe(200);
      expect(l.json.items.map((i: any) => i.type)).toEqual(['RoleErr']);
      expect((await get(api.url, `/orgs/${t.organizationId}/errors/${l.json.items[0].id}`, u.session)).status, role).toBe(200);
    }
  });

  it('401 without a session, with a garbage cookie, with an expired session and with a revoked session', async () => {
    const t = await tenant('noauth');
    const u = await actorIn(t.organizationId, 'owner');
    for (const path of [`/orgs/${t.organizationId}/errors`, `/orgs/${t.organizationId}/errors/${uuidv7()}`]) {
      expect((await get(api.url, path)).status, 'anonymous').toBe(401);
      expect((await get(api.url, path, { ...u.session, cookie: 'nexus_session=' + 'x'.repeat(43) })).status, 'garbage').toBe(401);
      expect((await get(api.url, path, await createSession(u.id, { idleMs: -1000 }))).status, 'idle-expired').toBe(401);
      expect((await get(api.url, path, await createSession(u.id, { absoluteMs: -1000 }))).status, 'absolute-expired').toBe(401);
      const revoked = await createSession(u.id);
      await pools.owner.query('UPDATE user_sessions SET revoked_at = now() WHERE id = $1', [revoked.sessionId]);
      expect((await get(api.url, path, revoked)).status, 'revoked').toBe(401);
    }
    expect((await get(api.url, `/orgs/${t.organizationId}/errors`, u.session)).status).toBe(200); // the live session still works
  });

  it('a valid user who is not a member of the organization gets 404, and a removed member loses access', async () => {
    const t = await tenant('nonmember');
    const stranger = await createUser();
    const s = await createSession(stranger.id);
    expect((await get(api.url, `/orgs/${t.organizationId}/errors`, s)).status).toBe(404);
    const m = await actorIn(t.organizationId, 'viewer');
    expect((await get(api.url, `/orgs/${t.organizationId}/errors`, m.session)).status).toBe(200);
    await ownerQuery(t.organizationId, 'DELETE FROM organization_members WHERE organization_id = $1 AND user_id = $2', [t.organizationId, m.id]);
    expect((await get(api.url, `/orgs/${t.organizationId}/errors`, m.session)).status).toBe(404);
  });
});
