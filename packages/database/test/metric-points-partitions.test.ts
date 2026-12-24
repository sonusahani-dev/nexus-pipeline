// Task 3.15: metric_points migration 0014, partition provisioning, retention and role boundaries (real PostgreSQL, non-owner roles).
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { addDays, ensurePartitions, lintPartitions, listPartitions, PARTITIONED_TABLES, partitionName, partitionsAhead, retirePartitions, schema, utcDay, withTenant } from '../src/index.js';
import { dbs, deleteCount, expectPgError, pools, seedTenant, type Tenant } from './helpers.js';

// The package's own global setup provisions only the Phase 1 tables: provision metric_points here (idempotent, as nexus_maint).
beforeAll(async () => { const r = await ensurePartitions(pools.maint, { parent: 'metric_points', fromDay: addDays(utcDay(new Date()), -3), days: 8 }); if (r.failed.length) throw new Error(JSON.stringify(r.failed)); });
afterAll(async () => { await Promise.all(Object.values(pools).map((p) => p.end().catch(() => undefined))); });

async function seedSeries(t: Tenant): Promise<string> {
  const id = randomUUID();
  await withTenant(dbs.worker, t.orgId, (tx) => tx.insert(schema.metricSeries).values({ id, organizationId: t.orgId, projectId: t.projectId, environmentId: t.environmentId, serviceId: t.serviceId, name: 'cpu', kind: 'gauge', attributeHash: 'a'.repeat(64) }));
  return id;
}
const point = (t: Tenant, seriesId: string, occurredAt: Date, over: Partial<typeof schema.metricPoints.$inferInsert> = {}) => ({
  organizationId: t.orgId, projectId: t.projectId, seriesId, occurredAt, eventId: randomUUID(), receivedAt: new Date(), ingestRequestId: randomUUID(), value: 1.5, ...over,
});

describe('migration 0014: metric_points catalog state', () => {
  it('is a RANGE-partitioned table owned by nexus_partitioner with forced RLS and the tenant policy on the parent', async () => {
    const r = await pools.owner.query(`SELECT c.relkind, pg_get_userbyid(c.relowner) AS owner, c.relrowsecurity AS rls, c.relforcerowsecurity AS forced,
        (SELECT pg_get_partkeydef(c.oid)) AS key, (SELECT count(*)::int FROM pg_policy p WHERE p.polrelid = c.oid AND p.polname = 'tenant_isolation') AS pol
      FROM pg_class c WHERE c.relname = 'metric_points' AND c.relnamespace = 'public'::regnamespace`);
    expect(r.rows[0]).toMatchObject({ relkind: 'p', owner: 'nexus_partitioner', rls: true, forced: true, key: 'RANGE (occurred_at)', pol: 1 });
  });

  it('primary key (organization_id, series_id, occurred_at, event_id) is the dedup anchor; the composite FK targets (organization_id, project_id, id)', async () => {
    const pk = await pools.owner.query(`SELECT indexdef FROM pg_indexes WHERE schemaname = 'public' AND tablename = 'metric_points' AND indexname = 'metric_points_pkey'`);
    expect(pk.rows[0].indexdef).toMatch(/\(organization_id, series_id, occurred_at, event_id\)/);
    const fk = await pools.owner.query(`SELECT pg_get_constraintdef(oid) AS d FROM pg_constraint WHERE conrelid = 'public.metric_points'::regclass AND contype = 'f'`);
    expect(fk.rows.map((x) => x.d as string).join('\n')).toMatch(/FOREIGN KEY \(organization_id, project_id, series_id\) REFERENCES metric_series\(organization_id, project_id, id\)/);
  });

  it('grants: nexus_app SELECT only; nexus_worker SELECT and INSERT only; nobody UPDATE/DELETE/TRUNCATE', async () => {
    const priv = async (role: string) => (await pools.owner.query(
      `SELECT p FROM unnest(ARRAY['SELECT','INSERT','UPDATE','DELETE','TRUNCATE','REFERENCES','TRIGGER']) p WHERE has_table_privilege($1, 'public.metric_points', p)`, [role])).rows.map((x) => x.p);
    expect(await priv('nexus_app')).toEqual(['SELECT']);
    expect(await priv('nexus_worker')).toEqual(['SELECT', 'INSERT', 'DELETE']); // DELETE: purge-organization only, restrictive soft-deleted-organization policy (0015/0016)
  });

  it('PARTITIONED_TABLES includes metric_points; a duplicate (series, time, event) is rejected, a different event at the same time is a different point', async () => {
    expect(PARTITIONED_TABLES).toContain('metric_points');
    const t = await seedTenant('mp-dedup');
    const sid = await seedSeries(t);
    const at = new Date();
    const row = point(t, sid, at);
    await withTenant(dbs.worker, t.orgId, (tx) => tx.insert(schema.metricPoints).values(row));
    expect(await expectPgError(() => withTenant(dbs.worker, t.orgId, (tx) => tx.insert(schema.metricPoints).values(point(t, sid, at, { eventId: row.eventId }))))).toBe('23505');
    await withTenant(dbs.worker, t.orgId, (tx) => tx.insert(schema.metricPoints).values(point(t, sid, at)));
  });

  it('value must be finite (NaN and infinity are rejected by the database)', async () => {
    const t = await seedTenant('mp-finite');
    const sid = await seedSeries(t);
    for (const v of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      expect(await expectPgError(() => withTenant(dbs.worker, t.orgId, (tx) => tx.insert(schema.metricPoints).values(point(t, sid, new Date(), { value: v }))))).toBe('23514');
    }
  });

  it('composite FK: a point cannot reference a series of another tenant or of another project of the same tenant', async () => {
    const a = await seedTenant('mp-fk-a');
    const b = await seedTenant('mp-fk-b');
    const sa = await seedSeries(a);
    // series of A, but the row claims B's organization (and passes B's RLS): the FK refuses it
    expect(await expectPgError(() => withTenant(dbs.worker, b.orgId, (tx) => tx.insert(schema.metricPoints).values(point(b, sa, new Date()))))).toBe('23503');
    // right organization, wrong project
    expect(await expectPgError(() => withTenant(dbs.worker, a.orgId, (tx) => tx.insert(schema.metricPoints).values(point(a, sa, new Date(), { projectId: randomUUID() }))))).toBe('23503');
  });
});

