// Migration 0006 (error_group lifecycle + rules, rule_environments, rule_state, rule_firings). Every assertion about behaviour runs as the
// NON-owner roles nexus_app / nexus_worker; the owner pool is used only for catalog reads and for seeding/cascade checks, always under tenant context
// (FORCE RLS applies to the owner too). All data uses fresh ids from seedTenant, nothing foreign is ever deleted.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type pg from 'pg';
import { runMigrations } from '../src/index.js';
import { expectPgError, pools, seedErrorEvent, seedTenant, type Tenant } from './helpers.js';

afterAll(async () => { await Promise.all(Object.values(pools).map((p) => p.end())); });

type Ctx = string | undefined;
/** Runs one statement in its own transaction, optionally with app.org_id set (tx-local). Rolls back and rethrows on error. */
async function run(pool: pg.Pool, ctx: Ctx, text: string, params: unknown[] = []): Promise<pg.QueryResult> {
  const c = await pool.connect();
  try {
    await c.query('BEGIN');
    if (ctx !== undefined) await c.query(`SELECT set_config('app.org_id', $1, true)`, [ctx]);
    const r = await c.query(text, params);
    await c.query('COMMIT');
    return r;
  } catch (e) {
    await c.query('ROLLBACK').catch(() => undefined);
    throw e;
  } finally { c.release(); }
}
const code = (pool: pg.Pool, ctx: Ctx, text: string, params: unknown[] = []) => expectPgError(() => run(pool, ctx, text, params));
const count = async (pool: pg.Pool, ctx: Ctx, text: string, params: unknown[] = []) => Number((await run(pool, ctx, text, params)).rows[0].n);

async function insertRow(pool: pg.Pool, ctx: Ctx, table: string, row: Record<string, unknown>) {
  const keys = Object.keys(row).filter((k) => row[k] !== undefined);
  return run(pool, ctx, `INSERT INTO ${table} (${keys.join(',')}) VALUES (${keys.map((_, i) => `$${i + 1}`).join(',')}) RETURNING *`, keys.map((k) => row[k]));
}
const ruleRow = (t: { orgId: string; projectId: string }, over: Record<string, unknown> = {}) => ({
  id: randomUUID(), organization_id: t.orgId, project_id: t.projectId, name: `r-${randomUUID()}`, condition_type: 'new_error_group', params: '{}',
  severity: 'high', actions: '{"open_incident":true}', created_by: randomUUID(), ...over,
});
const newRule = (pool: pg.Pool, t: { orgId: string; projectId: string }, over: Record<string, unknown> = {}) => insertRow(pool, t.orgId, 'rules', ruleRow(t, over));
const firingRow = (t: Tenant, ruleId: string, over: Record<string, unknown> = {}) => ({
  id: randomUUID(), organization_id: t.orgId, rule_id: ruleId, environment_id: t.environmentId, kind: 'fired', dedup_key: `${t.environmentId}:${randomUUID()}`, ...over,
});

/** A second project (+ environment + service) in the same organization, via the owner under tenant context. */
async function seedSecondProject(t: Tenant) {
  const p = { projectId: randomUUID(), environmentId: randomUUID(), serviceId: randomUUID() };
  await run(pools.owner, t.orgId, `INSERT INTO projects (id, organization_id, name, slug) VALUES ($1,$2,'p2',$3)`, [p.projectId, t.orgId, `p2-${p.projectId}`]);
  await run(pools.owner, t.orgId, `INSERT INTO environments (id, organization_id, project_id, name) VALUES ($1,$2,$3,'staging')`, [p.environmentId, t.orgId, p.projectId]);
  await run(pools.owner, t.orgId, `INSERT INTO services (id, organization_id, project_id, name) VALUES ($1,$2,$3,'svc2')`, [p.serviceId, t.orgId, p.projectId]);
  return p;
}
/** One rule + target environment + state + firing for a tenant. */
async function seedRuleSet(t: Tenant) {
  const rule = (await newRule(pools.app, t)).rows[0];
  await run(pools.owner, t.orgId, `INSERT INTO rule_environments (organization_id, rule_id, project_id, environment_id) VALUES ($1,$2,$3,$4)`, [t.orgId, rule.id, t.projectId, t.environmentId]);
  await insertRow(pools.worker, t.orgId, 'rule_state', { organization_id: t.orgId, rule_id: rule.id, environment_id: t.environmentId });
  const firing = (await insertRow(pools.worker, t.orgId, 'rule_firings', firingRow(t, rule.id))).rows[0];
  return { ruleId: rule.id as string, firingId: firing.id as string };
}

const NEW_TABLES = ['rules', 'rule_environments', 'rule_state', 'rule_firings'] as const;

let A: Tenant;
let B: Tenant;
beforeAll(async () => { A = await seedTenant('rs-a'); B = await seedTenant('rs-b'); });

