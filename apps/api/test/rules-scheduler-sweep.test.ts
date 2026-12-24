// Task 3.16: the periodic sweeper, and the end-to-end chain on real PostgreSQL: sweeper -> evaluate-rules -> process-rule-firing (incident engine).
// Jobs are produced by a real pg-boss producer (no consumers); the test feeds the stored job payloads to the handlers exactly as the worker would.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { uuidv7 } from '@nexus/shared';
import { pools } from './helpers.js';
import { startSender } from './fast-path-util.js';
import { evalJobs, events, firingJobs, firingRows, harness, mkRule, ownerQuery, world, type Harness, type World } from './rules-scheduler-util.js';
import type { JobSender } from '../src/modules/platform/jobs.js';
import { JobHandlerRegistry } from '../src/modules/platform/jobs.js';
import { RuleSweeper, sweepRuleTenants } from '../src/modules/rules/scheduler/rule-sweeper.js';
import { floorTick } from '../src/modules/rules/scheduler/schedule.js';
import { ProcessRuleFiringHandler } from '../src/modules/incidents/process-rule-firing.handler.js';

let producer: Awaited<ReturnType<typeof startSender>>;
let sender: JobSender;
let h: Harness;
beforeAll(async () => { producer = await startSender(); sender = producer.sender; h = harness(); });
afterAll(async () => { await producer.stop(); await Promise.all(Object.values(pools).map((p) => p.end())); });

const ctx = () => h.ctx(sender);
const slot = (ms: number) => Math.floor(ms / 30_000);
/** pg-boss singleton slots are 30 s wide: retry the body once if a boundary was crossed between the two sends (otherwise the assertion would be flaky). */
async function inOneSlot<T>(body: () => Promise<T>): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    const a = Date.now();
    const out = await body();
    if (slot(a) === slot(Date.now()) || attempt >= 2) return out;
  }
}

