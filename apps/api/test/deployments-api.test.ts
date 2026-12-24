// Task 3.12: deployments read API (GET list, detail, impact) over real HTTP and PostgreSQL: RBAC, filters, keyset pagination, cross-tenant 404, no 5xx on garbage.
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

async function seed(t: Tenant, n: number, over: (i: number) => Partial<typeof schema.deployments.$inferInsert> = () => ({}), base = Date.now() - 6 * 3_600_000) {
  const ids: string[] = [];
  await withTenant(dbs.worker, t.organizationId, async (tx) => {
    for (let i = 0; i < n; i++) {
      const id = uuidv7(); ids.push(id);
      await tx.insert(schema.deployments).values({ id, organizationId: t.organizationId, projectId: t.projectId, environmentId: t.environmentId, serviceId: null, eventId: uuidv7(), release: `v${i}`, status: 'succeeded',
        occurredAt: new Date(base + i * MIN), receivedAt: new Date(), ...over(i) });
    }
  });
  return ids;
}
async function service(t: Tenant, name: string): Promise<string> {
  const id = uuidv7();
  await ownerQuery(t.organizationId, `INSERT INTO services (id, organization_id, project_id, name, technology) VALUES ($1,$2,$3,$4,'nodejs')`, [id, t.organizationId, t.projectId, name]);
  return id;
}

describe('RBAC and tenancy', () => {
  it('viewer, engineer, admin and owner read (200); an unauthenticated call is 401; a non-member is 404; a session of org B cannot read org A deployments (404)', async () => {
    const t = await tenant('depapi-rbac'); const other = await tenant('depapi-rbac-other');
    const [id] = await seed(t, 1);
    for (const role of ['viewer', 'engineer', 'admin', 'owner'] as Role[]) {
      const a = await actorIn(t.organizationId, role);
      expect((await get(`/orgs/${t.organizationId}/deployments`, a.session)).status, role).toBe(200);
      expect((await get(`/orgs/${t.organizationId}/deployments/${id}`, a.session)).status, role).toBe(200);
      expect((await get(`/orgs/${t.organizationId}/deployments/${id}/impact`, a.session)).status, role).toBe(200);
    }
    expect((await get(`/orgs/${t.organizationId}/deployments`)).status).toBe(401);
    const outsider = await actorIn(other.organizationId, 'owner');
    expect((await get(`/orgs/${t.organizationId}/deployments`, outsider.session)).status).toBe(404);
    expect((await get(`/orgs/${t.organizationId}/deployments/${id}`, outsider.session)).status).toBe(404);
    // own org path with the foreign deployment id: RLS hides the row
    const r = await get(`/orgs/${other.organizationId}/deployments/${id}`, outsider.session);
    expect(r.status).toBe(404);
    expect((await get(`/orgs/${other.organizationId}/deployments/${id}/impact`, outsider.session)).status).toBe(404);
    expect((await get(`/orgs/${other.organizationId}/deployments`, outsider.session)).json.items).toEqual([]);
  });

  it('there is no human-session write route: POST/PUT/PATCH/DELETE on the collection and the item are 404 or 405', async () => {
    const t = await tenant('depapi-nowrite');
    const owner = await actorIn(t.organizationId, 'owner');
    const [id] = await seed(t, 1);
    for (const [method, path] of [['POST', `/orgs/${t.organizationId}/deployments`], ['PUT', `/orgs/${t.organizationId}/deployments/${id}`], ['PATCH', `/orgs/${t.organizationId}/deployments/${id}`], ['DELETE', `/orgs/${t.organizationId}/deployments/${id}`], ['POST', `/orgs/${t.organizationId}/deployments/${id}/impact`]] as const) {
      const r = await fetch(`${api.url}/api/v1${path}`, { method, headers: { cookie: owner.session.cookie, 'x-nexus-csrf': owner.session.csrf, 'content-type': 'application/json' }, body: method === 'DELETE' ? undefined : '{}' });
      expect([404, 405], `${method} ${path}`).toContain(r.status);
    }
    expect(await withTenant(dbs.worker, t.organizationId, (tx) => tx.select().from(schema.deployments))).toHaveLength(1);
  });
});

