// Task 3.18: helpers for the fresh-install and upgrade-path migration tests. Every test here works in its OWN temporary database, named
// `nexus_mig_test_<random>`, created and dropped through the PostgreSQL superuser connection of the local Docker container (the owner role has no
// CREATEDB, by design). The development database `nexus` is never touched: createTempDb/dropTempDb refuse any other name, and the
// superuser pool only ever connects to the `postgres` maintenance database to CREATE/DROP the temporary one.
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import pg from 'pg';
import { expect } from 'vitest';
import { loadEnv, MIGRATIONS_DIR, requireEnv } from '../src/index.js';

loadEnv();

export const TEMP_DB_PREFIX = 'nexus_mig_test_';
export const RUNTIME_ROLES = ['nexus_app', 'nexus_worker', 'nexus_maint'] as const;
export const LOGIN_ROLES = ['nexus_owner', ...RUNTIME_ROLES] as const;

/** Same URL as the dev connection, different database name. */
const withDatabase = (url: string, db: string): string => { const u = new URL(url); u.pathname = `/${db}`; return u.toString(); };

function superUrl(db: string): string {
  if (process.env.DATABASE_URL_SUPER) return withDatabase(process.env.DATABASE_URL_SUPER, db);
  const base = new URL(requireEnv('DATABASE_URL_OWNER'));
  const pw = requireEnv('POSTGRES_PASSWORD'); // container bootstrap superuser password from the repo .env (local development only)
  return `postgres://postgres:${encodeURIComponent(pw)}@${base.hostname}:${process.env.POSTGRES_PORT ?? base.port}/${db}`;
}

export interface TempDb {
  name: string;
  /** Connection URL for a login role against the temporary database. */
  url(role: (typeof LOGIN_ROLES)[number]): string;
  pool(role: (typeof LOGIN_ROLES)[number]): pg.Pool;
}

const pools: pg.Pool[] = [];
export function trackPool(p: pg.Pool): pg.Pool { pools.push(p); return p; }

function assertTemp(name: string): void {
  if (!name.startsWith(TEMP_DB_PREFIX) || !/^[a-z0-9_]+$/.test(name) || name === 'nexus') throw new Error(`refusing to touch database "${name}"`);
}

/**
 * Creates a brand-new database with exactly what docker/initdb/01-roles.sh provides per database (owner, CONNECT grants, public schema privileges,
 * UTC). Roles are cluster-wide and already exist. Returns pools per login role (owner included).
 */
export async function createTempDb(): Promise<TempDb> {
  const name = `${TEMP_DB_PREFIX}${randomBytes(5).toString('hex')}`;
  assertTemp(name);
  const admin = new pg.Client({ connectionString: superUrl('postgres') });
  await admin.connect();
  try {
    await admin.query(`CREATE DATABASE ${name} OWNER nexus_owner TEMPLATE template0 ENCODING 'UTF8'`);
    await admin.query(`ALTER DATABASE ${name} SET timezone TO 'UTC'`);
    await admin.query(`REVOKE ALL ON DATABASE ${name} FROM PUBLIC`);
    await admin.query(`GRANT CONNECT ON DATABASE ${name} TO nexus_owner, nexus_app, nexus_worker, nexus_maint`);
  } finally { await admin.end(); }
  const inside = new pg.Client({ connectionString: superUrl(name) });
  await inside.connect();
  try {
    await inside.query('GRANT USAGE ON SCHEMA public TO nexus_app, nexus_worker, nexus_maint, nexus_definer, nexus_partitioner');
    await inside.query('GRANT CREATE ON SCHEMA public TO nexus_definer, nexus_partitioner');
  } finally { await inside.end(); }
  const url = (role: string): string => withDatabase(requireEnv(`DATABASE_URL_${role.replace('nexus_', '').toUpperCase()}`), name);
  return { name, url, pool: (role) => trackPool(new pg.Pool({ connectionString: url(role), max: 2 })) };
}

