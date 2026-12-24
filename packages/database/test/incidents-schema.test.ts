// Migration 0007 (task 3.9): incident_counters, incidents, incident_events (append-only), incident_comments, incident_links, the rule_firings.incident_id
// foreign key and the REPLACED list_rule_tenants(). Every security assertion runs as a NON-owner, NON-superuser role (nexus_app / nexus_worker / nexus_maint);
// the owner pool seeds under tenant context (FORCE RLS applies to it too) and introspects the catalog. The ADR-003 3.7 eight non-owner tests for the replaced
// function are in rules-tenant-listing.test.ts (re-run with this migration). Unique tenants per test; no row of another tenant is touched.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { eq, sql } from 'drizzle-orm';
import { schema, withTenant } from '../src/index.js';
import { dbs, deleteCount, expectPgError, pools, seedTenant, type Tenant } from './helpers.js';

afterAll(async () => { await Promise.all(Object.values(pools).map((p) => p.end())); });

const TABLES = ['incident_counters', 'incidents', 'incident_events', 'incident_comments', 'incident_links'] as const;
let seq = 0;

async function addIncident(t: Tenant, over: Partial<typeof schema.incidents.$inferInsert> = {}): Promise<string> {
  const id = randomUUID();
  await withTenant(dbs.worker, t.orgId, (tx) => tx.insert(schema.incidents).values({
    id, organizationId: t.orgId, projectId: t.projectId, environmentId: t.environmentId, serviceId: t.serviceId, number: ++seq, title: 'incident', severity: 'high',
    createdByType: 'rule', correlationKey: `k:${id}`, ...over,
  }));
  return id;
}
async function addEvent(t: Tenant, incidentId: string, over: Partial<typeof schema.incidentEvents.$inferInsert> = {}): Promise<string> {
  const id = randomUUID();
  await withTenant(dbs.worker, t.orgId, (tx) => tx.insert(schema.incidentEvents).values({ id, organizationId: t.orgId, incidentId, actorType: 'system', kind: 'created', ...over }));
  return id;
}
async function addFiring(t: Tenant): Promise<{ ruleId: string; firingId: string }> {
  const ruleId = randomUUID();
  const firingId = randomUUID();
  await withTenant(dbs.owner, t.orgId, async (tx) => {
    await tx.execute(sql`INSERT INTO rules (id, organization_id, project_id, name, condition_type, params, severity, actions, created_by)
      VALUES (${ruleId}, ${t.orgId}, ${t.projectId}, ${'r-' + ruleId}, 'new_error_group', '{}'::jsonb, 'high', '{"open_incident": true}'::jsonb, ${randomUUID()})`);
    await tx.execute(sql`INSERT INTO rule_firings (id, organization_id, rule_id, environment_id, kind, dedup_key) VALUES (${firingId}, ${t.orgId}, ${ruleId}, ${t.environmentId}, 'fired', ${'d-' + firingId})`);
  });
  return { ruleId, firingId };
}

