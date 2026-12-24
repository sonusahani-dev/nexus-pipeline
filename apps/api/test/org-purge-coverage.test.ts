// Task 3.17 TABLE-COVERAGE test: every table of the public schema that has an organization_id column (read from the PostgreSQL catalog, partitions excluded)
// must be covered by a purge step or listed in the documented exemption list. A new tenant table without either FAILS this test (FD-6 checklist).
import { afterAll, describe, expect, it } from 'vitest';
import { PURGE_EXEMPTIONS, PURGE_STEPS, PURGE_TABLES } from '../src/modules/tenancy/purge/steps.js';
import { pools } from './helpers.js';

afterAll(async () => { await Promise.all(Object.values(pools).map((p) => p.end())); });

/** Pure check, reused by the self-test below: tables that have neither a step nor an exemption. */
export const uncovered = (tenantTables: string[], steps: readonly string[], exemptions: Record<string, string>): string[] =>
  tenantTables.filter((t) => !steps.includes(t) && !(t in exemptions));

const tenantTables = async (): Promise<string[]> => (await pools.owner.query<{ relname: string }>(
  `select c.relname from pg_class c join pg_namespace n on n.oid = c.relnamespace
    where n.nspname = 'public' and c.relkind in ('r', 'p') and not c.relispartition
      and exists (select 1 from pg_attribute a where a.attrelid = c.oid and a.attname = 'organization_id' and not a.attisdropped)
    order by 1`)).rows.map((r) => r.relname);

describe('purge table coverage', () => {
  it('every public table with an organization_id column has a purge step or a documented exemption', async () => {
    const tables = await tenantTables();
    expect(tables.length).toBeGreaterThanOrEqual(30);
    expect(uncovered(tables, PURGE_TABLES, PURGE_EXEMPTIONS), 'add a purge step (steps.ts, dependency order) or a justified exemption for each table listed').toEqual([]);
  });

  it('the checker itself fails for a tenant table with no coverage (self-test)', () => {
    expect(uncovered(['rules', 'brand_new_tenant_table'], PURGE_TABLES, PURGE_EXEMPTIONS)).toEqual(['brand_new_tenant_table']);
  });

  it('steps and exemptions name real tables, never overlap, and every exemption has a written reason', async () => {
    const tables = await tenantTables();
    expect(new Set(PURGE_TABLES).size).toBe(PURGE_TABLES.length);
    for (const t of PURGE_TABLES) expect(tables, `step for unknown table ${t}`).toContain(t);
    for (const [t, why] of Object.entries(PURGE_EXEMPTIONS)) {
      expect(tables).toContain(t);
      expect(PURGE_TABLES).not.toContain(t);
      expect(why.length, `exemption ${t} needs a reason`).toBeGreaterThan(40);
    }
  });

  it('the named Phase 3 tables are covered (rules family, incidents and children, dependencies, deployments, channels, deliveries, rule_channels, series and points, logs, errors)', () => {
    for (const t of ['rules', 'rule_environments', 'rule_state', 'rule_firings', 'incidents', 'incident_events', 'incident_comments', 'incident_links', 'incident_counters', 'service_dependencies', 'deployments',
      'notification_channels', 'notification_deliveries', 'rule_channels', 'metric_series', 'metric_points', 'log_records', 'error_events', 'error_groups', 'ingest_requests', 'ingest_idempotency', 'api_keys',
      'organization_members', 'invitations', 'projects', 'environments', 'services', 'quotas', 'usage_counters']) expect(PURGE_TABLES).toContain(t);
  });

  it('steps run children before parents: no foreign key points from a later step to an earlier one', async () => {
    const fks = (await pools.owner.query<{ child: string; parent: string }>(
      `select c.relname as child, p.relname as parent from pg_constraint k join pg_class c on c.oid = k.conrelid join pg_class p on p.oid = k.confrelid
        where k.contype = 'f' and c.relnamespace = 'public'::regnamespace and not c.relispartition`)).rows;
    const idx = (t: string) => PURGE_TABLES.indexOf(t);
    for (const { child, parent } of fks) {
      if (idx(child) < 0 || idx(parent) < 0) continue; // user/organization parents and audit_logs are outside the step list
      expect(idx(child), `${child} must be purged before its parent ${parent}`).toBeLessThan(idx(parent));
    }
  });

  it('each step table has a primary key matching the step (batch delete key) and the worker holds DELETE only through a restrictive soft-deleted-organization policy', async () => {
    for (const s of PURGE_STEPS) {
      const pk = (await pools.owner.query<{ cols: string[] }>(
        `select array_agg(a.attname::text order by array_position(k.conkey, a.attnum)) as cols from pg_constraint k join pg_attribute a on a.attrelid = k.conrelid and a.attnum = any(k.conkey)
          where k.contype = 'p' and k.conrelid = ('public.' || $1)::regclass`, [s.table])).rows[0]!.cols;
      expect([...s.pk], `primary key of ${s.table}`).toEqual(pk);
      const grant = await pools.owner.query(`select has_table_privilege('nexus_worker', ('public.' || $1)::regclass, 'DELETE') as d`, [s.table]);
      expect(grant.rows[0].d, `${s.table}: worker DELETE`).toBe(true);
      const pols = (await pools.owner.query<{ policyname: string; permissive: string; cmd: string; qual: string }>(
        `select policyname, permissive, cmd, qual from pg_policies where schemaname = 'public' and tablename = $1 and 'nexus_worker' = any(roles) and cmd = 'DELETE'`, [s.table])).rows;
      expect(pols.length, `${s.table}: restrictive worker DELETE policy`).toBeGreaterThanOrEqual(1);
      expect(pols.every((p) => p.permissive === 'RESTRICTIVE' && /org_deleted_in_context/.test(p.qual)), `${s.table}: policy`).toBe(true);
    }
  });

  it('exempt audit_logs stays append-only: no DELETE privilege for any runtime role', async () => {
    const r = await pools.owner.query(`select has_table_privilege('nexus_worker', 'public.audit_logs', 'DELETE') as w, has_table_privilege('nexus_app', 'public.audit_logs', 'DELETE') as a`);
    expect(r.rows[0]).toEqual({ w: false, a: false });
  });
});
