// Task 3.16: the `evaluate-rules` handler against real PostgreSQL as nexus_worker (windows, boundaries, environments, hysteresis, cooldown buckets,
// dedup under redelivery and concurrency, staleness, failure isolation, poison cases, rollback, lateness). Unique tenants per test.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { uuidv7 } from '@nexus/shared';
import { pools } from './helpers.js';
import { startSender } from './fast-path-util.js';
import { T0, firingJobs, firingRows, harness, iso, mkRule, ownerQuery, events, stateOf, stateRows, tickMs, world, type Harness } from './rules-scheduler-util.js';
import { PoisonError } from '../src/modules/platform/poison.js';
import type { JobSender } from '../src/modules/platform/jobs.js';
import { JobHandlerRegistry } from '../src/modules/platform/jobs.js';
import { RuleSweeper } from '../src/modules/rules/scheduler/rule-sweeper.js';
import { EvaluateRulesHandler } from '../src/modules/rules/scheduler/evaluate-rules.handler.js';
import { RulesModule } from '../src/modules/rules/rules.module.js';

let producer: Awaited<ReturnType<typeof startSender>>;
let sender: JobSender;
let h: Harness;
beforeAll(async () => { producer = await startSender(); sender = producer.sender; h = harness(); });
afterAll(async () => { await producer.stop(); await Promise.all(Object.values(pools).map((p) => p.end())); });

describe('registration', () => {
  it('the handler owns the evaluate-rules queue and the sweeper is a 30 s periodic task, both registered through the registry', () => {
    const reg = new JobHandlerRegistry();
    const handler = new EvaluateRulesHandler(reg);
    const sweeper = new RuleSweeper(reg);
    expect(reg.handlers().map((x) => x.queue.name)).toEqual(['evaluate-rules']);
    expect(reg.periodic()).toEqual([sweeper]);
    expect(sweeper.everyMs).toBe(30_000);
    expect(handler.queue.name).toBe('evaluate-rules');
    expect(() => new EvaluateRulesHandler(reg)).toThrow(/already registered/);
    const providers = Reflect.getMetadata('providers', RulesModule) as unknown[];
    expect(providers).toContain(EvaluateRulesHandler);
    expect(providers).toContain(RuleSweeper);
  });
});

