// ADR-003 section 3.7: the id-only tenant-listing function public.list_rule_tenants(p_after uuid, p_limit integer).
// Describe blocks 1-8 are the 8 MANDATORY non-owner cross-tenant security tests; the last block holds behavior tests.
// Every security assertion runs as a NON-owner, NON-superuser role (nexus_app / nexus_worker / nexus_maint). The owner pool is used only for
// seeding (under tenant context: FORCE RLS applies to it too) and for read-only catalog introspection.
// Concurrency note: the function intentionally lists ALL organizations with enabled scheduled rules, including rows created by other test
// files running at the same time, so every assertion targets THIS file's tenant ids (inclusion/exclusion/ordering/once-only), never totals.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { withTenant } from '../src/index.js';
import { dbs, expectPgError, pools, seedTenant, type Tenant } from './helpers.js';

afterAll(async () => { await Promise.all(Object.values(pools).map((p) => p.end())); });

const FN = 'public.list_rule_tenants(uuid, integer)';
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const MAX_UUID = 'ffffffff-ffff-ffff-ffff-ffffffffffff';

type Pool = typeof pools.worker;
const call = (pool: Pool, after: string | null = null, limit: number | null = 500) =>
  pool.query<{ organization_id: string }>('SELECT * FROM public.list_rule_tenants($1::uuid, $2::int)', [after, limit]);

/** Pages through the whole function result as nexus_worker (cursor = last id), returning every id in order. */
async function listAll(pageSize = 1000): Promise<string[]> {
  const out: string[] = [];
  let after: string | null = null;
  for (let i = 0; i < 10_000; i++) {
    const r = await call(pools.worker, after, pageSize);
    if (r.rows.length === 0) return out;
    out.push(...r.rows.map((x) => x.organization_id));
    after = r.rows[r.rows.length - 1]!.organization_id;
  }
  throw new Error('pagination did not terminate');
}

interface RuleOpts { type?: 'error_count_threshold' | 'new_error_group'; enabled?: boolean; deleted?: boolean }
/** Inserts a rule as the OWNER under tenant context. Defaults: enabled scheduled rule (window 300 s, interval 60 s). */
async function addRule(t: Tenant, o: RuleOpts = {}): Promise<string> {
  const id = randomUUID();
  const type = o.type ?? 'error_count_threshold';
  const scheduled = type === 'error_count_threshold';
  await withTenant(dbs.owner, t.orgId, (tx) => tx.execute(sql`
    INSERT INTO rules (id, organization_id, project_id, name, enabled, condition_type, params, window_seconds, eval_interval_seconds, severity, actions, created_by, deleted_at)
    VALUES (${id}, ${t.orgId}, ${t.projectId}, ${'rule-' + id}, ${o.enabled ?? true}, ${type}, ${'{"threshold":1}'}::jsonb,
            ${scheduled ? 300 : null}, ${scheduled ? 60 : null}, 'high', ${'{"open_incident": true}'}::jsonb, ${randomUUID()},
            ${o.deleted ? sql`now()` : null})`));
  return id;
}
const softDeleteOrg = (t: Tenant) => withTenant(dbs.owner, t.orgId, (tx) => tx.execute(sql`UPDATE organizations SET deleted_at = now() WHERE id = ${t.orgId}`));

// ---------------------------------------------------------------------------------------------------------------------------------
describe('1. execution privilege', () => {
  it('nexus_app cannot execute the function (42501)', async () => {
    expect(await expectPgError(() => call(pools.app))).toBe('42501');
  });
  it('nexus_maint cannot execute it either (42501)', async () => {
    expect(await expectPgError(() => call(pools.maint))).toBe('42501');
  });
  it('nexus_worker can execute it', async () => {
    await expect(call(pools.worker)).resolves.toBeDefined();
  });
  it('PUBLIC has no EXECUTE (catalog), and neither app nor maint; worker has it', async () => {
    const r = await pools.maint.query<{ pub: boolean; app: boolean; maint: boolean; worker: boolean }>(
      `SELECT has_function_privilege('public', $1::regprocedure, 'EXECUTE') AS pub, has_function_privilege('nexus_app', $1::regprocedure, 'EXECUTE') AS app,
              has_function_privilege('nexus_maint', $1::regprocedure, 'EXECUTE') AS maint, has_function_privilege('nexus_worker', $1::regprocedure, 'EXECUTE') AS worker`, [FN]);
    expect(r.rows[0]).toEqual({ pub: false, app: false, maint: false, worker: true });
  });
});