/** Drops ONLY a database this test run created (name prefix enforced). Terminates stragglers with WITH (FORCE). */
export async function dropTempDb(name: string): Promise<void> {
  assertTemp(name);
  await Promise.all(pools.splice(0).map((p) => p.end().catch(() => undefined)));
  const admin = new pg.Client({ connectionString: superUrl('postgres') });
  await admin.connect();
  try { await admin.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`); } finally { await admin.end(); }
}

export async function databaseExists(name: string): Promise<boolean> {
  const admin = new pg.Client({ connectionString: superUrl('postgres') });
  await admin.connect();
  try { return (await admin.query('SELECT 1 FROM pg_database WHERE datname = $1', [name])).rowCount === 1; } finally { await admin.end(); }
}

/** Sorted list of migration file names, the runner's own ordering. */
export const migrationFiles = (): string[] => fs.readdirSync(MIGRATIONS_DIR).filter((f) => f.endsWith('.sql')).sort();

/** Copies the first `through` migrations (by name, inclusive) into a scratch directory; returns it and a cleanup function. */
export function stageMigrations(throughPrefix: string): { dir: string; files: string[]; cleanup: () => void } {
  const files = migrationFiles().filter((f) => f.slice(0, 4) <= throughPrefix);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-mig-stage-'));
  for (const f of files) fs.copyFileSync(path.join(MIGRATIONS_DIR, f), path.join(dir, f));
  return { dir, files, cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

/** Runs `fn` in a transaction with the tenant (and optionally user) context set the way withTenant does. Plain SQL: independent of the HEAD Drizzle schema. */
export async function inTenant<T>(pool: pg.Pool, orgId: string, fn: (c: pg.PoolClient) => Promise<T>): Promise<T> {
  const c = await pool.connect();
  try {
    await c.query('BEGIN');
    await c.query(`SELECT set_config('app.org_id', $1, true)`, [orgId]);
    const out = await fn(c);
    await c.query('COMMIT');
    return out;
  } catch (e) { await c.query('ROLLBACK').catch(() => undefined); throw e; } finally { c.release(); }
}

/** Normalised structural snapshot of the public schema: what a migration history must produce, whatever order it was applied in. */
export async function schemaSnapshot(pool: pg.Pool): Promise<Record<string, string[]>> {
  const q = async (text: string): Promise<string[]> => (await pool.query<{ l: string }>(text)).rows.map((r) => r.l);
  const NOT_PART = `NOT c.relispartition`;
  return {
    tables: await q(`SELECT c.relname || ' kind=' || c.relkind::text || ' owner=' || pg_get_userbyid(c.relowner) || ' rls=' || c.relrowsecurity || ' force=' || c.relforcerowsecurity AS l
      FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'public' AND c.relkind IN ('r','p') AND ${NOT_PART} ORDER BY 1`),
    columns: await q(`SELECT table_name || '.' || column_name || ' ' || data_type || ' null=' || is_nullable || ' def=' || coalesce(column_default, '') AS l
      FROM information_schema.columns WHERE table_schema = 'public' AND table_name NOT LIKE '%\\_p20%' ORDER BY 1`),
    constraints: await q(`SELECT c.conrelid::regclass::text || ' ' || c.conname || ' ' || pg_get_constraintdef(c.oid) AS l
      FROM pg_constraint c JOIN pg_namespace n ON n.oid = c.connamespace WHERE n.nspname = 'public' AND NOT coalesce((SELECT relispartition FROM pg_class WHERE oid = c.conrelid), false) ORDER BY 1`),
    indexes: await q(`SELECT i.indexname || ' ' || i.indexdef AS l FROM pg_indexes i WHERE i.schemaname = 'public' AND i.tablename NOT LIKE '%\\_p20%' AND i.indexname NOT LIKE '%\\_p20%' ORDER BY 1`),
    policies: await q(`SELECT tablename || ' ' || policyname || ' ' || permissive || ' ' || cmd || ' roles=' || roles::text || ' using=' || coalesce(qual, '') || ' check=' || coalesce(with_check, '') AS l
      FROM pg_policies WHERE schemaname = 'public' AND tablename NOT LIKE '%\\_p20%' ORDER BY 1`),
    triggers: await q(`SELECT c.relname || ' ' || t.tgname || ' ' || pg_get_triggerdef(t.oid) AS l FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public' AND NOT t.tgisinternal AND NOT c.relispartition ORDER BY 1`),
    functions: await q(`SELECT p.proname || '(' || pg_get_function_identity_arguments(p.oid) || ') owner=' || pg_get_userbyid(p.proowner) || ' definer=' || p.prosecdef || ' acl=' || coalesce(p.proacl::text, '') || ' cfg=' || coalesce(p.proconfig::text, '') || ' md5=' || md5(p.prosrc) AS l
      FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE n.nspname = 'public' ORDER BY 1`),
    tableGrants: await q(`SELECT c.relname || ' ' || CASE WHEN a.grantee = 0 THEN 'PUBLIC' ELSE a.grantee::regrole::text END || ' ' || a.privilege_type || ' ' || a.is_grantable AS l
      FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace, LATERAL aclexplode(c.relacl) a
      WHERE n.nspname = 'public' AND c.relkind IN ('r','p') AND NOT c.relispartition AND c.relacl IS NOT NULL ORDER BY 1`),
    columnGrants: await q(`SELECT c.relname || '.' || att.attname || ' ' || CASE WHEN a.grantee = 0 THEN 'PUBLIC' ELSE a.grantee::regrole::text END || ' ' || a.privilege_type AS l
      FROM pg_attribute att JOIN pg_class c ON c.oid = att.attrelid JOIN pg_namespace n ON n.oid = c.relnamespace, LATERAL aclexplode(att.attacl) a
      WHERE n.nspname = 'public' AND NOT c.relispartition AND att.attacl IS NOT NULL ORDER BY 1`),
    sequencesAndViews: await q(`SELECT c.relname || ' ' || c.relkind::text AS l FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'public' AND c.relkind IN ('S','v','m') ORDER BY 1`),
  };
}

