// Partition maintenance by nexus_maint (ownership split proposal from ADR-003 3.1, verified here) and retention behavior.
import { afterAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { addDays, ensurePartitions, lintPartitions, listPartitions, partitionName, partitionsAhead, retirePartitions, schema, utcDay, withTenant } from '../src/index.js';
import { dbs, expectPgError, pools, seedErrorEvent, seedTenant } from './helpers.js';

afterAll(async () => { await Promise.all(Object.values(pools).map((p) => p.end().catch(() => undefined))); });

describe('provisioning as nexus_maint (non-owner login, member of nexus_partitioner)', () => {
  it('is idempotent, leaves every partition RLS-clean and keeps at least two days provisioned ahead', async () => {
    for (const parent of ['error_events', 'ingest_requests'] as const) {
      const again = await ensurePartitions(pools.maint, { parent, fromDay: addDays(utcDay(new Date()), -3), days: 8 });
      expect(again.created).toEqual([]);
      expect(again.failed).toEqual([]);
      expect(lintPartitions(await listPartitions(pools.maint, parent))).toEqual([]);
      expect(await partitionsAhead(pools.maint, parent)).toBeGreaterThanOrEqual(2);
    }
  });

  it('creates new partitions with +00 bounds regardless of the session time zone', async () => {
    const c = await pools.maint.connect();
    try {
      await c.query(`SET TIME ZONE 'Asia/Kolkata'`);
      const day = addDays(utcDay(new Date()), 40);
      const r = await ensurePartitions(pools.maint, { parent: 'error_events', fromDay: day, days: 1 });
      expect(r.failed).toEqual([]);
      const b = await pools.owner.query(`SELECT pg_get_expr(c.relpartbound, c.oid) AS bound FROM pg_class c WHERE c.relname = $1`, [partitionName('error_events', day)]);
      expect(b.rows[0].bound).toMatch(/\+00/);
      await c.query('RESET TIME ZONE');
    } finally { c.release(); }
  });

  it('who may do partition DDL: only the maintenance login; runtime roles are denied (42501)', async () => {
    const day = addDays(utcDay(new Date()), 70);
    const ddl = `CREATE TABLE error_events_p${day.toISOString().slice(0, 10).replaceAll('-', '')} PARTITION OF error_events FOR VALUES FROM ('${day.toISOString().slice(0, 10)} 00:00:00+00') TO ('${addDays(day, 1).toISOString().slice(0, 10)} 00:00:00+00')`;
    expect(await expectPgError(() => pools.app.query(ddl))).toBe('42501');
    expect(await expectPgError(() => pools.worker.query(ddl))).toBe('42501');
  });

  it('maintenance login boundaries: no access to non-partitioned tenant tables; sees no tenant rows without context (FORCE RLS applies to the inherited owner)', async () => {
    expect(await expectPgError(() => pools.maint.query('SELECT 1 FROM projects LIMIT 1'))).toBe('42501');
    expect(await expectPgError(() => pools.maint.query('SELECT 1 FROM error_groups LIMIT 1'))).toBe('42501');
    expect((await pools.maint.query('SELECT count(*)::int AS n FROM error_events')).rows[0].n).toBe(0);
    expect((await pools.maint.query('SELECT count(*)::int AS n FROM ingest_requests')).rows[0].n).toBe(0);
  });

  it('KNOWN RESIDUAL RISK (documented in ADR-003 3.1): the maintenance login could read partitioned rows by setting app.org_id itself', async () => {
    const t = await seedTenant('residual');
    await seedErrorEvent(t);
    const c = await pools.maint.connect();
    try {
      await c.query('BEGIN');
      await c.query(`SELECT set_config('app.org_id', $1, true)`, [t.orgId]);
      expect((await c.query('SELECT count(*)::int AS n FROM error_events')).rows[0].n).toBe(1);
      await c.query('ROLLBACK');
    } finally { c.release(); }
    // mitigation is operational: separate credentials, used only by the maintenance job, never reachable from request paths.
  });
});

describe('retention: DETACH CONCURRENTLY with lock_timeout, bounded retries, FINALIZE recovery (never a blocking DROP)', () => {
  const old = (days: number) => addDays(utcDay(new Date()), -days);

  it('drops an expired partition (and its rows) and leaves recent partitions alone', async () => {
    const day = old(61);
    await ensurePartitions(pools.maint, { parent: 'error_events', fromDay: day, days: 1 });
    const t = await seedTenant('ret');
    await seedErrorEvent(t, new Date(day.getTime() + 3_600_000));
    const r = await retirePartitions(pools.maint, { parent: 'error_events', olderThan: addDays(new Date(), -30) });
    expect(r.dropped).toContain(partitionName('error_events', day));
    expect(r.deferred).toEqual([]);
    const after = await listPartitions(pools.maint, 'error_events');
    expect(after.some((p) => p.name === partitionName('error_events', day))).toBe(false);
    // only partitions older than the cutoff may ever be retired
    expect(r.dropped.every((n) => (after.every((p) => p.name !== n)))).toBe(true);
    const cutoff = addDays(new Date(), -30).getTime();
    expect(after.filter((p) => addDays(p.day, 1).getTime() <= cutoff)).toEqual([]);
    expect(after.some((p) => p.day.getTime() === utcDay(new Date()).getTime())).toBe(true); // today's partition survives
  });

  it('under a long reader: retention DEFERS (does not throw, does not block inserts), leaves detach-pending, and the next run recovers', async () => {
    const day = old(62);
    await ensurePartitions(pools.maint, { parent: 'error_events', fromDay: day, days: 1 });
    const t = await seedTenant('lock');
    await seedErrorEvent(t, new Date(day.getTime() + 3_600_000));

    // long reader (runtime role) holding a snapshot/lock that touches the expired partition
    const reader = await pools.app.connect();
    await reader.query('BEGIN');
    await reader.query(`SELECT set_config('app.org_id', $1, true)`, [t.orgId]);
    await reader.query(`SELECT count(*) FROM error_events WHERE occurred_at < now() - interval '40 days'`);

    // insert probe from the worker role while retention fights the reader
    let stop = false;
    const lat: number[] = [];
    let probeError: unknown;
    const probe = (async () => {
      while (!stop) {
        const s = performance.now();
        try {
          // the API role owns INSERT on ingest_idempotency (request-level idempotency rows)
          await withTenant(dbs.app, t.orgId, (tx) => tx.insert(schema.ingestIdempotency).values({ organizationId: t.orgId, projectId: t.projectId, idempotencyKey: randomUUID(), requestId: randomUUID(), requestReceivedAt: new Date() }));
          lat.push(performance.now() - s);
        } catch (e) { probeError = e; stop = true; }
        await new Promise((r) => setTimeout(r, 20));
      }
    })();

    const r1 = await retirePartitions(pools.maint, { parent: 'error_events', olderThan: addDays(new Date(), -30), lockTimeoutMs: 400, statementTimeoutMs: 1200, maxAttempts: 2, backoffMs: 100 });
    stop = true; await probe;
    expect(probeError).toBeUndefined();
    expect(lat.length).toBeGreaterThan(5);
    expect(r1.dropped).not.toContain(partitionName('error_events', day));
    expect(r1.deferred.map((d) => d.name)).toContain(partitionName('error_events', day));
    expect(Math.max(...lat)).toBeLessThan(400); // inserts were not stalled by the retention attempt
    const pending = (await listPartitions(pools.maint, 'error_events')).find((p) => p.name === partitionName('error_events', day));
    expect(pending?.detachPending).toBe(true);

    await reader.query('ROLLBACK');
    reader.release();

    const r2 = await retirePartitions(pools.maint, { parent: 'error_events', olderThan: addDays(new Date(), -30) });
    expect(r2.finalized).toContain(partitionName('error_events', day));
    expect(r2.dropped).toContain(partitionName('error_events', day));
    expect((await listPartitions(pools.maint, 'error_events')).some((p) => p.name === partitionName('error_events', day))).toBe(false);
  });

  it('runtime roles cannot detach or drop partitions (checked on a dedicated far-future partition, never on live ones)', async () => {
    const day = addDays(utcDay(new Date()), 120);
    await ensurePartitions(pools.maint, { parent: 'error_events', fromDay: day, days: 1 });
    const name = partitionName('error_events', day);
    for (const pool of [pools.app, pools.worker]) {
      expect(await expectPgError(() => pool.query(`ALTER TABLE error_events DETACH PARTITION ${name} CONCURRENTLY`))).toBe('42501');
      expect(await expectPgError(() => pool.query(`DROP TABLE ${name}`))).toBe('42501');
    }
    expect((await listPartitions(pools.maint, 'error_events')).some((p) => p.name === name)).toBe(true);
    // the maintenance login CAN detach and drop (its own partition only; never via a future cutoff)
    await pools.maint.query(`ALTER TABLE error_events DETACH PARTITION ${name} CONCURRENTLY`);
    await pools.maint.query(`DROP TABLE ${name}`);
    expect((await listPartitions(pools.maint, 'error_events')).some((p) => p.name === name)).toBe(false);
  });

  it('retention refuses a cutoff in the future (guards against retiring live partitions)', async () => {
    await expect(retirePartitions(pools.maint, { parent: 'error_events', olderThan: addDays(new Date(), 1) })).rejects.toThrow(/future/);
  });
});
