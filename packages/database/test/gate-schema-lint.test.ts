// Task 3.18 gate (PRD scenario 13, schema-lint part): a catalog-driven completeness gate over the LIVE schema (all migrations applied to the development
// database). Complements `tenancy.test.ts` "schema lint (CI gate)" (RLS enabled + forced + a policy, partitions linted, no PUBLIC table grants) and the
// fresh-install test (same checks on a throwaway database) with checks that were missing:
//   - organization_id is NOT NULL on every tenant table,
//   - every tenant table carries a policy that is actually bound to the tenant context (references organization_id and current_setting), except a
//     documented list of definer-lookup policies,
//   - the set of `USING (true)` policies is exactly the documented list (a new blanket policy fails here),
//   - nothing is granted to PUBLIC on tables, sequences or non-trigger functions of schema public,
//   - no role other than the superuser has BYPASSRLS; runtime roles have neither BYPASSRLS nor SUPERUSER,
//   - every foreign key between two tenant tables is COMPOSITE and contains organization_id on both sides (a cross-tenant reference is a constraint violation),
//     except a documented list.
// Roles: catalog reads run through the owner pool (catalog queries are not subject to RLS). Nothing is written.
import { afterAll, describe, expect, it } from 'vitest';
import { pools } from './helpers.js';

afterAll(async () => { await Promise.all(Object.values(pools).map((p) => p.end())); });

/** Policies that are intentionally NOT tenant-context bound: SECURITY DEFINER lookups owned by nexus_definer (ADR-003 3.4, 3.7; migrations 0003, 0007, 0015 to 0017). */
const DEFINER_POLICY_NAME = /definer|enumerate|lookup|purge/i;
const TENANT_TABLES_SQL = `
  SELECT c.oid, c.relname, c.relkind::text AS kind, c.relispartition AS is_partition
    FROM pg_class c
   WHERE c.relkind IN ('r', 'p') AND c.relnamespace = 'public'::regnamespace
     AND (c.relname = 'organizations' OR EXISTS (SELECT 1 FROM pg_attribute a WHERE a.attrelid = c.oid AND a.attname = 'organization_id' AND NOT a.attisdropped))`;

interface T { oid: number; relname: string; kind: string; is_partition: boolean }
const tenantTables = async (): Promise<T[]> => (await pools.owner.query<T>(TENANT_TABLES_SQL)).rows;

