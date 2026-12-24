// Migration runner ordering and repeatability (follow-up tracking of task 3.6): the corrective migration after 0006 must be applied
// after 0006 and before 0007, recorded exactly once, and a repeated run must be a safe no-op.
import fs from 'node:fs';
import { afterAll, describe, expect, it } from 'vitest';
import { MIGRATIONS_DIR, runMigrations } from '../src/index.js';
import { pools } from './helpers.js';

afterAll(async () => { await Promise.all(Object.values(pools).map((p) => p.end())); });

const files = fs.readdirSync(MIGRATIONS_DIR).filter((f) => f.endsWith('.sql')).sort(); // the runner's own ordering (default code-unit sort)
const BASE = '0006_error_group_lifecycle_rules.sql';
const FIX = '0006_error_group_lifecycle_rules_fix_schedule_check.sql';

describe('migration ordering', () => {
  it('every migration file is named NNNN_name.sql and names are unique', () => {
    for (const f of files) expect(f, f).toMatch(/^\d{4}_[a-z0-9_]+\.sql$/);
    expect(new Set(files).size).toBe(files.length);
  });

  it('the corrective 0006 migration sorts directly after 0006 and before any 0007 or later migration', () => {
    const i = files.indexOf(BASE);
    const j = files.indexOf(FIX);
    expect(i).toBeGreaterThanOrEqual(0);
    expect(j).toBe(i + 1);
    for (const f of files.slice(j + 1)) expect(f.slice(0, 4) > '0006', `${f} must be 0007 or later`).toBe(true);
    for (const f of files.slice(0, i)) expect(f.slice(0, 4) <= '0006', f).toBe(true);
  });

  it('numeric prefixes never decrease along the applied order (no migration can be applied before an earlier-numbered one)', () => {
    for (let k = 1; k < files.length; k++) expect(files[k]!.slice(0, 4) >= files[k - 1]!.slice(0, 4)).toBe(true);
  });
});

describe('migration records and repeat execution (real PostgreSQL)', () => {
  it('every migration file is recorded exactly once, in an order consistent with the file order', async () => {
    const r = await pools.owner.query<{ name: string; applied_at: Date }>('SELECT name, applied_at FROM schema_migrations ORDER BY applied_at, name');
    const names = r.rows.map((x) => x.name);
    for (const f of files) expect(names.filter((n) => n === f), f).toHaveLength(1);
    const applied = names.filter((n) => files.includes(n));
    // within what this database has applied, the corrective migration was recorded after the migration it corrects
    expect(applied.indexOf(FIX)).toBeGreaterThan(applied.indexOf(BASE));
  });

  it('a repeated run applies nothing and reports every migration as skipped', async () => {
    const r = await runMigrations(pools.owner);
    expect(r.applied).toEqual([]);
    expect([...r.skipped].sort()).toEqual([...files].sort());
  });

  it('the corrective constraint exists exactly once and the superseded 0006 check is gone', async () => {
    const r = await pools.owner.query<{ conname: string }>(`SELECT conname FROM pg_constraint WHERE conrelid = 'public.rules'::regclass AND contype = 'c' AND pg_get_constraintdef(oid) LIKE '%eval_interval_seconds >= 30%'`);
    expect(r.rows.map((x) => x.conname)).toEqual(['rules_schedule_chk']);
  });
});
