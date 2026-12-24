// Migration 0008 (service_dependencies + list_dependency_tenants). Every behavioural assertion runs as the NON-owner roles nexus_app / nexus_worker; the owner pool
// is used only for seeding (always under tenant context: FORCE RLS applies to it too) and read-only catalog introspection. All data uses fresh tenants.
// Describe blocks D1-D8 mirror the 8 mandatory ADR-003 3.7 tests for the new definer function.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import type pg from 'pg';
import { expectPgError, pools, seedTenant, type Tenant } from './helpers.js';

afterAll(async () => { await Promise.all(Object.values(pools).map((p) => p.end())); });

type Ctx = string | undefined;
async function run(pool: pg.Pool, ctx: Ctx, text: string, params: unknown[] = []): Promise<pg.QueryResult> {
  const c = await pool.connect();
  try {
    await c.query('BEGIN');
    if (ctx !== undefined) await c.query(`SELECT set_config('app.org_id', $1, true)`, [ctx]);
    const r = await c.query(text, params);
    await c.query('COMMIT');
    return r;
  } catch (e) {
    await c.query('ROLLBACK').catch(() => undefined);
    throw e;
  } finally { c.release(); }
}
const code = (pool: pg.Pool, ctx: Ctx, text: string, params: unknown[] = []) => expectPgError(() => run(pool, ctx, text, params));

interface Rig extends Tenant { svcB: string; svcC: string; otherProject: string; otherSvc: string }
/** Tenant with services svc (from seedTenant), svcB, svcC in project 1 and one service in a second project. */
async function rig(label: string): Promise<Rig> {
  const t = await seedTenant(label);
  const r: Rig = { ...t, svcB: randomUUID(), svcC: randomUUID(), otherProject: randomUUID(), otherSvc: randomUUID() };
  await run(pools.owner, t.orgId, `INSERT INTO services (id, organization_id, project_id, name) VALUES ($1,$2,$3,'svc-b'), ($4,$2,$3,'svc-c')`, [r.svcB, t.orgId, t.projectId, r.svcC]);
  await run(pools.owner, t.orgId, `INSERT INTO projects (id, organization_id, name, slug) VALUES ($1,$2,'p2',$3)`, [r.otherProject, t.orgId, `p2-${r.otherProject}`]);
  await run(pools.owner, t.orgId, `INSERT INTO services (id, organization_id, project_id, name) VALUES ($1,$2,$3,'other')`, [r.otherSvc, t.orgId, r.otherProject]);
  return r;
}

const declaredRow = (r: Rig, src: string, tgt: string, over: Record<string, unknown> = {}) => ({
  id: randomUUID(), organization_id: r.orgId, project_id: r.projectId, source_service_id: src, target_service_id: tgt, directed: true, declared: true, declared_by: randomUUID(), declared_at: new Date(), ...over,
});
const observedRow = (r: Rig, src: string, tgt: string, over: Record<string, unknown> = {}) => ({
  id: randomUUID(), organization_id: r.orgId, project_id: r.projectId, source_service_id: src, target_service_id: tgt, directed: true,
  observed_count: 1, observed_first_at: new Date(), observed_last_at: new Date(), observed_via: 'peer_service_attr', ...over,
});
async function insertRow(pool: pg.Pool, ctx: Ctx, row: Record<string, unknown>) {
  const keys = Object.keys(row);
  return run(pool, ctx, `INSERT INTO service_dependencies (${keys.join(',')}) VALUES (${keys.map((_, i) => `$${i + 1}`).join(',')}) RETURNING *`, keys.map((k) => row[k]));
}
const count = async (orgId: string, where = 'true', params: unknown[] = []) => Number((await run(pools.owner, orgId, `SELECT count(*)::int AS n FROM service_dependencies WHERE ${where}`, params)).rows[0].n);