describe('list', () => {
  it('newest first, keyset pagination without gaps or duplicates, limit default 50 and max 200', async () => {
    const t = await tenant('depapi-page'); const v = await actorIn(t.organizationId, 'viewer');
    await seed(t, 7);
    const seen: string[] = [];
    let cursor: string | null = null;
    for (let page = 0; page < 5; page++) {
      const r = await get(`/orgs/${t.organizationId}/deployments?limit=3${cursor ? `&cursor=${cursor}` : ''}`, v.session);
      expect(r.status).toBe(200);
      seen.push(...r.json.items.map((x: any) => x.release));
      cursor = r.json.nextCursor;
      if (!cursor) break;
    }
    expect(seen).toEqual(['v6', 'v5', 'v4', 'v3', 'v2', 'v1', 'v0']);
    const big = await get(`/orgs/${t.organizationId}/deployments?limit=100000`, v.session);
    expect(big.status).toBe(200);
    expect(big.json.items).toHaveLength(7);
    expect((await get(`/orgs/${t.organizationId}/deployments?limit=abc`, v.session)).status).toBe(200);
    await seed(t, 55, (i) => ({ release: `bulk-${i}` }), Date.now() - 5 * 3_600_000);
    const def = await get(`/orgs/${t.organizationId}/deployments`, v.session);
    expect(def.json.items).toHaveLength(50);
    expect(def.json.nextCursor).toBeTruthy();
    expect((await get(`/orgs/${t.organizationId}/deployments?limit=200`, v.session)).json.items).toHaveLength(62);
  });

  it('identical timestamps are paginated by id without losing rows', async () => {
    const t = await tenant('depapi-ties'); const v = await actorIn(t.organizationId, 'viewer');
    const same = new Date(Date.now() - 3_600_000);
    await seed(t, 5, () => ({ occurredAt: same }));
    const ids = new Set<string>(); let cursor: string | null = null;
    do {
      const r: any = await get(`/orgs/${t.organizationId}/deployments?limit=2${cursor ? `&cursor=${cursor}` : ''}`, v.session);
      r.json.items.forEach((x: any) => ids.add(x.id));
      cursor = r.json.nextCursor;
    } while (cursor);
    expect(ids.size).toBe(5);
  });

  it('filters: project, environment, service, release, status, from, to (combined and alone)', async () => {
    const t = await tenant('depapi-filter'); const v = await actorIn(t.organizationId, 'viewer');
    const A = await service(t, 'svc-a');
    const stg = uuidv7();
    await ownerQuery(t.organizationId, `INSERT INTO environments (id, organization_id, project_id, name) VALUES ($1,$2,$3,'staging')`, [stg, t.organizationId, t.projectId]);
    const base = Date.now() - 5 * 3_600_000;
    await seed(t, 6, (i) => ({ release: i < 3 ? 'v1' : 'v2', status: ['started', 'succeeded', 'failed', 'rolled_back', 'succeeded', 'failed'][i]!, serviceId: i % 2 === 0 ? A : null, environmentId: i === 5 ? stg : t.environmentId }), base);
    const q = async (qs: string) => (await get(`/orgs/${t.organizationId}/deployments?${qs}`, v.session));
    const rel = (r: any) => r.json.items.map((x: any) => x.status + ':' + x.release);
    expect((await q(`project=${t.projectId}`)).json.items).toHaveLength(6);
    expect((await q(`environment=${stg}`)).json.items).toHaveLength(1);
    expect((await q(`environment=${t.environmentId}`)).json.items).toHaveLength(5);
    expect((await q(`service=${A}`)).json.items).toHaveLength(3);
    expect(rel(await q('release=v2'))).toEqual(['failed:v2', 'succeeded:v2', 'rolled_back:v2']);
    expect(rel(await q('status=failed'))).toEqual(['failed:v2', 'failed:v1']);
    expect(rel(await q(`status=failed&release=v1&service=${A}`))).toEqual(['failed:v1']);
    const from = new Date(base + 2 * MIN).toISOString(); const to = new Date(base + 4 * MIN).toISOString();
    expect((await q(`from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}`)).json.items.map((x: any) => x.occurredAt)).toEqual([new Date(base + 4 * MIN).toISOString(), new Date(base + 3 * MIN).toISOString(), new Date(base + 2 * MIN).toISOString()]);
    const first = (await q(`release=v1`)).json.items.at(-1);
    expect(first).toMatchObject({ release: 'v1', status: 'started', service: 'svc-a', environment: 'production', projectId: t.projectId, serviceId: A, flags: [] });
    expect((await q('release=nope')).json.items).toEqual([]);
  });

  it('project, environment and service ids are validated against the organization first: foreign, unknown or malformed ids are 404; bad status, time and cursor are 400', async () => {
    const t = await tenant('depapi-val'); const other = await tenant('depapi-val-other'); const v = await actorIn(t.organizationId, 'viewer');
    const foreignSvc = await service(other, 'x');
    const base = `/orgs/${t.organizationId}/deployments`;
    for (const qs of [`project=${other.projectId}`, `environment=${other.environmentId}`, `service=${foreignSvc}`, `project=${uuidv7()}`, `environment=${uuidv7()}`, `service=${uuidv7()}`, 'project=not-a-uuid', 'environment=1', "service='; drop table deployments;--"]) {
      expect((await get(`${base}?${qs}`, v.session)).status, qs).toBe(404);
    }
    expect((await get(`${base}?environment=${t.environmentId}&project=${uuidv7()}`, v.session)).status).toBe(404);
    for (const qs of ['status=exploded', 'from=yesterday', 'to=0x', 'cursor=@@@', `cursor=${Buffer.from('{"t":"x","id":"y"}').toString('base64url')}`]) {
      expect((await get(`${base}?${qs}`, v.session)).status, qs).toBe(400);
    }
    expect((await get(`${base}?release=${'x'.repeat(5000)}`, v.session)).status).toBe(200);
    expect((await get(`${base}?release=%00weird`, v.session)).status).toBeLessThan(500);
  });
});