// ------------------------------------------------------------------------------------------------------------------------------
describe('A. role preconditions and catalog objects', () => {
  it('connections are the intended non-superuser roles', async () => {
    expect((await pools.app.query('SELECT current_user u')).rows[0].u).toBe('nexus_app');
    expect((await pools.worker.query('SELECT current_user u')).rows[0].u).toBe('nexus_worker');
    const r = await pools.owner.query(`SELECT rolname, rolsuper, rolbypassrls FROM pg_roles WHERE rolname IN ('nexus_app','nexus_worker')`);
    for (const x of r.rows) { expect(x.rolsuper).toBe(false); expect(x.rolbypassrls).toBe(false); }
  });

  it('the four new tables have RLS enabled and forced', async () => {
    const r = await pools.owner.query(`SELECT relname, relrowsecurity, relforcerowsecurity FROM pg_class WHERE relnamespace = 'public'::regnamespace AND relname = ANY($1)`, [[...NEW_TABLES]]);
    expect(r.rows.map((x) => x.relname).sort()).toEqual([...NEW_TABLES].sort());
    for (const x of r.rows) { expect(x.relrowsecurity, x.relname).toBe(true); expect(x.relforcerowsecurity, x.relname).toBe(true); }
  });

  it('each has the tenant_isolation policy with USING and WITH CHECK on organization_id = app.org_id', async () => {
    const r = await pools.owner.query(`SELECT tablename, policyname, cmd, qual, with_check FROM pg_policies WHERE schemaname = 'public' AND tablename = ANY($1) AND policyname = 'tenant_isolation'`, [[...NEW_TABLES]]);
    expect(r.rows.map((x) => x.tablename).sort()).toEqual([...NEW_TABLES].sort());
    for (const x of r.rows) {
      expect(x.cmd).toBe('ALL');
      for (const e of [x.qual, x.with_check]) { expect(e, x.tablename).toContain('organization_id'); expect(e, x.tablename).toContain('app.org_id'); }
    }
  });

  it('nothing is granted to PUBLIC on the new tables', async () => {
    const r = await pools.owner.query(`SELECT table_name, privilege_type FROM information_schema.role_table_grants WHERE table_schema = 'public' AND grantee = 'PUBLIC' AND table_name = ANY($1)`, [[...NEW_TABLES]]);
    expect(r.rows).toEqual([]);
    const col = await pools.owner.query(`SELECT table_name FROM information_schema.column_privileges WHERE table_schema = 'public' AND grantee = 'PUBLIC' AND table_name = ANY($1)`, [[...NEW_TABLES]]);
    expect(col.rows).toEqual([]);
  });

  it('generic schema lint: every public table with an organization_id column has FORCE RLS and a policy referencing app.org_id', async () => {
    const r = await pools.owner.query<{ relname: string; relrowsecurity: boolean; relforcerowsecurity: boolean; tenant_policies: number }>(
      `SELECT c.relname, c.relrowsecurity, c.relforcerowsecurity,
              (SELECT count(*)::int FROM pg_policy p WHERE p.polrelid = c.oid AND pg_get_expr(p.polqual, p.polrelid) LIKE '%app.org_id%') AS tenant_policies
         FROM pg_class c
        WHERE c.relkind IN ('r','p') AND c.relnamespace = 'public'::regnamespace
          AND EXISTS (SELECT 1 FROM pg_attribute a WHERE a.attrelid = c.oid AND a.attname = 'organization_id' AND NOT a.attisdropped AND a.attnum > 0)`);
    const names = r.rows.map((x) => x.relname);
    expect(names).toEqual(expect.arrayContaining([...NEW_TABLES, 'projects', 'error_groups']));
    const bad = r.rows.filter((x) => !x.relrowsecurity || !x.relforcerowsecurity || x.tenant_policies < 1).map((x) => x.relname);
    expect(bad).toEqual([]);
  });
});