describe('sweeper', () => {
  it('enqueues exactly the organizations with enabled scheduled rules: not those without rules, with only fast-path / disabled / deleted rules, nor soft-deleted organizations', async () => {
    const withRule = await world('sw-a');
    const none = await world('sw-none');
    const fastOnly = await world('sw-fast');
    const disabled = await world('sw-dis');
    const deletedRule = await world('sw-delrule');
    const deletedOrg = await world('sw-delorg');
    const metric = await world('sw-metric');
    await mkRule(withRule.t.organizationId, withRule.t.projectId);
    await mkRule(fastOnly.t.organizationId, fastOnly.t.projectId, { conditionType: 'new_error_group', params: {} });
    await mkRule(disabled.t.organizationId, disabled.t.projectId, { enabled: false });
    await mkRule(deletedRule.t.organizationId, deletedRule.t.projectId, { deleted: true });
    await mkRule(deletedOrg.t.organizationId, deletedOrg.t.projectId);
    await mkRule(metric.t.organizationId, metric.t.projectId, { conditionType: 'metric_threshold', params: { series_name: 'x', aggregation: 'avg', operator: 'gt', threshold: 1, min_points: 1 } });
    await ownerQuery(deletedOrg.t.organizationId, 'UPDATE organizations SET deleted_at = now() WHERE id = $1', [deletedOrg.t.organizationId]);

    const now = Date.now();
    const res = await inOneSlot(() => sweepRuleTenants(ctx(), now));
    expect(res.organizations).toBeGreaterThanOrEqual(2);
    expect(res.truncated).toBe(false);
    for (const w of [withRule, metric]) {
      const jobs = await evalJobs(w.t.organizationId);
      expect(jobs).toHaveLength(1);
      expect(jobs[0]!.singleton_key).toBe(`eval:${w.t.organizationId}`);
      expect(jobs[0]!.data).toEqual({ organizationId: w.t.organizationId, tickAt: new Date(floorTick(now)).toISOString() });
    }
    for (const w of [none, fastOnly, disabled, deletedRule, deletedOrg]) expect(await evalJobs(w.t.organizationId)).toHaveLength(0);
  });

  it('singleton: a second sweep inside the same 30 s slot adds no job per organization (no overlap); the key is eval:{orgId}', async () => {
    const w = await world('sw-single');
    await mkRule(w.t.organizationId, w.t.projectId);
    const [first, second] = await inOneSlot(async () => {
      const a = await sweepRuleTenants(ctx(), Date.now());
      const b = await sweepRuleTenants(ctx(), Date.now());
      return [a, b] as const;
    });
    expect(first.enqueued + first.suppressed).toBe(first.organizations);
    expect(second.suppressed).toBeGreaterThanOrEqual(1);
    expect(await evalJobs(w.t.organizationId)).toHaveLength(1);
  });

  it('pages through every tenant with a cursor (small pages) and reports its work; a cap truncates the sweep and reports it', async () => {
    const ws: World[] = [];
    for (let i = 0; i < 5; i++) { const w = await world(`sw-page${i}`); await mkRule(w.t.organizationId, w.t.projectId); ws.push(w); }
    const paged = await sweepRuleTenants(ctx(), Date.now(), { pageSize: 2 });
    const big = await sweepRuleTenants(ctx(), Date.now(), { pageSize: 1000 });
    expect(paged.organizations).toBe(big.organizations);
    expect(paged.pages).toBe(Math.ceil(big.organizations / 2));
    for (const w of ws) expect((await evalJobs(w.t.organizationId)).length).toBeGreaterThanOrEqual(1);
    const capped = await sweepRuleTenants(ctx(), Date.now(), { pageSize: 2, maxOrganizations: 3 });
    expect(capped).toMatchObject({ organizations: 3, truncated: true, pages: 2 });
    expect(capped.enqueued + capped.suppressed).toBe(3);
  });

  it('the periodic task runs the sweep with the injected clock and is registered with a 30 s period', async () => {
    const w = await world('sw-task');
    await mkRule(w.t.organizationId, w.t.projectId);
    const reg = new JobHandlerRegistry();
    const fixed = Date.now() + 3_600_000; // a different 30 s slot than any other test: the job is created fresh
    const task = new RuleSweeper(reg, { now: () => fixed });
    expect(reg.periodic()).toHaveLength(1);
    expect(task.everyMs).toBe(30_000);
    await task.run(ctx());
    const jobs = await evalJobs(w.t.organizationId);
    expect(jobs.length).toBeGreaterThanOrEqual(1);
    expect(jobs.some((j) => (j.data as { tickAt: string }).tickAt === new Date(floorTick(fixed)).toISOString())).toBe(true);
  });
});

describe('end to end: sweeper -> evaluate-rules -> process-rule-firing', () => {
  it('seeded errors and a rule produce exactly one incident; redelivery of both jobs and later signals add no second incident', async () => {
    const w = await world('e2e');
    const org = w.t.organizationId;
    const rule = await mkRule(org, w.t.projectId, { params: { threshold: 2 }, window: 3600, cooldown: 30 });
    const now = Date.now();
    // relative to the TICK (floor to 30 s), not to now: the tick is evaluated AT tickAt, so events after it are not counted (was a ~50 percent flake)
    const tick = floorTick(now);
    await events(w, w.t.environmentId, w.gProd, [tick - 20_000, tick - 15_000, tick - 10_000]);

    const registry = new JobHandlerRegistry();
    const engine = new ProcessRuleFiringHandler(registry, { now: () => Date.now() });
    await sweepRuleTenants(ctx(), now);
    const evalJob = (await evalJobs(org))[0]!;
    h.clock.now = Date.now();
    const r1 = await h.handler.run(evalJob.data, ctx());
    expect(r1.fired).toBe(1);
    const jobs = await firingJobs(org);
    expect(jobs).toHaveLength(1);
    const e1 = await engine.run(jobs[0]!.data, ctx());
    expect(e1.outcome).toBe('created');
    const incidents = async () => (await ownerQuery(org, 'SELECT id, status FROM incidents WHERE organization_id = $1', [org])).rows;
    expect(await incidents()).toHaveLength(1);
    const f = (await firingRows(org, rule))[0]!;
    expect((await ownerQuery(org, 'SELECT incident_id FROM rule_firings WHERE id = $1', [f.id])).rows[0].incident_id).toBe((await incidents())[0].id);

    // redelivery: the same evaluate-rules job again (same tick) and the same process-rule-firing job again
    await h.handler.run(evalJob.data, ctx());
    expect(await firingJobs(org)).toHaveLength(1);
    const again = await engine.run(jobs[0]!.data, ctx());
    expect(again.incidentId).toBe(e1.incidentId);
    expect(await incidents()).toHaveLength(1);

    // the condition persists: after the cooldown a 'signal' firing is produced and attaches to the SAME incident
    h.clock.now = floorTick(Date.now()) + 60_000;
    const r2 = await h.handler.run({ organizationId: org, tickAt: new Date(h.clock.now).toISOString() }, ctx());
    expect(r2.signals).toBe(1);
    const all = await firingJobs(org);
    expect(all).toHaveLength(2);
    const signalJob = all.find((j) => j.id !== jobs[0]!.id)!;
    await engine.run(signalJob.data, ctx());
    expect(await incidents()).toHaveLength(1);
    expect((await firingRows(org, rule)).map((x) => x.kind)).toEqual(['fired', 'signal']);
  });
});

