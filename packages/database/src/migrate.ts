import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type pg from 'pg';

const here = path.dirname(fileURLToPath(import.meta.url));
/** Works from both src/ and dist/ (migrations/ sits next to them). */
export const MIGRATIONS_DIR = path.join(here, '..', 'migrations');

/**
 * Forward-only SQL migrations, applied by nexus_owner (never at API/worker start: ADR-002 3.6).
 * Each file runs in its own transaction; applied names are recorded in schema_migrations.
 */
export async function runMigrations(ownerPool: pg.Pool, dir: string = MIGRATIONS_DIR): Promise<{ applied: string[]; skipped: string[] }> {
  const client = await ownerPool.connect();
  const applied: string[] = [];
  const skipped: string[] = [];
  try {
    await client.query('SELECT pg_advisory_lock(7770001)');
    await client.query('CREATE TABLE IF NOT EXISTS schema_migrations (name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())');
    const done = new Set((await client.query<{ name: string }>('SELECT name FROM schema_migrations')).rows.map((r) => r.name));
    const files = fs.readdirSync(dir).filter((f) => f.endsWith('.sql')).sort();
    for (const file of files) {
      if (done.has(file)) { skipped.push(file); continue; }
      const text = fs.readFileSync(path.join(dir, file), 'utf8');
      await client.query('BEGIN');
      try {
        await client.query(text);
        await client.query('INSERT INTO schema_migrations (name) VALUES ($1)', [file]);
        await client.query('COMMIT');
        applied.push(file);
      } catch (e) {
        await client.query('ROLLBACK');
        throw new Error(`migration ${file} failed: ${(e as Error).message}`);
      }
    }
    return { applied, skipped };
  } finally {
    await client.query('SELECT pg_advisory_unlock(7770001)').catch(() => undefined);
    client.release();
  }
}
