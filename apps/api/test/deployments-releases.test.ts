// Follow-up: GET /orgs/:orgId/releases (plan B2.3 last row) over real HTTP and PostgreSQL: grouping, latest status, counts, newGroups, keyset, validation, RBAC, tenancy.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { schema, withTenant } from '@nexus/database';
import { uuidv7, type Role } from '@nexus/shared';
import { bootApp, dbs, pools, tenant, type Booted, type TestSession } from './helpers.js';
import { actorIn, ownerQuery } from './catalog-util.js';
import type { Tenant } from './fast-path-util.js';

let api: Booted;
beforeAll(async () => { api = await bootApp(); });
afterAll(async () => { await api.close(); await Promise.all(Object.values(pools).map((p) => p.end())); });

const get = async (path: string, as?: TestSession) => {
  const r = await fetch(`${api.url}/api/v1${path}`, { headers: as ? { cookie: as.cookie } : {} });
  const text = await r.text();
  let json: any; try { json = JSON.parse(text); } catch { json = text; }
  return { status: r.status, json };
};
const MIN = 60_000;

async function dep(t: Tenant, release: string, status: string, at: number, o: { serviceId?: string | null; environmentId?: string } = {}) {
  await withTenant(dbs.worker, t.organizationId, (tx) => tx.insert(schema.deployments).values({
    id: uuidv7(), organizationId: t.organizationId, projectId: t.projectId, environmentId: o.environmentId ?? t.environmentId, serviceId: o.serviceId ?? null, eventId: uuidv7(),
    release, status, occurredAt: new Date(at), receivedAt: new Date(),
  }));
}
async function service(t: Tenant, name: string): Promise<string> {
  const id = uuidv7();
  await ownerQuery(t.organizationId, `INSERT INTO services (id, organization_id, project_id, name, technology) VALUES ($1,$2,$3,$4,'nodejs')`, [id, t.organizationId, t.projectId, name]);
  return id;
}