describe('table, RLS and privileges (catalog)', () => {
  it('RLS enabled and FORCED; policies: tenant_isolation (all roles) plus two RESTRICTIVE DELETE policies', async () => {
    const t = await pools.maint.query(`SELECT relrowsecurity, relforcerowsecurity FROM pg_class WHERE oid = 'public.service_dependencies'::regclass`);
    expect(t.rows[0]).toEqual({ relrowsecurity: true, relforcerowsecurity: true });
    const p = await pools.maint.query(`SELECT policyname, permissive, cmd, roles::text AS roles, qual FROM pg_policies WHERE tablename = 'service_dependencies' ORDER BY policyname`);
    expect(p.rows.map((x) => [x.policyname, x.permissive, x.cmd, x.roles])).toEqual([
      ['app_delete_declared_only', 'RESTRICTIVE', 'DELETE', '{nexus_app}'],
      ['tenant_isolation', 'PERMISSIVE', 'ALL', '{public}'],
      ['worker_delete_undeclared', 'RESTRICTIVE', 'DELETE', '{nexus_worker}'],
    ]);
    expect(p.rows.find((x) => x.policyname === 'worker_delete_undeclared')!.qual).toMatch(/NOT declared/);
  });

  it('no PUBLIC privileges; exact table and column grants per role', async () => {
    const held: string[] = [];
    for (const role of ['nexus_app', 'nexus_worker', 'nexus_maint', 'nexus_definer', 'public'])
      for (const p of ['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER'])
        if ((await pools.maint.query(`SELECT has_table_privilege($1, 'public.service_dependencies', $2) AS ok`, [role, p])).rows[0].ok) held.push(`${role}:${p}`);
    expect(held.sort()).toEqual(['nexus_app:DELETE', 'nexus_app:SELECT', 'nexus_worker:DELETE', 'nexus_worker:SELECT']);
    const cols = async (role: string, priv: string) => (await pools.maint.query<{ a: string }>(
      `SELECT a.attname AS a FROM pg_attribute a WHERE a.attrelid = 'public.service_dependencies'::regclass AND a.attnum > 0 AND NOT a.attisdropped
         AND has_column_privilege($1, a.attrelid, a.attnum, $2) AND NOT has_table_privilege($1, a.attrelid, $2) ORDER BY a.attname`, [role, priv])).rows.map((x) => x.a);
    expect(await cols('nexus_app', 'UPDATE')).toEqual(['declared', 'declared_at', 'declared_by', 'declared_note', 'dismissed_at', 'dismissed_by', 'status', 'updated_at']);
    expect(await cols('nexus_worker', 'UPDATE')).toEqual(['evidence', 'observed_count', 'observed_first_at', 'observed_last_at', 'observed_via', 'updated_at']);
    expect(await cols('nexus_app', 'INSERT')).toEqual(['declared', 'declared_at', 'declared_by', 'declared_note', 'directed', 'id', 'organization_id', 'project_id', 'source_service_id', 'target_service_id', 'updated_at']);
    expect(await cols('nexus_worker', 'INSERT')).toEqual(['directed', 'evidence', 'id', 'observed_count', 'observed_first_at', 'observed_last_at', 'observed_via', 'organization_id', 'project_id', 'source_service_id', 'target_service_id', 'updated_at']);
  });
});