describe('RLS and structure of the five new tables', () => {
  it('every new table has RLS enabled AND forced and the standard tenant_isolation policy (USING and WITH CHECK on app.org_id)', async () => {
    for (const t of TABLES) {
      const c = await pools.maint.query<{ relrowsecurity: boolean; relforcerowsecurity: boolean }>(`SELECT relrowsecurity, relforcerowsecurity FROM pg_class WHERE oid = $1::regclass`, [`public.${t}`]);
      expect(c.rows[0], t).toEqual({ relrowsecurity: true, relforcerowsecurity: true });
      const p = await pools.maint.query<{ polname: string; qual: string; withcheck: string }>(`SELECT polname, pg_get_expr(polqual, polrelid) AS qual, pg_get_expr(polwithcheck, polrelid) AS withcheck FROM pg_policy WHERE polrelid = $1::regclass`, [`public.${t}`]);
      const iso = p.rows.filter((r) => r.polname === 'tenant_isolation');
      expect(iso, t).toHaveLength(1);
      expect(iso[0]!.qual, t).toContain('app.org_id');
      expect(iso[0]!.withcheck, t).toContain('app.org_id');
    }
    const defin = await pools.maint.query<{ polname: string; cmd: string; roles: string }>(`SELECT polname, polcmd::text AS cmd, polroles::regrole[]::text AS roles FROM pg_policy WHERE polrelid = 'public.incidents'::regclass AND polname <> 'tenant_isolation'`);
    expect(defin.rows.filter((r) => r.polname !== 'purge_deleted_org_only')).toEqual([{ polname: 'enum_definer', cmd: 'r', roles: '{nexus_definer}' }]); // purge_deleted_org_only: restrictive worker DELETE (0015/0016, task 3.17)
  });

  it('nothing is readable without a tenant context as nexus_app or nexus_worker (fail closed), even when rows exist', async () => {
    const t = await seedTenant('inc-failclosed');
    const id = await addIncident(t);
    await addEvent(t, id);
    for (const pool of [pools.app, pools.worker]) {
      for (const tbl of TABLES) {
        const n = await pool.query<{ n: number }>(`SELECT count(*)::int AS n FROM ${tbl}`).then((r) => r.rows[0]!.n, (e: { code?: string }) => `denied:${e.code}`);
        expect([0], `${tbl}`).toContain(n);
      }
    }
  });

  it('PUBLIC and the maintenance role hold no privilege on any new table', async () => {
    for (const t of TABLES) {
      for (const priv of ['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER']) {
        const r = await pools.maint.query<{ ok: boolean }>(`SELECT has_table_privilege('nexus_maint', $1::regclass, $2) AS ok`, [`public.${t}`, priv]);
        expect(r.rows[0]!.ok, `nexus_maint ${priv} ${t}`).toBe(false);
      }
      const acl = await pools.maint.query<{ acl: string[] | null }>(`SELECT relacl::text[] AS acl FROM pg_class WHERE oid = $1::regclass`, [`public.${t}`]);
      expect((acl.rows[0]!.acl ?? []).filter((a) => a.startsWith('=')), `PUBLIC ACL on ${t}`).toEqual([]);
    }
  });

  it('the generated columns severity_rank and ref_key exist and cannot be written', async () => {
    const t = await seedTenant('inc-generated');
    const id = await addIncident(t, { severity: 'critical' });
    const r = await withTenant(dbs.worker, t.orgId, (tx) => tx.select({ rank: schema.incidents.severityRank }).from(schema.incidents).where(eq(schema.incidents.id, id)));
    expect(r[0]!.rank).toBe(4);
    expect(await expectPgError(() => withTenant(dbs.worker, t.orgId, (tx) => tx.execute(sql`UPDATE incidents SET severity_rank = 1 WHERE id = ${id}`)))).toBe('428C9');
    await withTenant(dbs.worker, t.orgId, (tx) => tx.insert(schema.incidentLinks).values({ id: randomUUID(), organizationId: t.orgId, incidentId: id, kind: 'trace', refText: 'a'.repeat(32), reason: 'same_trace', correlator: 'same_trace', evidence: {}, addedByType: 'system' }));
    const l = await withTenant(dbs.worker, t.orgId, (tx) => tx.select({ k: schema.incidentLinks.refKey }).from(schema.incidentLinks).where(eq(schema.incidentLinks.incidentId, id)));
    expect(l[0]!.k).toBe('a'.repeat(32));
  });
});

