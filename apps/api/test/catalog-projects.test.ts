// Catalog management: projects + environments. Real HTTP (sessions, CSRF, RBAC), real PostgreSQL under RLS.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { uuidv7, type Role } from '@nexus/shared';
import { api, bootApp, pools, tenant, type Booted } from './helpers.js';
import { actorIn, auditRows, ownerQuery } from './catalog-util.js';

let app: Booted;
beforeAll(async () => { app = await bootApp(); });
afterAll(async () => { await app.close(); await Promise.all(Object.values(pools).map((p) => p.end())); });

const audit = auditRows;
const slug = () => `p-${uuidv7().slice(-10)}`;
const ROLES: Role[] = ['viewer', 'engineer', 'admin', 'owner'];

describe('projects: create / list / get / update / archive', () => {
  it('create makes the project and its three environments in one transaction, with an audit row naming the actor', async () => {
    const t = await tenant('proj1');
    const admin = await actorIn(t.organizationId, 'admin');
    const s = slug();
    const r = await api(app.url, 'POST', `/orgs/${t.organizationId}/projects`, { session: admin.session, body: { name: 'Checkout API', slug: s } });
    expect(r.status).toBe(201);
    expect(r.json).toMatchObject({ name: 'Checkout API', slug: s, archivedAt: null });
    expect(r.json.environments.map((e: any) => e.name)).toEqual(['production', 'staging', 'development']);
    const envRows = await ownerQuery(t.organizationId, 'SELECT name FROM environments WHERE project_id = $1', [r.json.id]);
    expect(envRows.rows.map((x) => x.name).sort()).toEqual(['development', 'production', 'staging']);
    const a = await audit(t.organizationId, 'project.created');
    expect(a).toHaveLength(1);
    expect(a[0]).toMatchObject({ actor_id: admin.id, target_id: r.json.id });
    const got = await api(app.url, 'GET', `/orgs/${t.organizationId}/projects/${r.json.id}`, { session: admin.session });
    expect(got.status).toBe(200);
    expect(got.json.id).toBe(r.json.id);
  });

  it('slug is derived from the name when omitted; duplicates are 409 (also under a race); same slug in another org is fine', async () => {
    const a = await tenant('slugA');
    const b = await tenant('slugB');
    const ua = await actorIn(a.organizationId, 'owner');
    const ub = await actorIn(b.organizationId, 'owner');
    const r1 = await api(app.url, 'POST', `/orgs/${a.organizationId}/projects`, { session: ua.session, body: { name: 'My Cool App!' } });
    expect(r1.status).toBe(201);
    expect(r1.json.slug).toBe('my-cool-app');
    const dup = await api(app.url, 'POST', `/orgs/${a.organizationId}/projects`, { session: ua.session, body: { name: 'Other', slug: 'my-cool-app' } });
    expect(dup.status).toBe(409);
    expect(dup.json.code).toBe('slug_taken');
    const race = await Promise.all([1, 2, 3].map(() => api(app.url, 'POST', `/orgs/${a.organizationId}/projects`, { session: ua.session, body: { name: 'Race', slug: 'race-slug' } })));
    expect(race.map((x) => x.status).sort()).toEqual([201, 409, 409]);
    expect((await api(app.url, 'POST', `/orgs/${b.organizationId}/projects`, { session: ub.session, body: { name: 'x', slug: 'my-cool-app' } })).status).toBe(201);
    // failed creations left no audit rows behind
    expect(await audit(a.organizationId, 'project.created')).toHaveLength(2);
  });

  it('validation: unknown fields, bad slug, empty/oversized name, non-JSON are rejected with 400/415', async () => {
    const t = await tenant('val');
    const u = await actorIn(t.organizationId, 'admin');
    const base = `/orgs/${t.organizationId}/projects`;
    for (const body of [{ name: 'a', organizationId: uuidv7() }, { name: 'a', slug: 'Bad Slug' }, { name: '' }, { name: 'x'.repeat(101) }, {}, { name: 5 }]) {
      const r = await api(app.url, 'POST', base, { session: u.session, body });
      expect(r.status, JSON.stringify(body)).toBe(400);
      expect(r.json.code).toBe('validation_failed');
    }
    const bad = await fetch(`${app.url}/api/v1${base}`, { method: 'POST', headers: { cookie: u.session.cookie, 'x-nexus-csrf': u.session.csrf, 'content-type': 'application/json' }, body: '{nope' });
    expect(bad.status).toBe(400);
    const txt = await fetch(`${app.url}/api/v1${base}`, { method: 'POST', headers: { cookie: u.session.cookie, 'x-nexus-csrf': u.session.csrf, 'content-type': 'text/plain' }, body: '{"name":"a"}' });
    expect(txt.status).toBe(415);
  });

  it('update changes name/slug with an audit row; archive is idempotent, audited once, and freezes the project', async () => {
    const t = await tenant('upd');
    const u = await actorIn(t.organizationId, 'admin');
    const p = (await api(app.url, 'POST', `/orgs/${t.organizationId}/projects`, { session: u.session, body: { name: 'Old', slug: slug() } })).json;
    const other = (await api(app.url, 'POST', `/orgs/${t.organizationId}/projects`, { session: u.session, body: { name: 'Other', slug: 'taken-slug' } })).json;
    const path = `/orgs/${t.organizationId}/projects/${p.id}`;
    const up = await api(app.url, 'PATCH', path, { session: u.session, body: { name: 'New name' } });
    expect(up.status).toBe(200);
    expect(up.json.name).toBe('New name');
    expect((await api(app.url, 'PATCH', path, { session: u.session, body: { slug: 'taken-slug' } })).status).toBe(409);
    expect((await api(app.url, 'PATCH', path, { session: u.session, body: {} })).status).toBe(400);
    expect((await api(app.url, 'PATCH', path, { session: u.session, body: { archivedAt: null } })).status).toBe(400);
    const updates = await audit(t.organizationId, 'project.updated');
    expect(updates).toHaveLength(1);
    expect(updates[0]!.data).toMatchObject({ before: { name: 'Old' }, after: { name: 'New name' } });
    const ar = await api(app.url, 'POST', `${path}/archive`, { session: u.session });
    expect(ar.status).toBe(200);
    expect(ar.json.archivedAt).toBeTruthy();
    const ar2 = await api(app.url, 'POST', `${path}/archive`, { session: u.session });
    expect(ar2.status).toBe(200);
    expect(ar2.json.archivedAt).toBe(ar.json.archivedAt);
    expect(await audit(t.organizationId, 'project.archived')).toHaveLength(1);
    const frozen = await api(app.url, 'PATCH', path, { session: u.session, body: { name: 'nope' } });
    expect(frozen.status).toBe(409);
    expect(frozen.json.code).toBe('project_archived');
    expect(other.id).toBeTruthy();
    const list = await api(app.url, 'GET', `/orgs/${t.organizationId}/projects`, { session: u.session });
    expect(list.json.items.map((x: any) => x.id)).toEqual([other.id, p.id, t.projectId]); // newest first (seeded default last), archived listed with archivedAt
    expect(list.json.items.find((x: any) => x.id === p.id).archivedAt).toBeTruthy();
  });

  it('cursor pagination over projects', async () => {
    const t = await tenant('pg');
    const u = await actorIn(t.organizationId, 'owner');
    for (let i = 0; i < 4; i++) await api(app.url, 'POST', `/orgs/${t.organizationId}/projects`, { session: u.session, body: { name: `P${i}`, slug: `pg-${i}` } });
    const seen: string[] = [];
    let cursor: string | null = null;
    for (let i = 0; i < 10; i++) {
      const r: any = await api(app.url, 'GET', `/orgs/${t.organizationId}/projects?limit=2${cursor ? `&cursor=${cursor}` : ''}`, { session: u.session });
      expect(r.status).toBe(200);
      seen.push(...r.json.items.map((x: any) => x.slug));
      cursor = r.json.nextCursor;
      if (!cursor) break;
    }
    expect(seen).toEqual(['pg-3', 'pg-2', 'pg-1', 'pg-0', 'default']);
    expect((await api(app.url, 'GET', `/orgs/${t.organizationId}/projects?limit=0`, { session: u.session })).status).toBe(400);
    expect((await api(app.url, 'GET', `/orgs/${t.organizationId}/projects?cursor=zzz`, { session: u.session })).status).toBe(400);
  });
});