describe('detail and impact', () => {
  it('detail returns the deployment and an empty linked-incident list; a linked incident appears only through a non-removed deployment link', async () => {
    const t = await tenant('depapi-detail'); const v = await actorIn(t.organizationId, 'viewer');
    const A = await service(t, 'svc-a');
    const [id] = await seed(t, 1, () => ({ serviceId: A, commitSha: 'abcdef1', repository: 'https://github.com/acme/x', previousRelease: 'v0', url: 'https://ci.example.com/1' }));
    const empty = await get(`/orgs/${t.organizationId}/deployments/${id}`, v.session);
    expect(empty.status).toBe(200);
    expect(empty.json).toMatchObject({ deployment: { id, service: 'svc-a', environment: 'production', commitSha: 'abcdef1', repository: 'https://github.com/acme/x', previousRelease: 'v0', url: 'https://ci.example.com/1' }, linkedIncidents: [] });
    const inc = uuidv7(); const linkOk = uuidv7(); const incOld = uuidv7();
    await ownerQuery(t.organizationId, `INSERT INTO incident_counters (organization_id, last_number) VALUES ($1, 2) ON CONFLICT DO NOTHING`, [t.organizationId]);
    for (const [iid, num] of [[inc, 1], [incOld, 2]] as const) {
      await ownerQuery(t.organizationId, `INSERT INTO incidents (id, organization_id, project_id, environment_id, number, title, severity, created_by_type, correlation_key) VALUES ($1,$2,$3,$4,$5,$6,'high','rule',$7)`, [iid, t.organizationId, t.projectId, t.environmentId, num, `Incident ${num}`, `k:${iid}`]);
    }
    await ownerQuery(t.organizationId, `INSERT INTO incident_links (id, organization_id, incident_id, kind, ref_id, reason, correlator, evidence, added_by_type) VALUES ($1,$2,$3,'deployment',$4,'deployment_window','deployment-window','{}'::jsonb,'system')`, [linkOk, t.organizationId, inc, id]);
    await ownerQuery(t.organizationId, `INSERT INTO incident_links (id, organization_id, incident_id, kind, ref_id, reason, correlator, evidence, added_by_type, removed_at) VALUES ($1,$2,$3,'deployment',$4,'deployment_window','deployment-window','{}'::jsonb,'system', now())`, [uuidv7(), t.organizationId, incOld, id]);
    const linked = await get(`/orgs/${t.organizationId}/deployments/${id}`, v.session);
    expect(linked.json.linkedIncidents).toEqual([{ id: inc, number: 1, title: 'Incident 1', status: 'triggered', severity: 'high', reason: 'deployment_window', linkedAt: expect.any(String) }]);
  });

  it('impact: default window 30, window 5..120 accepted, anything else is 400, unknown or malformed ids are 404, response states windows and the association disclaimer', async () => {
    const t = await tenant('depapi-impact'); const v = await actorIn(t.organizationId, 'viewer');
    const [id] = await seed(t, 1, () => ({ release: 'v5', previousRelease: 'v4' }));
    const base = `/orgs/${t.organizationId}/deployments`;
    const d = await get(`${base}/${id}/impact`, v.session);
    expect(d.status).toBe(200);
    expect(d.json).toMatchObject({ deploymentId: id, windowMinutes: 30, eventsExpired: false, errorBefore: 0, errorAfter: 0, newGroups: [], regressedGroups: [], note: 'Association by time and release, not causation.' });
    for (const w of [5, 120]) expect((await get(`${base}/${id}/impact?window_minutes=${w}`, v.session)).json.windowMinutes).toBe(w);
    for (const w of ['4', '121', '0', '-5', 'abc', '30.5', 'NaN']) expect((await get(`${base}/${id}/impact?window_minutes=${w}`, v.session)).status, w).toBe(400);
    expect((await get(`${base}/${uuidv7()}/impact`, v.session)).status).toBe(404);
    expect((await get(`${base}/not-a-uuid/impact`, v.session)).status).toBe(404);
  });

  it('no 5xx for random ids, garbage paths and hostile query strings on any of the three routes', async () => {
    const t = await tenant('depapi-garbage'); const v = await actorIn(t.organizationId, 'viewer');
    const base = `/orgs/${t.organizationId}/deployments`;
    const paths = [base, `${base}/${uuidv7()}`, `${base}/${uuidv7()}/impact`, `${base}/%00`, `${base}/${'a'.repeat(3000)}`, `${base}/${uuidv7()}/impact?window_minutes=${'9'.repeat(400)}`,
      `${base}?limit=-1`, `${base}?limit=1e9`, `${base}?project[]=a&project[]=b`, `${base}?status[a]=b`, `${base}?cursor=${'A'.repeat(4000)}`, `${base}?from=${'1'.repeat(300)}`, `${base}?release=%E0%A4%A`];
    for (const p of paths) expect((await get(p, v.session)).status, p).toBeLessThan(500);
  });
});