describe('grants (exactly as planned, no DELETE anywhere on incident data)', () => {
  const privs = ['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER'];
  const tablePrivs = async (role: string, table: string): Promise<string[]> => {
    const out: string[] = [];
    for (const p of privs) if ((await pools.maint.query<{ ok: boolean }>(`SELECT has_table_privilege($1, $2::regclass, $3) AS ok`, [role, `public.${table}`, p])).rows[0]!.ok) out.push(p);
    return out;
  };
  // has_column_privilege also reports table-level grants, which is exactly the effective privilege we want to pin.
  const colUpdates = async (role: string, table: string): Promise<string[]> => (await pools.maint.query<{ attname: string }>(
    `SELECT a.attname FROM pg_attribute a WHERE a.attrelid = $2::regclass AND a.attnum > 0 AND NOT a.attisdropped AND has_column_privilege($1, a.attrelid, a.attnum, 'UPDATE') ORDER BY a.attname`, [role, `public.${table}`])).rows.map((r) => r.attname);

  const expected: Record<string, Record<string, { table: string[]; cols?: string[] }>> = {
    nexus_app: {
      incident_counters: { table: ['SELECT', 'INSERT', 'UPDATE'] }, incidents: { table: ['SELECT', 'INSERT', 'UPDATE'] }, incident_events: { table: ['SELECT', 'INSERT'] },
      incident_comments: { table: ['SELECT', 'INSERT'], cols: ['body', 'deleted_at', 'deleted_by', 'edited_at'] }, incident_links: { table: ['SELECT', 'INSERT'], cols: ['removed_at', 'removed_by'] },
    },
    nexus_worker: {
      // DELETE on every table: purge-organization only, through a restrictive soft-deleted-organization policy (0015/0016, task 3.17)
      incident_counters: { table: ['SELECT', 'INSERT', 'UPDATE', 'DELETE'] }, incidents: { table: ['SELECT', 'INSERT', 'UPDATE', 'DELETE'] }, incident_events: { table: ['SELECT', 'INSERT', 'DELETE'] },
      incident_comments: { table: ['SELECT', 'DELETE'] }, incident_links: { table: ['SELECT', 'INSERT', 'DELETE'] },
    },
  };
  for (const [role, tables] of Object.entries(expected)) {
    for (const [table, e] of Object.entries(tables)) {
      it(`${role} on ${table}: table privileges ${e.table.join('+')}${e.cols ? ` and column UPDATE (${e.cols.join(', ')})` : ''}`, async () => {
        expect(await tablePrivs(role, table)).toEqual(e.table);
        expect(await colUpdates(role, table)).toEqual(e.table.includes('UPDATE') ? await colUpdates(role, table) : (e.cols ?? []));
      });
    }
  }

  it('rule_firings: the worker still writes only incident_id as an UPDATE, and app has no write (0006 grants unchanged by 0007)', async () => {
    expect(await colUpdates('nexus_worker', 'rule_firings')).toEqual(['incident_id']);
    expect(await tablePrivs('nexus_app', 'rule_firings')).toEqual(['SELECT']);
  });
});

describe('append-only incident_events (trigger + no grant)', () => {
  let t: Tenant;
  let incidentId: string;
  let eventId: string;
  beforeAll(async () => { t = await seedTenant('inc-immutable'); incidentId = await addIncident(t); eventId = await addEvent(t, incidentId); });

  it('UPDATE is refused for nexus_app and nexus_worker (no privilege), DELETE for nexus_app; the worker DELETE (purge-organization only, 0015/0016) deletes nothing for a live organization', async () => {
    for (const db of [dbs.app, dbs.worker]) {
      expect(await expectPgError(() => withTenant(db, t.orgId, (tx) => tx.execute(sql`UPDATE incident_events SET kind = 'reopened' WHERE id = ${eventId}`)))).toBe('42501');
    }
    expect(await expectPgError(() => withTenant(dbs.app, t.orgId, (tx) => tx.execute(sql`DELETE FROM incident_events WHERE id = ${eventId}`)))).toBe('42501');
    expect(await deleteCount(dbs.worker, t.orgId, sql`DELETE FROM incident_events WHERE id = ${eventId}`)).toBe(0);
  });
  it('TRUNCATE is refused for nexus_app and nexus_worker', async () => {
    for (const pool of [pools.app, pools.worker]) expect(await expectPgError(() => pool.query('TRUNCATE incident_events'))).toBe('42501');
  });
  it('the trigger also stops the OWNER: UPDATE, DELETE (under tenant context) and TRUNCATE (rolled back whatever happens)', async () => {
    const upd = await withTenant(dbs.owner, t.orgId, (tx) => tx.execute(sql`UPDATE incident_events SET kind = 'reopened' WHERE id = ${eventId}`)).then(() => 'ok', (e: { code?: string; cause?: { code?: string; message?: string } }) => `${e.cause?.code ?? e.code}:${e.cause?.message ?? ''}`);
    expect(upd).toBe('42501:incident_events is append-only');
    expect(await expectPgError(() => withTenant(dbs.owner, t.orgId, (tx) => tx.execute(sql`DELETE FROM incident_events WHERE id = ${eventId}`)))).toBe('42501');
    const c = await pools.owner.connect();
    try {
      await c.query('BEGIN');
      const code = await c.query('TRUNCATE incident_events').then(() => 'ok', (e: { code?: string }) => e.code);
      expect(code).toBe('42501');
    } finally { await c.query('ROLLBACK'); c.release(); }
    const rows = await withTenant(dbs.worker, t.orgId, (tx) => tx.select().from(schema.incidentEvents).where(eq(schema.incidentEvents.id, eventId)));
    expect(rows).toHaveLength(1);
    expect(rows[0]!.kind).toBe('created');
  });
  it('event dedup key is unique per incident (a replay inserts nothing)', async () => {
    await addEvent(t, incidentId, { kind: 'signal_recorded', dedupKey: 'firing:x' });
    expect(await expectPgError(() => addEvent(t, incidentId, { kind: 'signal_recorded', dedupKey: 'firing:x' }))).toBe('23505');
    const other = await addIncident(t);
    await addEvent(t, other, { kind: 'signal_recorded', dedupKey: 'firing:x' }); // same key on another incident is fine
  });
});