// ------------------------------------------------------------------------------------------------------------------------------
describe('B. grants exactly as planned', () => {
  type Priv = 'SELECT' | 'INSERT' | 'UPDATE' | 'DELETE';
  const matrix: Record<string, Record<string, Priv[]>> = {
    nexus_app: { rules: ['SELECT', 'INSERT', 'UPDATE'], rule_environments: ['SELECT', 'INSERT', 'DELETE'], rule_state: ['SELECT', 'DELETE'] /* DELETE added by 0009: rule PATCH resets evaluation state */, rule_firings: ['SELECT'] },
    // DELETE for the worker: purge-organization only, through a restrictive soft-deleted-organization policy (0015/0016, task 3.17); live organizations lose nothing
    nexus_worker: { rules: ['SELECT', 'DELETE'], rule_environments: ['SELECT', 'DELETE'], rule_state: ['SELECT', 'INSERT', 'UPDATE', 'DELETE'], rule_firings: ['SELECT', 'INSERT', 'DELETE'] },
  };
  const ALL: Priv[] = ['SELECT', 'INSERT', 'UPDATE', 'DELETE'];

  it('has_table_privilege matches the plan for both runtime roles; no TRUNCATE/REFERENCES/TRIGGER', async () => {
    for (const [role, tables] of Object.entries(matrix)) {
      for (const [table, allowed] of Object.entries(tables)) {
        for (const p of ALL) {
          const ok = (await pools.owner.query('SELECT has_table_privilege($1,$2,$3) ok', [role, `public.${table}`, p])).rows[0].ok;
          expect(ok, `${role} ${p} ${table}`).toBe(allowed.includes(p));
        }
        for (const p of ['TRUNCATE', 'REFERENCES', 'TRIGGER']) {
          expect((await pools.owner.query('SELECT has_table_privilege($1,$2,$3) ok', [role, `public.${table}`, p])).rows[0].ok, `${role} ${p} ${table}`).toBe(false);
        }
      }
    }
  });

  it('rule_firings: worker UPDATE is column-level on incident_id only', async () => {
    const q = (col: string) => pools.owner.query('SELECT has_column_privilege($1,$2,$3,$4) ok', ['nexus_worker', 'public.rule_firings', col, 'UPDATE']).then((r) => r.rows[0].ok);
    expect(await q('incident_id')).toBe(true);
    for (const col of ['observed_value', 'dedup_key', 'rule_id', 'organization_id', 'kind', 'details']) expect(await q(col), col).toBe(false);
    expect((await pools.owner.query('SELECT has_column_privilege($1,$2,$3,$4) ok', ['nexus_app', 'public.rule_firings', 'incident_id', 'UPDATE'])).rows[0].ok).toBe(false);
  });

  it('error_groups: app UPDATE is exactly the lifecycle columns; worker keeps table-level UPDATE', async () => {
    const cols = (await pools.owner.query(`SELECT column_name FROM information_schema.columns WHERE table_schema='public' AND table_name='error_groups'`)).rows.map((r) => r.column_name as string);
    const lifecycle = ['status', 'regressed', 'regressed_at', 'resolved_at', 'resolved_by', 'resolved_in_release', 'ignored_until'];
    for (const c of cols) {
      const ok = (await pools.owner.query('SELECT has_column_privilege($1,$2,$3,$4) ok', ['nexus_app', 'public.error_groups', c, 'UPDATE'])).rows[0].ok;
      expect(ok, `app UPDATE ${c}`).toBe(lifecycle.includes(c));
    }
    expect((await pools.owner.query('SELECT has_table_privilege($1,$2,$3) ok', ['nexus_worker', 'public.error_groups', 'UPDATE'])).rows[0].ok).toBe(true);
    expect((await pools.owner.query('SELECT has_table_privilege($1,$2,$3) ok', ['nexus_app', 'public.error_groups', 'UPDATE'])).rows[0].ok).toBe(false);
  });

  describe('the statements themselves (real roles, own tenant context)', () => {
    let s: { ruleId: string; firingId: string };
    beforeAll(async () => { s = await seedRuleSet(A); });
    const w = (pool: pg.Pool, text: string, params: unknown[] = []) => code(pool, A.orgId, text, params);

    it('nexus_app: rules DELETE denied; rule_environments UPDATE denied; rule_state may only be read and deleted (0009), rule_firings read-only', async () => {
      expect(await w(pools.app, 'DELETE FROM rules WHERE id=$1', [s.ruleId])).toBe('42501');
      expect(await w(pools.app, 'UPDATE rule_environments SET environment_id = environment_id WHERE rule_id=$1', [s.ruleId])).toBe('42501');
      expect(await w(pools.app, `INSERT INTO rule_state (organization_id, rule_id, environment_id) VALUES ($1,$2,$3)`, [A.orgId, s.ruleId, A.environmentId])).toBe('42501');
      expect(await w(pools.app, `UPDATE rule_state SET state='firing' WHERE rule_id=$1`, [s.ruleId])).toBe('42501');
      expect((await pools.owner.query("SELECT has_table_privilege('nexus_app', 'rule_state', 'DELETE') AS ok")).rows[0].ok).toBe(true); // granted by 0009 (rule PATCH resets evaluation state); asserted via the catalog so no fixture row is deleted
      expect(await w(pools.app, `INSERT INTO rule_firings (id, organization_id, rule_id, environment_id, kind, dedup_key) VALUES ($1,$2,$3,$4,'fired','k')`, [randomUUID(), A.orgId, s.ruleId, A.environmentId])).toBe('42501');
      expect(await w(pools.app, 'UPDATE rule_firings SET incident_id=$2 WHERE id=$1', [s.firingId, randomUUID()])).toBe('42501');
      expect(await w(pools.app, 'DELETE FROM rule_firings WHERE id=$1', [s.firingId])).toBe('42501');
      // allowed ones really work
      expect(await count(pools.app, A.orgId, 'SELECT count(*) n FROM rule_state')).toBeGreaterThanOrEqual(1);
      expect((await run(pools.app, A.orgId, `UPDATE rules SET description='d' WHERE id=$1`, [s.ruleId])).rowCount).toBe(1);
    });

    it('nexus_app: rule_environments INSERT and DELETE work', async () => {
      const p2 = await seedSecondProject(A);
      const r2 = (await newRule(pools.app, { orgId: A.orgId, projectId: p2.projectId })).rows[0];
      await insertRow(pools.app, A.orgId, 'rule_environments', { organization_id: A.orgId, rule_id: r2.id, project_id: p2.projectId, environment_id: p2.environmentId });
      expect((await run(pools.app, A.orgId, 'DELETE FROM rule_environments WHERE rule_id=$1', [r2.id])).rowCount).toBe(1);
    });

    it('nexus_worker: cannot write rules or rule_environments; no DELETE on rule_state / rule_firings; column-restricted UPDATE', async () => {
      expect(await w(pools.worker, 'INSERT INTO rules (id, organization_id, project_id, name, condition_type, params, severity, actions, created_by) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)',
        [randomUUID(), A.orgId, A.projectId, 'w', 'new_error_group', '{}', 'low', '{"notify":{}}', randomUUID()])).toBe('42501');
      expect(await w(pools.worker, `UPDATE rules SET enabled=false WHERE id=$1`, [s.ruleId])).toBe('42501');
      expect((await run(pools.worker, A.orgId, 'DELETE FROM rules WHERE id=$1', [s.ruleId])).rowCount).toBe(0); // purge-only DELETE (0015/0016): nothing for a live organization
      expect(await w(pools.worker, `INSERT INTO rule_environments (organization_id, rule_id, project_id, environment_id) VALUES ($1,$2,$3,$4)`, [A.orgId, s.ruleId, A.projectId, randomUUID()])).toBe('42501');
      expect((await run(pools.worker, A.orgId, 'DELETE FROM rule_environments WHERE rule_id=$1', [s.ruleId])).rowCount).toBe(0);
      expect((await run(pools.worker, A.orgId, 'DELETE FROM rule_state WHERE rule_id=$1', [s.ruleId])).rowCount).toBe(0);
      expect((await run(pools.worker, A.orgId, 'DELETE FROM rule_firings WHERE id=$1', [s.firingId])).rowCount).toBe(0);
      expect(await w(pools.worker, 'UPDATE rule_firings SET observed_value=1 WHERE id=$1', [s.firingId])).toBe('42501');
      expect((await run(pools.worker, A.orgId, `UPDATE rule_state SET state='firing' WHERE rule_id=$1`, [s.ruleId])).rowCount).toBe(1);
      // incident_id is UPDATE-able by the worker (column grant); since migration 0007 it is a real foreign key, so an unknown incident id fails with 23503 AFTER the privilege check
      expect(await w(pools.worker, 'UPDATE rule_firings SET incident_id=$2 WHERE id=$1', [s.firingId, randomUUID()])).toBe('23503');
    });

    it('error_groups: app cannot update fingerprint / occurrence_count / title (42501)', async () => {
      const { groupId } = await seedErrorEvent(A);
      for (const set of ['fingerprint=$2', 'occurrence_count=$2', 'title=$2']) {
        expect(await w(pools.app, `UPDATE error_groups SET ${set} WHERE id=$1`, [groupId, set.startsWith('occ') ? 9 : 'x'])).toBe('42501');
      }
      expect((await run(pools.worker, A.orgId, 'UPDATE error_groups SET occurrence_count=2 WHERE id=$1', [groupId])).rowCount).toBe(1);
    });
  });
});