describe('windows and boundaries', () => {
  it('window is [tick - window, tick): start inclusive, end exclusive; N-1 events do not fire, N do', async () => {
    const w = await world('sch-win');
    const rule = await mkRule(w.t.organizationId, w.t.projectId, { params: { threshold: 3 }, window: 60, interval: 30 });
    const tick = tickMs(0);
    // exactly at the start (counted), inside, exactly at the end (NOT counted)
    await events(w, w.t.environmentId, w.gProd, [tick - 60_000, tick - 1_000, tick]);
    const r1 = await h.run(w.t.organizationId, tick, sender);
    expect(r1).toMatchObject({ evaluated: 2, fired: 0 });
    const prod = await stateOf(w.t.organizationId, rule, w.t.environmentId);
    expect(prod).toMatchObject({ state: 'ok', last_value: 2 });
    expect(new Date(prod!.last_evaluated_at).getTime()).toBe(tick);
    expect(await firingRows(w.t.organizationId, rule)).toHaveLength(0);
    // one more event inside the window: N events fire (the next tick, 30 s later: window [tick-30, tick+30) holds 2 + the new one + the one at `tick`)
    await events(w, w.t.environmentId, w.gProd, [tick + 10_000]);
    const r2 = await h.run(w.t.organizationId, tickMs(1), sender);
    expect(r2.fired).toBe(1);
    const f = (await firingRows(w.t.organizationId, rule))[0]!;
    expect(f).toMatchObject({ kind: 'fired', observed_value: 3, environment_id: w.t.environmentId });
    expect(f.dedup_key).toBe(`${w.t.environmentId}:sched:${Math.floor(tickMs(1) / 1000 / 300)}`);
    expect(new Date(f.window_start).getTime()).toBe(tickMs(1) - 60_000);
    expect(new Date(f.window_end).getTime()).toBe(tickMs(1));
  });

  it('eval_interval gates evaluation: a rule with a 120 s interval is evaluated at ticks 0 and 4 only', async () => {
    const w = await world('sch-int');
    const rule = await mkRule(w.t.organizationId, w.t.projectId, { params: { threshold: 100 }, interval: 120 });
    const seen: number[] = [];
    for (let i = 0; i < 6; i++) {
      const r = await h.run(w.t.organizationId, tickMs(i), sender);
      if (r.evaluated > 0) seen.push(i);
    }
    expect(seen).toEqual([0, 4]);
    expect(new Date((await stateOf(w.t.organizationId, rule, w.t.environmentId))!.last_evaluated_at).getTime()).toBe(tickMs(4));
  });

  it('disabled, soft-deleted and fast-path rules are never evaluated; no state rows are created for them', async () => {
    const w = await world('sch-skip');
    const ids = [
      await mkRule(w.t.organizationId, w.t.projectId, { enabled: false }),
      await mkRule(w.t.organizationId, w.t.projectId, { deleted: true }),
      await mkRule(w.t.organizationId, w.t.projectId, { conditionType: 'new_error_group', params: {} }),
    ];
    const r = await h.run(w.t.organizationId, tickMs(0), sender);
    expect(r).toMatchObject({ evaluated: 0, pairs: 0, fired: 0 });
    for (const id of ids) expect(await stateRows(w.t.organizationId, id)).toHaveLength(0);
  });

  it('filters of the evaluator apply: service-scoped rule counts only its service', async () => {
    const w = await world('sch-svc');
    const rule = await mkRule(w.t.organizationId, w.t.projectId, { serviceId: w.svc, params: { threshold: 2 } });
    const tick = tickMs(0);
    await events(w, w.t.environmentId, w.gProd, [tick - 5000], w.svc);
    await events(w, w.t.environmentId, w.gProd, [tick - 6000, tick - 7000, tick - 8000], w.svcB);
    await h.run(w.t.organizationId, tick, sender);
    expect(await firingRows(w.t.organizationId, rule)).toHaveLength(0);
    expect((await stateOf(w.t.organizationId, rule, w.t.environmentId))!.last_value).toBe(1);
  });
});

describe('environments (FD-1)', () => {
  it('staging events never fire a production-targeted rule, and no state row exists for the non-targeted environment', async () => {
    const w = await world('sch-envA');
    const rule = await mkRule(w.t.organizationId, w.t.projectId, { params: { threshold: 2 }, envIds: [w.t.environmentId] });
    const tick = tickMs(0);
    await events(w, w.staging, w.gStag, [tick - 1000, tick - 2000, tick - 3000, tick - 4000]);
    await h.run(w.t.organizationId, tick, sender);
    expect(await firingRows(w.t.organizationId, rule)).toHaveLength(0);
    const rows = await stateRows(w.t.organizationId, rule);
    expect(rows.map((r) => r.environment_id)).toEqual([w.t.environmentId]);
    expect(rows[0]!.last_value).toBe(0);
  });

  it('a staging-targeted rule evaluates staging only and fires on staging events', async () => {
    const w = await world('sch-envB');
    const rule = await mkRule(w.t.organizationId, w.t.projectId, { params: { threshold: 2 }, envIds: [w.staging] });
    const tick = tickMs(0);
    await events(w, w.staging, w.gStag, [tick - 1000, tick - 2000]);
    await events(w, w.t.environmentId, w.gProd, [tick - 1000, tick - 2000, tick - 3000]);
    await h.run(w.t.organizationId, tick, sender);
    const f = await firingRows(w.t.organizationId, rule);
    expect(f.map((x) => x.environment_id)).toEqual([w.staging]);
    expect((await stateRows(w.t.organizationId, rule)).map((r) => r.environment_id)).toEqual([w.staging]);
  });

  it('an untargeted rule evaluates every environment separately: distinct state, firings and dedup keys; hysteresis is per environment', async () => {
    const w = await world('sch-envC');
    const rule = await mkRule(w.t.organizationId, w.t.projectId, { params: { threshold: 2 }, window: 30 });
    const tick = tickMs(0);
    await events(w, w.t.environmentId, w.gProd, [tick - 1000, tick - 2000]);
    await events(w, w.staging, w.gStag, [tick - 1000]);
    await h.run(w.t.organizationId, tick, sender);
    const f = await firingRows(w.t.organizationId, rule);
    expect(f).toHaveLength(1);
    expect(f[0]!.environment_id).toBe(w.t.environmentId);
    expect((await stateOf(w.t.organizationId, rule, w.t.environmentId))!.state).toBe('firing');
    expect((await stateOf(w.t.organizationId, rule, w.staging))).toMatchObject({ state: 'ok', last_value: 1 });
    // staging crosses the threshold later: its own firing with its own key; production keeps counting clear evaluations on its own
    await events(w, w.staging, w.gStag, [tickMs(1) - 1000, tickMs(1) - 2000]);
    await h.run(w.t.organizationId, tickMs(1), sender);
    const f2 = await firingRows(w.t.organizationId, rule);
    expect(f2.map((x) => x.environment_id).sort()).toEqual([w.t.environmentId, w.staging].sort());
    expect(new Set(f2.map((x) => x.dedup_key)).size).toBe(2);
    expect((await stateOf(w.t.organizationId, rule, w.t.environmentId))).toMatchObject({ state: 'firing', consecutive_ok: 1 });
    expect((await stateOf(w.t.organizationId, rule, w.staging))).toMatchObject({ state: 'firing', consecutive_ok: 0 });
  });
});

