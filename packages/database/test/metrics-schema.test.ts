// Task 3.15: migration 0014 metric_series (catalog state, grants, RLS, composite FKs, the hard per-project cardinality guard) on real PostgreSQL, non-owner roles.
import { afterAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { schema, withTenant } from '../src/index.js';
import { dbs, deleteCount, expectPgError, pools, seedTenant, type Tenant } from './helpers.js';

afterAll(async () => { await Promise.all(Object.values(pools).map((p) => p.end().catch(() => undefined))); });

const hash = () => randomUUID().replaceAll('-', '') + randomUUID().replaceAll('-', '');
const series = (t: Tenant, over: Partial<typeof schema.metricSeries.$inferInsert> = {}) => ({
  id: randomUUID(), organizationId: t.orgId, projectId: t.projectId, environmentId: t.environmentId, serviceId: t.serviceId, name: 'cpu', kind: 'gauge', attributeHash: hash(), attributes: {}, ...over,
});

describe('migration 0014: metric_series', () => {
  it('has forced RLS with the tenant policy, the unique identity key and no PUBLIC grants', async () => {
    const r = await pools.owner.query(`SELECT c.relrowsecurity AS rls, c.relforcerowsecurity AS forced,
        (SELECT count(*)::int FROM pg_policy p WHERE p.polrelid = c.oid AND p.polname = 'tenant_isolation') AS pol
      FROM pg_class c WHERE c.relname = 'metric_series' AND c.relnamespace = 'public'::regnamespace`);
    expect(r.rows[0]).toMatchObject({ rls: true, forced: true, pol: 1 });
    const idx = await pools.owner.query(`SELECT indexdef FROM pg_indexes WHERE schemaname = 'public' AND tablename = 'metric_series' AND indexdef ILIKE '%UNIQUE%'`);
    expect(idx.rows.map((x) => x.indexdef as string).some((d) => /\(organization_id, project_id, environment_id, service_id, name, attribute_hash\)/.test(d))).toBe(true);
    const pub = await pools.owner.query(`SELECT count(*)::int AS n FROM information_schema.role_table_grants WHERE table_schema = 'public' AND table_name IN ('metric_series', 'metric_points') AND grantee = 'PUBLIC'`);
    expect(pub.rows[0].n).toBe(0);
  });

  it('grants: nexus_app SELECT only; nexus_worker SELECT, INSERT and UPDATE of last_seen_at only', async () => {
    const priv = async (role: string, table: string) => (await pools.owner.query(
      `SELECT p FROM unnest(ARRAY['SELECT','INSERT','UPDATE','DELETE','TRUNCATE','TRIGGER']) p WHERE has_table_privilege($1, $2, p)`, [role, table])).rows.map((x) => x.p);
    expect(await priv('nexus_app', 'public.metric_series')).toEqual(['SELECT']);
    expect(await priv('nexus_worker', 'public.metric_series')).toEqual(['SELECT', 'INSERT', 'DELETE']); // table-level UPDATE is NOT held, only the column grant below
    const col = async (role: string, column: string) => (await pools.owner.query(`SELECT has_column_privilege($1, 'public.metric_series', $2, 'UPDATE') AS ok`, [role, column])).rows[0].ok as boolean;
    expect(await col('nexus_worker', 'last_seen_at')).toBe(true);
    for (const c of ['name', 'kind', 'attributes', 'attribute_hash', 'organization_id', 'service_id', 'unit']) expect(await col('nexus_worker', c), c).toBe(false);
    expect(await col('nexus_app', 'last_seen_at')).toBe(false);
  });

  it('the worker can insert and touch last_seen_at but cannot change identity columns or delete; the app role cannot write at all', async () => {
    const t = await seedTenant('ms-grants');
    const s = series(t);
    await withTenant(dbs.worker, t.orgId, (tx) => tx.insert(schema.metricSeries).values(s));
    await withTenant(dbs.worker, t.orgId, (tx) => tx.execute(sql`update metric_series set last_seen_at = now() where id = ${s.id}::uuid`));
    expect(await expectPgError(() => withTenant(dbs.worker, t.orgId, (tx) => tx.execute(sql`update metric_series set name = 'x' where id = ${s.id}::uuid`)))).toBe('42501');
    expect(await deleteCount(dbs.worker, t.orgId, sql`delete from metric_series`)).toBe(0); // DELETE exists for purge-organization only (0015/0016): nothing for a live organization
    expect(await expectPgError(() => withTenant(dbs.app, t.orgId, (tx) => tx.insert(schema.metricSeries).values(series(t))))).toBe('42501');
    expect(await expectPgError(() => withTenant(dbs.app, t.orgId, (tx) => tx.execute(sql`update metric_series set last_seen_at = now()`)))).toBe('42501');
  });

  it('identity is unique per (organization, project, environment, service, name, attribute_hash); a different hash or name is a different series', async () => {
    const t = await seedTenant('ms-unique');
    const s = series(t);
    await withTenant(dbs.worker, t.orgId, (tx) => tx.insert(schema.metricSeries).values(s));
    expect(await expectPgError(() => withTenant(dbs.worker, t.orgId, (tx) => tx.insert(schema.metricSeries).values(series(t, { attributeHash: s.attributeHash }))))).toBe('23505');
    await withTenant(dbs.worker, t.orgId, (tx) => tx.insert(schema.metricSeries).values([series(t), series(t, { attributeHash: s.attributeHash, name: 'mem' })]));
  });

  it('value checks: kind enum, hash shape, name length, attributes object and size are enforced by the database', async () => {
    const t = await seedTenant('ms-checks');
    const code = (v: Partial<typeof schema.metricSeries.$inferInsert>) => expectPgError(() => withTenant(dbs.worker, t.orgId, (tx) => tx.insert(schema.metricSeries).values(series(t, v))));
    expect(await code({ kind: 'histogram' })).toBe('23514');
    expect(await code({ attributeHash: 'nothex' })).toBe('23514');
    expect(await code({ name: '' })).toBe('23514');
    expect(await code({ name: 'n'.repeat(201) })).toBe('23514');
    expect(await code({ attributes: { k: 'v'.repeat(3000) } })).toBe('23514');
    expect(await code({ attributes: [] as never })).toBe('23514');
  });

  it('RLS: no context sees 0 rows; another tenant sees none; inserting for another tenant is rejected', async () => {
    const a = await seedTenant('ms-rls-a');
    const b = await seedTenant('ms-rls-b');
    await withTenant(dbs.worker, a.orgId, (tx) => tx.insert(schema.metricSeries).values(series(a, { name: 'only-a' })));
    expect((await pools.worker.query('SELECT count(*)::int AS n FROM metric_series')).rows[0].n).toBe(0);
    expect(await withTenant(dbs.app, b.orgId, (tx) => tx.select().from(schema.metricSeries))).toEqual([]);
    expect((await withTenant(dbs.app, a.orgId, (tx) => tx.select().from(schema.metricSeries))).map((r) => r.name)).toEqual(['only-a']);
    expect(await expectPgError(() => withTenant(dbs.worker, b.orgId, (tx) => tx.insert(schema.metricSeries).values(series(a))))).toBe('42501');
  });

  it('composite FKs keep a series inside its tenant: a foreign project, environment or service is rejected', async () => {
    const a = await seedTenant('ms-fk-a');
    const b = await seedTenant('ms-fk-b');
    for (const v of [{ projectId: b.projectId }, { environmentId: b.environmentId }, { serviceId: b.serviceId }]) {
      expect(await expectPgError(() => withTenant(dbs.worker, a.orgId, (tx) => tx.insert(schema.metricSeries).values(series(a, v))))).toBe('23503');
    }
  });
});

describe('hard cardinality guard: at most 500 series per project (database trigger)', () => {
  const bulk = (t: Tenant, n: number, from = 0) => Array.from({ length: n }, (_, i) => series(t, { name: `m${from + i}` }));

  it('the 501st series of a project is rejected by the database with program_limit_exceeded (54000); another project of another tenant is unaffected', async () => {
    const a = await seedTenant('ms-cap-a');
    const b = await seedTenant('ms-cap-b');
    await withTenant(dbs.worker, a.orgId, (tx) => tx.insert(schema.metricSeries).values(bulk(a, 500)));
    expect(await expectPgError(() => withTenant(dbs.worker, a.orgId, (tx) => tx.insert(schema.metricSeries).values(series(a, { name: 'one-too-many' }))))).toBe('54000');
    // a failed insert did not consume anything and tenant B's cap is its own
    await withTenant(dbs.worker, b.orgId, (tx) => tx.insert(schema.metricSeries).values(series(b)));
    const n = await withTenant(dbs.app, a.orgId, (tx) => tx.execute(sql`select count(*)::int as n from metric_series`));
    expect((n.rows[0] as { n: number }).n).toBe(500);
  });

  it('a multi-row insert that crosses the cap fails as a whole (nothing is partially created)', async () => {
    const t = await seedTenant('ms-cap-batch');
    await withTenant(dbs.worker, t.orgId, (tx) => tx.insert(schema.metricSeries).values(bulk(t, 498)));
    expect(await expectPgError(() => withTenant(dbs.worker, t.orgId, (tx) => tx.insert(schema.metricSeries).values(bulk(t, 5, 1000))))).toBe('54000');
    const n = await withTenant(dbs.app, t.orgId, (tx) => tx.execute(sql`select count(*)::int as n from metric_series`));
    expect((n.rows[0] as { n: number }).n).toBe(498);
  });

  it('runtime roles cannot drop or disable the guard (no DDL, not the owner)', async () => {
    for (const pool of [pools.app, pools.worker]) {
      expect(await expectPgError(() => pool.query('ALTER TABLE metric_series DISABLE TRIGGER metric_series_cap'))).toBe('42501');
      expect(await expectPgError(() => pool.query('DROP TRIGGER metric_series_cap ON metric_series'))).toBe('42501');
      expect(await expectPgError(() => pool.query('ALTER TABLE metric_series NO FORCE ROW LEVEL SECURITY'))).toBe('42501');
    }
  });
});