/** Tables of the public schema (partition children excluded) with whether they are tenant-scoped: an organization_id column, or `organizations` itself (keyed by id). */
export async function tableCatalog(pool: pg.Pool): Promise<Array<{ name: string; hasOrg: boolean; rls: boolean; forced: boolean }>> {
  const r = await pool.query<{ name: string; has_org: boolean; rls: boolean; forced: boolean }>(`
    SELECT c.relname AS name, c.relrowsecurity AS rls, c.relforcerowsecurity AS forced,
           (c.relname = 'organizations' OR EXISTS (SELECT 1 FROM pg_attribute a WHERE a.attrelid = c.oid AND a.attname = 'organization_id' AND NOT a.attisdropped)) AS has_org
    FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'public' AND c.relkind IN ('r','p') AND NOT c.relispartition ORDER BY 1`);
  return r.rows.map((x) => ({ name: x.name, hasOrg: x.has_org, rls: x.rls, forced: x.forced }));
}

/**
 * Role and grant sanity shared by both tests. Asserts invariants (not a copy of the migrations): login roles cannot bypass RLS or create objects,
 * nothing is granted to PUBLIC, runtime roles own nothing and hold no TRUNCATE/TRIGGER/REFERENCES, audit logs are append-only for them, and
 * every tenant table is FORCE RLS.
 */
export async function assertSane(pool: pg.Pool): Promise<{ tenantTables: number; globalTables: string[] }> {
  const roles = await pool.query<{ rolname: string; rolsuper: boolean; rolbypassrls: boolean; rolcreatedb: boolean; rolcreaterole: boolean; rolcanlogin: boolean }>(
    `SELECT rolname, rolsuper, rolbypassrls, rolcreatedb, rolcreaterole, rolcanlogin FROM pg_roles WHERE rolname LIKE 'nexus\\_%' ORDER BY 1`);
  for (const r of roles.rows) {
    expect(r.rolsuper, `${r.rolname} superuser`).toBe(false);
    expect(r.rolbypassrls, `${r.rolname} bypassrls`).toBe(false);
    expect(r.rolcreatedb, `${r.rolname} createdb`).toBe(false);
    expect(r.rolcreaterole, `${r.rolname} createrole`).toBe(false);
  }
  const cat = await tableCatalog(pool);
  const tenant = cat.filter((t) => t.hasOrg);
  for (const t of tenant) { expect(t.rls, `${t.name} RLS enabled`).toBe(true); expect(t.forced, `${t.name} FORCE RLS`).toBe(true); }
  const globalTables = cat.filter((t) => !t.hasOrg).map((t) => t.name);

  const pub = await pool.query<{ n: string }>(`SELECT c.relname AS n FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace, LATERAL aclexplode(c.relacl) a
    WHERE n.nspname = 'public' AND c.relkind IN ('r','p','S') AND a.grantee = 0`);
  expect(pub.rows.map((x) => x.n), 'tables/sequences granted to PUBLIC').toEqual([]);
  const pubFn = await pool.query<{ n: string }>(`SELECT p.proname AS n FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace, LATERAL aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a
    WHERE n.nspname = 'public' AND a.grantee = 0 AND a.privilege_type = 'EXECUTE' AND p.prorettype <> 'trigger'::regtype`);
  expect(pubFn.rows.map((x) => x.n), 'non-trigger functions executable by PUBLIC').toEqual([]);

  const owned = await pool.query<{ n: string }>(`SELECT c.relname AS n FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public' AND c.relkind IN ('r','p') AND NOT c.relispartition AND pg_get_userbyid(c.relowner) IN ('nexus_app','nexus_worker','nexus_maint')`);
  expect(owned.rows.map((x) => x.n), 'tables owned by a runtime role').toEqual([]);

  const bad = await pool.query<{ n: string }>(`SELECT c.relname || ' ' || pg_get_userbyid(a.grantee) || ' ' || a.privilege_type AS n FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace, LATERAL aclexplode(c.relacl) a
    WHERE n.nspname = 'public' AND c.relkind IN ('r','p') AND a.grantee <> 0 AND pg_get_userbyid(a.grantee) IN ('nexus_app','nexus_worker','nexus_maint') AND a.privilege_type IN ('TRUNCATE','TRIGGER','REFERENCES')`);
  expect(bad.rows.map((x) => x.n), 'TRUNCATE/TRIGGER/REFERENCES held by a runtime role').toEqual([]);

  const audit = await pool.query<{ n: string }>(`SELECT pg_get_userbyid(a.grantee) || ' ' || a.privilege_type AS n FROM pg_class c, LATERAL aclexplode(c.relacl) a
    WHERE c.oid = 'public.audit_logs'::regclass AND a.grantee <> 0 AND pg_get_userbyid(a.grantee) IN ('nexus_app','nexus_worker','nexus_maint') AND a.privilege_type NOT IN ('SELECT','INSERT')`);
  expect(audit.rows.map((x) => x.n), 'audit_logs is append-only for runtime roles').toEqual([]);
  return { tenantTables: tenant.length, globalTables };
}