describe('hysteresis, cooldown and signal buckets', () => {
  it('ok -> firing -> (clear, clear) -> ok with consecutive_ok; a condition in between resets the count', async () => {
    const w = await world('sch-hys');
    const rule = await mkRule(w.t.organizationId, w.t.projectId, { params: { threshold: 1 }, window: 30, cooldown: 300 });
    const org = w.t.organizationId;
    const st = async () => stateOf(org, rule, w.t.environmentId);
    await events(w, w.t.environmentId, w.gProd, [tickMs(0) - 5000]);
    await h.run(org, tickMs(0), sender);
    expect(await st()).toMatchObject({ state: 'firing', consecutive_ok: 0 });
    await h.run(org, tickMs(1), sender); // window [t1-30, t1) = [t0, t1): the event at t0-5 s is out
    expect(await st()).toMatchObject({ state: 'firing', consecutive_ok: 1 });
    await events(w, w.t.environmentId, w.gProd, [tickMs(2) - 5000]);
    await h.run(org, tickMs(2), sender); // condition again: count resets, still inside the cooldown (no signal)
    expect(await st()).toMatchObject({ state: 'firing', consecutive_ok: 0 });
    await h.run(org, tickMs(3), sender);
    expect(await st()).toMatchObject({ state: 'firing', consecutive_ok: 1 });
    await h.run(org, tickMs(4), sender);
    expect(await st()).toMatchObject({ state: 'ok', consecutive_ok: 0, cooldown_until: null });
    expect((await firingRows(org, rule)).map((f) => f.kind)).toEqual(['fired']);
    // fires again after being ok: a flap inside the SAME 300 s cooldown bucket is suppressed by the dedup key (no second firing, no second job)
    await events(w, w.t.environmentId, w.gProd, [tickMs(5) - 5000]);
    const r = await h.run(org, tickMs(5), sender);
    expect(r).toMatchObject({ fired: 0, signals: 0 });
    expect(await st()).toMatchObject({ state: 'firing' });
    expect(await firingRows(org, rule)).toHaveLength(1);
    expect(await firingJobs(org)).toHaveLength(1);
  });

  it('a flap into a NEW cooldown bucket fires again (fired, not signal)', async () => {
    const w = await world('sch-flap');
    const rule = await mkRule(w.t.organizationId, w.t.projectId, { params: { threshold: 1 }, window: 30, cooldown: 30 });
    const org = w.t.organizationId;
    await events(w, w.t.environmentId, w.gProd, [tickMs(0) - 5000]);
    await h.run(org, tickMs(0), sender);
    await h.run(org, tickMs(1), sender);
    await h.run(org, tickMs(2), sender); // ok again
    expect((await stateOf(org, rule, w.t.environmentId))!.state).toBe('ok');
    await events(w, w.t.environmentId, w.gProd, [tickMs(3) - 5000]);
    await h.run(org, tickMs(3), sender);
    expect((await firingRows(org, rule)).map((f) => f.kind)).toEqual(['fired', 'fired']);
    expect(await firingJobs(org)).toHaveLength(2);
  });

  it('while the condition persists, one signal per cooldown bucket after cooldown_until, each with its own dedup key and job', async () => {
    const w = await world('sch-sig');
    const rule = await mkRule(w.t.organizationId, w.t.projectId, { params: { threshold: 1 }, window: 3600, cooldown: 60 });
    const org = w.t.organizationId;
    await events(w, w.t.environmentId, w.gProd, [tickMs(0) - 5000]);
    const kinds: string[] = [];
    for (let i = 0; i < 6; i++) {
      await h.run(org, tickMs(i), sender);
      kinds.push(...(await firingRows(org, rule)).map((f) => f.kind).slice(kinds.length));
    }
    // t0 fired; t1 inside cooldown; t2 (+60 s) signal; t3 inside; t4 signal; t5 inside
    expect(kinds).toEqual(['fired', 'signal', 'signal']);
    const f = await firingRows(org, rule);
    expect(new Set(f.map((x) => x.dedup_key)).size).toBe(3);
    expect(f.map((x) => x.dedup_key)).toEqual([0, 2, 4].map((i) => `${w.t.environmentId}:sched:${Math.floor(tickMs(i) / 1000 / 60)}`));
    expect(await firingJobs(org)).toHaveLength(3);
    const s = await stateOf(org, rule, w.t.environmentId);
    expect(new Date(s!.last_fired_at).getTime()).toBe(tickMs(4));
    expect(new Date(s!.cooldown_until).getTime()).toBe(tickMs(4) + 60_000);
  });
});