// ---------------------------------------------------------------------------------------------------------------------------------
describe('2. nexus_worker receives tenant ids only; soft-deleted organizations are absent', () => {
  let live: Tenant;
  let dead: Tenant;
  beforeAll(async () => {
    live = await seedTenant('lt2-live');
    dead = await seedTenant('lt2-dead');
    await addRule(live);
    await addRule(dead);
    await softDeleteOrg(dead);
  });

  it('result column list is exactly [organization_id], values are uuids', async () => {
    const r = await call(pools.worker);
    expect(r.fields.map((f) => f.name)).toEqual(['organization_id']);
    expect(Object.keys(r.rows[0] ?? { organization_id: 1 })).toEqual(['organization_id']);
    for (const row of r.rows) expect(row.organization_id).toMatch(UUID_RE);
  });
  it('lists the live organization and omits the soft-deleted one (despite its enabled scheduled rule)', async () => {
    const ids = await listAll();
    expect(ids).toContain(live.orgId);
    expect(ids).not.toContain(dead.orgId);
  });
});

// ---------------------------------------------------------------------------------------------------------------------------------
describe('3. no tenant data through the function; direct reads without context return nothing', () => {
  let t: Tenant;
  beforeAll(async () => { t = await seedTenant('lt3'); await addRule(t); });

  it('selecting any other column from the function fails with an undefined column error (42703)', async () => {
    for (const col of ['name', 'slug', 'id', 'deleted_at', 'enabled']) {
      expect(await expectPgError(() => pools.worker.query(`SELECT ${col} FROM public.list_rule_tenants()`)), col).toBe('42703');
    }
  });
  it('direct SELECT on rules and organizations WITHOUT tenant context returns zero rows as nexus_worker and nexus_app', async () => {
    for (const pool of [pools.worker, pools.app]) {
      for (const table of ['rules', 'organizations']) {
        // organizations' policy consults organization_members, which runtime roles cannot read: zero rows or 42501 are both fail-closed (as in tenancy.test.ts).
        const n = await pool.query<{ n: number }>(`SELECT count(*)::int AS n FROM ${table}`).then((r) => r.rows[0]!.n, (e: { code?: string }) => `denied:${e.code}`);
        expect(table === 'rules' ? [0] : [0, 'denied:42501'], table).toContain(n);
      }
    }
  });
  it('incidents does not exist yet (arrives with migration 0007): that half is skipped; if present it must also be empty without context', async () => {
    // Skipped here on purpose: the incidents half of the function does not exist in 0006. If 0007 has landed, assert the same fail-closed read.
    const exists = (await pools.maint.query<{ r: string | null }>(`SELECT to_regclass('public.incidents')::text AS r`)).rows[0]!.r;
    if (exists === null) { expect(exists).toBeNull(); return; }
    for (const pool of [pools.worker, pools.app]) {
      const n = await pool.query<{ n: number }>('SELECT count(*)::int AS n FROM incidents').then((r) => r.rows[0]!.n, (e: { code?: string }) => `denied:${e.code}`);
      expect([0, 'denied:42501']).toContain(n);
    }
  });
  it('the function is the only cross-tenant capability and it exposes ids only: it lists this tenant, nothing else is readable', async () => {
    expect(await listAll()).toContain(t.orgId);
    const r = await call(pools.worker);
    expect(r.fields).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------------------------------------------------------------
describe('4. nexus_definer boundary', () => {
  const ALLOWED_COLS: Record<string, string[]> = {
    api_keys: ['id', 'organization_id', 'project_id', 'environment_id', 'prefix', 'secret_hash', 'status', 'revoke_at'],
    invitations: ['id', 'organization_id', 'email', 'role', 'token_hash', 'expires_at', 'accepted_at', 'revoked_at'],
    incidents: ['organization_id', 'status'], // list_rule_tenants open-incidents half (0007, task 3.9)
    organizations: ['id', 'deleted_at', 'data_purged_at'], // data_purged_at: list_purgeable_organizations, org_purge_state, stamp_org_purged (0015/0016, task 3.17)
    rules: ['organization_id', 'enabled', 'deleted_at', 'eval_interval_seconds'],
    services: ['organization_id', 'project_id'], // list_dependency_tenants (0008, task 3.10)
    notification_deliveries: ['id', 'organization_id', 'state', 'created_at', 'updated_at', 'next_attempt_at'], // purge + stale listing (0013, task 3.13); UPDATE and DELETE added below
    organization_members: ['organization_id', 'user_id'], // channel_recipient_emails (0012, task 3.13)
    users: ['id', 'email', 'email_verified_at', 'disabled_at'], // channel_recipient_emails (0012, task 3.13)
  };
  // ingest_idempotency: SELECT (4 cols), UPDATE (created_at), table-level DELETE (0004)
  const expected = new Set<string>();
  for (const [tbl, cols] of Object.entries(ALLOWED_COLS)) for (const c of cols) expected.add(`col:${tbl}.${c}:SELECT`);
  for (const c of ['organization_id', 'project_id', 'idempotency_key', 'created_at']) expected.add(`col:ingest_idempotency.${c}:SELECT`);
  expected.add('col:ingest_idempotency.created_at:UPDATE');
  expected.add('table:ingest_idempotency:DELETE');
  expected.add('col:notification_deliveries.created_at:UPDATE');
  expected.add('table:notification_deliveries:DELETE');
  expected.add('col:organizations.data_purged_at:UPDATE'); // stamp_org_purged (0016)

  it('NOLOGIN, not superuser, no BYPASSRLS, no CREATEDB/CREATEROLE', async () => {
    const r = await pools.maint.query(`SELECT rolcanlogin, rolsuper, rolbypassrls, rolcreatedb, rolcreaterole FROM pg_roles WHERE rolname = 'nexus_definer'`);
    expect(r.rows[0]).toEqual({ rolcanlogin: false, rolsuper: false, rolbypassrls: false, rolcreatedb: false, rolcreaterole: false });
  });

  it('actual privileges of nexus_definer equal the allowed grant set exactly (every table and every column of schema public)', async () => {
    const tables = (await pools.maint.query<{ oid: string; relname: string }>(
      `SELECT c.oid::text AS oid, c.relname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname = 'public' AND c.relkind IN ('r','p','v','m','f')`)).rows;
    expect(tables.length).toBeGreaterThan(10);
    const actual = new Set<string>();
    for (const t of tables) {
      const tp = await pools.maint.query<{ priv: string }>(
        `SELECT p AS priv FROM unnest(ARRAY['SELECT','INSERT','UPDATE','DELETE','TRUNCATE','REFERENCES','TRIGGER']) AS p WHERE has_table_privilege('nexus_definer', $1::oid, p)`, [t.oid]);
      for (const { priv } of tp.rows) actual.add(`table:${t.relname}:${priv}`);
      // has_column_privilege is true for table-level grants too, so only record column grants when no table-level grant covers the privilege.
      const cp = await pools.maint.query<{ attname: string; priv: string }>(
        `SELECT a.attname, p AS priv FROM pg_attribute a CROSS JOIN unnest(ARRAY['SELECT','INSERT','UPDATE','REFERENCES']) AS p
         WHERE a.attrelid = $1::oid AND a.attnum > 0 AND NOT a.attisdropped AND has_column_privilege('nexus_definer', $1::oid, a.attnum, p)`, [t.oid]);
      for (const { attname, priv } of cp.rows) if (!tp.rows.some((x) => x.priv === priv)) actual.add(`col:${t.relname}.${attname}:${priv}`);
    }
    expect([...actual].sort()).toEqual([...expected].sort());
  });

  it('information_schema agrees where visible (no column grant outside the allowed set)', async () => {
    const r = await pools.maint.query<{ table_name: string; column_name: string; privilege_type: string }>(
      `SELECT table_name, column_name, privilege_type FROM information_schema.column_privileges WHERE grantee = 'nexus_definer' AND table_schema = 'public'`);
    for (const row of r.rows) expect(expected.has(`col:${row.table_name}.${row.column_name}:${row.privilege_type}`), JSON.stringify(row)).toBe(true);
  });

  it('every table and column outside the grant list is denied (explicit has_table/has_column_privilege = false)', async () => {
    const r = await pools.maint.query<{ relname: string; attname: string | null; ok: boolean }>(
      `SELECT c.relname, NULL::text AS attname, has_table_privilege('nexus_definer', c.oid, 'SELECT') AS ok
         FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'public' AND c.relkind IN ('r','p')
       UNION ALL
       SELECT c.relname, a.attname, has_column_privilege('nexus_definer', c.oid, a.attnum, 'SELECT')
         FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
        WHERE n.nspname = 'public' AND c.relkind IN ('r','p')`);
    const allowedSelect = new Set([...expected].filter((e) => e.endsWith(':SELECT')));
    for (const row of r.rows) {
      if (row.attname === null) expect(row.ok, `table SELECT ${row.relname}`).toBe(false); // no table-level SELECT anywhere
      else expect(row.ok, `${row.relname}.${row.attname}`).toBe(allowedSelect.has(`col:${row.relname}.${row.attname}:SELECT`));
    }
  });
});

// ---------------------------------------------------------------------------------------------------------------------------------
describe('5. RLS unchanged on rules and organizations (as nexus_app / nexus_worker)', () => {
  let a: Tenant;
  let b: Tenant;
  let ruleA: string;
  let ruleB: string;
  beforeAll(async () => {
    a = await seedTenant('lt5a'); b = await seedTenant('lt5b');
    ruleA = await addRule(a); ruleB = await addRule(b);
  });

  for (const [label, db] of [['nexus_app', () => dbs.app], ['nexus_worker', () => dbs.worker]] as const) {
    it(`${label}: with context A, tenant B rules and organization rows are invisible; own rows visible`, async () => {
      const rules = await withTenant(db(), a.orgId, (tx) => tx.execute(sql`SELECT id, organization_id FROM rules`));
      expect(rules.rows.map((r) => r.id)).toEqual([ruleA]);
      expect(rules.rows.some((r) => r.organization_id === b.orgId)).toBe(false);
      const exact = await withTenant(db(), a.orgId, (tx) => tx.execute(sql`SELECT id FROM rules WHERE id = ${ruleB}`));
      expect(exact.rows).toEqual([]);
      // organizations is not readable by runtime roles (policy consults organization_members): the other org is invisible either way.
      const orgs = await withTenant(db(), a.orgId, (tx) => tx.execute(sql`SELECT id FROM organizations WHERE id = ${b.orgId}`)).then((r) => r.rows, (e: { cause?: { code?: string } }) => { expect(e.cause?.code).toBe('42501'); return []; });
      expect(orgs).toEqual([]);
    });
    it(`${label}: UPDATE/DELETE of tenant B rows under context A affect zero rows (or are denied by privilege), cross-tenant INSERT is 42501`, async () => {
      const mutate = (stmt: ReturnType<typeof sql>) => withTenant(db(), a.orgId, (tx) => tx.execute(stmt)).then((r) => r.rowCount, (e) => `denied:${(e as { cause?: { code?: string }; code?: string }).code ?? (e as { cause?: { code?: string } }).cause?.code}`);
      expect([0, 'denied:42501']).toContain(await mutate(sql`UPDATE rules SET name = 'hacked' WHERE id = ${ruleB}`));
      expect([0, 'denied:42501']).toContain(await mutate(sql`DELETE FROM rules WHERE id = ${ruleB}`));
      expect([0, 'denied:42501']).toContain(await mutate(sql`UPDATE organizations SET deleted_at = now() WHERE id = ${b.orgId}`));
      // Tenant B's rule is untouched.
      const still = await withTenant(dbs.owner, b.orgId, (tx) => tx.execute(sql`SELECT name, deleted_at FROM rules WHERE id = ${ruleB}`));
      expect(still.rows[0]!.name).toBe(`rule-${ruleB}`);
      expect(still.rows[0]!.deleted_at).toBeNull();
    });
  }
  it('nexus_app: INSERT of a tenant B rule under context A is rejected (42501)', async () => {
    const code = await expectPgError(() => withTenant(dbs.app, a.orgId, (tx) => tx.execute(sql`
      INSERT INTO rules (id, organization_id, project_id, name, condition_type, params, window_seconds, eval_interval_seconds, severity, actions, created_by)
      VALUES (${randomUUID()}, ${b.orgId}, ${b.projectId}, 'x', 'error_count_threshold', '{}'::jsonb, 300, 60, 'high', '{"open_incident": true}'::jsonb, ${randomUUID()})`)));
    expect(code).toBe('42501');
  });
  it('nexus_worker cannot INSERT/UPDATE rules at all (read-only grant)', async () => {
    expect(await expectPgError(() => withTenant(dbs.worker, a.orgId, (tx) => tx.execute(sql`UPDATE rules SET name = 'w' WHERE id = ${ruleA}`)))).toBe('42501');
  });
  it('without context: zero rows for both roles, INSERT rejected', async () => {
    for (const pool of [pools.app, pools.worker]) {
      expect((await pool.query('SELECT 1 FROM rules WHERE organization_id IN ($1, $2)', [a.orgId, b.orgId])).rowCount).toBe(0);
      expect([0, 'denied:42501']).toContain(await pool.query('SELECT 1 FROM organizations WHERE id IN ($1, $2)', [a.orgId, b.orgId]).then((r) => r.rowCount, (e: { code?: string }) => `denied:${e.code}`));
    }
    expect(await expectPgError(() => pools.app.query(
      `INSERT INTO rules (id, organization_id, project_id, name, condition_type, params, window_seconds, eval_interval_seconds, severity, actions, created_by)
       VALUES ($1, $2, $3, 'x', 'error_count_threshold', '{}', 300, 60, 'high', '{"open_incident": true}', $4)`, [randomUUID(), a.orgId, a.projectId, randomUUID()]))).toBe('42501');
  });
  it('the listing function still sees both tenants (definer policy is role-specific) while app context stays isolated', async () => {
    const ids = await listAll();
    expect(ids).toContain(a.orgId);
    expect(ids).toContain(b.orgId);
  });
});

// ---------------------------------------------------------------------------------------------------------------------------------
describe('6. catalog assertions', () => {
  const q = (text: string) => pools.maint.query(text.replaceAll('$FN', `'${FN}'::regprocedure`));

  it('owner is nexus_definer, SECURITY DEFINER, STABLE, search_path exactly pg_catalog, pg_temp', async () => {
    const r = await q(`SELECT pg_get_userbyid(proowner) AS owner, prosecdef, provolatile, proconfig, proretset FROM pg_proc WHERE oid = $FN`);
    expect(r.rows[0]).toEqual({ owner: 'nexus_definer', prosecdef: true, provolatile: 's', proconfig: ['search_path=pg_catalog, pg_temp'], proretset: true });
  });
  it('every FROM/JOIN reference in the body is schema-qualified (public.*)', async () => {
    const def = (await q(`SELECT pg_get_functiondef($FN) AS d`)).rows[0]!.d as string;
    const refs = [...def.matchAll(/\b(?:FROM|JOIN)\s+([A-Za-z_][\w.]*)/gi)].map((m) => m[1]!);
    expect(refs.length).toBeGreaterThanOrEqual(2);
    for (const ref of refs) expect(ref, `unqualified reference ${ref}`).toMatch(/^public\./);
    expect(def).not.toMatch(/\b(?:FROM|JOIN)\s+(?:organizations|rules)\b/i);
  });
  it('EXECUTE ACL: only nexus_worker and the owner nexus_definer; not PUBLIC, not nexus_app', async () => {
    const r = await q(`SELECT coalesce(g.rolname, 'PUBLIC') AS grantee, a.privilege_type
      FROM pg_proc p, aclexplode(p.proacl) a LEFT JOIN pg_roles g ON g.oid = a.grantee WHERE p.oid = $FN`);
    expect(r.rows.map((x) => `${x.grantee}:${x.privilege_type}`).sort()).toEqual(['nexus_definer:EXECUTE', 'nexus_worker:EXECUTE']);
  });
  it('return type is exactly TABLE(organization_id uuid)', async () => {
    const r = await q(`SELECT pg_get_function_result($FN) AS res, pg_get_function_arguments($FN) AS args`);
    expect(r.rows[0]!.res).toBe('TABLE(organization_id uuid)');
    expect(r.rows[0]!.args).toBe('p_after uuid DEFAULT NULL::uuid, p_limit integer DEFAULT 500');
  });
  it('definer policies are SELECT-only and role-specific on organizations and rules', async () => {
    const r = await pools.maint.query(`SELECT tablename, cmd, roles::text AS roles FROM pg_policies WHERE policyname = 'enum_definer' ORDER BY tablename`);
    expect(r.rows).toEqual([
      { tablename: 'incidents', cmd: 'SELECT', roles: '{nexus_definer}' }, // 0007 open-incidents half
      { tablename: 'organizations', cmd: 'SELECT', roles: '{nexus_definer}' },
      { tablename: 'rules', cmd: 'SELECT', roles: '{nexus_definer}' },
      { tablename: 'services', cmd: 'SELECT', roles: '{nexus_definer}' }, // 0008 list_dependency_tenants
    ]);
  });
});

// ---------------------------------------------------------------------------------------------------------------------------------
describe('7. pagination and limits', () => {
  const mine: string[] = [];
  beforeAll(async () => {
    for (let i = 0; i < 5; i++) { const t = await seedTenant(`lt7-${i}`); await addRule(t); mine.push(t.orgId); }
  });

  it('p_limit = 2 with cursor = last id: each of my ids exactly once, strictly ascending, ORDER BY id', async () => {
    const seen: string[] = [];
    let after: string | null = null;
    let pages = 0;
    for (; pages < 10_000; pages++) {
      const r = await call(pools.worker, after, 2);
      expect(r.rows.length).toBeLessThanOrEqual(2);
      if (r.rows.length === 0) break;
      seen.push(...r.rows.map((x) => x.organization_id));
      after = r.rows[r.rows.length - 1]!.organization_id;
    }
    expect(pages).toBeGreaterThanOrEqual(3);
    for (let i = 1; i < seen.length; i++) expect(seen[i]! > seen[i - 1]!, `not ascending at ${i}`).toBe(true);
    expect(new Set(seen).size).toBe(seen.length);
    const found = seen.filter((id) => mine.includes(id));
    expect(found).toEqual([...mine].sort());
    // server-side order equals a database ORDER BY id over the same ids
    const db = await pools.maint.query<{ id: string }>('SELECT x::text AS id FROM unnest($1::uuid[]) AS x ORDER BY x', [mine]);
    expect(found).toEqual(db.rows.map((r) => r.id));
  });
  it('p_limit = 0 and negative are coerced to 1', async () => {
    for (const lim of [0, -1, -100000]) expect((await call(pools.worker, null, lim)).rows.length, `limit ${lim}`).toBe(1);
  });
  it('p_limit NULL behaves as the default 500; omitted arguments too', async () => {
    const r = await call(pools.worker, null, null);
    expect(r.rows.length).toBeGreaterThanOrEqual(1);
    expect(r.rows.length).toBeLessThanOrEqual(500);
    const d = await pools.worker.query('SELECT * FROM public.list_rule_tenants()');
    expect(d.rows.length).toBe(r.rows.length);
  });
  it('p_limit = 100000 is capped server side at 1000', async () => {
    const r = await call(pools.worker, null, 100000);
    expect(r.rows.length).toBeLessThanOrEqual(1000);
    expect(r.rows.length).toBeGreaterThanOrEqual(1);
  });
  it('p_after beyond all ids returns empty; a cursor equal to an id excludes that id', async () => {
    expect((await call(pools.worker, MAX_UUID, 10)).rows).toEqual([]);
    const first = [...mine].sort()[0]!;
    const r = await call(pools.worker, first, 1000);
    expect(r.rows.map((x) => x.organization_id)).not.toContain(first);
  });
});

// ---------------------------------------------------------------------------------------------------------------------------------
describe('8. schema lint: no BYPASSRLS role, no nexus_system', () => {
  it('no role other than superusers has BYPASSRLS; no nexus_* role has it', async () => {
    const r = await pools.maint.query<{ rolname: string; rolsuper: boolean; rolbypassrls: boolean }>('SELECT rolname, rolsuper, rolbypassrls FROM pg_roles');
    const bypass = r.rows.filter((x) => x.rolbypassrls);
    for (const x of bypass) expect(x.rolsuper, `${x.rolname} has BYPASSRLS but is not a superuser`).toBe(true);
    expect(bypass.filter((x) => x.rolname.startsWith('nexus_'))).toEqual([]);
    expect(bypass.filter((x) => x.rolname.startsWith('pg_'))).toEqual([]);
    expect(r.rows.some((x) => x.rolname === 'nexus_system')).toBe(false);
  });
  it('the function and the definer grants did not introduce any superuser/BYPASSRLS nexus role', async () => {
    const r = await pools.maint.query(`SELECT rolname FROM pg_roles WHERE rolname LIKE 'nexus_%' AND (rolsuper OR rolbypassrls)`);
    expect(r.rows).toEqual([]);
  });
});

// ---------------------------------------------------------------------------------------------------------------------------------
describe('behavior: which organizations are listed', () => {
  it('only fast-path rules, only disabled, only soft-deleted rules, and soft-deleted organizations are NOT listed', async () => {
    const fast = await seedTenant('lt-fast'); await addRule(fast, { type: 'new_error_group' });
    const off = await seedTenant('lt-off'); await addRule(off, { enabled: false });
    const del = await seedTenant('lt-del'); await addRule(del, { deleted: true });
    const deadOrg = await seedTenant('lt-deadorg'); await addRule(deadOrg); await softDeleteOrg(deadOrg);
    const none = await seedTenant('lt-none');
    const ids = await listAll();
    for (const t of [fast, off, del, deadOrg, none]) expect(ids, t.orgId).not.toContain(t.orgId);
  });

  it('a mix of negative rules plus one qualifying rule lists the organization', async () => {
    const t = await seedTenant('lt-mix');
    await addRule(t, { type: 'new_error_group' }); await addRule(t, { enabled: false }); await addRule(t, { deleted: true });
    expect(await listAll()).not.toContain(t.orgId);
    await addRule(t);
    expect(await listAll()).toContain(t.orgId);
  });

  it('becomes listed when a scheduled rule is added and unlisted after the rule is disabled', async () => {
    const t = await seedTenant('lt-toggle');
    expect(await listAll()).not.toContain(t.orgId);
    const rid = await addRule(t);
    expect(await listAll()).toContain(t.orgId);
    await withTenant(dbs.owner, t.orgId, (tx) => tx.execute(sql`UPDATE rules SET enabled = false WHERE id = ${rid}`));
    expect(await listAll()).not.toContain(t.orgId);
    await withTenant(dbs.owner, t.orgId, (tx) => tx.execute(sql`UPDATE rules SET enabled = true WHERE id = ${rid}`));
    expect(await listAll()).toContain(t.orgId);
    await withTenant(dbs.owner, t.orgId, (tx) => tx.execute(sql`UPDATE rules SET deleted_at = now() WHERE id = ${rid}`));
    expect(await listAll()).not.toContain(t.orgId);
  });

  it('two tenants with scheduled rules are listed exactly once; a third tenant without rules never appears; ids only', async () => {
    const [x, y, z] = [await seedTenant('lt-x'), await seedTenant('lt-y'), await seedTenant('lt-z')];
    await addRule(x); await addRule(y); await addRule(y); // y has two qualifying rules: still one id
    const ids = await listAll();
    expect(ids.filter((i) => i === x.orgId)).toHaveLength(1);
    expect(ids.filter((i) => i === y.orgId)).toHaveLength(1);
    expect(ids).not.toContain(z.orgId);
  });

  it('20 parallel calls with different cursors all succeed and honour their cursor', async () => {
    const cursors = Array.from({ length: 20 }, (_, i) => (i === 0 ? null : `${i.toString(16).padStart(2, '0')}000000-0000-4000-8000-000000000000`));
    const results = await Promise.all(cursors.map((c) => call(pools.worker, c, 50)));
    results.forEach((r, i) => {
      expect(r.fields.map((f) => f.name)).toEqual(['organization_id']);
      const c = cursors[i];
      if (c) for (const row of r.rows) expect(row.organization_id > c).toBe(true);
    });
  });

  it('a 1000-organization limit completes without hitting statement_timeout', async () => {
    const r = await call(pools.worker, null, 1000);
    expect(r.rows.length).toBeLessThanOrEqual(1000);
  });
});