describe('sweep over 200 organizations x 5 rules (informational timings)', () => {
  it('seeds 200 organizations with 5 scheduled rules, sweeps and evaluates them all', async () => {
    const orgs: Array<{ organizationId: string; projectId: string }> = [];
    const tSeed = performance.now();
    for (let i = 0; i < 200; i++) {
      const w = await world(`perf${i}`);
      orgs.push({ organizationId: w.t.organizationId, projectId: w.t.projectId });
      const values: string[] = [];
      const params: unknown[] = [];
      for (let k = 0; k < 5; k++) {
        const id = uuidv7();
        const o = params.length;
        values.push(`($${o + 1},$${o + 2},$${o + 3},$${o + 4},'error_count_threshold','{"threshold":1000}'::jsonb,60,30,'low',300,'{"open_incident":true}'::jsonb,$${o + 5}, now() - interval '2 hours', now() - interval '2 hours')`);
        params.push(id, w.t.organizationId, w.t.projectId, `perf-${k}-${id.slice(-6)}`, uuidv7());
      }
      await ownerQuery(w.t.organizationId, `INSERT INTO rules (id, organization_id, project_id, name, condition_type, params, window_seconds, eval_interval_seconds, severity, cooldown_seconds, actions, created_by, created_at, updated_at) VALUES ${values.join(',')}`, params);
    }
    const seedMs = performance.now() - tSeed;

    const t0 = performance.now();
    const sweep = await sweepRuleTenants(ctx(), Date.now() + 7_200_000);
    const sweepMs = performance.now() - t0;
    expect(sweep.organizations).toBeGreaterThanOrEqual(200);

    const tEval = performance.now();
    let evaluated = 0;
    const tick = Date.now() - 90 * 60_000;
    h.clock.now = tick;
    for (const o of orgs) evaluated += (await h.handler.run({ organizationId: o.organizationId, tickAt: new Date(tick).toISOString() }, ctx())).evaluated;
    const evalMs = performance.now() - tEval;
    expect(evaluated).toBe(200 * 5 * 2); // the seeded world has two environments: 2000 rule x environment pairs
    // eslint-disable-next-line no-console
    console.log(`[3.16 timings] seed ${seedMs.toFixed(0)} ms; sweep (${sweep.organizations} organizations listed in the shared DB, ${sweep.pages} pages) ${sweepMs.toFixed(0)} ms; evaluate 200 organizations sequentially (${evaluated} rule x environment pairs) ${evalMs.toFixed(0)} ms (${(evalMs / 200).toFixed(1)} ms per organization)`);

    // leave no enabled scheduled rules behind for other workstreams' sweeps
    for (const o of orgs) await ownerQuery(o.organizationId, 'UPDATE rules SET enabled = false WHERE organization_id = $1', [o.organizationId]);
  }, 280_000);
});