describe('GET /releases', () => {
  it('groups by release with first and last time, latest status, per-status counts, distinct services and newGroups; newest first release first', async () => {
    const t = await tenant('rel-group'); const base = Date.now() - 5 * 3_600_000;
    const s1 = await service(t, 'a'); const s2 = await service(t, 'b');
    await dep(t, 'v1', 'started', base, { serviceId: s1 });
    await dep(t, 'v1', 'failed', base + 10 * MIN, { serviceId: s1 });
    await dep(t, 'v1', 'succeeded', base + 20 * MIN, { serviceId: s2 });
    await dep(t, 'v1', 'rolled_back', base + 30 * MIN, { serviceId: s2 });
    await dep(t, 'v2', 'succeeded', base + 60 * MIN);
    const gid = uuidv7();
    await withTenant(dbs.worker, t.organizationId, (tx) => tx.insert(schema.errorGroups).values({
      id: gid, organizationId: t.organizationId, projectId: t.projectId, environmentId: t.environmentId, serviceId: s1, fingerprint: gid.replace(/-/g, ''), fpVersion: 'v1',
      type: 'E', title: 't', firstSeenAt: new Date(base + 11 * MIN), lastSeenAt: new Date(base + 12 * MIN), occurrenceCount: 1, firstSeenRelease: 'v1', lastSeenRelease: 'v1',
    }));
    const a = await actorIn(t.organizationId, 'viewer');
    const r = await get(`/orgs/${t.organizationId}/releases`, a.session);
    expect(r.status).toBe(200);
    expect(r.json.nextCursor).toBeNull();
    expect(r.json.items.map((x: any) => x.release)).toEqual(['v2', 'v1']);
    expect(r.json.items[1]).toMatchObject({
      projectId: t.projectId, environmentId: t.environmentId, release: 'v1', firstDeployedAt: new Date(base).toISOString(), lastDeployedAt: new Date(base + 30 * MIN).toISOString(), latestStatus: 'rolled_back',
      deploymentCount: 4, services: 2, counts: { started: 1, succeeded: 1, failed: 1, rolled_back: 1 }, newGroups: 1,
    });
    expect(r.json.items[0]).toMatchObject({ release: 'v2', latestStatus: 'succeeded', deploymentCount: 1, services: 0, newGroups: 0 });
  });

  it('the same release in two environments is two entries; the environment filter narrows, an unknown or malformed project or environment is 404', async () => {
    const t = await tenant('rel-env'); const other = await tenant('rel-env-other'); const base = Date.now() - 3_600_000;
    const staging = uuidv7();
    await ownerQuery(t.organizationId, `INSERT INTO environments (id, organization_id, project_id, name) VALUES ($1,$2,$3,'staging')`, [staging, t.organizationId, t.projectId]);
    await dep(t, 'v1', 'succeeded', base); await dep(t, 'v1', 'failed', base + MIN, { environmentId: staging });
    const a = await actorIn(t.organizationId, 'viewer');
    const all = await get(`/orgs/${t.organizationId}/releases?project=${t.projectId}`, a.session);
    expect(all.json.items).toHaveLength(2);
    expect(new Set(all.json.items.map((x: any) => x.environment))).toEqual(new Set(['production', 'staging']));
    const one = await get(`/orgs/${t.organizationId}/releases?environment=${staging}`, a.session);
    expect(one.json.items).toHaveLength(1);
    expect(one.json.items[0]).toMatchObject({ environment: 'staging', latestStatus: 'failed' });
    for (const q of [`project=${other.projectId}`, `environment=${other.environmentId}`, 'project=not-a-uuid', 'environment=zzz', `project=${uuidv7()}`, `project=${t.projectId}&environment=${other.environmentId}`]) {
      expect((await get(`/orgs/${t.organizationId}/releases?${q}`, a.session)).status, q).toBe(404);
    }
  });

  it('keyset pagination: pages of 2 over 5 releases (with identical first times) cover every release exactly once; limit is clamped; a bad cursor is 400', async () => {
    const t = await tenant('rel-page'); const base = Date.now() - 3_600_000;
    for (let i = 0; i < 5; i++) await dep(t, `r${i}`, 'succeeded', i < 3 ? base : base + i * MIN); // r0..r2 tie on the first time
    const a = await actorIn(t.organizationId, 'viewer');
    const seen: string[] = []; let cursor: string | null = null;
    for (let guard = 0; guard < 6; guard++) {
      const r: { status: number; json: any } = await get(`/orgs/${t.organizationId}/releases?limit=2${cursor ? `&cursor=${cursor}` : ''}`, a.session);
      expect(r.status).toBe(200);
      seen.push(...r.json.items.map((x: any) => x.release));
      cursor = r.json.nextCursor;
      if (!cursor) break;
    }
    expect(seen).toHaveLength(5);
    expect(new Set(seen).size).toBe(5);
    expect(seen.slice(0, 2)).toEqual(['r4', 'r3']);
    expect((await get(`/orgs/${t.organizationId}/releases?limit=100000`, a.session)).status).toBe(200);
    expect((await get(`/orgs/${t.organizationId}/releases?limit=abc`, a.session)).status).toBe(200);
    for (const c of ['x', Buffer.from('{"t":"nope"}').toString('base64url'), Buffer.from(JSON.stringify({ t: new Date().toISOString(), p: 'a', e: 'b', r: 'c' })).toString('base64url')]) {
      expect((await get(`/orgs/${t.organizationId}/releases?cursor=${c}`, a.session)).status, c).toBe(400);
    }
  });

  it('RBAC: viewer to owner 200, anonymous 401, outsider 404; another tenant never sees these releases; garbage never 5xx', async () => {
    const t = await tenant('rel-rbac'); const other = await tenant('rel-rbac-other');
    await dep(t, 'secret-release', 'succeeded', Date.now() - 3_600_000);
    for (const role of ['viewer', 'engineer', 'admin', 'owner'] as Role[]) {
      const a = await actorIn(t.organizationId, role);
      expect((await get(`/orgs/${t.organizationId}/releases`, a.session)).status, role).toBe(200);
    }
    expect((await get(`/orgs/${t.organizationId}/releases`)).status).toBe(401);
    const outsider = await actorIn(other.organizationId, 'owner');
    expect((await get(`/orgs/${t.organizationId}/releases`, outsider.session)).status).toBe(404);
    expect((await get(`/orgs/${other.organizationId}/releases`, outsider.session)).json.items).toEqual([]);
    const a = await actorIn(t.organizationId, 'viewer');
    for (const q of ['limit=-5', 'limit=0', 'cursor=%00', 'project=%00', 'environment=\'%20OR%201=1', 'project[]=x', 'limit=1&limit=2']) {
      expect((await get(`/orgs/${t.organizationId}/releases?${q}`, a.session)).status, q).toBeLessThan(500);
    }
  });
});
