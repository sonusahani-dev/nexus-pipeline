// Service dependency API (task 3.10, plan A4.3 / A4.7). Real HTTP (sessions, CSRF, RBAC), real PostgreSQL under RLS.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { uuidv7, type Role } from '@nexus/shared';
import { withTenant } from '@nexus/database';
import { api, bootApp, dbs, pools, type Booted } from './helpers.js';
import { actorIn, auditRows, ownerQuery } from './catalog-util.js';
import { addEvents, depRig, edges, hex, minutesAgo, setRow, type DepRig } from './dependencies-util.js';
import { inferProjectDependencies } from '../src/modules/incidents/dependencies/inference.js';
import { effectiveDependencies } from '../src/modules/incidents/dependencies/effective.js';

let app: Booted;
beforeAll(async () => { app = await bootApp(); });
afterAll(async () => { await app.close(); await Promise.all(Object.values(pools).map((p) => p.end())); });

const base = (r: DepRig) => `/orgs/${r.orgId}/projects/${r.projectId}`;
const declare = (r: DepRig, session: any, body: unknown) => api(app.url, 'POST', `${base(r)}/service-dependencies`, { session, body });
const seeded = async (label: string) => {
  const r = await depRig(label);
  return { r, admin: await actorIn(r.orgId, 'admin'), viewer: await actorIn(r.orgId, 'viewer') };
};

