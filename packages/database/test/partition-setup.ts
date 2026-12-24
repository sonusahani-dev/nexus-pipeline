// Test-infrastructure helper (not production code): provisions the daily partitions the database package's tests need for EVERY table in the
// production PARTITIONED_TABLES registry. The package's global setup used to hard-code two of the four tables and silently depended on the api
// package's setup (or an earlier run in a long-lived development database) for the rest; this helper iterates the registry itself so a table added to it is
// covered automatically. Idempotent: ensurePartitions skips partitions that already exist. Runs as nexus_maint, like the production maintenance job.
import type pg from 'pg';
import { addDays, ensurePartitions, PARTITIONED_TABLES, utcDay } from '../src/index.js';

export const SETUP_DAYS_BEHIND = 3;
export const SETUP_DAYS = 8; // today - 3 .. today + 4

export async function provisionTestPartitions(maint: pg.Pool, now: Date = new Date()): Promise<void> {
  for (const parent of PARTITIONED_TABLES) {
    const r = await ensurePartitions(maint, { parent, fromDay: addDays(utcDay(now), -SETUP_DAYS_BEHIND), days: SETUP_DAYS });
    if (r.failed.length) throw new Error(`partition provisioning failed for ${parent}: ${JSON.stringify(r.failed)}`);
  }
}