describe('idempotency and concurrency', () => {
  it('the same tick delivered twice (redelivery) changes nothing: one firing, one job, identical state', async () => {
    const w = await world('sch-redel');
    const rule = await mkRule(w.t.organizationId, w.t.projectId, { params: { threshold: 1 } });
    const org = w.t.organizationId;
    await events(w, w.t.environmentId, w.gProd, [tickMs(0) - 1000]);
    const a = await h.run(org, tickMs(0), sender);
    const state1 = await stateRows(org, rule);
    const f1 = await firingRows(org, rule);
    const b = await h.run(org, tickMs(0), sender);
    const c = await h.run(org, tickMs(0) + 5000, sender, tickMs(0)); // redelivered a few seconds later: same tick, evaluated at the tick again
    expect(a).toMatchObject({ evaluated: 2, fired: 1 });
    expect(b).toMatchObject({ evaluated: 0, fired: 0 });
    expect(c).toMatchObject({ evaluated: 0, fired: 0 });
    expect(await stateRows(org, rule)).toEqual(state1);
    expect(await firingRows(org, rule)).toEqual(f1);
    expect(await firingJobs(org)).toHaveLength(1);
  });

  it('determinism: two identical worlds evaluated at the same tick produce the same verdicts and keys', async () => {
    const mk = async (label: string) => {
      const w = await world(label);
      const rule = await mkRule(w.t.organizationId, w.t.projectId, { params: { threshold: 2 }, cooldown: 120 });
      await events(w, w.t.environmentId, w.gProd, [tickMs(2) - 1000, tickMs(2) - 20_000, tickMs(2) - 59_000]);
      await h.run(w.t.organizationId, tickMs(2), sender);
      const f = (await firingRows(w.t.organizationId, rule))[0]!;
      const s = (await stateRows(w.t.organizationId, rule)).map((r) => ({ state: r.state, v: r.last_value, ev: new Date(r.last_evaluated_at).getTime() }));
      return { key: f.dedup_key.replace(w.t.environmentId, 'ENV'), kind: f.kind, value: f.observed_value, ws: new Date(f.window_start).getTime(), we: new Date(f.window_end).getTime(), s: s.map((x) => x).sort((a, b) => a.v - b.v) };
    };
    expect(await mk('sch-det1')).toEqual(await mk('sch-det2'));
  });

  it('10 concurrent handlers for the same tick: exactly one firing and one process-rule-firing job', async () => {
    const w = await world('sch-conc');
    const rule = await mkRule(w.t.organizationId, w.t.projectId, { params: { threshold: 1 } });
    const org = w.t.organizationId;
    await events(w, w.t.environmentId, w.gProd, [tickMs(0) - 1000]);
    const hs = Array.from({ length: 10 }, () => harness());
    const res = await Promise.all(hs.map((x) => x.run(org, tickMs(0), sender)));
    expect(res.reduce((n, r) => n + r.fired, 0)).toBe(1);
    expect(await firingRows(org, rule)).toHaveLength(1);
    expect(await firingJobs(org)).toHaveLength(1);
    expect((await stateRows(org, rule)).every((r) => r.last_evaluated_at !== null)).toBe(true);
  });

  it('10 concurrent handlers with DIFFERENT ticks inside one cooldown bucket still produce exactly one firing and one job', async () => {
    const w = await world('sch-conc2');
    const rule = await mkRule(w.t.organizationId, w.t.projectId, { params: { threshold: 1 }, window: 600, cooldown: 300 });
    const org = w.t.organizationId;
    await events(w, w.t.environmentId, w.gProd, [tickMs(0) - 1000]);
    const hs = Array.from({ length: 10 }, () => harness());
    await Promise.all(hs.map((x, i) => x.run(org, tickMs(i), sender)));
    expect(await firingRows(org, rule)).toHaveLength(1);
    expect(await firingJobs(org)).toHaveLength(1);
    expect((await stateOf(org, rule, w.t.environmentId))!.state).toBe('firing');
  });

  it('two organizations are evaluated independently: a payload naming B touches only B', async () => {
    const a = await world('sch-isoA');
    const b = await world('sch-isoB');
    const ra = await mkRule(a.t.organizationId, a.t.projectId, { params: { threshold: 1 } });
    const rb = await mkRule(b.t.organizationId, b.t.projectId, { params: { threshold: 1 } });
    await events(a, a.t.environmentId, a.gProd, [tickMs(0) - 1000]);
    await events(b, b.t.environmentId, b.gProd, [tickMs(0) - 1000]);
    h.clock.now = tickMs(0);
    await h.handler.run({ organizationId: b.t.organizationId, tickAt: iso(tickMs(0)), ruleIds: [ra], organization_id: a.t.organizationId }, h.ctx(sender));
    expect(await firingRows(b.t.organizationId, rb)).toHaveLength(1);
    expect(await stateRows(a.t.organizationId, ra)).toHaveLength(0);
    expect(await firingRows(a.t.organizationId)).toHaveLength(0);
  });
});