describe('column-level split: the API cannot forge observations, the worker cannot touch human decisions', () => {
  let r: Rig;
  beforeAll(async () => { r = await rig('sd-split'); });

  it('nexus_app INSERT of a declared edge works; naming an observation column is 42501', async () => {
    expect((await insertRow(pools.app, r.orgId, declaredRow(r, r.svcB, r.svcC))).rowCount).toBe(1);
    expect(await code(pools.app, r.orgId, `INSERT INTO service_dependencies (id, organization_id, project_id, source_service_id, target_service_id, declared, declared_by, declared_at, observed_count, observed_first_at, observed_last_at, observed_via)
      VALUES ($1,$2,$3,$4,$5,true,$6,now(),9,now(),now(),'peer_service_attr')`, [randomUUID(), r.orgId, r.projectId, r.svcC, r.svcB, randomUUID()])).toBe('42501');
    expect(await code(pools.app, r.orgId, `INSERT INTO service_dependencies (id, organization_id, project_id, source_service_id, target_service_id, declared, declared_by, declared_at, evidence) VALUES ($1,$2,$3,$4,$5,true,$6,now(),'[]')`, [randomUUID(), r.orgId, r.projectId, r.serviceId, r.svcB, randomUUID()])).toBe('42501');
  });

  it('nexus_worker INSERT of an observed edge works; naming declared or status columns is 42501', async () => {
    expect((await insertRow(pools.worker, r.orgId, observedRow(r, r.serviceId, r.svcB))).rowCount).toBe(1);
    for (const extra of [{ declared: true }, { status: 'dismissed' }, { declared_by: randomUUID() }]) {
      expect(await code(pools.worker, r.orgId, `INSERT INTO service_dependencies (${Object.keys({ ...observedRow(r, r.serviceId, r.svcC), ...extra }).join(',')}) VALUES (${Object.keys({ ...observedRow(r, r.serviceId, r.svcC), ...extra }).map((_, i) => `$${i + 1}`).join(',')})`, Object.values({ ...observedRow(r, r.serviceId, r.svcC), ...extra }))).toBe('42501');
    }
  });

  it('nexus_app cannot UPDATE observed_count / observed_last_at / evidence / observed_via; nexus_worker cannot UPDATE declared / status / dismissed_*', async () => {
    const id = (await insertRow(pools.worker, r.orgId, observedRow(r, r.svcB, r.serviceId))).rows[0].id;
    for (const set of ['observed_count = 99', 'observed_last_at = now()', "evidence = '[]'", "observed_via = 'trace_cooccurrence'"]) expect(await code(pools.app, r.orgId, `UPDATE service_dependencies SET ${set} WHERE id = $1`, [id]), set).toBe('42501');
    for (const set of ['declared = true', "status = 'dismissed'", 'dismissed_by = declared_by', "declared_note = 'x'"]) expect(await code(pools.worker, r.orgId, `UPDATE service_dependencies SET ${set} WHERE id = $1`, [id]), set).toBe('42501');
    // each role CAN update its own columns
    expect((await run(pools.worker, r.orgId, `UPDATE service_dependencies SET observed_count = 2, updated_at = now() WHERE id = $1`, [id])).rowCount).toBe(1);
    expect((await run(pools.app, r.orgId, `UPDATE service_dependencies SET status = 'dismissed', dismissed_by = $2, dismissed_at = now(), updated_at = now() WHERE id = $1`, [id, randomUUID()])).rowCount).toBe(1);
  });
});