// ------------------------------------------------------------------------------------------------------------------------------
describe('C. constraints on rules (inserted as nexus_app under tenant context)', () => {
  const bad = (over: Record<string, unknown>) => expectPgError(() => newRule(pools.app, A, over));

  it('name: 1..120 characters, not empty', async () => {
    expect(await bad({ name: '' })).toBe('23514');
    expect(await bad({ name: 'x'.repeat(121) })).toBe('23514');
    await newRule(pools.app, A, { name: 'x'.repeat(120) });
    await newRule(pools.app, A, { name: 'y' });
  });
  it('condition_type, severity, correlation_scope enumerations', async () => {
    expect(await bad({ condition_type: 'bogus' })).toBe('23514');
    expect(await bad({ severity: 'urgent' })).toBe('23514');
    expect(await bad({ correlation_scope: 'org' })).toBe('23514');
    for (const s of ['critical', 'high', 'medium', 'low']) await newRule(pools.app, A, { severity: s });
    for (const s of ['rule', 'service', 'project']) await newRule(pools.app, A, { correlation_scope: s });
    for (const c of ['new_error_group', 'error_regression', 'deployment_failed']) await newRule(pools.app, A, { condition_type: c });
  });
  it('cooldown_seconds 30..86400', async () => {
    expect(await bad({ cooldown_seconds: 29 })).toBe('23514');
    expect(await bad({ cooldown_seconds: 86401 })).toBe('23514');
    await newRule(pools.app, A, { cooldown_seconds: 30 });
    await newRule(pools.app, A, { cooldown_seconds: 86400 });
  });
  it('window/interval CHECK: fast-path types need NULL window and interval', async () => {
    for (const c of ['new_error_group', 'error_regression', 'deployment_failed']) {
      expect(await bad({ condition_type: c, window_seconds: 60 }), c).toBe('23514');
      expect(await bad({ condition_type: c, eval_interval_seconds: 60 }), c).toBe('23514');
    }
  });
  it('window/interval CHECK: scheduled types need window 30..86400 and interval >= 30', async () => {
    for (const c of ['error_count_threshold', 'metric_threshold']) {
      expect(await bad({ condition_type: c, window_seconds: 29, eval_interval_seconds: 60 }), c).toBe('23514');
      expect(await bad({ condition_type: c, window_seconds: 86401, eval_interval_seconds: 60 }), c).toBe('23514');
      expect(await bad({ condition_type: c, window_seconds: 60, eval_interval_seconds: 29 }), c).toBe('23514');
      await newRule(pools.app, A, { condition_type: c, window_seconds: 30, eval_interval_seconds: 30 });
      await newRule(pools.app, A, { condition_type: c, window_seconds: 86400, eval_interval_seconds: 3600 });
    }
  });
  // Defect found by this suite in 0006 (a NULL result of the scheduled CHECK branch counts as a pass) and fixed by the follow-up migration
  // 0006_error_group_lifecycle_rules_fix_schedule_check.sql (rules_schedule_chk): scheduled types require BOTH window and interval.
  it('scheduled types must not accept NULL window_seconds / eval_interval_seconds (regression test for the 0006 defect)', async () => {
    for (const c of ['error_count_threshold', 'metric_threshold']) {
      expect(await bad({ condition_type: c }), `${c} both NULL`).toBe('23514');
      expect(await bad({ condition_type: c, window_seconds: 60 }), `${c} interval NULL`).toBe('23514');
      expect(await bad({ condition_type: c, eval_interval_seconds: 60 }), `${c} window NULL`).toBe('23514');
    }
    // fast-path types still require both NULL
    for (const c of ['new_error_group', 'error_regression', 'deployment_failed']) {
      expect(await bad({ condition_type: c, window_seconds: 60, eval_interval_seconds: 60 }), `${c} with schedule`).toBe('23514');
      await newRule(pools.app, A, { condition_type: c, window_seconds: null, eval_interval_seconds: null });
    }
  });
  it('params must be a JSON object; actions an object with open_incident or notify', async () => {
    for (const p of ['[]', '"s"', '1', 'null']) expect(await bad({ params: p }), p).toBe('23514');
    await newRule(pools.app, A, { params: '{"threshold":5}' });
    for (const a of ['[]', '{}', '{"other":1}', '"s"']) expect(await bad({ actions: a }), a).toBe('23514');
    await newRule(pools.app, A, { actions: '{"open_incident":false}' });
    await newRule(pools.app, A, { actions: '{"notify":{"channel_ids":[]}}' });
  });
  it('description <= 1000 characters', async () => {
    expect(await bad({ description: 'd'.repeat(1001) })).toBe('23514');
    await newRule(pools.app, A, { description: 'd'.repeat(1000) });
  });
  it('unique live name per project, case-insensitive; reusable after soft delete, in another project and in another org', async () => {
    const name = `Dup-${randomUUID()}`;
    const first = (await newRule(pools.app, A, { name })).rows[0];
    expect(await bad({ name: name.toLowerCase() })).toBe('23505');
    expect(await bad({ name: name.toUpperCase() })).toBe('23505');
    await run(pools.app, A.orgId, 'UPDATE rules SET deleted_at = now() WHERE id=$1', [first.id]);
    await newRule(pools.app, A, { name: name.toLowerCase() }); // allowed again
    const p2 = await seedSecondProject(A);
    await newRule(pools.app, { orgId: A.orgId, projectId: p2.projectId }, { name }); // other project, same org
    await newRule(pools.app, B, { name }); // other org
  });
  it('defaults: enabled true, version 1, params_version 1, correlation_scope service, cooldown 300', async () => {
    const r = (await newRule(pools.app, A)).rows[0];
    expect(r).toMatchObject({ enabled: true, version: 1, params_version: 1, correlation_scope: 'service', cooldown_seconds: 300, service_id: null, deleted_at: null, description: null, window_seconds: null, eval_interval_seconds: null });
  });
});

