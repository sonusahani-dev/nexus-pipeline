// Migration 0011 (task 3.12): the deployments table and the error_groups release columns. Every security assertion runs as a NON-owner, NON-superuser role
// (nexus_app / nexus_worker); the owner pool only seeds under tenant context (FORCE RLS applies to it too) and introspects the catalog. Unique tenants per test.
import { afterAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { schema, withTenant } from '../src/index.js';
import { dbs, deleteCount, expectPgError, pools, seedTenant, type Tenant } from './helpers.js';

afterAll(async () => { await Promise.all(Object.values(pools).map((p) => p.end())); });

const row = (t: Tenant, over: Partial<typeof schema.deployments.$inferInsert> = {}): typeof schema.deployments.$inferInsert => ({
  id: randomUUID(), organizationId: t.orgId, projectId: t.projectId, environmentId: t.environmentId, serviceId: t.serviceId, eventId: randomUUID(), release: 'v1.0.0', status: 'succeeded',
  occurredAt: new Date(), receivedAt: new Date(), ...over,
});
const workerInsert = (t: Tenant, over: Partial<typeof schema.deployments.$inferInsert> = {}) => withTenant(dbs.worker, t.orgId, (tx) => tx.insert(schema.deployments).values(row(t, over)));

describe('deployments: RLS, grants, structure', () => {
  it('RLS is enabled AND forced with the standard tenant_isolation policy (USING and WITH CHECK on app.org_id)', async () => {
    const c = await pools.maint.query(`SELECT relrowsecurity, relforcerowsecurity FROM pg_class WHERE oid = 'public.deployments'::regclass`);
    expect(c.rows[0]).toEqual({ relrowsecurity: true, relforcerowsecurity: true });
    const p = await pools.maint.query(`SELECT polname, pg_get_expr(polqual, polrelid) AS qual, pg_get_expr(polwithcheck, polrelid) AS withcheck FROM pg_policy WHERE polrelid = 'public.deployments'::regclass`);
    const iso = p.rows.filter((r) => r.polname === 'tenant_isolation');
    expect(iso).toHaveLength(1);
    expect(iso[0].qual).toContain('app.org_id');
    expect(iso[0].withcheck).toContain('app.org_id');
    expect(p.rows.map((r) => r.polname).sort()).toEqual(['purge_deleted_org_only', 'tenant_isolation']); // restrictive worker DELETE (0015/0016, task 3.17)
  });

  it('grants are exactly: PUBLIC none, nexus_app SELECT only, nexus_worker SELECT+INSERT only (no UPDATE/DELETE/TRUNCATE for anybody but the owner)', async () => {
    const priv = async (role: string) => (await pools.maint.query(`SELECT p AS priv FROM unnest(ARRAY['SELECT','INSERT','UPDATE','DELETE','TRUNCATE','REFERENCES','TRIGGER']) p WHERE has_table_privilege($1, 'public.deployments', p) ORDER BY 1`, [role])).rows.map((r) => r.priv);
    expect(await priv('nexus_app')).toEqual(['SELECT']);
    expect(await priv('nexus_worker')).toEqual(['DELETE', 'INSERT', 'SELECT']); // DELETE: purge-organization only, restrictive soft-deleted-organization policy (0015/0016)
    const acl = await pools.maint.query(`SELECT relacl::text AS acl FROM pg_class WHERE oid = 'public.deployments'::regclass`);
    expect(acl.rows[0].acl).not.toMatch(/(^|[{,])=[a-zA-Z]/); // no PUBLIC entry (empty grantee before '=')
  });

  it('nexus_app cannot INSERT (no manual recording path), UPDATE or DELETE; nexus_worker cannot UPDATE or DELETE (append-only facts)', async () => {
    const t = await seedTenant('dep-grants');
    await workerInsert(t);
    expect(await expectPgError(() => withTenant(dbs.app, t.orgId, (tx) => tx.insert(schema.deployments).values(row(t))))).toBe('42501');
    expect(await expectPgError(() => withTenant(dbs.app, t.orgId, (tx) => tx.execute(sql`UPDATE deployments SET release = 'x'`)))).toBe('42501');
    expect(await expectPgError(() => withTenant(dbs.app, t.orgId, (tx) => tx.execute(sql`DELETE FROM deployments`)))).toBe('42501');
    expect(await expectPgError(() => withTenant(dbs.worker, t.orgId, (tx) => tx.execute(sql`UPDATE deployments SET release = 'x'`)))).toBe('42501');
    expect(await deleteCount(dbs.worker, t.orgId, sql.raw('DELETE FROM deployments'))).toBe(0); // live organization: the restrictive purge policy deletes nothing
  });

  it('fail closed without a tenant context, and tenant B sees nothing of tenant A (read as nexus_app and nexus_worker)', async () => {
    const a = await seedTenant('dep-a'); const b = await seedTenant('dep-b');
    await workerInsert(a, { release: 'shared-release' });
    await workerInsert(b, { release: 'shared-release' });
    for (const pool of [pools.app, pools.worker]) expect((await pool.query('SELECT count(*)::int AS n FROM deployments')).rows[0].n).toBe(0);
    for (const db of [dbs.app, dbs.worker]) {
      const rows = await withTenant(db, a.orgId, (tx) => tx.select().from(schema.deployments));
      expect(rows).toHaveLength(1);
      expect(rows[0]!.organizationId).toBe(a.orgId);
    }
  });

  it('WITH CHECK: the worker cannot insert a row for another organization', async () => {
    const a = await seedTenant('dep-wc-a'); const b = await seedTenant('dep-wc-b');
    expect(await expectPgError(() => withTenant(dbs.worker, a.orgId, (tx) => tx.insert(schema.deployments).values(row(b))))).toBe('42501');
  });

  it('composite FKs: environment or service of ANOTHER project (same org) or another tenant are rejected (23503); a NULL service is allowed', async () => {
    const t = await seedTenant('dep-fk'); const other = await seedTenant('dep-fk-other');
    const project2 = randomUUID(); const env2 = randomUUID(); const svc2 = randomUUID();
    await withTenant(dbs.owner, t.orgId, async (tx) => {
      await tx.insert(schema.projects).values({ id: project2, organizationId: t.orgId, name: 'p2', slug: 'p2' });
      await tx.insert(schema.environments).values({ id: env2, organizationId: t.orgId, projectId: project2, name: 'production' });
      await tx.insert(schema.services).values({ id: svc2, organizationId: t.orgId, projectId: project2, name: 'svc2' });
    });
    expect(await expectPgError(() => workerInsert(t, { environmentId: env2 }))).toBe('23503');   // environment of project 2 with project 1
    expect(await expectPgError(() => workerInsert(t, { serviceId: svc2 }))).toBe('23503');       // service of project 2 with project 1
    expect(await expectPgError(() => workerInsert(t, { environmentId: other.environmentId }))).toBe('23503'); // another tenant's environment
    expect(await expectPgError(() => workerInsert(t, { serviceId: other.serviceId }))).toBe('23503');
    expect(await expectPgError(() => workerInsert(t, { projectId: other.projectId }))).toBe('23503');
    await workerInsert(t, { serviceId: null });
    await workerInsert(t, { projectId: project2, environmentId: env2, serviceId: svc2 });
    expect((await withTenant(dbs.worker, t.orgId, (tx) => tx.select().from(schema.deployments))).length).toBe(2);
  });

  it('dedup: a second row with the same (organization, project, event_id) is a unique violation, and ON CONFLICT DO NOTHING inserts nothing', async () => {
    const t = await seedTenant('dep-dedup');
    const eventId = randomUUID();
    await workerInsert(t, { eventId });
    expect(await expectPgError(() => workerInsert(t, { eventId }))).toBe('23505');
    const res = await withTenant(dbs.worker, t.orgId, (tx) => tx.insert(schema.deployments).values(row(t, { eventId })).onConflictDoNothing({ target: [schema.deployments.organizationId, schema.deployments.projectId, schema.deployments.eventId] }).returning({ id: schema.deployments.id }));
    expect(res).toHaveLength(0);
    expect(await withTenant(dbs.worker, t.orgId, (tx) => tx.select().from(schema.deployments))).toHaveLength(1);
  });

  it('CHECK constraints: status, release length, commit sha format, url scheme and length, repository and previous_release length', async () => {
    const t = await seedTenant('dep-checks');
    const bad: Array<Partial<typeof schema.deployments.$inferInsert>> = [
      { status: 'pending' }, { release: '' }, { release: 'r'.repeat(129) }, { commitSha: 'xyz1234' }, { commitSha: 'abc12' }, { commitSha: 'a'.repeat(65) },
      { url: 'javascript:alert(1)' }, { url: 'ftp://x/y' }, { url: 'https://x/' + 'a'.repeat(2048) }, { repository: 'r'.repeat(257) }, { previousRelease: 'p'.repeat(129) },
    ];
    for (const over of bad) expect(await expectPgError(() => workerInsert(t, over)), JSON.stringify(over).slice(0, 80)).toBe('23514');
    for (const status of ['started', 'succeeded', 'failed', 'rolled_back']) await workerInsert(t, { status });
    await workerInsert(t, { release: 'r'.repeat(128), commitSha: 'AbCdEf0', url: 'HTTPS://ci.example.com/run/1', repository: 'r'.repeat(256), previousRelease: 'p'.repeat(128) });
    expect(await withTenant(dbs.worker, t.orgId, (tx) => tx.select().from(schema.deployments))).toHaveLength(5);
  });

  it('every column is writable and readable (drizzle definition matches the migration), including flags and attributes', async () => {
    const t = await seedTenant('dep-columns');
    const id = randomUUID(); const req = randomUUID();
    await workerInsert(t, { id, release: 'v2', status: 'failed', commitSha: 'abcdef1', repository: 'https://github.com/acme/x', previousRelease: 'v1', url: 'https://ci.example.com/1', ingestRequestId: req, flags: ['late'], attributes: { a: 1 } });
    const [r] = await withTenant(dbs.worker, t.orgId, (tx) => tx.select().from(schema.deployments));
    expect(r).toMatchObject({ id, release: 'v2', status: 'failed', commitSha: 'abcdef1', repository: 'https://github.com/acme/x', previousRelease: 'v1', url: 'https://ci.example.com/1', ingestRequestId: req, flags: ['late'], attributes: { a: 1 }, serviceId: t.serviceId });
    expect(r!.createdAt).toBeInstanceOf(Date);
  });

  it('indexes for the list and impact queries exist', async () => {
    const r = await pools.maint.query(`SELECT indexname FROM pg_indexes WHERE tablename = 'deployments'`);
    const names = r.rows.map((x) => x.indexname);
    for (const n of ['deployments_env_time', 'deployments_release', 'deployments_service_time', 'deployments_organization_id_project_id_event_id_key']) expect(names, n).toContain(n);
  });
});

describe('error_groups release columns', () => {
  it('first_seen_release and last_seen_release exist, are nullable text, writable by the worker, NOT writable by nexus_app, readable by both', async () => {
    const t = await seedTenant('dep-groups');
    const col = await pools.maint.query(`SELECT column_name, data_type, is_nullable FROM information_schema.columns WHERE table_name = 'error_groups' AND column_name IN ('first_seen_release','last_seen_release') ORDER BY 1`);
    expect(col.rows).toEqual([{ column_name: 'first_seen_release', data_type: 'text', is_nullable: 'YES' }, { column_name: 'last_seen_release', data_type: 'text', is_nullable: 'YES' }]);
    const groupId = randomUUID();
    await withTenant(dbs.worker, t.orgId, async (tx) => {
      await tx.insert(schema.errorGroups).values({ id: groupId, organizationId: t.orgId, projectId: t.projectId, environmentId: t.environmentId, serviceId: t.serviceId, fingerprint: randomUUID(), fpVersion: 'v1', type: 'Error', firstSeenAt: new Date(), lastSeenAt: new Date(), firstSeenRelease: 'v1' });
      await tx.execute(sql`UPDATE error_groups SET last_seen_release = 'v2' WHERE id = ${groupId}`);
    });
    for (const db of [dbs.app, dbs.worker]) {
      const [g] = await withTenant(db, t.orgId, (tx) => tx.select().from(schema.errorGroups));
      expect(g).toMatchObject({ firstSeenRelease: 'v1', lastSeenRelease: 'v2' });
    }
    expect(await expectPgError(() => withTenant(dbs.app, t.orgId, (tx) => tx.execute(sql`UPDATE error_groups SET first_seen_release = 'hack' WHERE id = ${groupId}`)))).toBe('42501');
    expect(await expectPgError(() => withTenant(dbs.app, t.orgId, (tx) => tx.execute(sql`UPDATE error_groups SET last_seen_release = 'hack' WHERE id = ${groupId}`)))).toBe('42501');
  });
});