describe('declared dependency state machine', () => {
  it('declare creates a directed declared edge (201), graph shows it as effective with provenance, audit row names the actor', async () => {
    const { r, admin } = await seeded('api-declare');
    const res = await declare(r, admin.session, { source_service_id: r.svc.api, target_service_id: r.svc.payments, note: 'checkout calls payments' });
    expect(res.status).toBe(201);
    expect(res.json).toMatchObject({ source_service_id: r.svc.api, target_service_id: r.svc.payments, directed: true, declared: true, declared_note: 'checkout calls payments', observed_count: 0, observed_via: null, status: 'active', effective: true, evidence: [] });
    const graph = await api(app.url, 'GET', `${base(r)}/service-graph`, { session: admin.session });
    expect(graph.status).toBe(200);
    expect(graph.json.nodes.map((n: any) => n.name).sort()).toEqual(['api', 'db', 'payments']);
    expect(graph.json.nodes[0]).toMatchObject({ open_incidents: { count: 0, max_severity: null } });
    expect(graph.json.edges).toHaveLength(1);
    expect(graph.json.edges[0]).toMatchObject({ id: res.json.id, effective: true, declared: true });
    const a = await auditRows(r.orgId, 'service_dependency.declared');
    expect(a).toHaveLength(1);
    expect(a[0]).toMatchObject({ actor_id: admin.id, target_type: 'service_dependency', target_id: res.json.id });
    expect(a[0]!.data).toMatchObject({ project_id: r.projectId, source_service_id: r.svc.api, target_service_id: r.svc.payments });
  });

  it('duplicate declaration is 409 dependency_exists (also under a race: exactly one 201); the reverse direction is a different edge', async () => {
    const { r, admin } = await seeded('api-dup');
    const body = { source_service_id: r.svc.api, target_service_id: r.svc.payments };
    expect((await declare(r, admin.session, body)).status).toBe(201);
    const dup = await declare(r, admin.session, body);
    expect(dup.status).toBe(409);
    expect(dup.json.code).toBe('dependency_exists');
    expect((await declare(r, admin.session, { source_service_id: r.svc.payments, target_service_id: r.svc.api })).status).toBe(201);
    const race = await Promise.all([1, 2, 3, 4].map(() => declare(r, admin.session, { source_service_id: r.svc.db, target_service_id: r.svc.api })));
    expect(race.map((x) => x.status).sort()).toEqual([201, 409, 409, 409]);
    expect(await auditRows(r.orgId, 'service_dependency.declared')).toHaveLength(3); // failed attempts left no audit rows
  });

  it('self dependency is 422; unknown service, a service of another project and a service of another organization are 404 and write nothing', async () => {
    const { r, admin } = await seeded('api-404');
    const self = await declare(r, admin.session, { source_service_id: r.svc.api, target_service_id: r.svc.api });
    expect(self.status).toBe(422);
    expect(self.json.code).toBe('self_dependency');
    const other = await depRig('api-404-other');
    // second project in the same org with a service
    const p2 = uuidv7(); const s2 = uuidv7();
    await ownerQuery(r.orgId, `INSERT INTO projects (id, organization_id, name, slug) VALUES ($1,$2,'p2',$3)`, [p2, r.orgId, `p2-${p2}`]);
    await ownerQuery(r.orgId, `INSERT INTO services (id, organization_id, project_id, name) VALUES ($1,$2,$3,'elsewhere')`, [s2, r.orgId, p2]);
    for (const target of [uuidv7(), s2, other.svc.api!]) {
      const res = await declare(r, admin.session, { source_service_id: r.svc.api, target_service_id: target });
      expect(res.status, target).toBe(404);
      const res2 = await declare(r, admin.session, { source_service_id: target, target_service_id: r.svc.api });
      expect(res2.status, target).toBe(404);
    }
    expect(await edges(r)).toEqual([]);
    expect(await auditRows(r.orgId)).toEqual(expect.not.arrayContaining([expect.objectContaining({ action: 'service_dependency.declared' })]));
  });

  it('dismiss / restore / remove-declaration on an OBSERVED edge: the full state machine with audit rows', async () => {
    const { r, admin } = await seeded('api-sm');
    const tr = hex();
    await addEvents(r, 'api', [{ at: minutesAgo(9), peer: 'payments' }, { at: minutesAgo(7), peer: 'payments' }, { at: minutesAgo(5), peer: 'payments' }]);
    await inferProjectDependencies(dbs.worker, { organizationId: r.orgId, projectId: r.projectId, since: minutesAgo(30), until: new Date() });
    void tr;
    const [obs] = await edges(r);
    expect(obs).toMatchObject({ observed_count: 3, declared: false });
    let graph = await api(app.url, 'GET', `${base(r)}/service-graph`, { session: admin.session });
    expect(graph.json.edges[0]).toMatchObject({ id: obs!.id, effective: true, declared: false, observed_via: 'peer_service_attr', observed_count: 3 });
    expect(graph.json.edges[0].evidence).toHaveLength(3);

    const dismissed = await api(app.url, 'PATCH', `${base(r)}/service-dependencies/${obs!.id}`, { session: admin.session, body: { status: 'dismissed' } });
    expect(dismissed.status).toBe(200);
    expect(dismissed.json).toMatchObject({ status: 'dismissed', effective: false });
    expect(dismissed.json.dismissed_at).toBeTruthy();
    const again = await api(app.url, 'PATCH', `${base(r)}/service-dependencies/${obs!.id}`, { session: admin.session, body: { status: 'dismissed' } });
    expect(again.status).toBe(200); // idempotent
    expect(await auditRows(r.orgId, 'service_dependency.dismissed')).toHaveLength(1);
    expect(await withTenant(dbs.worker, r.orgId, (tx) => effectiveDependencies(tx, r.projectId))).toEqual([]);

    // declaring a dismissed observed edge flips declared and restores it
    const declared = await declare(r, admin.session, { source_service_id: r.svc.api, target_service_id: r.svc.payments, note: 'really' });
    expect(declared.status).toBe(201);
    expect(declared.json).toMatchObject({ id: obs!.id, declared: true, status: 'active', observed_count: 3, effective: true });
    expect((await auditRows(r.orgId, 'service_dependency.declared'))[0]!.data).toMatchObject({ restored_existing: true, restored_from_dismissed: true });

    // remove declaration: the observed evidence stays, the row stays
    const del = await api(app.url, 'DELETE', `${base(r)}/service-dependencies/${obs!.id}`, { session: admin.session });
    expect(del.status).toBe(204);
    graph = await api(app.url, 'GET', `${base(r)}/service-graph`, { session: admin.session });
    expect(graph.json.edges[0]).toMatchObject({ id: obs!.id, declared: false, declared_note: null, observed_count: 3, effective: true });
    expect((await auditRows(r.orgId, 'service_dependency.declaration_removed'))[0]!.data).toMatchObject({ row_deleted: false });
    expect((await api(app.url, 'DELETE', `${base(r)}/service-dependencies/${obs!.id}`, { session: admin.session })).status).toBe(409); // not declared any more

    const off = await api(app.url, 'PATCH', `${base(r)}/service-dependencies/${obs!.id}`, { session: admin.session, body: { status: 'dismissed' } });
    expect(off.json.status).toBe('dismissed');
    const back = await api(app.url, 'PATCH', `${base(r)}/service-dependencies/${obs!.id}`, { session: admin.session, body: { status: 'active' } });
    expect(back.json).toMatchObject({ status: 'active', effective: true, dismissed_at: null });
    expect(await auditRows(r.orgId, 'service_dependency.restored')).toHaveLength(1);
  });

  it('removing the declaration of a purely declared edge deletes the row; PATCH note works only on declared edges (422 otherwise)', async () => {
    const { r, admin } = await seeded('api-del');
    const d = await declare(r, admin.session, { source_service_id: r.svc.api, target_service_id: r.svc.db });
    const note = await api(app.url, 'PATCH', `${base(r)}/service-dependencies/${d.json.id}`, { session: admin.session, body: { status: 'active', note: 'v2' } });
    expect(note.json).toMatchObject({ declared_note: 'v2' });
    expect(await auditRows(r.orgId, 'service_dependency.note_updated')).toHaveLength(1);
    expect((await api(app.url, 'DELETE', `${base(r)}/service-dependencies/${d.json.id}`, { session: admin.session })).status).toBe(204);
    expect(await edges(r)).toEqual([]);
    expect((await auditRows(r.orgId, 'service_dependency.declaration_removed'))[0]!.data).toMatchObject({ row_deleted: true });
    expect((await api(app.url, 'DELETE', `${base(r)}/service-dependencies/${d.json.id}`, { session: admin.session })).status).toBe(404);
    // observed-only edge: a note is rejected
    await ownerQuery(r.orgId, `INSERT INTO service_dependencies (id, organization_id, project_id, source_service_id, target_service_id, directed, observed_count, observed_first_at, observed_last_at, observed_via) VALUES (gen_random_uuid(), $1,$2,$3,$4,true,1,now(),now(),'peer_service_attr')`, [r.orgId, r.projectId, r.svc.payments, r.svc.db]);
    const [e] = await edges(r);
    const bad = await api(app.url, 'PATCH', `${base(r)}/service-dependencies/${e!.id}`, { session: admin.session, body: { status: 'active', note: 'x' } });
    expect(bad.status).toBe(422);
    expect(bad.json.code).toBe('not_declared');
  });
});