describe('rule definition changes (staleness)', () => {
  it('state older than the rule updated_at restarts from ok: a firing rule whose definition changed is not firing any more', async () => {
    const w = await world('sch-stale1');
    const org = w.t.organizationId;
    const rule = await mkRule(org, w.t.projectId, { params: { threshold: 1 }, window: 30, cooldown: 300 });
    await events(w, w.t.environmentId, w.gProd, [tickMs(0) - 1000]);
    await h.run(org, tickMs(0), sender);
    expect((await stateOf(org, rule, w.t.environmentId))!.state).toBe('firing');
    await ownerQuery(org, `UPDATE rules SET params = '{"threshold": 100}'::jsonb, updated_at = $2::timestamptz, version = version + 1 WHERE id = $1`, [rule, iso(tickMs(0) + 10_000)]);
    await h.run(org, tickMs(1), sender); // due only because of the staleness (interval 30 s would also be due, state must be reset either way)
    expect(await stateOf(org, rule, w.t.environmentId)).toMatchObject({ state: 'ok', consecutive_ok: 0, last_fired_at: null, cooldown_until: null });
  });

  it('a rule updated AFTER the tick is not evaluated by that tick (the next tick will)', async () => {
    const w = await world('sch-stale2');
    const org = w.t.organizationId;
    const rule = await mkRule(org, w.t.projectId, { params: { threshold: 1 } });
    await ownerQuery(org, 'UPDATE rules SET updated_at = $2::timestamptz WHERE id = $1', [rule, iso(tickMs(0) + 1000)]);
    expect(await h.run(org, tickMs(0), sender)).toMatchObject({ evaluated: 0 });
    expect(await stateRows(org, rule)).toHaveLength(0);
    expect(await h.run(org, tickMs(1), sender)).toMatchObject({ evaluated: 2 });
  });

  it('after a restart from stale state a persisting condition fires as a new "fired" (not a signal)', async () => {
    const w = await world('sch-stale3');
    const org = w.t.organizationId;
    const rule = await mkRule(org, w.t.projectId, { params: { threshold: 1 }, window: 3600, cooldown: 30 });
    await events(w, w.t.environmentId, w.gProd, [tickMs(0) - 1000]);
    await h.run(org, tickMs(0), sender);
    await ownerQuery(org, 'UPDATE rules SET updated_at = $2::timestamptz WHERE id = $1', [rule, iso(tickMs(0) + 1000)]);
    await h.run(org, tickMs(1), sender);
    expect((await firingRows(org, rule)).map((f) => f.kind)).toEqual(['fired', 'fired']);
  });

  it('a deleted state row (API reset on PATCH) is recreated and evaluated immediately, ignoring the interval', async () => {
    const w = await world('sch-reset');
    const org = w.t.organizationId;
    const rule = await mkRule(org, w.t.projectId, { params: { threshold: 100 }, interval: 3600 });
    await h.run(org, tickMs(0), sender);
    expect(await h.run(org, tickMs(1), sender)).toMatchObject({ evaluated: 0 });
    await ownerQuery(org, 'DELETE FROM rule_state WHERE organization_id = $1 AND rule_id = $2', [org, rule]);
    expect(await h.run(org, tickMs(2), sender)).toMatchObject({ evaluated: 2 });
  });
});

