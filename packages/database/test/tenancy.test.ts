// Tenant isolation, definer lookup boundaries, schema lint. ALL assertions run as NON-owner, NON-superuser roles.
import { afterAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { eq, sql } from 'drizzle-orm';
import { TenantContextError, runMigrations, schema, withTenant } from '../src/index.js';
import { dbs, expectPgError, pools, seedErrorEvent, seedTenant, type Tenant } from './helpers.js';

afterAll(async () => { await Promise.all(Object.values(pools).map((p) => p.end())); });

describe('role preconditions (isolation tests are meaningless as owner/superuser)', () => {
  it('runtime and maintenance logins are not superuser and have no BYPASSRLS; the system role does not exist yet', async () => {
    const r = await pools.owner.query<{ rolname: string; rolsuper: boolean; rolbypassrls: boolean }>(`SELECT rolname, rolsuper, rolbypassrls FROM pg_roles WHERE rolname LIKE 'nexus_%'`);
    expect(r.rows.length).toBeGreaterThanOrEqual(6);
    for (const row of r.rows) { expect(row.rolsuper, row.rolname).toBe(false); expect(row.rolbypassrls, row.rolname).toBe(false); }
  });

  it('connections really are the intended roles', async () => {
    for (const [name, pool] of [['nexus_app', pools.app], ['nexus_worker', pools.worker], ['nexus_maint', pools.maint]] as const) {
      expect((await pool.query('SELECT current_user AS u')).rows[0].u).toBe(name);
    }
  });

  it('table ownership: partitioned parents belong to nexus_partitioner; every other tenant table to nexus_owner', async () => {
    const r = await pools.owner.query<{ tablename: string; tableowner: string }>(`SELECT tablename, tableowner FROM pg_tables WHERE schemaname = 'public' AND tablename IN ('error_events','ingest_requests','projects','error_groups','api_keys')`);
    const owners = Object.fromEntries(r.rows.map((x) => [x.tablename, x.tableowner]));
    expect(owners).toMatchObject({ error_events: 'nexus_partitioner', ingest_requests: 'nexus_partitioner', projects: 'nexus_owner', error_groups: 'nexus_owner', api_keys: 'nexus_owner' });
  });

  it('runtime roles hold no DDL: no CREATE on schema public, cannot create a table', async () => {
    for (const role of ['nexus_app', 'nexus_worker']) {
      expect((await pools.owner.query('SELECT has_schema_privilege($1, $2, $3) AS ok', [role, 'public', 'CREATE'])).rows[0].ok, role).toBe(false);
    }
    expect(await expectPgError(() => pools.app.query('CREATE TABLE evil (id int)'))).toBe('42501');
    expect(await expectPgError(() => pools.worker.query('CREATE TABLE evil (id int)'))).toBe('42501');
  });
});

describe('fail closed and cross-tenant denial', () => {
  let a: Tenant;
  let b: Tenant;
  it('seeds two tenants', async () => { a = await seedTenant('a'); b = await seedTenant('b'); await seedErrorEvent(a); await seedErrorEvent(b); });

  it('no tenant context: zero rows on every tenant table, for both runtime roles', async () => {
    for (const table of ['organizations', 'projects', 'environments', 'services', 'api_keys', 'error_groups', 'error_events', 'ingest_requests', 'ingest_idempotency']) {
      for (const pool of [pools.app, pools.worker]) {
        const r = await pool.query(`SELECT count(*)::int AS n FROM ${table}`).catch((e) => ({ rows: [{ n: `denied:${(e as { code?: string }).code}` }] }));
        expect([0, 'denied:42501'], `${table}`).toContain(r.rows[0].n);
      }
    }
  });

  it('no tenant context: writes are rejected (WITH CHECK), SQLSTATE 42501', async () => {
    expect(await expectPgError(() => dbs.worker.insert(schema.services).values({ id: randomUUID(), organizationId: a.orgId, projectId: a.projectId, name: 'x' }))).toBe('42501');
  });

  it('org A sees only its own rows; org B only its own (regular and partitioned tables)', async () => {
    for (const [t, other] of [[a, b], [b, a]] as const) {
      const projects = await withTenant(dbs.app, t.orgId, (tx) => tx.select().from(schema.projects));
      expect(projects.map((p) => p.id)).toEqual([t.projectId]);
      const events = await withTenant(dbs.app, t.orgId, (tx) => tx.select().from(schema.errorEvents));
      expect(events.length).toBe(1);
      expect(events.every((e) => e.organizationId === t.orgId)).toBe(true);
      expect(events.some((e) => e.organizationId === other.orgId)).toBe(false);
    }
  });

  it('A cannot read B by exact id; UPDATE/DELETE of B rows affect 0 rows; INSERT as B under A is rejected', async () => {
    expect(await withTenant(dbs.app, a.orgId, (tx) => tx.select().from(schema.projects).where(eq(schema.projects.id, b.projectId)))).toEqual([]);
    const upd = await withTenant(dbs.worker, a.orgId, (tx) => tx.execute(sql`UPDATE error_groups SET title = 'hacked' WHERE organization_id = ${b.orgId}`));
    expect(upd.rowCount).toBe(0);
    expect(await expectPgError(() => withTenant(dbs.worker, a.orgId, (tx) => tx.insert(schema.services).values({ id: randomUUID(), organizationId: b.orgId, projectId: b.projectId, name: 'x' })))).toBe('42501');
    const intact = await withTenant(dbs.app, b.orgId, (tx) => tx.select().from(schema.errorGroups));
    expect(intact[0]?.title).toBe('boom');
  });

  it('composite foreign keys block a cross-tenant parent reference even when the row is invisible', async () => {
    // A tries to attach a service to B's project: the FK (organization_id, project_id) finds no (A, B.project) pair
    const code = await expectPgError(() => withTenant(dbs.worker, a.orgId, (tx) => tx.insert(schema.services).values({ id: randomUUID(), organizationId: a.orgId, projectId: b.projectId, name: 'x' })));
    expect(code).toBe('23503');
  });

  it('worker handler pattern: a job referencing another tenant\'s row id sees nothing (poison, never searched across tenants)', async () => {
    const rows = await withTenant(dbs.worker, a.orgId, (tx) => tx.select().from(schema.errorGroups).where(eq(schema.errorGroups.organizationId, b.orgId)));
    expect(rows).toEqual([]);
  });

  it('context is transaction-local: a pooled connection used for tenant A shows nothing afterwards', async () => {
    await withTenant(dbs.app, a.orgId, (tx) => tx.select().from(schema.projects));
    const leaked = await pools.app.query(`SELECT current_setting('app.org_id', true) AS v, (SELECT count(*)::int FROM projects) AS n`);
    expect([null, '']).toContain(leaked.rows[0].v);
    expect(leaked.rows[0].n).toBe(0);
  });

  it('non-UUID organization ids are rejected before any SQL runs (TenantContextError), including injection strings', async () => {
    for (const bad of ['', 'not-a-uuid', `${a.orgId}'; DROP TABLE projects; --`]) {
      await expect(withTenant(dbs.app, bad, async () => 1)).rejects.toBeInstanceOf(TenantContextError);
    }
    expect((await withTenant(dbs.app, a.orgId, (tx) => tx.select().from(schema.projects))).length).toBe(1);
  });
});

describe('pre-tenant API-key lookup (SECURITY DEFINER, ADR-003 3.4)', () => {
  let t: Tenant;
  it('seeds a key', async () => { t = await seedTenant('k'); });

  it('works pre-tenant for BOTH runtime roles and returns exactly the 7 documented columns', async () => {
    for (const pool of [pools.app, pools.worker]) {
      const r = await pool.query('SELECT * FROM auth_lookup_api_key($1)', [t.prefix]);
      expect(r.rows.length).toBe(1);
      expect(Object.keys(r.rows[0]).sort()).toEqual(['environment_id', 'key_id', 'organization_id', 'project_id', 'revoke_at', 'secret_hash', 'status']);
      expect(r.rows[0].organization_id).toBe(t.orgId);
    }
    expect((await pools.app.query('SELECT * FROM auth_lookup_api_key($1)', ['nxs_unknown'])).rows.length).toBe(0);
  });

  it('the table itself stays closed pre-tenant, and the function cannot be coaxed into returning other columns', async () => {
    expect((await pools.app.query('SELECT count(*)::int AS n FROM api_keys')).rows[0].n).toBe(0);
    expect(await expectPgError(() => pools.app.query('SELECT name FROM auth_lookup_api_key($1)', [t.prefix]))).toBe('42703');
  });

  it('hardening: owned by nexus_definer, SECURITY DEFINER, fixed search_path, EXECUTE only for app and worker', async () => {
    const f = await pools.owner.query<{ owner: string; secdef: boolean; config: string[] | null; acl: string[] | null }>(
      `SELECT pg_get_userbyid(p.proowner) AS owner, p.prosecdef AS secdef, p.proconfig AS config, p.proacl::text[] AS acl
         FROM pg_proc p WHERE p.proname = 'auth_lookup_api_key' AND p.pronamespace = 'public'::regnamespace`);
    expect(f.rows[0]?.owner).toBe('nexus_definer');
    expect(f.rows[0]?.secdef).toBe(true);
    expect(f.rows[0]?.config).toContain('search_path=pg_catalog, pg_temp');
    const acl = (f.rows[0]?.acl ?? []).join(',');
    expect(acl).toContain('nexus_app=X');
    expect(acl).toContain('nexus_worker=X');
    expect(acl).not.toMatch(/(^|,)=X/); // no PUBLIC execute
    expect(await expectPgError(() => pools.maint.query('SELECT * FROM auth_lookup_api_key($1)', [t.prefix]))).toBe('42501');
  });

  it('definer role boundaries: NOLOGIN, SELECT on a fixed column list of api_keys only, no access to any other tenant table', async () => {
    const role = await pools.owner.query('SELECT rolcanlogin, rolbypassrls, rolsuper FROM pg_roles WHERE rolname = $1', ['nexus_definer']);
    expect(role.rows[0]).toEqual({ rolcanlogin: false, rolbypassrls: false, rolsuper: false });
    const grants = await pools.owner.query<{ table_name: string; column_name: string }>(`SELECT table_name, column_name FROM information_schema.column_privileges WHERE grantee = 'nexus_definer' AND table_schema = 'public'`);
    expect([...new Set(grants.rows.map((g) => g.table_name))].sort()).toEqual(['api_keys', 'incidents', 'ingest_idempotency', 'invitations', 'notification_deliveries', 'organization_members', 'organizations', 'rules', 'services', 'users']); // + notification_deliveries, organization_members, users (0012/0013, task 3.13) // incidents: list_rule_tenants open-incidents half (0007); each backs a SECURITY DEFINER function (api-key lookup, invitation lookup, idempotency purge, list_rule_tenants: organizations + rules; list_dependency_tenants: organizations + services)
    const cols = (t: string) => [...new Set(grants.rows.filter((g) => g.table_name === t).map((g) => g.column_name))].sort();
    expect(cols('api_keys')).toEqual(['environment_id', 'id', 'organization_id', 'prefix', 'project_id', 'revoke_at', 'secret_hash', 'status']);
    expect(cols('organizations')).toEqual(['data_purged_at', 'deleted_at', 'id']); // list_rule_tenants (ADR-003 3.7): ids only; data_purged_at since 0015 (purge functions, task 3.17)
    expect(cols('incidents')).toEqual(['organization_id', 'status']); // list_rule_tenants open-incidents half (0007): tenant id and status only
    expect(cols('rules')).toEqual(['deleted_at', 'enabled', 'eval_interval_seconds', 'organization_id']);
    expect(cols('services')).toEqual(['organization_id', 'project_id']); // list_dependency_tenants (0008): ids only
    expect(cols('invitations')).toEqual(['accepted_at', 'email', 'expires_at', 'id', 'organization_id', 'revoked_at', 'role', 'token_hash']);
    const policy = await pools.owner.query(`SELECT cmd, roles::text FROM pg_policies WHERE tablename = 'api_keys' AND policyname = 'auth_lookup_definer'`);
    expect(policy.rows[0]).toMatchObject({ cmd: 'SELECT', roles: '{nexus_definer}' });
  });

  it('key rotation fields are returned so the caller can enforce status and revoke_at (revoked keys are still returned, not hidden)', async () => {
    await withTenant(dbs.owner, t.orgId, (tx) => tx.update(schema.apiKeys).set({ status: 'revoked', revokedAt: new Date() }).where(eq(schema.apiKeys.id, t.apiKeyId)));
    const r = await pools.app.query('SELECT status FROM auth_lookup_api_key($1)', [t.prefix]);
    expect(r.rows[0].status).toBe('revoked');
  });
});

describe('schema lint (CI gate)', () => {
  it('every table with organization_id (including every partition) has RLS enabled AND forced and at least one policy', async () => {
    const r = await pools.owner.query<{ relname: string; relrowsecurity: boolean; relforcerowsecurity: boolean; policies: number }>(
      `SELECT c.relname, c.relrowsecurity, c.relforcerowsecurity, (SELECT count(*)::int FROM pg_policy p WHERE p.polrelid = c.oid) AS policies
         FROM pg_class c
        WHERE c.relkind IN ('r', 'p') AND c.relnamespace = 'public'::regnamespace
          AND (c.relname = 'organizations' OR EXISTS (SELECT 1 FROM pg_attribute a WHERE a.attrelid = c.oid AND a.attname = 'organization_id' AND NOT a.attisdropped))`);
    const names = r.rows.map((x) => x.relname);
    expect(names).toEqual(expect.arrayContaining(['organizations', 'projects', 'environments', 'services', 'api_keys', 'error_groups', 'ingest_idempotency', 'ingest_requests', 'error_events']));
    expect(names.filter((n) => /^(error_events|ingest_requests)_p\d{8}$/.test(n)).length).toBeGreaterThanOrEqual(8); // partitions are linted too
    const bad = r.rows.filter((x) => !x.relrowsecurity || !x.relforcerowsecurity || x.policies < 1).map((x) => x.relname);
    expect(bad).toEqual([]);
  });

  it('runtime roles have no grants on any partition and nothing is granted to PUBLIC on tenant tables', async () => {
    const parts = await pools.owner.query<{ grantee: string; table_name: string }>(
      `SELECT grantee, table_name FROM information_schema.role_table_grants WHERE table_schema = 'public' AND grantee IN ('nexus_app','nexus_worker','PUBLIC') AND (table_name ~ '^(error_events|ingest_requests)_p[0-9]{8}$')`);
    expect(parts.rows).toEqual([]);
    const pub = await pools.owner.query(`SELECT table_name FROM information_schema.role_table_grants WHERE table_schema = 'public' AND grantee = 'PUBLIC'`);
    expect(pub.rows).toEqual([]);
  });

  it('migrations are idempotent: a second run applies nothing', async () => {
    const r = await runMigrations(pools.owner);
    expect(r.applied).toEqual([]);
    expect(r.skipped.length).toBeGreaterThanOrEqual(2);
  });
});