// ------------------------------------------------------------------------------------------------------------------------------
describe('D. ownership constraints (FD-1)', () => {
  it('rules.project_id of another tenant is rejected and nothing is written', async () => {
    const name = `xproj-${randomUUID()}`;
    const c = await expectPgError(() => newRule(pools.app, { orgId: A.orgId, projectId: B.projectId }, { name }));
    expect(['23503', '42501']).toContain(c);
    expect(await count(pools.owner, A.orgId, 'SELECT count(*) n FROM rules WHERE name=$1', [name])).toBe(0);
    expect(await count(pools.owner, B.orgId, 'SELECT count(*) n FROM rules WHERE name=$1', [name])).toBe(0);
    // with the other tenant's organization_id the RLS WITH CHECK refuses instead
    expect(await expectPgError(() => insertRow(pools.app, A.orgId, 'rules', ruleRow(B, { name })))).toBe('42501');
  });

  it('rules.service_id must belong to the same project (composite FK); NULL accepted', async () => {
    const p2 = await seedSecondProject(A);
    expect(await expectPgError(() => newRule(pools.app, A, { service_id: p2.serviceId }))).toBe('23503');
    expect(await expectPgError(() => newRule(pools.app, A, { service_id: B.serviceId }))).toBe('23503');
    expect((await newRule(pools.app, A, { service_id: A.serviceId })).rows[0].service_id).toBe(A.serviceId);
    expect((await newRule(pools.app, A, { service_id: null })).rows[0].service_id).toBeNull();
  });

  describe('rule_environments', () => {
    let rule: string;
    beforeAll(async () => { rule = (await newRule(pools.app, A)).rows[0].id; });
    const link = (pool: pg.Pool, over: Record<string, unknown>) => insertRow(pool, A.orgId, 'rule_environments', { organization_id: A.orgId, rule_id: rule, project_id: A.projectId, environment_id: A.environmentId, ...over });

    it('an environment of the same project is accepted; a duplicate (rule, environment) is 23505', async () => {
      await link(pools.app, {});
      expect(await expectPgError(() => link(pools.app, {}))).toBe('23505');
    });
    it('an environment of a different project of the same organization is rejected 23503 (app and owner)', async () => {
      const p2 = await seedSecondProject(A);
      expect(await expectPgError(() => link(pools.app, { environment_id: p2.environmentId }))).toBe('23503');
      expect(await expectPgError(() => link(pools.owner, { environment_id: p2.environmentId }))).toBe('23503');
      // and project_id naming the other project does not match the rule's project either
      expect(await expectPgError(() => link(pools.owner, { project_id: p2.projectId, environment_id: p2.environmentId }))).toBe('23503');
    });
    it('an environment of another organization is rejected (23503 or 42501), also via the owner', async () => {
      expect(['23503', '42501']).toContain(await expectPgError(() => link(pools.app, { environment_id: B.environmentId })));
      expect(await expectPgError(() => link(pools.owner, { environment_id: B.environmentId }))).toBe('23503');
      expect(await expectPgError(() => link(pools.owner, { environment_id: B.environmentId, project_id: B.projectId }))).toBe('23503');
    });
    it('nexus_worker cannot insert (42501)', async () => {
      expect(await expectPgError(() => link(pools.worker, {}))).toBe('42501');
    });
    it('rows survive only the rows that were accepted', async () => {
      expect(await count(pools.owner, A.orgId, 'SELECT count(*) n FROM rule_environments WHERE rule_id=$1', [rule])).toBe(1);
    });
  });

  it('deleting a rule (owner) cascades rule_environments and rule_state; nexus_app cannot delete rules', async () => {
    const rid = (await newRule(pools.app, A)).rows[0].id;
    await run(pools.owner, A.orgId, `INSERT INTO rule_environments (organization_id, rule_id, project_id, environment_id) VALUES ($1,$2,$3,$4)`, [A.orgId, rid, A.projectId, A.environmentId]);
    await insertRow(pools.worker, A.orgId, 'rule_state', { organization_id: A.orgId, rule_id: rid, environment_id: A.environmentId });
    expect(await code(pools.app, A.orgId, 'DELETE FROM rules WHERE id=$1', [rid])).toBe('42501');
    expect((await run(pools.owner, A.orgId, 'DELETE FROM rules WHERE id=$1', [rid])).rowCount).toBe(1);
    expect(await count(pools.owner, A.orgId, 'SELECT count(*) n FROM rule_environments WHERE rule_id=$1', [rid])).toBe(0);
    expect(await count(pools.owner, A.orgId, 'SELECT count(*) n FROM rule_state WHERE rule_id=$1', [rid])).toBe(0);
  });

  it('a rule that has firings cannot be hard-deleted (firings keep the audit trail: no cascade, 23503)', async () => {
    const rid = (await newRule(pools.app, A)).rows[0].id;
    await insertRow(pools.worker, A.orgId, 'rule_firings', firingRow(A, rid));
    expect(await code(pools.owner, A.orgId, 'DELETE FROM rules WHERE id=$1', [rid])).toBe('23503');
  });

  it('an environment still referenced by rule_environments cannot be deleted (ON DELETE RESTRICT, 23503)', async () => {
    const envId = randomUUID();
    await run(pools.owner, A.orgId, `INSERT INTO environments (id, organization_id, project_id, name) VALUES ($1,$2,$3,'development')`, [envId, A.orgId, A.projectId]);
    const rid = (await newRule(pools.app, A)).rows[0].id;
    await run(pools.owner, A.orgId, `INSERT INTO rule_environments (organization_id, rule_id, project_id, environment_id) VALUES ($1,$2,$3,$4)`, [A.orgId, rid, A.projectId, envId]);
    let constraint: string | undefined;
    try { await run(pools.owner, A.orgId, 'DELETE FROM environments WHERE id=$1', [envId]); } catch (e) { expect((e as { code: string }).code).toBe('23503'); constraint = (e as { constraint?: string }).constraint; }
    expect(constraint).toMatch(/rule_environments/);
    expect(await count(pools.owner, A.orgId, 'SELECT count(*) n FROM environments WHERE id=$1', [envId])).toBe(1);
    await run(pools.owner, A.orgId, 'DELETE FROM rule_environments WHERE rule_id=$1', [rid]);
    expect((await run(pools.owner, A.orgId, 'DELETE FROM environments WHERE id=$1', [envId])).rowCount).toBe(1); // own row, now free
  });
});