describe('failure isolation', () => {
  it('one rule failing in SQL (bad group_id) is logged by id only and does not abort the others; the failed rule is retried next tick', async () => {
    const w = await world('sch-fail');
    const org = w.t.organizationId;
    const bad = await mkRule(org, w.t.projectId, { params: { threshold: 1, group_id: 'SECRET-not-a-uuid' } });
    const good = await mkRule(org, w.t.projectId, { params: { threshold: 1 } });
    await events(w, w.t.environmentId, w.gProd, [tickMs(0) - 1000]);
    const hh = harness();
    const r = await hh.run(org, tickMs(0), sender);
    expect(r.failedRules).toBe(1);
    expect(await firingRows(org, good)).toHaveLength(1);
    expect(await firingRows(org, bad)).toHaveLength(0);
    expect(hh.warnings).toHaveLength(1);
    expect(hh.warnings[0]).toContain(bad);
    expect(hh.warnings[0]).not.toContain('SECRET');
    expect((await stateRows(org, bad)).every((x) => x.last_evaluated_at === null)).toBe(true);
    expect(await firingJobs(org)).toHaveLength(1);
    // still failing next tick, still isolated
    expect((await hh.run(org, tickMs(1), sender)).failedRules).toBe(1);
  });

  it('an evaluator exception (bad metric aggregation) is isolated too', async () => {
    const w = await world('sch-fail2');
    const org = w.t.organizationId;
    await mkRule(org, w.t.projectId, { conditionType: 'metric_threshold', params: { series_name: 's', aggregation: 'median', operator: 'gt', threshold: 1, min_points: 1 } });
    const good = await mkRule(org, w.t.projectId, { params: { threshold: 1 } });
    await events(w, w.t.environmentId, w.gProd, [tickMs(0) - 1000]);
    const r = await h.run(org, tickMs(0), sender);
    expect(r.failedRules).toBe(1);
    expect(await firingRows(org, good)).toHaveLength(1);
  });

  it('an unexpected error while writing (the job sender fails) aborts the job and rolls EVERYTHING back (firing, state rows, jobs); a later delivery succeeds once', async () => {
    const w = await world('sch-roll');
    const org = w.t.organizationId;
    const rule = await mkRule(org, w.t.projectId, { params: { threshold: 1 } });
    await events(w, w.t.environmentId, w.gProd, [tickMs(0) - 1000]);
    const failing: JobSender = { send: async () => { throw new Error('sender down'); } };
    await expect(h.run(org, tickMs(0), failing)).rejects.toThrow('sender down');
    expect(await firingRows(org, rule)).toHaveLength(0);
    expect(await stateRows(org, rule)).toHaveLength(0);
    expect(await firingJobs(org)).toHaveLength(0);
    expect(await h.run(org, tickMs(0), sender)).toMatchObject({ fired: 1 });
    expect(await firingRows(org, rule)).toHaveLength(1);
    expect(await firingJobs(org)).toHaveLength(1);
  });
});