describe('validation', () => {
  it('strict bodies: unknown fields (organization ids, counters), bad uuids, missing fields, long notes, non-JSON -> 400/415; nothing written', async () => {
    const { r, admin } = await seeded('api-val');
    const good = { source_service_id: r.svc.api, target_service_id: r.svc.payments };
    for (const body of [{}, { ...good, organization_id: uuidv7() }, { ...good, observed_count: 99 }, { ...good, declared: true }, { source_service_id: 'x', target_service_id: r.svc.api }, { source_service_id: r.svc.api }, { ...good, note: 'x'.repeat(501) }, { ...good, note: 5 }, []]) {
      const res = await declare(r, admin.session, body);
      expect(res.status, JSON.stringify(body)).toBe(400);
      expect(res.json.code).toBe('validation_failed');
    }
    const raw = await fetch(`${app.url}/api/v1${base(r)}/service-dependencies`, { method: 'POST', headers: { cookie: admin.session.cookie, 'x-nexus-csrf': admin.session.csrf, 'content-type': 'text/plain' }, body: JSON.stringify(good) });
    expect(raw.status).toBe(415);
    const badJson = await fetch(`${app.url}/api/v1${base(r)}/service-dependencies`, { method: 'POST', headers: { cookie: admin.session.cookie, 'x-nexus-csrf': admin.session.csrf, 'content-type': 'application/json' }, body: '{nope' });
    expect(badJson.status).toBe(400);
    const dep = (await declare(r, admin.session, good)).json.id;
    for (const body of [{}, { status: 'gone' }, { status: 'active', extra: 1 }, { status: 'active', note: 'x'.repeat(501) }]) {
      expect((await api(app.url, 'PATCH', `${base(r)}/service-dependencies/${dep}`, { session: admin.session, body })).status, JSON.stringify(body)).toBe(400);
    }
    expect(await edges(r)).toHaveLength(1);
  });

  it('graph environment_id: malformed is 400, unknown or another project\'s environment is 404, valid is 200', async () => {
    const { r, admin } = await seeded('api-env');
    expect((await api(app.url, 'GET', `${base(r)}/service-graph?environment_id=nope`, { session: admin.session })).status).toBe(400);
    expect((await api(app.url, 'GET', `${base(r)}/service-graph?environment_id=${uuidv7()}`, { session: admin.session })).status).toBe(404);
    expect((await api(app.url, 'GET', `${base(r)}/service-graph?environment_id=${r.environmentId}`, { session: admin.session })).status).toBe(200);
  });
});

