// Task 3.18: fresh install. Applies EVERY migration (0001 .. latest) with the real runner to a brand-new temporary database (nexus_mig_test_*),
// then proves the result is a sane NEXUS database: FORCE RLS on every tenant table, sane role grants, the same structure the incrementally
// migrated development database has, and working row isolation for the runtime roles. The development database is only READ (structural snapshot).
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { createPool, requireEnv, runMigrations } from '../src/index.js';
import { assertSane, createTempDb, databaseExists, dropTempDb, inTenant, migrationFiles, schemaSnapshot, tableCatalog, type TempDb } from './migrations-support.js';

let tmp: TempDb;
let owner: pg.Pool;
let applied: string[] = [];
const files = migrationFiles();

beforeAll(async () => {
  tmp = await createTempDb();
  owner = tmp.pool('nexus_owner');
  applied = (await runMigrations(owner)).applied;
});
afterAll(async () => {
  if (tmp) {
    await dropTempDb(tmp.name);
    if (await databaseExists(tmp.name)) throw new Error(`temporary database ${tmp.name} was not dropped`);
  }
});

describe('fresh install (every migration applied to an empty database)', () => {
  it('uses a temporary database that is not the development database', () => {
    expect(tmp.name).toMatch(/^nexus_mig_test_[0-9a-f]{10}$/);
    expect(requireEnv('DATABASE_URL_OWNER')).not.toContain(tmp.name);
  });

  it('applies all migrations, in the runner order, each recorded exactly once', async () => {
    expect(files.length).toBeGreaterThanOrEqual(17);
    expect(applied).toEqual(files);
    const rec = await owner.query<{ name: string }>('SELECT name FROM schema_migrations ORDER BY applied_at, name');
    expect(rec.rows.map((r) => r.name)).toEqual(files);
  });

  it('a second run is a no-op that skips every migration', async () => {
    const again = await runMigrations(owner);
    expect(again.applied).toEqual([]);
    expect([...again.skipped].sort()).toEqual([...files].sort());
  });

  it('every tenant table (organization_id) has RLS enabled AND forced; roles and grants are sane', async () => {
    const r = await assertSane(owner);
    expect(r.tenantTables).toBeGreaterThanOrEqual(30);
    // the only tables without organization_id are global identity tables and the migration ledger (documented in DATABASE.md)
    expect(r.globalTables.sort()).toEqual(['auth_events', 'auth_throttle', 'auth_tokens', 'schema_migrations', 'user_sessions', 'users']);
  });

  it('every partitioned telemetry parent and the tables of the later phases exist (error_events, ingest_requests, log_records, metric_points, incidents, rules, deployments, notification_deliveries)', async () => {
    const names = (await tableCatalog(owner)).map((t) => t.name);
    for (const t of ['error_events', 'ingest_requests', 'log_records', 'metric_points', 'metric_series', 'incidents', 'incident_events', 'incident_links', 'incident_comments', 'incident_counters', 'rules', 'rule_state', 'rule_firings', 'rule_channels', 'deployments', 'service_dependencies', 'notification_channels', 'notification_deliveries']) {
      expect(names, t).toContain(t);
    }
  });

  it('the structure equals the incrementally migrated development database (tables, columns, constraints, indexes, policies, triggers, functions, grants)', async () => {
    const dev = createPool(requireEnv('DATABASE_URL_OWNER'), { max: 1 });
    try {
      const [a, b] = [await schemaSnapshot(owner), await schemaSnapshot(dev)];
      for (const k of Object.keys(a)) expect(a[k], `snapshot section ${k}`).toEqual(b[k]);
      expect(a.policies!.length).toBeGreaterThan(40);
    } finally { await dev.end(); }
  });

  it('runtime roles can connect to the new database and row-level security isolates tenants (fail closed without a context)', async () => {
    const [orgA, orgB, pA, pB] = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
    await inTenant(owner, orgA, async (c) => {
      await c.query(`INSERT INTO organizations (id, name, slug) VALUES ($1, 'A', $2)`, [orgA, `a-${orgA}`]);
      await c.query(`INSERT INTO projects (id, organization_id, name, slug) VALUES ($1, $2, 'p', 'p')`, [pA, orgA]);
    });
    await inTenant(owner, orgB, async (c) => {
      await c.query(`INSERT INTO organizations (id, name, slug) VALUES ($1, 'B', $2)`, [orgB, `b-${orgB}`]);
      await c.query(`INSERT INTO projects (id, organization_id, name, slug) VALUES ($1, $2, 'p', 'p')`, [pB, orgB]);
    });
    for (const role of ['nexus_app', 'nexus_worker'] as const) {
      const pool = tmp.pool(role);
      const who = await pool.query('SELECT current_user AS u');
      expect(who.rows[0].u).toBe(role);
      expect((await pool.query('SELECT count(*)::int AS n FROM projects')).rows[0].n, `${role} without context`).toBe(0);
      const a = await inTenant(pool, orgA, async (c) => (await c.query('SELECT id FROM projects')).rows.map((r) => r.id));
      expect(a, `${role} in org A`).toEqual([pA]);
      const cross = await inTenant(pool, orgB, async (c) => (await c.query('SELECT id FROM projects WHERE id = $1', [pA])).rowCount);
      expect(cross, `${role} reading org A's project under org B`).toBe(0);
    }
    // a WRITE for another tenant is rejected by the policy WITH CHECK (42501), not silently accepted
    const app = tmp.pool('nexus_app');
    await expect(inTenant(app, orgB, (c) => c.query(`INSERT INTO projects (id, organization_id, name, slug) VALUES ($1, $2, 'x', 'x')`, [randomUUID(), orgA]))).rejects.toMatchObject({ code: '42501' });
    // the owner is also subject to FORCE RLS: without a tenant context it sees nothing
    expect((await owner.query('SELECT count(*)::int AS n FROM projects')).rows[0].n).toBe(0);
  });

});