// ------------------------------------------------------------------------------------------------------------------------------
describe('E. rule_state and rule_firings', () => {
  let ruleA: string;
  let ruleA2: string;
  beforeAll(async () => {
    ruleA = (await newRule(pools.app, A)).rows[0].id;
    ruleA2 = (await newRule(pools.app, A)).rows[0].id;
  });
  const state = (over: Record<string, unknown>) => insertRow(pools.worker, A.orgId, 'rule_state', { organization_id: A.orgId, rule_id: ruleA, environment_id: A.environmentId, ...over });
  const firing = (over: Record<string, unknown>) => insertRow(pools.worker, A.orgId, 'rule_firings', firingRow(A, ruleA, over));

  it('rule_state: defaults, state enumeration, PK uniqueness, FKs', async () => {
    const rid = (await newRule(pools.app, A)).rows[0].id;
    const ins = (over: Record<string, unknown>) => state({ rule_id: rid, ...over });
    expect(await expectPgError(() => ins({ state: 'paused' }))).toBe('23514');
    const row = (await ins({})).rows[0];
    expect(row).toMatchObject({ state: 'ok', consecutive_ok: 0, last_evaluated_at: null, last_fired_at: null, cooldown_until: null, last_value: null });
    expect(await expectPgError(() => ins({}))).toBe('23505');
    expect(await expectPgError(() => ins({ rule_id: randomUUID() }))).toBe('23503');
    expect(await expectPgError(() => ins({ environment_id: randomUUID() }))).toBe('23503');
    expect(await expectPgError(() => ins({ environment_id: B.environmentId }))).toBe('23503'); // cross-org environment
    expect(await expectPgError(() => ins({ rule_id: ruleA, environment_id: B.environmentId }))).toBe('23503');
    await run(pools.worker, A.orgId, `UPDATE rule_state SET state='firing' WHERE rule_id=$1`, [rid]);
    expect(await code(pools.worker, A.orgId, `UPDATE rule_state SET state='bogus' WHERE rule_id=$1`, [rid])).toBe('23514');
  });

  it('rule_firings: kind and subject_type enumerations, defaults', async () => {
    expect(await expectPgError(() => firing({ kind: 'resolved' }))).toBe('23514');
    expect(await expectPgError(() => firing({ subject_type: 'incident' }))).toBe('23514');
    const r = (await firing({ kind: 'signal', subject_type: 'error_group', subject_id: randomUUID() })).rows[0];
    expect(r).toMatchObject({ kind: 'signal', subject_type: 'error_group', details: {}, incident_id: null });
    await firing({ subject_type: 'deployment', subject_id: randomUUID() });
    expect((await firing({ subject_type: null })).rows[0].subject_type).toBeNull();
    expect((await firing({})).rows[0].subject_type).toBeNull();
  });

  it('rule_firings: FK to rules and environments (cross-org environment rejected)', async () => {
    expect(await expectPgError(() => firing({ rule_id: randomUUID() }))).toBe('23503');
    expect(await expectPgError(() => firing({ environment_id: randomUUID() }))).toBe('23503');
    expect(await expectPgError(() => firing({ environment_id: B.environmentId }))).toBe('23503');
  });

  it('dedup: same (rule, dedup_key) twice is 23505; ON CONFLICT DO NOTHING RETURNING id returns zero rows for the worker', async () => {
    const dk = `${A.environmentId}:dedup-${randomUUID()}`;
    await firing({ dedup_key: dk });
    expect(await expectPgError(() => firing({ dedup_key: dk }))).toBe('23505');
    const id = randomUUID();
    const r = await run(pools.worker, A.orgId, `INSERT INTO rule_firings (id, organization_id, rule_id, environment_id, kind, dedup_key) VALUES ($1,$2,$3,$4,'fired',$5) ON CONFLICT DO NOTHING RETURNING id`, [id, A.orgId, ruleA, A.environmentId, dk]);
    expect(r.rows).toHaveLength(0);
    const fresh = await run(pools.worker, A.orgId, `INSERT INTO rule_firings (id, organization_id, rule_id, environment_id, kind, dedup_key) VALUES ($1,$2,$3,$4,'fired',$5) ON CONFLICT DO NOTHING RETURNING id`, [id, A.orgId, ruleA, A.environmentId, `${dk}-new`]);
    expect(fresh.rows).toHaveLength(1);
  });

  it('the same dedup_key for two different rules is fine', async () => {
    const dk = `${A.environmentId}:shared-${randomUUID()}`;
    await insertRow(pools.worker, A.orgId, 'rule_firings', firingRow(A, ruleA, { dedup_key: dk }));
    await insertRow(pools.worker, A.orgId, 'rule_firings', firingRow(A, ruleA2, { dedup_key: dk }));
  });

  it('one rule fired in two environments with environment-prefixed keys yields two rows', async () => {
    const p2 = await seedSecondProject(A);
    const rid = (await newRule(pools.app, A)).rows[0].id;
    const win = randomUUID();
    await insertRow(pools.worker, A.orgId, 'rule_firings', firingRow(A, rid, { dedup_key: `${A.environmentId}:${win}` }));
    await insertRow(pools.worker, A.orgId, 'rule_firings', firingRow(A, rid, { environment_id: p2.environmentId, dedup_key: `${p2.environmentId}:${win}` }));
    expect(await count(pools.worker, A.orgId, 'SELECT count(*) n FROM rule_firings WHERE rule_id=$1', [rid])).toBe(2);
  });

  it('nexus_worker may set incident_id on its own firing and nothing else', async () => {
    const f = (await firing({})).rows[0];
    const inc = randomUUID();
    // since migration 0007 incident_id is a foreign key (composite with organization_id): the column privilege holds (not 42501) and an unknown incident is 23503; the happy path with a real incident is covered by the incidents engine tests
    expect(await code(pools.worker, A.orgId, 'UPDATE rule_firings SET incident_id=$2 WHERE id=$1', [f.id, inc])).toBe('23503');
    expect((await run(pools.worker, A.orgId, 'SELECT incident_id FROM rule_firings WHERE id=$1', [f.id])).rows[0].incident_id).toBeNull();
    for (const set of ['observed_value=1', `kind='signal'`, `dedup_key='z'`, `details='{}'`, `incident_id=$2, observed_value=2`]) {
      expect(await code(pools.worker, A.orgId, `UPDATE rule_firings SET ${set} WHERE id=$1`, set.includes('$2') ? [f.id, inc] : [f.id]), set).toBe('42501');
    }
    // another tenant's context cannot touch it
    expect((await run(pools.worker, B.orgId, 'UPDATE rule_firings SET incident_id=$2 WHERE id=$1', [f.id, randomUUID()])).rowCount).toBe(0);
  });
});