describe('projects: authorization matrix', () => {
  it('read: every role; manage (create/update/archive): admin and owner only (403 for viewer/engineer); no changes made on 403', async () => {
    const t = await tenant('matrix');
    const owner = await actorIn(t.organizationId, 'owner');
    const target = (await api(app.url, 'POST', `/orgs/${t.organizationId}/projects`, { session: owner.session, body: { name: 'T', slug: 'target' } })).json;
    for (const role of ROLES) {
      const u = await actorIn(t.organizationId, role);
      const mayManage = role === 'admin' || role === 'owner';
      const base = `/orgs/${t.organizationId}/projects`;
      expect((await api(app.url, 'GET', base, { session: u.session })).status, `${role} list`).toBe(200);
      expect((await api(app.url, 'GET', `${base}/${target.id}`, { session: u.session })).status, `${role} get`).toBe(200);
      const c = await api(app.url, 'POST', base, { session: u.session, body: { name: `by ${role}`, slug: `by-${role}` } });
      const p = await api(app.url, 'PATCH', `${base}/${target.id}`, { session: u.session, body: { name: `renamed by ${role}` } });
      expect(c.status, `${role} create`).toBe(mayManage ? 201 : 403);
      expect(p.status, `${role} update`).toBe(mayManage ? 200 : 403);
      if (!mayManage) expect(c.json.code).toBe('forbidden');
    }
    const viewer = await actorIn(t.organizationId, 'viewer');
    const engineer = await actorIn(t.organizationId, 'engineer');
    for (const u of [viewer, engineer]) expect((await api(app.url, 'POST', `/orgs/${t.organizationId}/projects/${target.id}/archive`, { session: u.session })).status).toBe(403);
    const after = await api(app.url, 'GET', `/orgs/${t.organizationId}/projects/${target.id}`, { session: owner.session });
    expect(after.json.archivedAt).toBeNull();
    expect((await ownerQuery(t.organizationId, "SELECT 1 FROM projects WHERE organization_id = $1 AND slug IN ('by-viewer','by-engineer')", [t.organizationId])).rowCount).toBe(0);
  });

  it('unauthenticated 401; CSRF required on every mutation (403 csrf_failed) and wrong origin rejected', async () => {
    const t = await tenant('csrf');
    const u = await actorIn(t.organizationId, 'owner');
    const p = (await api(app.url, 'POST', `/orgs/${t.organizationId}/projects`, { session: u.session, body: { name: 'C', slug: slug() } })).json;
    const base = `/orgs/${t.organizationId}/projects`;
    expect((await api(app.url, 'GET', base)).status).toBe(401);
    expect((await api(app.url, 'POST', base, { body: { name: 'x' } })).status).toBe(401);
    const muts: Array<[string, string, unknown?]> = [['POST', base, { name: 'x', slug: slug() }], ['PATCH', `${base}/${p.id}`, { name: 'x' }], ['POST', `${base}/${p.id}/archive`]];
    for (const [m, path, body] of muts) {
      const noCsrf = await api(app.url, m, path, { session: u.session, ...(body ? { body } : {}), csrf: false });
      expect(noCsrf.status, `${m} ${path} no csrf`).toBe(403);
      expect(noCsrf.json.code).toBe('csrf_failed');
      expect((await api(app.url, m, path, { session: u.session, ...(body ? { body } : {}), csrf: 'wrong' })).status).toBe(403);
      expect((await api(app.url, m, path, { session: u.session, ...(body ? { body } : {}), origin: 'https://evil.example' })).status).toBe(403);
    }
    expect((await api(app.url, 'GET', `${base}/${p.id}`, { session: u.session })).json.archivedAt).toBeNull();
  });

  it('cross-tenant: org A admin cannot see, change or archive org B projects even with real ids (404); foreign org url is 404', async () => {
    const a = await tenant('xa');
    const b = await tenant('xb');
    const ua = await actorIn(a.organizationId, 'owner');
    const ub = await actorIn(b.organizationId, 'owner');
    const bp = (await api(app.url, 'POST', `/orgs/${b.organizationId}/projects`, { session: ub.session, body: { name: 'B secret', slug: 'b-secret' } })).json;
    // own org url, foreign project id
    for (const [m, path, body] of [['GET', `/orgs/${a.organizationId}/projects/${bp.id}`], ['PATCH', `/orgs/${a.organizationId}/projects/${bp.id}`, { name: 'hijack' }], ['POST', `/orgs/${a.organizationId}/projects/${bp.id}/archive`]] as Array<[string, string, unknown?]>) {
      const r = await api(app.url, m, path, { session: ua.session, ...(body ? { body } : {}) });
      expect(r.status, `${m} ${path}`).toBe(404);
      expect(JSON.stringify(r.json)).not.toContain('B secret');
    }
    // foreign org url
    expect((await api(app.url, 'GET', `/orgs/${b.organizationId}/projects`, { session: ua.session })).status).toBe(404);
    expect((await api(app.url, 'POST', `/orgs/${b.organizationId}/projects`, { session: ua.session, body: { name: 'x' } })).status).toBe(404);
    const la = await api(app.url, 'GET', `/orgs/${a.organizationId}/projects`, { session: ua.session });
    expect(JSON.stringify(la.json)).not.toContain('b-secret');
    const still = await api(app.url, 'GET', `/orgs/${b.organizationId}/projects/${bp.id}`, { session: ub.session });
    expect(still.json).toMatchObject({ name: 'B secret', archivedAt: null });
    expect((await api(app.url, 'GET', `/orgs/${a.organizationId}/projects/not-a-uuid`, { session: ua.session })).status).toBe(404);
  });

  it('audit rows roll back with a failing action (an audit insert that fails aborts the project creation)', async () => {
    const t = await tenant('rollback');
    const u = await actorIn(t.organizationId, 'owner');
    const fn = `fail_audit_${t.organizationId.replace(/-/g, '')}`;
    await pools.owner.query(`CREATE FUNCTION ${fn}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.organization_id = '${t.organizationId}' THEN RAISE EXCEPTION 'boom'; END IF; RETURN NEW; END $$`);
    await pools.owner.query(`CREATE TRIGGER ${fn} BEFORE INSERT ON audit_logs FOR EACH ROW EXECUTE FUNCTION ${fn}()`);
    try {
      const r = await api(app.url, 'POST', `/orgs/${t.organizationId}/projects`, { session: u.session, body: { name: 'Doomed', slug: 'doomed' } });
      expect(r.status).toBe(500);
      expect((await ownerQuery(t.organizationId, "SELECT 1 FROM projects WHERE organization_id = $1 AND slug = 'doomed'", [t.organizationId])).rowCount).toBe(0);
      expect((await ownerQuery(t.organizationId, "SELECT 1 FROM environments e JOIN projects p ON p.id = e.project_id WHERE e.organization_id = $1 AND p.slug = 'doomed'", [t.organizationId])).rowCount).toBe(0);
    } finally {
      await pools.owner.query(`DROP TRIGGER ${fn} ON audit_logs`);
      await pools.owner.query(`DROP FUNCTION ${fn}()`);
    }
  });
});