describe('constraints', () => {
  let r: Rig;
  beforeAll(async () => { r = await rig('sd-chk'); });

  it('self edge forbidden (23514)', async () => {
    expect(await expectPgError(() => insertRow(pools.app, r.orgId, declaredRow(r, r.serviceId, r.serviceId)))).toBe('23514');
  });

  it('services of another project are rejected by the composite foreign key (23503), in either position', async () => {
    expect(await expectPgError(() => insertRow(pools.app, r.orgId, declaredRow(r, r.serviceId, r.otherSvc)))).toBe('23503');
    expect(await expectPgError(() => insertRow(pools.app, r.orgId, declaredRow(r, r.otherSvc, r.serviceId)))).toBe('23503');
    expect(await expectPgError(() => insertRow(pools.worker, r.orgId, observedRow(r, r.serviceId, r.otherSvc)))).toBe('23503');
    expect(await expectPgError(() => insertRow(pools.app, r.orgId, declaredRow(r, r.serviceId, randomUUID())))).toBe('23503');
  });

  it('undirected rows are canonical: smaller id first (the reverse order is 23514), stored once (23505), and are never declared', async () => {
    const [lo, hi] = [r.serviceId, r.svcB].sort() as [string, string];
    expect(await expectPgError(() => insertRow(pools.worker, r.orgId, observedRow(r, hi, lo, { directed: false, observed_via: 'trace_cooccurrence' })))).toBe('23514');
    expect((await insertRow(pools.worker, r.orgId, observedRow(r, lo, hi, { directed: false, observed_via: 'trace_cooccurrence' }))).rowCount).toBe(1);
    expect(await expectPgError(() => insertRow(pools.worker, r.orgId, observedRow(r, lo, hi, { directed: false, observed_via: 'trace_cooccurrence' })))).toBe('23505');
    expect(await expectPgError(() => insertRow(pools.app, r.orgId, declaredRow(r, r.serviceId, r.svcC, { directed: false })))).toBe('23514');
    // the directed pair (same two services, directed=true) is a different edge
    expect((await insertRow(pools.worker, r.orgId, observedRow(r, hi, lo))).rowCount).toBe(1);
  });

  it('direction semantics of observed_via: co-occurrence is undirected only, peer attribute is directed only', async () => {
    expect(await expectPgError(() => insertRow(pools.worker, r.orgId, observedRow(r, r.svcB, r.svcC, { observed_via: 'trace_cooccurrence' })))).toBe('23514');
    const [lo, hi] = [r.svcB, r.svcC].sort() as [string, string];
    expect(await expectPgError(() => insertRow(pools.worker, r.orgId, observedRow(r, lo, hi, { directed: false })))).toBe('23514');
  });

  it('duplicate directed edge is 23505; no provenance (not declared, 0 observations) is 23514; observations need via and timestamps', async () => {
    expect((await insertRow(pools.app, r.orgId, declaredRow(r, r.svcB, r.svcC))).rowCount).toBe(1);
    expect(await expectPgError(() => insertRow(pools.app, r.orgId, declaredRow(r, r.svcB, r.svcC)))).toBe('23505');
    expect(await expectPgError(() => insertRow(pools.app, r.orgId, { id: randomUUID(), organization_id: r.orgId, project_id: r.projectId, source_service_id: r.svcC, target_service_id: r.serviceId, directed: true }))).toBe('23514');
    expect(await expectPgError(() => insertRow(pools.worker, r.orgId, observedRow(r, r.svcC, r.serviceId, { observed_via: null })))).toBe('23514');
    expect(await expectPgError(() => insertRow(pools.worker, r.orgId, observedRow(r, r.svcC, r.serviceId, { observed_first_at: null })))).toBe('23514');
  });

  it('evidence is a JSON array of at most 5 samples; note at most 500 chars; declared needs who and when; dismissal needs who and when', async () => {
    const six = JSON.stringify(Array.from({ length: 6 }, (_, i) => ({ via: 'peer_service_attr', at: new Date(i).toISOString() })));
    expect(await expectPgError(() => insertRow(pools.worker, r.orgId, observedRow(r, r.svcC, r.svcB, { evidence: six })))).toBe('23514');
    expect(await expectPgError(() => insertRow(pools.worker, r.orgId, observedRow(r, r.svcC, r.svcB, { evidence: '{}' })))).toBe('23514');
    expect((await insertRow(pools.worker, r.orgId, observedRow(r, r.svcC, r.svcB, { evidence: six.replace(/\},\{[^\]]*\]$/, '}]') }))).rowCount).toBe(1);
    expect(await expectPgError(() => insertRow(pools.app, r.orgId, declaredRow(r, r.svcC, r.serviceId, { declared_note: 'x'.repeat(501) })))).toBe('23514');
    expect(await expectPgError(() => insertRow(pools.app, r.orgId, declaredRow(r, r.svcC, r.serviceId, { declared_by: null })))).toBe('23514');
    const id = (await insertRow(pools.app, r.orgId, declaredRow(r, r.svcC, r.serviceId))).rows[0].id;
    expect(await code(pools.app, r.orgId, `UPDATE service_dependencies SET status = 'dismissed' WHERE id = $1`, [id])).toBe('23514');
  });

  it('un-declaring an edge without observations violates provenance (23514): it must be deleted instead', async () => {
    const id = (await insertRow(pools.app, r.orgId, declaredRow(r, r.serviceId, r.svcC))).rows[0].id;
    expect(await code(pools.app, r.orgId, `UPDATE service_dependencies SET declared = false, declared_by = NULL, declared_at = NULL WHERE id = $1`, [id])).toBe('23514');
  });
});