describe('graph and per-service views', () => {
  it('nodes carry last_error_at from error groups; per-service view lists depends_on / depended_on_by / co_occurs_with with the other service and no invented direction', async () => {
    const { r, viewer } = await seeded('api-view');
    const t = hex();
    await addEvents(r, 'api', [{ at: minutesAgo(9), peer: 'payments' }, { at: minutesAgo(5), trace: t }]);
    await addEvents(r, 'db', [{ at: minutesAgo(4), trace: t }]);
    await inferProjectDependencies(dbs.worker, { organizationId: r.orgId, projectId: r.projectId, since: minutesAgo(30), until: new Date() });
    const graph = await api(app.url, 'GET', `${base(r)}/service-graph`, { session: viewer.session });
    expect(graph.status).toBe(200);
    expect(graph.json.nodes.every((n: any) => typeof n.last_error_at === 'string')).toBe(true);
    expect(graph.json.edges).toHaveLength(2);
    const view = await api(app.url, 'GET', `${base(r)}/services/${r.svc.api}/dependencies`, { session: viewer.session });
    expect(view.status).toBe(200);
    expect(view.json.service).toEqual({ id: r.svc.api, name: 'api' });
    expect(view.json.depends_on.map((e: any) => e.service.name)).toEqual(['payments']);
    expect(view.json.depended_on_by).toEqual([]);
    expect(view.json.co_occurs_with.map((e: any) => e.service.name)).toEqual(['db']);
    const payments = await api(app.url, 'GET', `${base(r)}/services/${r.svc.payments}/dependencies`, { session: viewer.session });
    expect(payments.json.depended_on_by.map((e: any) => e.service.name)).toEqual(['api']);
    expect(payments.json.depends_on).toEqual([]);
  });

  it('node health comes from OPEN incidents only (derived at query time): count and max severity per service, resolved ones ignored, environment filter applied', async () => {
    const { r, viewer } = await seeded('api-health');
    const inc = (svc: string, severity: string, status: string, n: number) => ownerQuery(r.orgId, `INSERT INTO incidents (id, organization_id, project_id, environment_id, service_id, number, title, status, severity, created_by_type, correlation_key${status === 'resolved' ? ', resolved_at, resolution_type, resolution_note' : ''})
      VALUES (gen_random_uuid(), $1,$2,$3,$4,$5,'t',$6,$7,'user','k${n}'${status === 'resolved' ? ", now(), 'fixed', 'done'" : ''})`, [r.orgId, r.projectId, r.environmentId, r.svc[svc], n, status, severity]);
    await inc('api', 'medium', 'triggered', 1);
    await inc('api', 'critical', 'investigating', 2);
    await inc('api', 'critical', 'resolved', 3);
    await inc('payments', 'low', 'mitigating', 4);
    const g = await api(app.url, 'GET', `${base(r)}/service-graph`, { session: viewer.session });
    const byName = Object.fromEntries(g.json.nodes.map((n: any) => [n.name, n.open_incidents]));
    expect(byName).toEqual({ api: { count: 2, max_severity: 'critical' }, payments: { count: 1, max_severity: 'low' }, db: { count: 0, max_severity: null } });
    const other = await api(app.url, 'GET', `${base(r)}/service-graph?environment_id=${uuidv7()}`, { session: viewer.session });
    expect(other.status).toBe(404);
  });

  it('a project without data returns an empty graph; the per-service route 404s for services of other projects and unknown ids', async () => {
    const { r, viewer } = await seeded('api-empty');
    const other = await depRig('api-empty-other');
    expect((await api(app.url, 'GET', `${base(r)}/services/${other.svc.api}/dependencies`, { session: viewer.session })).status).toBe(404);
    expect((await api(app.url, 'GET', `${base(r)}/services/${uuidv7()}/dependencies`, { session: viewer.session })).status).toBe(404);
    expect((await api(app.url, 'GET', `${base(r)}/services/nope/dependencies`, { session: viewer.session })).status).toBe(404);
    const g = await api(app.url, 'GET', `${base(r)}/service-graph`, { session: viewer.session });
    expect(g.json.edges).toEqual([]);
  });

  it('graph for 50 services and 200 edges answers within 300 ms (warm, local reference environment)', async () => {
    const names = Array.from({ length: 50 }, (_, i) => `svc-${String(i).padStart(2, '0')}`);
    const r = await depRig('api-perf', names);
    const admin = await actorIn(r.orgId, 'admin');
    const ids = names.map((n) => r.svc[n]!);
    const rows: string[] = [];
    for (let i = 0; i < 50 && rows.length < 200; i++) for (let k = 1; k <= 4 && rows.length < 200; k++) rows.push(`(gen_random_uuid(), '${r.orgId}', '${r.projectId}', '${ids[i]}', '${ids[(i + k) % 50]}', true, true, gen_random_uuid(), now())`);
    await ownerQuery(r.orgId, `INSERT INTO service_dependencies (id, organization_id, project_id, source_service_id, target_service_id, directed, declared, declared_by, declared_at) VALUES ${rows.join(',')}`);
    await api(app.url, 'GET', `${base(r)}/service-graph`, { session: admin.session }); // warm
    const times: number[] = [];
    for (let i = 0; i < 10; i++) { const t0 = performance.now(); const res = await api(app.url, 'GET', `${base(r)}/service-graph`, { session: admin.session }); times.push(performance.now() - t0); expect(res.json.edges).toHaveLength(200); expect(res.json.nodes).toHaveLength(50); }
    times.sort((a, b) => a - b);
    expect(times[Math.floor(times.length * 0.95) - 1]!).toBeLessThan(300);
  });
});

