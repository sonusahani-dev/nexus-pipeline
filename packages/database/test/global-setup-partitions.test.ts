// Regression test (test infrastructure): the database package's global setup provisions partitions for every table of the PARTITIONED_TABLES
// registry on a FRESH database, without help from the api package. Uses its own temporary database (nexus_mig_test_*), never the shared one.
// History: on a fresh isolated database the first `pnpm test` failed in log-records-partitions ("no partition of relation log_records found for row")
// because the setup provisioned only error_events and ingest_requests.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type pg from 'pg';
import { addDays, listPartitions, lintPartitions, partitionName, PARTITIONED_TABLES, runMigrations, utcDay } from '../src/index.js';
import { createTempDb, databaseExists, dropTempDb, type TempDb } from './migrations-support.js';
import { provisionTestPartitions, SETUP_DAYS, SETUP_DAYS_BEHIND } from './partition-setup.js';

let tmp: TempDb;
let owner: pg.Pool;
let maint: pg.Pool;

beforeAll(async () => {
  tmp = await createTempDb();
  owner = tmp.pool('nexus_owner');
  maint = tmp.pool('nexus_maint');
  await runMigrations(owner);
});
afterAll(async () => {
  if (tmp) {
    await dropTempDb(tmp.name);
    if (await databaseExists(tmp.name)) throw new Error(`temporary database ${tmp.name} was not dropped`);
  }
});

describe('database package setup on a fresh database', () => {
  it('a fresh migrated database has NO partitions yet (so the test below proves the setup itself creates them)', async () => {
    for (const parent of PARTITIONED_TABLES) expect(await listPartitions(maint, parent), parent).toHaveLength(0);
  });

  it('provisionTestPartitions covers every table in PARTITIONED_TABLES: today - 3 .. today + 4, RLS enabled + forced + policy on each', async () => {
    expect(PARTITIONED_TABLES.length).toBeGreaterThanOrEqual(4);
    expect([...PARTITIONED_TABLES]).toEqual(expect.arrayContaining(['error_events', 'ingest_requests', 'log_records', 'metric_points']));
    await provisionTestPartitions(maint);
    const today = utcDay(new Date());
    for (const parent of PARTITIONED_TABLES) {
      const parts = await listPartitions(maint, parent);
      const names = new Set(parts.map((p) => p.name));
      expect(parts.length, parent).toBeGreaterThanOrEqual(SETUP_DAYS);
      for (let i = -SETUP_DAYS_BEHIND; i < SETUP_DAYS - SETUP_DAYS_BEHIND; i++) expect(names.has(partitionName(parent, addDays(today, i))), `${parent} day ${i}`).toBe(true);
      expect(lintPartitions(parts), parent).toEqual([]);
    }
  });

  it('is idempotent: a second provisioning changes nothing and does not fail', async () => {
    const before = Object.fromEntries(await Promise.all(PARTITIONED_TABLES.map(async (p) => [p, (await listPartitions(maint, p)).map((x) => x.name)] as const)));
    await provisionTestPartitions(maint);
    for (const parent of PARTITIONED_TABLES) expect((await listPartitions(maint, parent)).map((x) => x.name), parent).toEqual(before[parent]);
  });

  it('a row dated now is accepted by log_records and metric_points partitions (the original failure)', async () => {
    for (const parent of ['log_records', 'metric_points'] as const) {
      const r = await maint.query(`SELECT c.relname FROM pg_inherits i JOIN pg_class c ON c.oid = i.inhrelid JOIN pg_class p ON p.oid = i.inhparent WHERE p.relname = $1 AND c.relname = $2`, [parent, partitionName(parent, utcDay(new Date()))]);
      expect(r.rowCount, parent).toBe(1);
    }
  });

  it('the package global setup iterates the shared helper (guards against re-hard-coding table names)', () => {
    const here = path.dirname(fileURLToPath(import.meta.url));
    const src = fs.readFileSync(path.join(here, 'global-setup.ts'), 'utf8');
    expect(src).toContain('provisionTestPartitions');
    expect(src).not.toMatch(/\['error_events'/);
    const helper = fs.readFileSync(path.join(here, 'partition-setup.ts'), 'utf8');
    expect(helper).toContain('PARTITIONED_TABLES');
  });
});