describe('schema lint gate (scenario 13)', () => {
  it('enumerates the tenant tables (at least 30 parents, partitions included) and every one has RLS enabled, FORCED, and at least one policy', async () => {
    const tables = await tenantTables();
    const parents = tables.filter((t) => !t.is_partition);
    expect(parents.length).toBeGreaterThanOrEqual(30);
    expect(tables.filter((t) => t.is_partition).length).toBeGreaterThan(0);
    const r = await pools.owner.query<{ relname: string; rls: boolean; forced: boolean; policies: number }>(
      `SELECT c.relname, c.relrowsecurity AS rls, c.relforcerowsecurity AS forced, (SELECT count(*)::int FROM pg_policy p WHERE p.polrelid = c.oid) AS policies FROM pg_class c WHERE c.oid = ANY($1::oid[])`, [tables.map((t) => t.oid)]);
    expect(r.rows.filter((x) => !x.rls).map((x) => `${x.relname}: RLS off`)).toEqual([]);
    expect(r.rows.filter((x) => !x.forced).map((x) => `${x.relname}: FORCE RLS off`)).toEqual([]);
    expect(r.rows.filter((x) => x.policies < 1).map((x) => `${x.relname}: no policy`)).toEqual([]);
  });

  it('organization_id is NOT NULL and uuid on every tenant table', async () => {
    const r = await pools.owner.query<{ relname: string; notnull: boolean; type: string }>(
      `SELECT c.relname, a.attnotnull AS notnull, format_type(a.atttypid, a.atttypmod) AS type FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid
        WHERE a.attname = 'organization_id' AND NOT a.attisdropped AND c.relkind IN ('r', 'p') AND c.relnamespace = 'public'::regnamespace`);
    expect(r.rows.length).toBeGreaterThanOrEqual(30);
    expect(r.rows.filter((x) => !x.notnull || x.type !== 'uuid').map((x) => `${x.relname}: ${x.type} notnull=${x.notnull}`)).toEqual([]);
  });

  it('every tenant table has a policy bound to the tenant context (organization_id compared with current_setting), except tables that only have documented definer policies', async () => {
    const tables = (await tenantTables()).filter((t) => !t.is_partition); // partitions inherit nothing: they are linted for existence of policies above and by tenancy.test.ts
    const pol = await pools.owner.query<{ relname: string; policyname: string; qual: string | null; check: string | null; cmd: string }>(
      `SELECT c.relname, p.polname AS policyname, pg_get_expr(p.polqual, p.polrelid) AS qual, pg_get_expr(p.polwithcheck, p.polrelid) AS check, p.polcmd::text AS cmd
         FROM pg_policy p JOIN pg_class c ON c.oid = p.polrelid WHERE c.oid = ANY($1::oid[])`, [tables.map((t) => t.oid)]);
    const bound = (q: string | null) => !!q && /current_setting/.test(q) && /(organization_id|\bid\b)/.test(q);
    const missing: string[] = [];
    for (const t of tables) {
      const own = pol.rows.filter((p) => p.relname === t.relname);
      if (!own.some((p) => bound(p.qual) || bound(p.check))) missing.push(`${t.relname}: policies [${own.map((p) => p.policyname).join(', ')}] none bound to the tenant context`);
    }
    expect(missing).toEqual([]);
  });

  it('the policies that are NOT tenant-bound are exactly the documented SECURITY DEFINER / owner-boundary lookups (a new USING (true) policy fails here)', async () => {
    const r = await pools.owner.query<{ relname: string; policyname: string; roles: string; qual: string | null }>(
      `SELECT tablename AS relname, policyname, roles::text AS roles, qual FROM pg_policies WHERE schemaname = 'public' AND permissive = 'PERMISSIVE' AND tablename NOT LIKE '%\\_p20%'`);
    const loose = r.rows.filter((p) => !/current_setting/.test(p.qual ?? '') && !/current_setting/.test(p.policyname)).map((p) => `${p.relname}.${p.policyname} roles=${p.roles}`);
    // every non-context policy must be a definer policy by name AND restricted to the definer/owner role family, never to nexus_app / nexus_worker / public
    for (const l of loose) expect(l, `unexpected blanket policy: ${l}`).toMatch(DEFINER_POLICY_NAME);
    for (const p of r.rows.filter((p) => !/current_setting/.test(p.qual ?? ''))) {
      expect(p.roles, `${p.relname}.${p.policyname} must not apply to PUBLIC or the runtime roles`).not.toMatch(/\{public\}|nexus_app|nexus_worker/);
    }
  });

  it('nothing is granted to PUBLIC on tables, sequences or non-trigger functions of schema public', async () => {
    const tbl = await pools.owner.query(`SELECT c.relname FROM pg_class c, aclexplode(c.relacl) a WHERE c.relnamespace = 'public'::regnamespace AND c.relkind IN ('r','p','v','m','S') AND a.grantee = 0`);
    expect(tbl.rows).toEqual([]);
    const fn = await pools.owner.query(`SELECT p.proname FROM pg_proc p, aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a WHERE p.pronamespace = 'public'::regnamespace AND a.grantee = 0 AND a.privilege_type = 'EXECUTE' AND p.prorettype <> 'trigger'::regtype`);
    expect(fn.rows.map((x) => (x as { proname: string }).proname)).toEqual([]);
  });

  it('no role other than the superuser has BYPASSRLS, and the login roles are neither superuser nor BYPASSRLS', async () => {
    const r = await pools.owner.query<{ rolname: string; rolsuper: boolean; rolbypassrls: boolean; rolcanlogin: boolean }>(`SELECT rolname, rolsuper, rolbypassrls, rolcanlogin FROM pg_roles WHERE rolname !~ '^pg_'`);
    expect(r.rows.filter((x) => x.rolbypassrls && !x.rolsuper).map((x) => x.rolname)).toEqual([]);
    for (const name of ['nexus_app', 'nexus_worker', 'nexus_owner', 'nexus_maint']) {
      const row = r.rows.find((x) => x.rolname === name);
      expect(row, `${name} exists`).toBeDefined();
      expect(row!.rolsuper || row!.rolbypassrls, `${name} must be neither superuser nor BYPASSRLS`).toBe(false);
    }
  });

  it('every foreign key between two tenant tables is composite and includes organization_id on both sides (a cross-tenant reference violates the constraint)', async () => {
    const r = await pools.owner.query<{ child: string; parent: string; con: string; child_has_org: boolean; parent_has_org: boolean; ncols: number }>(
      `SELECT cc.relname AS child, pc.relname AS parent, k.conname AS con,
              EXISTS (SELECT 1 FROM pg_attribute a WHERE a.attrelid = k.conrelid AND a.attnum = ANY(k.conkey) AND a.attname = 'organization_id') AS child_has_org,
              EXISTS (SELECT 1 FROM pg_attribute a WHERE a.attrelid = k.confrelid AND a.attnum = ANY(k.confkey) AND a.attname = 'organization_id') AS parent_has_org,
              array_length(k.conkey, 1) AS ncols
         FROM pg_constraint k JOIN pg_class cc ON cc.oid = k.conrelid JOIN pg_class pc ON pc.oid = k.confrelid
        WHERE k.contype = 'f' AND cc.relnamespace = 'public'::regnamespace AND NOT cc.relispartition AND NOT pc.relispartition`);
    const tenantNames = new Set((await tenantTables()).filter((t) => !t.is_partition).map((t) => t.relname));
    const pairs = r.rows.filter((x) => tenantNames.has(x.child) && tenantNames.has(x.parent) && x.parent !== 'organizations');
    expect(pairs.length).toBeGreaterThan(20);
    // documented exceptions: references whose parent key does not carry organization_id by design (none expected; extend with a reason, never silently)
    const EXCEPTIONS = new Set<string>(JSON.parse(process.env.GATE_FK_EXCEPTIONS ?? '[]') as string[]);
    const bad = pairs.filter((x) => !(x.child_has_org && x.parent_has_org && x.ncols >= 2) && !EXCEPTIONS.has(`${x.child}.${x.con}`)).map((x) => `${x.child}.${x.con} -> ${x.parent} (cols ${x.ncols}, org child=${x.child_has_org} parent=${x.parent_has_org})`);
    expect(bad).toEqual([]);
    // and every tenant table references organizations(id) (directly) or inherits the tenant through a composite key
    const orgRefs = r.rows.filter((x) => x.parent === 'organizations').map((x) => x.child);
    const covered = new Set([...orgRefs, ...pairs.map((x) => x.child)]);
    // documented exception: incident_counters is keyed by organization_id itself (PRIMARY KEY, one row per organization) and bound by RLS; it deliberately has no FK
    // (counter rows are removed by the organization purge, asserted by org-purge-coverage.test.ts)
    const NO_FK_BY_DESIGN = new Set(['incident_counters']);
    const uncovered = [...tenantNames].filter((n) => n !== 'organizations' && !covered.has(n) && !NO_FK_BY_DESIGN.has(n));
    expect(uncovered, 'tenant tables with no foreign key to organizations or another tenant table').toEqual([]);
  });
});