describe('composite foreign keys, uniqueness and CHECKs', () => {
  let a: Tenant;
  let b: Tenant;
  beforeAll(async () => { a = await seedTenant('inc-fk-a'); b = await seedTenant('inc-fk-b'); });

  it('an incident of tenant A cannot reference the project, environment or service of tenant B (even as nexus_worker)', async () => {
    expect(await expectPgError(() => addIncident(a, { projectId: b.projectId }))).toBe('23503');
    expect(await expectPgError(() => addIncident(a, { environmentId: b.environmentId }))).toBe('23503');
    expect(await expectPgError(() => addIncident(a, { serviceId: b.serviceId }))).toBe('23503');
  });
  it('events, comments and links of tenant A cannot reference an incident of tenant B', async () => {
    const inB = await addIncident(b);
    expect(await expectPgError(() => addEvent(a, inB))).toBe('23503');
    expect(await expectPgError(() => withTenant(dbs.app, a.orgId, (tx) => tx.insert(schema.incidentComments).values({ id: randomUUID(), organizationId: a.orgId, incidentId: inB, authorId: randomUUID(), body: 'x' })))).toBe('23503');
    expect(await expectPgError(() => withTenant(dbs.worker, a.orgId, (tx) => tx.insert(schema.incidentLinks).values({ id: randomUUID(), organizationId: a.orgId, incidentId: inB, kind: 'trace', refText: 'b'.repeat(32), reason: 'same_trace', correlator: 'x', evidence: {}, addedByType: 'system' })))).toBe('23503');
  });
  it('rows cannot be written into another tenant (RLS WITH CHECK) and organization_id cannot be moved by nexus_worker', async () => {
    expect(await expectPgError(() => withTenant(dbs.worker, a.orgId, (tx) => tx.insert(schema.incidents).values({ id: randomUUID(), organizationId: b.orgId, projectId: b.projectId, environmentId: b.environmentId, number: ++seq, title: 'x', severity: 'low', createdByType: 'rule', correlationKey: 'k' })))).toBe('42501');
    const id = await addIncident(a);
    expect(await expectPgError(() => withTenant(dbs.worker, a.orgId, (tx) => tx.execute(sql`UPDATE incidents SET organization_id = ${b.orgId} WHERE id = ${id}`)))).toBe('42501');
    const own = await withTenant(dbs.worker, b.orgId, (tx) => tx.select().from(schema.incidents).where(eq(schema.incidents.id, id)));
    expect(own).toHaveLength(0); // tenant B cannot see A's incident
  });
  it('rule_firings.incident_id: NULL is fine, an incident of the same tenant is fine, a foreign or unknown incident is refused (composite FK)', async () => {
    const f = await addFiring(a);
    const mine = await addIncident(a);
    const theirs = await addIncident(b);
    const set = (incidentId: string | null) => withTenant(dbs.worker, a.orgId, (tx) => tx.update(schema.ruleFirings).set({ incidentId }).where(eq(schema.ruleFirings.id, f.firingId)));
    await set(null);
    expect(await expectPgError(() => set(theirs))).toBe('23503');
    expect(await expectPgError(() => set(randomUUID()))).toBe('23503');
    await set(mine);
    const r = await withTenant(dbs.worker, a.orgId, (tx) => tx.select({ i: schema.ruleFirings.incidentId }).from(schema.ruleFirings).where(eq(schema.ruleFirings.id, f.firingId)));
    expect(r[0]!.i).toBe(mine);
  });
  it('incident_counters: one row per organization (primary key); numbers are unique per organization but may repeat across organizations', async () => {
    const ins = (t: Tenant) => withTenant(dbs.worker, t.orgId, (tx) => tx.execute(sql`INSERT INTO incident_counters (organization_id, last_number) VALUES (${t.orgId}, 1)`));
    await ins(a);
    expect(await expectPgError(() => ins(a))).toBe('23505');
    await ins(b);
    const n = ++seq;
    await addIncident(a, { number: n + 1000 });
    expect(await expectPgError(() => addIncident(a, { number: n + 1000 }))).toBe('23505');
    await addIncident(b, { number: n + 1000 });
  });
  it('origin_dedup_key and (creator, idempotency_key) are unique per organization; NULLs never conflict', async () => {
    await addIncident(a, { originDedupKey: 'rule:key' });
    expect(await expectPgError(() => addIncident(a, { originDedupKey: 'rule:key' }))).toBe('23505');
    await addIncident(b, { originDedupKey: 'rule:key' });
    await addIncident(a); await addIncident(a);
    const u = randomUUID();
    await addIncident(a, { createdByType: 'user', createdById: u, idempotencyKey: 'idem-1' });
    expect(await expectPgError(() => addIncident(a, { createdByType: 'user', createdById: u, idempotencyKey: 'idem-1' }))).toBe('23505');
    await addIncident(a, { createdByType: 'user', createdById: randomUUID(), idempotencyKey: 'idem-1' });
  });
  it('incident_links_uq holds the tombstone: a removed link keeps its row and the same (incident, kind, ref) cannot be inserted again', async () => {
    const id = await addIncident(a);
    const ref = randomUUID();
    const row = { organizationId: a.orgId, incidentId: id, kind: 'error_group', refId: ref, reason: 'rule_fired', correlator: 'rule', evidence: {}, addedByType: 'rule' };
    const lid = randomUUID();
    await withTenant(dbs.worker, a.orgId, (tx) => tx.insert(schema.incidentLinks).values({ id: lid, ...row }));
    await withTenant(dbs.app, a.orgId, (tx) => tx.update(schema.incidentLinks).set({ removedAt: new Date(), removedBy: randomUUID() }).where(eq(schema.incidentLinks.id, lid)));
    expect(await expectPgError(() => withTenant(dbs.worker, a.orgId, (tx) => tx.insert(schema.incidentLinks).values({ id: randomUUID(), ...row })))).toBe('23505');
    // nexus_app may set only removed_at / removed_by
    expect(await expectPgError(() => withTenant(dbs.app, a.orgId, (tx) => tx.execute(sql`UPDATE incident_links SET reason = 'manual' WHERE id = ${lid}`)))).toBe('42501');
    // evidence is bounded to 8 KB
    expect(await expectPgError(() => withTenant(dbs.worker, a.orgId, (tx) => tx.insert(schema.incidentLinks).values({ id: randomUUID(), ...row, refId: randomUUID(), evidence: { blob: 'x'.repeat(9000) } })))).toBe('23514');
  });
  it('CHECKs: resolved and postmortem need their fields; an open incident cannot carry resolution fields; length limits hold', async () => {
    const id = await addIncident(a);
    const upd = (set: string) => withTenant(dbs.worker, a.orgId, (tx) => tx.execute(sql.raw(`UPDATE incidents SET ${set} WHERE id = '${id}'`)));
    expect(await expectPgError(() => upd(`status = 'resolved'`))).toBe('23514');
    expect(await expectPgError(() => upd(`resolved_at = now(), resolution_type = 'fixed', resolution_note = 'n'`))).toBe('23514');
    await upd(`status = 'resolved', resolved_at = now(), resolution_type = 'fixed', resolution_note = 'done'`);
    expect(await expectPgError(() => upd(`status = 'postmortem'`))).toBe('23514');
    await upd(`status = 'postmortem', postmortem = 'text'`);
    expect(await expectPgError(() => upd(`resolution_type = 'nonsense'`))).toBe('23514');
    expect(await expectPgError(() => addIncident(a, { title: '' }))).toBe('23514');
    expect(await expectPgError(() => addIncident(a, { severity: 'urgent' }))).toBe('23514');
    expect(await expectPgError(() => addIncident(a, { status: 'closed' }))).toBe('23514');
    expect(await expectPgError(() => addEvent(a, id, { kind: 'made_up' }))).toBe('23514');
  });
});