describe('DELETE rules (restrictive policies)', () => {
  let r: Rig;
  beforeAll(async () => { r = await rig('sd-del'); });

  it('nexus_worker deletes undeclared rows but never a declared row (0 rows affected, row survives)', async () => {
    const undeclared = (await insertRow(pools.worker, r.orgId, observedRow(r, r.serviceId, r.svcB))).rows[0].id;
    const declaredObserved = (await insertRow(pools.app, r.orgId, declaredRow(r, r.svcB, r.serviceId))).rows[0].id;
    await run(pools.worker, r.orgId, `UPDATE service_dependencies SET observed_count = 4, observed_via = 'peer_service_attr', observed_first_at = now(), observed_last_at = now() WHERE id = $1`, [declaredObserved]);
    expect((await run(pools.worker, r.orgId, `DELETE FROM service_dependencies WHERE id = $1`, [declaredObserved])).rowCount).toBe(0);
    expect(await count(r.orgId, 'id = $1', [declaredObserved])).toBe(1);
    expect((await run(pools.worker, r.orgId, `DELETE FROM service_dependencies WHERE id = $1`, [undeclared])).rowCount).toBe(1);
    expect(await count(r.orgId, 'id = $1', [undeclared])).toBe(0);
  });

  it('nexus_app deletes only a declared row WITHOUT observations; never an observed or observed+declared row', async () => {
    const pure = (await insertRow(pools.app, r.orgId, declaredRow(r, r.serviceId, r.svcC))).rows[0].id;
    const observed = (await insertRow(pools.worker, r.orgId, observedRow(r, r.svcC, r.serviceId))).rows[0].id;
    expect((await run(pools.app, r.orgId, `DELETE FROM service_dependencies WHERE id = $1`, [observed])).rowCount).toBe(0);
    expect(await count(r.orgId, 'id = $1', [observed])).toBe(1);
    expect((await run(pools.app, r.orgId, `DELETE FROM service_dependencies WHERE id = $1`, [pure])).rowCount).toBe(1);
  });

  it('no other role can delete: nexus_maint has no grant', async () => {
    expect(await code(pools.maint, r.orgId, `DELETE FROM service_dependencies WHERE true`)).toBe('42501');
  });
});

describe('tenant isolation (nexus_app / nexus_worker)', () => {
  let a: Rig;
  let b: Rig;
  let edgeA: string;
  let edgeB: string;
  beforeAll(async () => {
    a = await rig('sd-iso-a'); b = await rig('sd-iso-b');
    edgeA = (await insertRow(pools.app, a.orgId, declaredRow(a, a.serviceId, a.svcB))).rows[0].id;
    edgeB = (await insertRow(pools.app, b.orgId, declaredRow(b, b.serviceId, b.svcB))).rows[0].id;
  });

  for (const [label, pool] of [['nexus_app', () => pools.app], ['nexus_worker', () => pools.worker]] as const) {
    it(`${label}: sees only own rows; without context sees none; UPDATE/DELETE of the other tenant affect zero rows`, async () => {
      expect((await run(pool(), a.orgId, `SELECT id FROM service_dependencies`)).rows.map((x) => x.id)).toEqual([edgeA]);
      expect((await run(pool(), a.orgId, `SELECT id FROM service_dependencies WHERE id = $1`, [edgeB])).rowCount).toBe(0);
      expect((await run(pool(), undefined, `SELECT id FROM service_dependencies`)).rowCount).toBe(0);
      expect((await run(pool(), a.orgId, `DELETE FROM service_dependencies WHERE id = $1`, [edgeB])).rowCount).toBe(0);
      expect(await count(b.orgId, 'id = $1', [edgeB])).toBe(1);
    });
  }
  it('nexus_app: UPDATE of the other tenant row affects zero rows; INSERT with the other tenant id is rejected (42501); a cross-tenant service id fails the FK (23503)', async () => {
    expect((await run(pools.app, a.orgId, `UPDATE service_dependencies SET declared_note = 'x' WHERE id = $1`, [edgeB])).rowCount).toBe(0);
    expect(await expectPgError(() => insertRow(pools.app, a.orgId, declaredRow(b, b.svcB, b.svcC)))).toBe('42501');
    expect(await expectPgError(() => insertRow(pools.app, a.orgId, declaredRow(a, a.serviceId, b.svcB)))).toBe('23503');
  });
  it('nexus_app without tenant context cannot INSERT (42501)', async () => {
    expect(await expectPgError(() => insertRow(pools.app, undefined, declaredRow(a, a.serviceId, a.svcC)))).toBe('42501');
  });
});

// =============================================== list_dependency_tenants (ADR-003 3.7) ===============================================
const FN = 'public.list_dependency_tenants(uuid, integer)';
const call = (pool: pg.Pool, after: string | null = null, limit: number | null = 500) => pool.query<{ organization_id: string }>('SELECT * FROM public.list_dependency_tenants($1::uuid, $2::int)', [after, limit]);
async function listAll(pageSize = 1000): Promise<string[]> {
  const out: string[] = [];
  let after: string | null = null;
  for (let i = 0; i < 10_000; i++) {
    const res = await call(pools.worker, after, pageSize);
    if (res.rows.length === 0) return out;
    out.push(...res.rows.map((x) => x.organization_id));
    after = res.rows[res.rows.length - 1]!.organization_id;
  }
  throw new Error('listing did not terminate');
}