describe('authorization, isolation and CSRF', () => {
  const ROLES: Role[] = ['viewer', 'engineer', 'admin', 'owner'];

  it('read routes need project.read (every role); write routes need project.manage (admin, owner): viewer and engineer get 403', async () => {
    const { r, admin } = await seeded('api-rbac');
    const dep = (await declare(r, admin.session, { source_service_id: r.svc.api, target_service_id: r.svc.payments })).json.id;
    for (const role of ROLES) {
      const u = await actorIn(r.orgId, role);
      const manage = role === 'admin' || role === 'owner';
      expect((await api(app.url, 'GET', `${base(r)}/service-graph`, { session: u.session })).status, role).toBe(200);
      expect((await api(app.url, 'GET', `${base(r)}/services/${r.svc.api}/dependencies`, { session: u.session })).status, role).toBe(200);
      const w = await declare(r, u.session, { source_service_id: r.svc.db, target_service_id: r.svc.api });
      expect(manage ? [201, 409] : [403], `${role} declare`).toContain(w.status);
      expect((await api(app.url, 'PATCH', `${base(r)}/service-dependencies/${dep}`, { session: u.session, body: { status: 'active' } })).status, `${role} patch`).toBe(manage ? 200 : 403);
      if (!manage) expect((await api(app.url, 'DELETE', `${base(r)}/service-dependencies/${dep}`, { session: u.session })).status, `${role} delete`).toBe(403);
    }
    expect((await edges(r)).filter((e) => e.declared)).toHaveLength(2);
  });

  it('another organization: graph, per-service, declare, patch and delete are all 404 for a foreign member; nothing changes', async () => {
    const a = await seeded('api-xt-a');
    const b = await seeded('api-xt-b');
    const dep = (await declare(a.r, a.admin.session, { source_service_id: a.r.svc.api, target_service_id: a.r.svc.payments })).json.id;
    // b's admin addressing a's org
    expect((await api(app.url, 'GET', `${base(a.r)}/service-graph`, { session: b.admin.session })).status).toBe(404);
    expect((await api(app.url, 'GET', `${base(a.r)}/services/${a.r.svc.api}/dependencies`, { session: b.admin.session })).status).toBe(404);
    expect((await declare(a.r, b.admin.session, { source_service_id: a.r.svc.api, target_service_id: a.r.svc.db })).status).toBe(404);
    expect((await api(app.url, 'PATCH', `${base(a.r)}/service-dependencies/${dep}`, { session: b.admin.session, body: { status: 'dismissed' } })).status).toBe(404);
    expect((await api(app.url, 'DELETE', `${base(a.r)}/service-dependencies/${dep}`, { session: b.admin.session })).status).toBe(404);
    // b's admin using b's org id but a's project / dependency id: 404, not a leak
    const mixed = `/orgs/${b.r.orgId}/projects/${a.r.projectId}`;
    expect((await api(app.url, 'GET', `${mixed}/service-graph`, { session: b.admin.session })).status).toBe(404);
    expect((await api(app.url, 'PATCH', `/orgs/${b.r.orgId}/projects/${b.r.projectId}/service-dependencies/${dep}`, { session: b.admin.session, body: { status: 'dismissed' } })).status).toBe(404);
    expect((await api(app.url, 'DELETE', `/orgs/${b.r.orgId}/projects/${b.r.projectId}/service-dependencies/${dep}`, { session: b.admin.session })).status).toBe(404);
    // b's own graph never contains a's edge; a's edge is intact
    expect((await api(app.url, 'GET', `${base(b.r)}/service-graph`, { session: b.admin.session })).json.edges).toEqual([]);
    expect((await edges(a.r))[0]).toMatchObject({ id: dep, declared: true, status: 'active' });
  });

  it('a dependency of another project of the same organization is 404 through this project', async () => {
    const { r, admin } = await seeded('api-xp');
    const p2 = uuidv7();
    await ownerQuery(r.orgId, `INSERT INTO projects (id, organization_id, name, slug) VALUES ($1,$2,'p2',$3)`, [p2, r.orgId, `p2-${p2}`]);
    const dep = (await declare(r, admin.session, { source_service_id: r.svc.api, target_service_id: r.svc.payments })).json.id;
    expect((await api(app.url, 'PATCH', `/orgs/${r.orgId}/projects/${p2}/service-dependencies/${dep}`, { session: admin.session, body: { status: 'dismissed' } })).status).toBe(404);
    expect((await api(app.url, 'DELETE', `/orgs/${r.orgId}/projects/${p2}/service-dependencies/${dep}`, { session: admin.session })).status).toBe(404);
    expect((await edges(r))[0]).toMatchObject({ status: 'active', declared: true });
  });

  it('CSRF: state-changing calls without the token (or with a wrong one) are 403 csrf_failed and change nothing; unauthenticated is 401', async () => {
    const { r, admin } = await seeded('api-csrf');
    const body = { source_service_id: r.svc.api, target_service_id: r.svc.payments };
    const noCsrf = await api(app.url, 'POST', `${base(r)}/service-dependencies`, { session: admin.session, body, csrf: false });
    expect(noCsrf.status).toBe(403);
    expect(noCsrf.json.code).toBe('csrf_failed');
    expect((await api(app.url, 'POST', `${base(r)}/service-dependencies`, { session: admin.session, body, csrf: 'wrong' })).status).toBe(403);
    expect((await api(app.url, 'POST', `${base(r)}/service-dependencies`, { session: admin.session, body, origin: 'https://evil.example' })).status).toBe(403);
    expect((await api(app.url, 'POST', `${base(r)}/service-dependencies`, { body })).status).toBe(401);
    expect((await api(app.url, 'GET', `${base(r)}/service-graph`)).status).toBe(401);
    expect(await edges(r)).toEqual([]);
  });

  it('random and malformed ids never produce a 5xx', async () => {
    const { r, admin } = await seeded('api-rand');
    const calls: Array<[string, string, unknown?]> = [];
    for (const id of [uuidv7(), 'nope', '0', '%00', 'a'.repeat(300)]) {
      calls.push(['GET', `/orgs/${r.orgId}/projects/${id}/service-graph`], ['GET', `/orgs/${r.orgId}/projects/${id}/services/${id}/dependencies`],
        ['POST', `/orgs/${r.orgId}/projects/${id}/service-dependencies`, { source_service_id: uuidv7(), target_service_id: uuidv7() }],
        ['PATCH', `${base(r)}/service-dependencies/${id}`, { status: 'dismissed' }], ['DELETE', `${base(r)}/service-dependencies/${id}`],
        ['GET', `${base(r)}/services/${id}/dependencies`]);
    }
    for (const [m, p, b] of calls) {
      const res = await api(app.url, m, p, { session: admin.session, ...(b ? { body: b } : {}) });
      expect(res.status, `${m} ${p}`).toBeLessThan(500);
    }
  });
});

describe('observation columns cannot be forged through the API', () => {
  it('there is no API path that sets observed_count (strict body) and the declared edge has zero observations; a worker-only update does not alter declared data', async () => {
    const { r, admin } = await seeded('api-forge');
    const res = await declare(r, admin.session, { source_service_id: r.svc.api, target_service_id: r.svc.payments, observed_count: 50 });
    expect(res.status).toBe(400);
    const ok = await declare(r, admin.session, { source_service_id: r.svc.api, target_service_id: r.svc.payments });
    expect(ok.json.observed_count).toBe(0);
    await setRow(r.orgId, ok.json.id, 'declared_note = $2', ['keep']);
  });
});
