// S-3 overhead measurement: transaction-local set_config + RLS predicate cost.
// Data is seeded by a superuser (bulk, setup only); ALL measured queries run as nexus_app.
// Numbers are local Docker-on-Windows measurements: relative comparisons matter, absolute values do not.
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import crypto from 'node:crypto';
import { sql } from 'drizzle-orm';
import { pool } from '../lib/config.mjs';
import { makeDb, withTenant } from '../lib/tenant.mjs';
import { setupS3, DB } from './setup.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const ORGS = Array.from({ length: 10 }, () => ({ org: crypto.randomUUID(), project: crypto.randomUUID() }));
const N = 1500;
const WARM = 200;

function stats(xs) {
  const s = [...xs].sort((a, b) => a - b);
  const mean = s.reduce((a, b) => a + b, 0) / s.length;
  return { n: s.length, mean_ms: +mean.toFixed(3), p50_ms: +s[Math.floor(s.length * 0.5)].toFixed(3), p95_ms: +s[Math.floor(s.length * 0.95)].toFixed(3), p99_ms: +s[Math.floor(s.length * 0.99)].toFixed(3) };
}

async function timeit(fn) {
  for (let i = 0; i < WARM; i++) await fn(i);
  const xs = [];
  for (let i = 0; i < N; i++) {
    const t = performance.now();
    await fn(i);
    xs.push(performance.now() - t);
  }
  return stats(xs);
}

describe('S-3 overhead', () => {
  let su, appPool, app, version;
  const results = {};

  before(async () => {
    await setupS3();
    su = pool('superuser', DB, { max: 2 });
    version = (await su.query('show server_version')).rows[0].server_version;
    for (const o of ORGS) {
      await su.query(`insert into organizations (id, name, slug) values ('${o.org}', 'o', 'o-${o.org}')`);
      await su.query(`insert into projects (id, organization_id, name, slug) values ('${o.project}', '${o.org}', 'p', 'p')`);
    }
    await su.query(`
      insert into error_events (id, organization_id, project_id, occurred_at, message)
      select gen_random_uuid(), p.organization_id, p.id, now() - (random() * interval '30 days'), 'm'
      from projects p, generate_series(1, 10000)`);
    await su.query(`insert into error_events_norls select * from error_events`);
    // bare-policy variant: same data, policy without the (SELECT ...) wrapper
    await su.query(`create table error_events_bare (like error_events including all)`);
    await su.query(`insert into error_events_bare select * from error_events`);
    await su.query(`alter table error_events_bare enable row level security`);
    await su.query(`alter table error_events_bare force row level security`);
    await su.query(`create policy t on error_events_bare using (organization_id = nullif(current_setting('app.org_id', true), '')::uuid)`);
    await su.query(`grant select on error_events_bare to nexus_app`);
    await su.query(`analyze`);
    appPool = pool('nexus_app', DB, { max: 4 });
    app = makeDb(appPool);
  });

  after(async () => {
    fs.mkdirSync(path.join(here, 'results'), { recursive: true });
    fs.writeFileSync(path.join(here, 'results', `perf-pg${version.split(' ')[0]}.json`), JSON.stringify({ server_version: version, rows: 100000, orgs: 10, iterations: N, warmup: WARM, ...results }, null, 2));
    await appPool.end();
    await su.end();
  });

  const pick = (i) => ORGS[i % ORGS.length];

  it('baseline vs RLS: latency of an indexed top-50 query', async () => {
    results.norls_autocommit = await timeit((i) => {
      const o = pick(i);
      return appPool.query('select * from error_events_norls where organization_id=$1 and project_id=$2 order by occurred_at desc limit 50', [o.org, o.project]);
    });
    results.norls_tx = await timeit((i) => {
      const o = pick(i);
      return app.transaction((tx) => tx.execute(sql`select * from error_events_norls where organization_id=${o.org} and project_id=${o.project} order by occurred_at desc limit 50`));
    });
    results.rls_withTenant_tx = await timeit((i) => {
      const o = pick(i);
      return withTenant(app, o.org, (tx) => tx.execute(sql`select * from error_events where organization_id=${o.org} and project_id=${o.project} order by occurred_at desc limit 50`));
    });
    results.rls_withTenant_tx_no_explicit_org_filter = await timeit((i) => {
      const o = pick(i);
      return withTenant(app, o.org, (tx) => tx.execute(sql`select * from error_events where project_id=${o.project} order by occurred_at desc limit 50`));
    });
    results.set_config_only_tx = await timeit((i) => withTenant(app, pick(i).org, async () => {}));
    results.empty_tx = await timeit(() => app.transaction(async () => {}));
    // overhead derived
    results.derived = {
      set_config_overhead_ms_mean: +(results.set_config_only_tx.mean_ms - results.empty_tx.mean_ms).toFixed(3),
      rls_vs_norls_in_tx_ms_mean: +(results.rls_withTenant_tx.mean_ms - results.norls_tx.mean_ms).toFixed(3),
    };
    assert.ok(results.rls_withTenant_tx.p95_ms < 50, 'sanity bound only; real targets are measured, not assumed');
  });

  it('plans: index used under RLS; policy wrapper evaluated once (InitPlan) vs bare current_setting', async () => {
    const o = ORGS[0];
    const plan = async (table, extra = '') => withTenant(app, o.org, async (tx) => {
      const r = await tx.execute(sql.raw(`explain (analyze, format json) select count(*) from ${table} where occurred_at > now() - interval '10 days' ${extra}`));
      return r.rows[0]['QUERY PLAN'][0];
    });
    const idxPlan = await withTenant(app, o.org, async (tx) => {
      const r = await tx.execute(sql`explain (format json) select * from error_events where project_id=${o.project} order by occurred_at desc limit 50`);
      return JSON.stringify(r.rows[0]['QUERY PLAN'][0]);
    });
    results.plan_uses_org_index = idxPlan.includes('error_events_org_proj_time');
    results.plan_has_initplan_wrapper = idxPlan.includes('InitPlan') || idxPlan.includes('Init Plan');
    const exec = async (table) => { const ts = []; for (let i = 0; i < 15; i++) ts.push((await plan(table))['Execution Time']); ts.sort((a, b) => a - b); return +ts[7].toFixed(2); };
    results.scan_median_exec_ms = {
      wrapper_policy_error_events: await exec('error_events'),
      bare_policy_error_events_bare: await exec('error_events_bare'),
      norls_twin_unfiltered_all_orgs: +(() => 0)(),
    };
    delete results.scan_median_exec_ms.norls_twin_unfiltered_all_orgs;
    assert.ok(results.plan_uses_org_index, 'expected org-leading index in plan under RLS');
  });
});