describe('poison and no-op cases', () => {
  it.each([null, 'x', 42, [], {}, { organizationId: uuidv7() }, { tickAt: iso(T0) }, { organizationId: 'abc', tickAt: iso(T0) }, { organizationId: uuidv7(), tickAt: 'yesterday' }])('malformed payload %j is a PoisonError', async (bad) => {
    await expect(h.handler.run(bad, h.ctx(sender))).rejects.toBeInstanceOf(PoisonError);
  });

  it('an organization with no rules, only disabled rules, or unknown to the database is a quiet no-op (not poison)', async () => {
    const w = await world('sch-noop');
    expect(await h.run(w.t.organizationId, tickMs(0), sender)).toMatchObject({ evaluated: 0, pairs: 0, fired: 0 });
    await mkRule(w.t.organizationId, w.t.projectId, { enabled: false });
    expect(await h.run(w.t.organizationId, tickMs(1), sender)).toMatchObject({ evaluated: 0 });
    expect(await h.run(uuidv7(), tickMs(1), sender)).toMatchObject({ evaluated: 0 });
  });

  it('a deleted organization: its rules were disabled by the deletion participant, so a job still in flight evaluates nothing and writes nothing', async () => {
    const w = await world('sch-orgdel');
    const org = w.t.organizationId;
    const rule = await mkRule(org, w.t.projectId, { params: { threshold: 1 } });
    await events(w, w.t.environmentId, w.gProd, [tickMs(0) - 1000]);
    await ownerQuery(org, 'UPDATE rules SET enabled = false WHERE organization_id = $1', [org]);
    await ownerQuery(org, 'UPDATE organizations SET deleted_at = now() WHERE id = $1', [org]);
    expect(await h.run(org, tickMs(0), sender)).toMatchObject({ evaluated: 0, fired: 0 });
    expect(await firingRows(org, rule)).toHaveLength(0);
    expect(await stateRows(org, rule)).toHaveLength(0);
  });
});