describe('D1. EXECUTE is for nexus_worker only', () => {
  it('nexus_app, nexus_maint and an unprivileged call are 42501', async () => {
    expect(await expectPgError(() => call(pools.app))).toBe('42501');
    expect(await expectPgError(() => call(pools.maint))).toBe('42501');
  });
  it('the ACL has no PUBLIC entry', async () => {
    const r = await pools.maint.query(`SELECT proacl::text AS acl FROM pg_proc WHERE oid = '${FN}'::regprocedure`);
    expect(r.rows[0].acl).not.toMatch(/(^|,|\{)=X/);
  });
});

describe('D2. ids only; soft-deleted organizations are absent; only organizations with a project of >= 2 services are listed', () => {
  it('result columns are exactly [organization_id]', async () => {
    const res = await call(pools.worker);
    expect(res.fields.map((f) => f.name)).toEqual(['organization_id']);
  });
  it('listed: two services in one project; NOT listed: one service, two services in different projects, soft-deleted organization', async () => {
    const two = await rig('dl-two');                       // svc, svcB, svcC in project 1
    const one = await seedTenant('dl-one');                // a single service
    const split = await seedTenant('dl-split');            // one service in each of two projects
    const pid = randomUUID();
    await run(pools.owner, split.orgId, `INSERT INTO projects (id, organization_id, name, slug) VALUES ($1,$2,'p2',$3)`, [pid, split.orgId, `p2-${pid}`]);
    await run(pools.owner, split.orgId, `INSERT INTO services (id, organization_id, project_id, name) VALUES ($1,$2,$3,'x')`, [randomUUID(), split.orgId, pid]);
    const dead = await rig('dl-dead');
    await run(pools.owner, dead.orgId, `UPDATE organizations SET deleted_at = now() WHERE id = $1`, [dead.orgId]);
    const ids = await listAll();
    expect(ids).toContain(two.orgId);
    for (const t of [one, split, dead]) expect(ids, t.orgId).not.toContain(t.orgId);
  });
});

describe('D3. no tenant data through the function or without context', () => {
  it('a query naming another column fails; direct SELECT without tenant context returns zero rows for nexus_worker', async () => {
    expect(await expectPgError(() => pools.worker.query('SELECT name FROM public.list_dependency_tenants()'))).toBe('42703');
    for (const t of ['service_dependencies', 'services', 'projects']) expect((await pools.worker.query(`SELECT 1 FROM ${t}`)).rowCount, t).toBe(0);
  });
});

describe('D4. the definer role has exactly the intended grants', () => {
  it('NOLOGIN, no BYPASSRLS; services SELECT is limited to (organization_id, project_id); nothing on service_dependencies', async () => {
    const role = await pools.maint.query(`SELECT rolcanlogin, rolsuper, rolbypassrls FROM pg_roles WHERE rolname = 'nexus_definer'`);
    expect(role.rows[0]).toEqual({ rolcanlogin: false, rolsuper: false, rolbypassrls: false });
    const cols = await pools.maint.query<{ a: string; ok: boolean }>(`SELECT a.attname AS a, has_column_privilege('nexus_definer', a.attrelid, a.attnum, 'SELECT') AS ok FROM pg_attribute a WHERE a.attrelid = 'public.services'::regclass AND a.attnum > 0 AND NOT a.attisdropped ORDER BY a.attnum`);
    expect(cols.rows.filter((x) => x.ok).map((x) => x.a).sort()).toEqual(['organization_id', 'project_id']);
    for (const p of ['SELECT', 'INSERT', 'UPDATE', 'DELETE']) expect((await pools.maint.query(`SELECT has_table_privilege('nexus_definer', 'public.service_dependencies', '${p}') AS ok`)).rows[0].ok, p).toBe(false);
  });
});

describe('D5. RLS is unchanged for services and service_dependencies', () => {
  it('the definer policy is SELECT-only and role-specific; app context stays isolated', async () => {
    const p = await pools.maint.query(`SELECT cmd, roles::text AS roles FROM pg_policies WHERE tablename = 'services' AND policyname = 'enum_definer'`);
    expect(p.rows).toEqual([{ cmd: 'SELECT', roles: '{nexus_definer}' }]);
    const a = await rig('d5a'); const b = await rig('d5b');
    expect((await run(pools.app, a.orgId, `SELECT id FROM services WHERE organization_id = $1`, [b.orgId])).rowCount).toBe(0);
    expect(await expectPgError(() => run(pools.worker, a.orgId, `INSERT INTO services (id, organization_id, project_id, name) VALUES ($1,$2,$3,'x')`, [randomUUID(), b.orgId, b.projectId]))).toBe('42501');
  });
});

describe('D6. catalog assertions', () => {
  const q = (text: string) => pools.maint.query(text.replaceAll('$FN', `'${FN}'::regprocedure`));
  it('owner nexus_definer, SECURITY DEFINER, STABLE, search_path exactly pg_catalog, pg_temp', async () => {
    const res = await q(`SELECT pg_get_userbyid(proowner) AS owner, prosecdef, provolatile, proconfig, proretset FROM pg_proc WHERE oid = $FN`);
    expect(res.rows[0]).toEqual({ owner: 'nexus_definer', prosecdef: true, provolatile: 's', proconfig: ['search_path=pg_catalog, pg_temp'], proretset: true });
  });
  it('every FROM/JOIN reference is schema-qualified', async () => {
    const def = (await q(`SELECT pg_get_functiondef($FN) AS d`)).rows[0]!.d as string;
    const refs = [...def.matchAll(/\b(?:FROM|JOIN)\s+([A-Za-z_][\w.]*)/gi)].map((m) => m[1]!);
    expect(refs.length).toBeGreaterThanOrEqual(2);
    for (const ref of refs) expect(ref, ref).toMatch(/^public\./);
  });
  it('EXECUTE ACL is exactly nexus_worker and the owner; return type TABLE(organization_id uuid)', async () => {
    const res = await q(`SELECT coalesce(g.rolname, 'PUBLIC') AS grantee, a.privilege_type FROM pg_proc p, aclexplode(p.proacl) a LEFT JOIN pg_roles g ON g.oid = a.grantee WHERE p.oid = $FN`);
    expect(res.rows.map((x) => `${x.grantee}:${x.privilege_type}`).sort()).toEqual(['nexus_definer:EXECUTE', 'nexus_worker:EXECUTE']);
    expect((await q(`SELECT pg_get_function_result($FN) AS res`)).rows[0]!.res).toBe('TABLE(organization_id uuid)');
  });
});

describe('D7. pagination and limits', () => {
  const mine: string[] = [];
  beforeAll(async () => { for (let i = 0; i < 5; i++) mine.push((await rig(`d7-${i}`)).orgId); });
  it('limit 2 with cursor: each of my ids exactly once, ascending', async () => {
    const seen: string[] = [];
    let after: string | null = null;
    for (let i = 0; i < 10_000; i++) {
      const res = await call(pools.worker, after, 2);
      expect(res.rows.length).toBeLessThanOrEqual(2);
      if (res.rows.length === 0) break;
      seen.push(...res.rows.map((x) => x.organization_id));
      after = res.rows[res.rows.length - 1]!.organization_id;
    }
    for (let i = 1; i < seen.length; i++) expect(seen[i]! > seen[i - 1]!).toBe(true);
    expect(seen.filter((id) => mine.includes(id))).toEqual([...mine].sort());
  });
  it('limits: 0 and negative -> 1; NULL -> default; 100000 capped at 1000', async () => {
    for (const lim of [0, -5]) expect((await call(pools.worker, null, lim)).rows.length).toBe(1);
    expect((await call(pools.worker, null, null)).rows.length).toBeLessThanOrEqual(500);
    expect((await call(pools.worker, null, 100000)).rows.length).toBeLessThanOrEqual(1000);
  });
});

describe('D8. schema lint: still no BYPASSRLS role', () => {
  it('no nexus_* role is superuser or BYPASSRLS', async () => {
    expect((await pools.maint.query(`SELECT rolname FROM pg_roles WHERE rolname LIKE 'nexus_%' AND (rolsuper OR rolbypassrls)`)).rows).toEqual([]);
  });
});