// ------------------------------------------------------------------------------------------------------------------------------
describe('F. tenant isolation on the four new tables (nexus_app and nexus_worker)', () => {
  let sa: { ruleId: string; firingId: string };
  let sb: { ruleId: string; firingId: string };
  beforeAll(async () => { sa = await seedRuleSet(A); sb = await seedRuleSet(B); });

  // table -> insert SQL builder for organization B's data (executed under A's context), plus the writes each role is allowed to attempt.
  const insertsForB = (): Record<string, [string, unknown[]]> => ({
    rules: [`INSERT INTO rules (id, organization_id, project_id, name, condition_type, params, severity, actions, created_by) VALUES ($1,$2,$3,$4,'new_error_group','{}','low','{"notify":{}}',$5)`, [randomUUID(), B.orgId, B.projectId, `x-${randomUUID()}`, randomUUID()]],
    rule_environments: [`INSERT INTO rule_environments (organization_id, rule_id, project_id, environment_id) VALUES ($1,$2,$3,$4)`, [B.orgId, sb.ruleId, B.projectId, B.environmentId]],
    rule_state: [`INSERT INTO rule_state (organization_id, rule_id, environment_id) VALUES ($1,$2,$3)`, [B.orgId, sb.ruleId, B.environmentId]],
    rule_firings: [`INSERT INTO rule_firings (id, organization_id, rule_id, environment_id, kind, dedup_key) VALUES ($1,$2,$3,$4,'fired',$5)`, [randomUUID(), B.orgId, sb.ruleId, B.environmentId, `k-${randomUUID()}`]],
  });
  const updates: Record<'app' | 'worker', Record<string, [string, unknown[]] | undefined>> = {
    app: { rules: [`UPDATE rules SET description='hijack'`, []], rule_environments: undefined, rule_state: undefined, rule_firings: undefined },
    worker: { rules: undefined, rule_environments: undefined, rule_state: [`UPDATE rule_state SET state='firing'`, []], rule_firings: [`UPDATE rule_firings SET incident_id=$1`, [randomUUID()]] },
  };
  const deletes: Record<'app' | 'worker', Record<string, string | undefined>> = {
    app: { rule_environments: 'DELETE FROM rule_environments' },
    worker: {},
  };

  for (const role of ['app', 'worker'] as const) {
    const pool = () => pools[role];
    describe(`as nexus_${role}`, () => {
      for (const table of NEW_TABLES) {
        it(`${table}: sees only own rows; cross-tenant UPDATE/DELETE affect nothing; INSERT for another org is 42501`, async () => {
          const own = await run(pool(), A.orgId, `SELECT organization_id FROM ${table}`);
          expect(own.rows.length).toBeGreaterThan(0);
          expect(new Set(own.rows.map((r) => r.organization_id))).toEqual(new Set([A.orgId]));
          expect(await count(pool(), A.orgId, `SELECT count(*) n FROM ${table} WHERE organization_id=$1`, [B.orgId])).toBe(0);
          // context B only sees B, so A's rows are untouched by anything B does
          const u = updates[role][table];
          if (u) {
            // A-context update scoped to B's organization_id matches nothing
            expect((await run(pool(), A.orgId, `${u[0]} WHERE organization_id='${B.orgId}'`, u[1])).rowCount).toBe(0);
          }
          const d = deletes[role][table];
          if (d) expect((await run(pool(), A.orgId, `${d} WHERE organization_id='${B.orgId}'`)).rowCount).toBe(0);
          const [text, params] = insertsForB()[table]!;
          expect(await code(pool(), A.orgId, text, params)).toBe('42501');
        });
      }

      it('fail closed: no app.org_id, empty-string org id, or app.user_id alone expose or accept anything', async () => {
        for (const table of NEW_TABLES) {
          expect(await count(pool(), undefined, `SELECT count(*) n FROM ${table}`), `${table} no ctx`).toBe(0);
          expect(await count(pool(), '', `SELECT count(*) n FROM ${table}`), `${table} empty ctx`).toBe(0);
          const c = await pool().connect();
          try {
            await c.query('BEGIN');
            await c.query(`SELECT set_config('app.user_id', $1, true)`, [randomUUID()]);
            expect(Number((await c.query(`SELECT count(*) n FROM ${table}`)).rows[0].n), `${table} user ctx`).toBe(0);
            await c.query('ROLLBACK');
          } finally { c.release(); }
          const [text, params] = insertsForB()[table]!;
          expect(await code(pool(), undefined, text, params), `${table} insert no ctx`).toBe('42501');
          expect(await code(pool(), '', text, params), `${table} insert empty ctx`).toBe('42501');
        }
      });
    });
  }

  it('B context cannot see or change A rows (symmetric check, data really present)', async () => {
    expect(await count(pools.owner, A.orgId, 'SELECT count(*) n FROM rules WHERE id=$1', [sa.ruleId])).toBe(1);
    expect(await count(pools.app, B.orgId, 'SELECT count(*) n FROM rules WHERE id=$1', [sa.ruleId])).toBe(0);
    expect((await run(pools.app, B.orgId, `UPDATE rules SET enabled=false WHERE id=$1`, [sa.ruleId])).rowCount).toBe(0);
    expect((await run(pools.app, B.orgId, `DELETE FROM rule_environments WHERE rule_id=$1`, [sa.ruleId])).rowCount).toBe(0);
    expect((await run(pools.worker, B.orgId, `UPDATE rule_state SET state='firing' WHERE rule_id=$1`, [sa.ruleId])).rowCount).toBe(0);
    expect((await run(pools.worker, B.orgId, `UPDATE rule_firings SET incident_id=$2 WHERE id=$1`, [sa.firingId, randomUUID()])).rowCount).toBe(0);
    expect(await count(pools.owner, A.orgId, 'SELECT count(*) n FROM rules WHERE id=$1 AND enabled', [sa.ruleId])).toBe(1);
    expect(await count(pools.owner, A.orgId, 'SELECT count(*) n FROM rule_environments WHERE rule_id=$1', [sa.ruleId])).toBe(1);
    expect(await count(pools.owner, A.orgId, `SELECT count(*) n FROM rule_state WHERE rule_id=$1 AND state='ok'`, [sa.ruleId])).toBe(1);
    expect(await count(pools.owner, A.orgId, 'SELECT count(*) n FROM rule_firings WHERE id=$1 AND incident_id IS NULL', [sa.firingId])).toBe(1);
  });
});