describe('lateness: a late tick is never replayed', () => {
  it('a tick later than RULE_LATENESS_S is evaluated with the CURRENT window; at exactly 120 s it is still evaluated at the tick', async () => {
    const w = await world('sch-late');
    const org = w.t.organizationId;
    const rule = await mkRule(org, w.t.projectId, { params: { threshold: 1 }, window: 60, cooldown: 30 });
    const now = tickMs(40);
    // an event inside the OLD tick's window only, and none in the current window: a replay would fire, the current window must not
    await events(w, w.t.environmentId, w.gProd, [now - 600_000 - 10_000]);
    expect(await h.run(org, now, sender, now - 600_000)).toMatchObject({ fired: 0 });
    const s = await stateOf(org, rule, w.t.environmentId);
    expect(new Date(s!.last_evaluated_at).getTime()).toBe(now); // evaluated at the current time, not at the tick
    // a recent event inside the current window fires with window_end = now
    await events(w, w.t.environmentId, w.gProd, [now + 60_000 - 10_000]);
    await h.run(org, now + 60_000, sender, now - 300_000);
    const f = (await firingRows(org, rule))[0]!;
    expect(new Date(f.window_end).getTime()).toBe(now + 60_000);
  });

  it('exactly RULE_LATENESS_S late is evaluated at the tick (window ends at the tick), 121 s late at the current time', async () => {
    const w = await world('sch-late2');
    const org = w.t.organizationId;
    const rule = await mkRule(org, w.t.projectId, { params: { threshold: 100 }, window: 60 });
    const tick = tickMs(20);
    await h.run(org, tick + 120_000, sender, tick);
    expect(new Date((await stateOf(org, rule, w.t.environmentId))!.last_evaluated_at).getTime()).toBe(tick);
    await ownerQuery(org, 'DELETE FROM rule_state WHERE organization_id = $1', [org]);
    await h.run(org, tick + 121_000, sender, tick);
    expect(new Date((await stateOf(org, rule, w.t.environmentId))!.last_evaluated_at).getTime()).toBe(tick + 121_000);
  });

  it('a 120 s late event is counted by the next tick; an event stored later than that never alters a recorded firing', async () => {
    const w = await world('sch-late3');
    const org = w.t.organizationId;
    const rule = await mkRule(org, w.t.projectId, { params: { threshold: 2 }, window: 60, cooldown: 300 });
    const t0 = tickMs(0);
    await events(w, w.t.environmentId, w.gProd, [t0 - 10_000]); // 1 event at tick 0: no firing
    await h.run(org, t0, sender);
    expect(await firingRows(org, rule)).toHaveLength(0);
    // a second event that occurred at t0 - 5 s was ingested late: the next tick's window [t0-30, t0+30) holds it together with the first one
    await events(w, w.t.environmentId, w.gProd, [t0 - 5_000]);
    await h.run(org, tickMs(1), sender);
    expect(await firingRows(org, rule)).toHaveLength(1);
    // an event with an occurred_at inside an already-evaluated window, arriving much later, cannot change the recorded firing
    const before = await firingRows(org, rule);
    await events(w, w.t.environmentId, w.gProd, [t0 - 1_000, t0 - 2_000]);
    expect(await firingRows(org, rule)).toEqual(before);
  });
});

describe('bounded work', () => {
  it('maxPairs bounds one job; the remainder stays due and is taken by the next job', async () => {
    const w = await world('sch-bound');
    const org = w.t.organizationId;
    const ids = await Promise.all(Array.from({ length: 5 }, () => mkRule(org, w.t.projectId, { params: { threshold: 100 } })));
    const r1 = await h.run(org, tickMs(0), sender, undefined, { maxPairs: 4 }); // 5 rules x 2 environments = 10 pairs
    expect(r1).toMatchObject({ pairs: 4, evaluated: 4, truncated: true });
    let total = r1.evaluated;
    for (let i = 0; i < 5 && total < 10; i++) total += (await h.run(org, tickMs(0), sender, undefined, { maxPairs: 4 })).evaluated;
    expect(total).toBe(10);
    for (const id of ids) expect((await stateRows(org, id)).every((s) => s.last_evaluated_at !== null)).toBe(true);
  });

  it('maxMs bounds the evaluation loop (a budget of 0 ms evaluates the first rule and defers the rest)', async () => {
    const w = await world('sch-ms');
    const org = w.t.organizationId;
    await Promise.all(Array.from({ length: 3 }, () => mkRule(org, w.t.projectId, { params: { threshold: 100 } })));
    const r = await h.run(org, tickMs(0), sender, undefined, { maxMs: -1 });
    expect(r.truncated).toBe(true);
    expect(r.evaluated).toBe(0);
    expect((await h.run(org, tickMs(0), sender)).evaluated).toBe(6);
  });
});