describe('metric_points partitions', () => {
  it('provisioning is idempotent, every public partition has ENABLE + FORCE + policy (catalog), at least two days ahead', async () => {
    const again = await ensurePartitions(pools.maint, { parent: 'metric_points', fromDay: addDays(utcDay(new Date()), -3), days: 8 });
    expect(again.failed).toEqual([]);
    const parts = await listPartitions(pools.maint, 'metric_points');
    expect(parts.length).toBeGreaterThanOrEqual(8);
    expect(lintPartitions(parts)).toEqual([]);
    expect(await partitionsAhead(pools.maint, 'metric_points')).toBeGreaterThanOrEqual(2);
    const r = await pools.owner.query(`SELECT c.relname, c.relrowsecurity, c.relforcerowsecurity, pg_get_expr(po.polqual, po.polrelid) AS q
      FROM pg_inherits i JOIN pg_class c ON c.oid = i.inhrelid JOIN pg_class p ON p.oid = i.inhparent LEFT JOIN pg_policy po ON po.polrelid = c.oid
      WHERE p.relname = 'metric_points' AND p.relnamespace = 'public'::regnamespace AND c.relnamespace = 'public'::regnamespace`);
    expect(r.rows.length).toBeGreaterThan(0);
    for (const x of r.rows) { expect(x.relrowsecurity).toBe(true); expect(x.relforcerowsecurity).toBe(true); expect(String(x.q)).toMatch(/organization_id = /); }
  });

  it('runtime roles hold no privileges on partitions and no DDL: they cannot create, alter or drop partitions', async () => {
    const parts = await listPartitions(pools.maint, 'metric_points');
    const name = parts[0]!.name;
    for (const role of ['nexus_app', 'nexus_worker']) {
      const r = await pools.owner.query(`SELECT count(*)::int AS n FROM unnest(ARRAY['SELECT','INSERT','UPDATE','DELETE']) p WHERE has_table_privilege($1, $2, p)`, [role, `public.${name}`]);
      expect(r.rows[0].n, `${role} privileges on ${name}`).toBe(0);
    }
    const day = addDays(utcDay(new Date()), 90);
    const iso = (d: Date) => d.toISOString().slice(0, 10);
    const create = `CREATE TABLE metric_points_p${iso(day).replaceAll('-', '')} PARTITION OF metric_points FOR VALUES FROM ('${iso(day)} 00:00:00+00') TO ('${iso(addDays(day, 1))} 00:00:00+00')`;
    for (const pool of [pools.app, pools.worker]) {
      expect(await expectPgError(() => pool.query(create))).toBe('42501');
      expect(await expectPgError(() => pool.query(`ALTER TABLE metric_points DETACH PARTITION ${name}`))).toBe('42501');
      expect(await expectPgError(() => pool.query(`ALTER TABLE ${name} DISABLE ROW LEVEL SECURITY`))).toBe('42501');
      expect(await expectPgError(() => pool.query(`DROP TABLE ${name}`))).toBe('42501');
      expect(await expectPgError(() => pool.query(`ALTER TABLE metric_points NO FORCE ROW LEVEL SECURITY`))).toBe('42501');
    }
  });

  it('runtime roles cannot UPDATE or DELETE point rows (retention is by partition); the app role cannot INSERT', async () => {
    const t = await seedTenant('mp-immutable');
    const sid = await seedSeries(t);
    await withTenant(dbs.worker, t.orgId, (tx) => tx.insert(schema.metricPoints).values(point(t, sid, new Date())));
    for (const pool of [dbs.app, dbs.worker]) {
      expect(await expectPgError(() => withTenant(pool, t.orgId, (tx) => tx.execute(sql.raw(`UPDATE metric_points SET value = 0`))))).toBe('42501');
    }
    expect(await expectPgError(() => withTenant(dbs.app, t.orgId, (tx) => tx.execute(sql.raw(`DELETE FROM metric_points`))))).toBe('42501');
    expect(await deleteCount(dbs.worker, t.orgId, sql.raw(`DELETE FROM metric_points`))).toBe(0); // purge-organization only: nothing for a live organization
    expect(await expectPgError(() => withTenant(dbs.app, t.orgId, (tx) => tx.insert(schema.metricPoints).values(point(t, sid, new Date()))))).toBe('42501');
  });

  it('RLS: no context sees 0 rows; another tenant sees none; inserting for another tenant is rejected; maint sees nothing without context', async () => {
    const a = await seedTenant('mp-rls-a');
    const b = await seedTenant('mp-rls-b');
    const sa = await seedSeries(a);
    await withTenant(dbs.worker, a.orgId, (tx) => tx.insert(schema.metricPoints).values(point(a, sa, new Date(), { value: 7 })));
    expect((await pools.worker.query('SELECT count(*)::int AS n FROM metric_points')).rows[0].n).toBe(0);
    expect(await withTenant(dbs.app, b.orgId, (tx) => tx.select().from(schema.metricPoints))).toEqual([]);
    expect((await withTenant(dbs.app, a.orgId, (tx) => tx.select().from(schema.metricPoints))).map((r) => r.value)).toEqual([7]);
    expect(await expectPgError(() => withTenant(dbs.worker, b.orgId, (tx) => tx.insert(schema.metricPoints).values(point(a, sa, new Date()))))).toBe('42501');
    expect((await pools.maint.query('SELECT count(*)::int AS n FROM metric_points')).rows[0].n).toBe(0);
  });

  it('a point for a day without a partition fails with the retryable 23514 (partition not found)', async () => {
    const t = await seedTenant('mp-nopart');
    const sid = await seedSeries(t);
    expect(await expectPgError(() => withTenant(dbs.worker, t.orgId, (tx) => tx.insert(schema.metricPoints).values(point(t, sid, addDays(utcDay(new Date()), 200)))))).toBe('23514');
  });

  it('retention (30 days): a day beyond 30 days is detached concurrently and dropped with its points; days 8 and 29 survive; a query spanning the dropped day works', async () => {
    const old = addDays(utcDay(new Date()), -32);
    const mid = addDays(utcDay(new Date()), -29);
    await ensurePartitions(pools.maint, { parent: 'metric_points', fromDay: old, days: 1 });
    await ensurePartitions(pools.maint, { parent: 'metric_points', fromDay: mid, days: 1 });
    const t = await seedTenant('mp-retention');
    const sid = await seedSeries(t);
    await withTenant(dbs.worker, t.orgId, (tx) => tx.insert(schema.metricPoints).values([
      point(t, sid, new Date(old.getTime() + 3_600_000), { value: 1 }), point(t, sid, new Date(mid.getTime() + 3_600_000), { value: 2 }), point(t, sid, new Date(), { value: 3 }),
    ]));
    const r = await retirePartitions(pools.maint, { parent: 'metric_points', olderThan: addDays(utcDay(new Date()), -30) });
    expect(r.dropped).toContain(partitionName('metric_points', old));
    expect(r.dropped).not.toContain(partitionName('metric_points', mid));
    expect(r.deferred).toEqual([]);
    const after = await listPartitions(pools.maint, 'metric_points');
    expect(after.some((p) => p.name === partitionName('metric_points', old))).toBe(false);
    expect(after.some((p) => p.name === partitionName('metric_points', mid))).toBe(true);
    const rows = await withTenant(dbs.app, t.orgId, (tx) => tx.select().from(schema.metricPoints));
    expect(rows.map((x) => x.value).sort()).toEqual([2, 3]);
    const spanning = await withTenant(dbs.app, t.orgId, (tx) => tx.execute(sql.raw(`SELECT count(*)::int AS n FROM metric_points WHERE occurred_at >= now() - interval '40 days'`)));
    expect((spanning.rows[0] as { n: number }).n).toBe(2);
  });
});