// ------------------------------------------------------------------------------------------------------------------------------
describe('G. error_groups lifecycle', () => {
  let groupId: string;
  beforeAll(async () => { groupId = (await seedErrorEvent(A)).groupId; });
  const upd = (pool: pg.Pool, ctx: string, set: string, params: unknown[] = []) => run(pool, ctx, `UPDATE error_groups SET ${set} WHERE id=$1 RETURNING *`, [groupId, ...params]);

  it('new columns exist with defaults (regressed false, others NULL)', async () => {
    const cols = (await pools.owner.query(`SELECT column_name, data_type, is_nullable, column_default FROM information_schema.columns WHERE table_schema='public' AND table_name='error_groups' AND column_name = ANY($1)`,
      [['regressed', 'regressed_at', 'resolved_at', 'resolved_by', 'resolved_in_release', 'ignored_until']])).rows;
    expect(cols).toHaveLength(6);
    const g = (await run(pools.app, A.orgId, 'SELECT * FROM error_groups WHERE id=$1', [groupId])).rows[0];
    expect(g).toMatchObject({ regressed: false, regressed_at: null, resolved_at: null, resolved_by: null, resolved_in_release: null, ignored_until: null, status: 'unresolved' });
  });

  it('error_groups_resolved_chk: resolved needs resolved_at; unresolved/ignored accept NULL', async () => {
    expect(await expectPgError(() => upd(pools.app, A.orgId, `status='resolved'`))).toBe('23514');
    expect(await expectPgError(() => upd(pools.worker, A.orgId, `status='resolved'`))).toBe('23514');
    const r = (await upd(pools.app, A.orgId, `status='resolved', resolved_at=now(), resolved_by=$2, resolved_in_release='1.2.3'`, [randomUUID()])).rows[0];
    expect(r).toMatchObject({ status: 'resolved', resolved_in_release: '1.2.3' });
    expect(r.resolved_at).not.toBeNull();
    // leaving 'resolved' without clearing resolved_at is fine
    expect((await upd(pools.app, A.orgId, `status='ignored', ignored_until = now() + interval '1 day'`)).rows[0].status).toBe('ignored');
    expect((await upd(pools.app, A.orgId, `status='unresolved', resolved_at=NULL, resolved_by=NULL, resolved_in_release=NULL, ignored_until=NULL, regressed=true, regressed_at=now()`)).rows[0]).toMatchObject({ status: 'unresolved', regressed: true, resolved_at: null });
    // 'resolved' again with NULL resolved_at is rejected
    expect(await expectPgError(() => upd(pools.app, A.orgId, `status='resolved', resolved_at=NULL`))).toBe('23514');
  });

  it('cross-tenant UPDATE of lifecycle columns affects zero rows', async () => {
    const r = await upd(pools.app, B.orgId, `status='ignored'`);
    expect(r.rowCount).toBe(0);
    expect(await count(pools.owner, A.orgId, `SELECT count(*) n FROM error_groups WHERE id=$1 AND status <> 'ignored'`, [groupId])).toBe(1);
  });

  it('non-lifecycle columns stay protected from the app and untouched', async () => {
    const before = (await run(pools.app, A.orgId, 'SELECT occurrence_count, fingerprint, title FROM error_groups WHERE id=$1', [groupId])).rows[0];
    expect(await expectPgError(() => upd(pools.app, A.orgId, 'occurrence_count = occurrence_count + 1'))).toBe('42501');
    expect(await expectPgError(() => upd(pools.app, A.orgId, `status='unresolved', title='z'`))).toBe('42501');
    expect((await run(pools.app, A.orgId, 'SELECT occurrence_count, fingerprint, title FROM error_groups WHERE id=$1', [groupId])).rows[0]).toEqual(before);
  });
});

// ------------------------------------------------------------------------------------------------------------------------------
describe('H. migration behaviour against real PostgreSQL', () => {
  const tmpDirs: string[] = [];
  const created: { tables: string[]; migrations: string[] } = { tables: [], migrations: [] };
  const mkdir = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-mig-')); tmpDirs.push(d); return d; };
  const exists = async (table: string) => (await pools.owner.query(`SELECT to_regclass($1) IS NOT NULL AS e`, [`public.${table}`])).rows[0].e as boolean;
  const recorded = async (name: string) => Number((await pools.owner.query('SELECT count(*) n FROM schema_migrations WHERE name=$1', [name])).rows[0].n);

  afterAll(async () => {
    for (const t of created.tables) await pools.owner.query(`DROP TABLE IF EXISTS ${t}`);
    for (const m of created.migrations) await pools.owner.query('DELETE FROM schema_migrations WHERE name=$1', [m]);
    for (const d of tmpDirs) fs.rmSync(d, { recursive: true, force: true });
  });

  it('(1) re-running the real runner applies nothing and reports 0006 as skipped', async () => {
    const r = await runMigrations(pools.owner);
    expect(r.applied).toEqual([]);
    expect(r.skipped).toContain('0006_error_group_lifecycle_rules.sql');
    expect(await recorded('0006_error_group_lifecycle_rules.sql')).toBe(1);
  });

  it('(2) a failing migration leaves no partial objects and no schema_migrations row; a valid one applies exactly once', async () => {
    const id = randomUUID().replace(/-/g, '').slice(0, 12);
    const failTable = `zz_mig_fail_${id}`;
    const okTable = `zz_mig_ok_${id}`;
    const failName = `9990_fail_${id}.sql`;
    const okName = `9991_ok_${id}.sql`;
    created.tables.push(failTable, okTable);
    created.migrations.push(failName, okName);

    const failDir = mkdir();
    fs.writeFileSync(path.join(failDir, failName), `CREATE TABLE ${failTable} (id int);\nSELECT 1/0;\n`);
    await expect(runMigrations(pools.owner, failDir)).rejects.toThrow(/division by zero/);
    expect(await exists(failTable)).toBe(false);
    expect(await recorded(failName)).toBe(0);
    // failing again behaves the same (nothing was recorded, so it is retried, and still leaves nothing behind)
    await expect(runMigrations(pools.owner, failDir)).rejects.toThrow(/failed/);
    expect(await exists(failTable)).toBe(false);

    const okDir = mkdir();
    fs.writeFileSync(path.join(okDir, okName), `CREATE TABLE ${okTable} (id int);\n`);
    const first = await runMigrations(pools.owner, okDir);
    expect(first.applied).toEqual([okName]);
    expect(await exists(okTable)).toBe(true);
    const second = await runMigrations(pools.owner, okDir);
    expect(second.applied).toEqual([]);
    expect(second.skipped).toEqual([okName]);
    expect(await recorded(okName)).toBe(1);
  });

  it('(3) all 0006 objects exist', async () => {
    for (const t of NEW_TABLES) expect(await exists(t), t).toBe(true);
    const idx = (await pools.owner.query(`SELECT indexname FROM pg_indexes WHERE schemaname='public' AND indexname = ANY($1)`, [['rules_name_uq', 'rules_eval', 'rule_environments_env', 'rule_firings_rule_time']])).rows.map((r) => r.indexname).sort();
    expect(idx).toEqual(['rule_environments_env', 'rule_firings_rule_time', 'rules_eval', 'rules_name_uq']);
    const cons = (await pools.owner.query(`SELECT conname, conrelid::regclass::text AS tbl FROM pg_constraint WHERE conname = ANY($1)`, [['environments_org_id_project_uq', 'services_org_id_project_uq', 'error_groups_resolved_chk']])).rows;
    expect(Object.fromEntries(cons.map((c) => [c.conname, c.tbl]))).toEqual({ environments_org_id_project_uq: 'environments', services_org_id_project_uq: 'services', error_groups_resolved_chk: 'error_groups' });
    const fn = await pools.owner.query(`SELECT 1 FROM pg_proc WHERE proname='list_rule_tenants' AND pronamespace='public'::regnamespace`);
    expect(fn.rowCount).toBe(1);
  });
});