describe('list_rule_tenants(): the REPLACED function lists organizations with open incidents (ids only)', () => {
  const listAll = async (): Promise<string[]> => {
    const out: string[] = [];
    let after: string | null = null;
    for (let i = 0; i < 10_000; i++) {
      const r: { rows: Array<{ organization_id: string }> } = await pools.worker.query('SELECT * FROM public.list_rule_tenants($1::uuid, 1000)', [after]);
      if (r.rows.length === 0) return out;
      out.push(...r.rows.map((x) => x.organization_id));
      after = r.rows[r.rows.length - 1]!.organization_id;
    }
    throw new Error('did not terminate');
  };

  it('an organization with only an open incident (no rules) is listed; resolved or postmortem alone is not; each open status counts', async () => {
    const open = await seedTenant('inc-enum-open');
    const done = await seedTenant('inc-enum-done');
    const post = await seedTenant('inc-enum-post');
    const none = await seedTenant('inc-enum-none');
    await addIncident(open, { status: 'mitigating' });
    await addIncident(done, { status: 'resolved', resolvedAt: new Date(), resolutionType: 'fixed', resolutionNote: 'n' });
    await addIncident(post, { status: 'postmortem', resolvedAt: new Date(), resolutionType: 'fixed', resolutionNote: 'n', postmortem: 'p' });
    const ids = await listAll();
    expect(ids).toContain(open.orgId);
    expect(ids).not.toContain(done.orgId);
    expect(ids).not.toContain(post.orgId);
    expect(ids).not.toContain(none.orgId);
    expect(new Set(ids).size).toBe(ids.length); // once per organization even with several open incidents
  });
  it('a soft-deleted organization is excluded even with an open incident; the function returns the single column organization_id', async () => {
    const t = await seedTenant('inc-enum-deleted');
    await addIncident(t);
    expect(await listAll()).toContain(t.orgId);
    await withTenant(dbs.owner, t.orgId, (tx) => tx.update(schema.organizations).set({ deletedAt: new Date() }).where(eq(schema.organizations.id, t.orgId)));
    expect(await listAll()).not.toContain(t.orgId);
    const r = await pools.worker.query('SELECT * FROM public.list_rule_tenants(NULL, 1)');
    expect(r.fields.map((f) => f.name)).toEqual(['organization_id']);
  });
  it('hardening is unchanged by the replacement: owner nexus_definer, SECURITY DEFINER, STABLE, fixed search_path, EXECUTE only for nexus_worker (and the owner)', async () => {
    const f = await pools.maint.query(`SELECT pg_get_userbyid(proowner) AS owner, prosecdef, provolatile, proconfig, proretset, pg_get_function_result(oid) AS res FROM pg_proc WHERE oid = 'public.list_rule_tenants(uuid, integer)'::regprocedure`);
    expect(f.rows[0]).toEqual({ owner: 'nexus_definer', prosecdef: true, provolatile: 's', proconfig: ['search_path=pg_catalog, pg_temp'], proretset: true, res: 'TABLE(organization_id uuid)' });
    const acl = await pools.maint.query(`SELECT (aclexplode(proacl)).grantee::regrole::text AS grantee, (aclexplode(proacl)).privilege_type FROM pg_proc WHERE oid = 'public.list_rule_tenants(uuid, integer)'::regprocedure`);
    expect(acl.rows.map((r) => `${r.grantee}:${r.privilege_type}`).sort()).toEqual(['nexus_definer:EXECUTE', 'nexus_worker:EXECUTE']);
    expect(await expectPgError(() => pools.app.query('SELECT * FROM public.list_rule_tenants(NULL, 5)'))).toBe('42501');
    expect(await expectPgError(() => pools.maint.query('SELECT * FROM public.list_rule_tenants(NULL, 5)'))).toBe('42501');
  });
  it('the definer reads only (organization_id, status) of incidents: no title, no other column', async () => {
    const r = await pools.maint.query<{ attname: string }>(`SELECT a.attname FROM pg_attribute a WHERE a.attrelid = 'public.incidents'::regclass AND a.attnum > 0 AND NOT a.attisdropped AND has_column_privilege('nexus_definer', a.attrelid, a.attnum, 'SELECT') ORDER BY a.attname`);
    expect(r.rows.map((x) => x.attname)).toEqual(['organization_id', 'status']);
    for (const col of ['title', 'summary', 'correlation_key', 'assignee_user_id']) {
      const ok = await pools.maint.query<{ ok: boolean }>(`SELECT has_column_privilege('nexus_definer', 'public.incidents'::regclass, $1, 'SELECT') AS ok`, [col]);
      expect(ok.rows[0]!.ok, col).toBe(false);
    }
  });
});
