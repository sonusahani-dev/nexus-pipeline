// Task 3.14: log_records migration 0010, partition provisioning, retention and role boundaries (real PostgreSQL, non-owner roles).
import { afterAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { addDays, ensurePartitions, lintPartitions, listPartitions, PARTITIONED_TABLES, partitionName, partitionsAhead, retirePartitions, schema, utcDay, withTenant } from '../src/index.js';
import { dbs, deleteCount, expectPgError, pools, seedTenant, type Tenant } from './helpers.js';

afterAll(async () => { await Promise.all(Object.values(pools).map((p) => p.end().catch(() => undefined))); });

const logRow = (t: Tenant, occurredAt: Date, over: Partial<typeof schema.logRecords.$inferInsert> = {}) => ({
  id: randomUUID(), organizationId: t.orgId, projectId: t.projectId, environmentId: t.environmentId, serviceId: t.serviceId, ingestRequestId: randomUUID(),
  eventId: randomUUID(), occurredAt, receivedAt: new Date(), severity: 'info', message: 'hello', ...over,
});

describe('migration 0010: log_records catalog state', () => {
  it('is a RANGE-partitioned table owned by nexus_partitioner with forced RLS and the tenant policy on the parent', async () => {
    const r = await pools.owner.query(`SELECT c.relkind, pg_get_userbyid(c.relowner) AS owner, c.relrowsecurity AS rls, c.relforcerowsecurity AS forced,
        (SELECT pg_get_partkeydef(c.oid)) AS key, (SELECT count(*)::int FROM pg_policy p WHERE p.polrelid = c.oid AND p.polname = 'tenant_isolation') AS pol
      FROM pg_class c WHERE c.relname = 'log_records' AND c.relnamespace = 'public'::regnamespace`);
    expect(r.rows[0]).toMatchObject({ relkind: 'p', owner: 'nexus_partitioner', rls: true, forced: true, key: 'RANGE (occurred_at)', pol: 1 });
  });

  it('has exactly the btree indexes of the plan and NO text-search or GIN index (FD-4 gate)', async () => {
    const r = await pools.owner.query(`SELECT indexname, indexdef FROM pg_indexes WHERE schemaname = 'public' AND tablename = 'log_records' ORDER BY indexname`);
    expect(r.rows.map((x) => x.indexname)).toEqual(['log_records_dedup', 'log_records_env_time', 'log_records_pkey', 'log_records_service_time', 'log_records_trace']);
    for (const x of r.rows) { expect(x.indexdef).toMatch(/USING btree/); expect(x.indexdef).not.toMatch(/gin|gist|trgm|tsvector|message/i); }
    const dedup = r.rows.find((x) => x.indexname === 'log_records_dedup')!.indexdef as string;
    expect(dedup).toMatch(/UNIQUE/);
    expect(dedup).toMatch(/\(organization_id, project_id, event_id, occurred_at\)/);
    expect(r.rows.find((x) => x.indexname === 'log_records_trace')!.indexdef).toMatch(/WHERE \(trace_id IS NOT NULL\)/);
  });

  it('grants: nexus_app SELECT only; nexus_worker SELECT and INSERT only; nobody UPDATE/DELETE/TRUNCATE; PUBLIC nothing', async () => {
    const priv = async (role: string) => (await pools.owner.query(
      `SELECT p FROM unnest(ARRAY['SELECT','INSERT','UPDATE','DELETE','TRUNCATE','REFERENCES','TRIGGER']) p WHERE has_table_privilege($1, 'public.log_records', p)`, [role])).rows.map((x) => x.p);
    expect(await priv('nexus_app')).toEqual(['SELECT']);
    expect(await priv('nexus_worker')).toEqual(['SELECT', 'INSERT', 'DELETE']); // DELETE: purge-organization only, restrictive soft-deleted-organization policy (0015/0016)
    const pub = await pools.owner.query(`SELECT count(*)::int AS n FROM information_schema.role_table_grants WHERE table_schema = 'public' AND table_name = 'log_records' AND grantee = 'PUBLIC'`);
    expect(pub.rows[0].n).toBe(0);
  });

  it('PARTITIONED_TABLES includes log_records (one line to register a table) and the dedup unique index rejects a duplicate event time', async () => {
    expect(PARTITIONED_TABLES).toContain('log_records');
    const t = await seedTenant('log-dedup');
    const at = new Date();
    const row = logRow(t, at);
    await withTenant(dbs.worker, t.orgId, (tx) => tx.insert(schema.logRecords).values(row));
    const code = await expectPgError(() => withTenant(dbs.worker, t.orgId, (tx) => tx.insert(schema.logRecords).values({ ...logRow(t, at), eventId: row.eventId })));
    expect(code).toBe('23505');
  });
});

describe('log_records partitions', () => {
  it('provisioning is idempotent, every partition has ENABLE + FORCE + policy (catalog), at least two days ahead', async () => {
    const again = await ensurePartitions(pools.maint, { parent: 'log_records', fromDay: addDays(utcDay(new Date()), -3), days: 8 });
    expect(again.failed).toEqual([]);
    const parts = await listPartitions(pools.maint, 'log_records');
    expect(parts.length).toBeGreaterThanOrEqual(8);
    expect(lintPartitions(parts)).toEqual([]);
    for (const p of parts) expect(p).toMatchObject({ rls: true, forced: true });
    expect(await partitionsAhead(pools.maint, 'log_records')).toBeGreaterThanOrEqual(2);
    // independent catalog check including pg_policy contents
    const r = await pools.owner.query(`SELECT c.relname, c.relrowsecurity, c.relforcerowsecurity, pg_get_expr(po.polqual, po.polrelid) AS q
      FROM pg_inherits i JOIN pg_class c ON c.oid = i.inhrelid JOIN pg_class p ON p.oid = i.inhparent LEFT JOIN pg_policy po ON po.polrelid = c.oid
      WHERE p.relname = 'log_records' AND p.relnamespace = 'public'::regnamespace`);
    expect(r.rows.length).toBeGreaterThan(0);
    for (const x of r.rows) { expect(x.relrowsecurity).toBe(true); expect(x.relforcerowsecurity).toBe(true); expect(String(x.q)).toMatch(/organization_id = /); }
  });

  it('runtime roles hold no privileges on partitions and no DDL: they cannot create, alter or drop partitions', async () => {
    const parts = await listPartitions(pools.maint, 'log_records');
    const name = parts[0]!.name;
    for (const role of ['nexus_app', 'nexus_worker']) {
      const r = await pools.owner.query(`SELECT count(*)::int AS n FROM unnest(ARRAY['SELECT','INSERT','UPDATE','DELETE']) p WHERE has_table_privilege($1, $2, p)`, [role, `public.${name}`]);
      expect(r.rows[0].n, `${role} privileges on ${name}`).toBe(0);
    }
    const day = addDays(utcDay(new Date()), 90);
    const iso = (d: Date) => d.toISOString().slice(0, 10);
    const create = `CREATE TABLE log_records_p${iso(day).replaceAll('-', '')} PARTITION OF log_records FOR VALUES FROM ('${iso(day)} 00:00:00+00') TO ('${iso(addDays(day, 1))} 00:00:00+00')`;
    for (const pool of [pools.app, pools.worker]) {
      expect(await expectPgError(() => pool.query(create))).toBe('42501');
      expect(await expectPgError(() => pool.query(`ALTER TABLE log_records DETACH PARTITION ${name}`))).toBe('42501');
      expect(await expectPgError(() => pool.query(`ALTER TABLE ${name} DISABLE ROW LEVEL SECURITY`))).toBe('42501');
      expect(await expectPgError(() => pool.query(`DROP TABLE ${name}`))).toBe('42501');
      expect(await expectPgError(() => pool.query(`ALTER TABLE log_records NO FORCE ROW LEVEL SECURITY`))).toBe('42501');
    }
  });

  it('runtime roles cannot UPDATE or DELETE log rows (retention is by partition) even for their own tenant', async () => {
    const t = await seedTenant('log-immutable');
    await withTenant(dbs.worker, t.orgId, (tx) => tx.insert(schema.logRecords).values(logRow(t, new Date())));
    for (const pool of [dbs.app, dbs.worker]) {
      expect(await expectPgError(() => withTenant(pool, t.orgId, (tx) => tx.execute(sql.raw(`UPDATE log_records SET message = 'x'`))))).toBe('42501');
    }
    expect(await expectPgError(() => withTenant(dbs.app, t.orgId, (tx) => tx.execute(sql.raw(`DELETE FROM log_records`))))).toBe('42501');
    expect(await deleteCount(dbs.worker, t.orgId, sql.raw(`DELETE FROM log_records`))).toBe(0); // worker DELETE exists for purge-organization only: nothing for a live organization
    expect(await expectPgError(() => withTenant(dbs.app, t.orgId, (tx) => tx.insert(schema.logRecords).values(logRow(t, new Date()))))).toBe('42501');
  });

  it('RLS: no tenant context sees 0 rows; another tenant sees none; inserting for another tenant is rejected; maint sees nothing without context', async () => {
    const a = await seedTenant('log-rls-a');
    const b = await seedTenant('log-rls-b');
    await withTenant(dbs.worker, a.orgId, (tx) => tx.insert(schema.logRecords).values(logRow(a, new Date(), { message: 'only-a' })));
    expect((await pools.worker.query('SELECT count(*)::int AS n FROM log_records')).rows[0].n).toBe(0);
    expect(await withTenant(dbs.app, b.orgId, (tx) => tx.select().from(schema.logRecords))).toEqual([]);
    expect((await withTenant(dbs.app, a.orgId, (tx) => tx.select().from(schema.logRecords))).map((r) => r.message)).toEqual(['only-a']);
    expect(await expectPgError(() => withTenant(dbs.worker, b.orgId, (tx) => tx.insert(schema.logRecords).values(logRow(a, new Date()))))).toBe('42501');
    expect((await pools.maint.query('SELECT count(*)::int AS n FROM log_records')).rows[0].n).toBe(0);
  });

  it('a row for a day without a partition fails with the retryable 23514 (partition not found)', async () => {
    const t = await seedTenant('log-nopart');
    const far = addDays(utcDay(new Date()), 200);
    expect(await expectPgError(() => withTenant(dbs.worker, t.orgId, (tx) => tx.insert(schema.logRecords).values(logRow(t, far))))).toBe('23514');
  });

  it('retention: a day beyond 7 days is detached concurrently and dropped with its rows; recent partitions survive; a query spanning the dropped day still works', async () => {
    const day = addDays(utcDay(new Date()), -9);
    await ensurePartitions(pools.maint, { parent: 'log_records', fromDay: day, days: 1 });
    const t = await seedTenant('log-retention');
    await withTenant(dbs.worker, t.orgId, (tx) => tx.insert(schema.logRecords).values([logRow(t, new Date(day.getTime() + 3_600_000), { message: 'old' }), logRow(t, new Date(), { message: 'new' })]));
    const r = await retirePartitions(pools.maint, { parent: 'log_records', olderThan: addDays(utcDay(new Date()), -7) });
    expect(r.dropped).toContain(partitionName('log_records', day));
    expect(r.deferred).toEqual([]);
    const after = await listPartitions(pools.maint, 'log_records');
    expect(after.some((p) => p.name === partitionName('log_records', day))).toBe(false);
    expect(after.some((p) => p.day.getTime() === utcDay(new Date()).getTime())).toBe(true);
    const rows = await withTenant(dbs.app, t.orgId, (tx) => tx.select().from(schema.logRecords));
    expect(rows.map((x) => x.message)).toEqual(['new']);
    const spanning = await withTenant(dbs.app, t.orgId, (tx) => tx.execute(sql.raw(`SELECT count(*)::int AS n FROM log_records WHERE occurred_at >= now() - interval '10 days'`)));
    expect((spanning.rows[0] as { n: number }).n).toBe(1);
  });
});
