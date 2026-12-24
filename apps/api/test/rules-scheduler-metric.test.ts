// Task 3.16: the metric_threshold evaluator (enabled) through the shared evaluator registry (dry run and scheduler use the same function), and its
// behavior inside the scheduled handler (no data = no firing and state untouched except last_evaluated_at). Real PostgreSQL, tenant context everywhere.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import { uuidv7 } from '@nexus/shared';
import { withTenant } from '@nexus/database';
import { dbs, pools } from './helpers.js';
import { startSender } from './fast-path-util.js';
import { firingRows, harness, mkRule, ownerQuery, stateOf, tickMs, world, type World } from './rules-scheduler-util.js';
import { EVALUATORS, evaluateMetricThreshold, METRIC_INSUFFICIENT_POINTS, METRIC_NO_DATA, type EvaluableRule } from '../src/modules/rules/evaluators/index.js';
import type { JobSender } from '../src/modules/platform/jobs.js';

let producer: Awaited<ReturnType<typeof startSender>>;
let sender: JobSender;
const h = harness();
beforeAll(async () => { producer = await startSender(); sender = producer.sender; });
afterAll(async () => { await producer.stop(); await Promise.all(Object.values(pools).map((p) => p.end())); });

async function series(w: World, o: { name?: string; environmentId?: string; serviceId?: string; attrs?: Record<string, string> } = {}): Promise<string> {
  const id = uuidv7();
  const attrs = o.attrs ?? {};
  await ownerQuery(w.t.organizationId, `INSERT INTO metric_series (id, organization_id, project_id, environment_id, service_id, name, kind, attribute_hash, attributes)
    VALUES ($1,$2,$3,$4,$5,$6,'gauge',$7,$8::jsonb)`, [id, w.t.organizationId, w.t.projectId, o.environmentId ?? w.t.environmentId, o.serviceId ?? w.svc, o.name ?? 'queue.depth', createHash('sha256').update(JSON.stringify(attrs) + id).digest('hex'), JSON.stringify(attrs)]);
  return id;
}
async function points(w: World, seriesId: string, vals: Array<[number, number]>): Promise<void> {
  for (const [at, value] of vals) {
    await ownerQuery(w.t.organizationId, `INSERT INTO metric_points (organization_id, project_id, series_id, occurred_at, event_id, received_at, ingest_request_id, value)
      VALUES ($1,$2,$3,$4,$5,$4,$6,$7)`, [w.t.organizationId, w.t.projectId, seriesId, new Date(at), uuidv7(), uuidv7(), value]);
  }
}

const rule = (w: World, params: Record<string, unknown>, over: Partial<EvaluableRule> = {}): EvaluableRule => ({
  organizationId: w.t.organizationId, projectId: w.t.projectId, serviceId: null, conditionType: 'metric_threshold', windowSeconds: 60,
  params: { series_name: 'queue.depth', aggregation: 'avg', operator: 'gt', threshold: 5, min_points: 1, ...params }, ...over,
});
const evaluate = (w: World, r: EvaluableRule, now: Date, envs = [w.t.environmentId]) => withTenant(dbs.worker, w.t.organizationId, (tx) => evaluateMetricThreshold(tx, r, envs, now));

describe('registry', () => {
  it('metric_threshold is enabled in the shared registry (the dry run uses the same function as the scheduler)', () => {
    expect(EVALUATORS.metric_threshold).toBe(evaluateMetricThreshold);
  });
});

describe('aggregations and operators at the boundary', () => {
  const now = new Date(tickMs(0));
  const VALUES = [1, 2, 3, 10]; // avg 4, max 10, min 1, sum 16
  const EXPECT: Record<string, number> = { avg: 4, max: 10, min: 1, sum: 16 };

  it.each(['avg', 'max', 'min', 'sum'])('%s: observed value is hand-computed; gt/lt are false and gte/lte true AT equality, flipping one ulp-ish step either side', async (agg) => {
    const w = await world(`mt-${agg}`);
    const s = await series(w);
    await points(w, s, VALUES.map((v, i) => [now.getTime() - 10_000 - i * 1000, v]));
    const v = EXPECT[agg]!;
    const at = async (operator: string, threshold: number) => (await evaluate(w, rule(w, { aggregation: agg, operator, threshold }), now))[0]!;
    expect((await at('gt', v)).observedValue).toBe(v);
    expect((await at('gt', v)).wouldFire).toBe(false);
    expect((await at('gte', v)).wouldFire).toBe(true);
    expect((await at('lt', v)).wouldFire).toBe(false);
    expect((await at('lte', v)).wouldFire).toBe(true);
    expect((await at('gt', v - 0.5)).wouldFire).toBe(true);
    expect((await at('gte', v + 0.5)).wouldFire).toBe(false);
    expect((await at('lt', v + 0.5)).wouldFire).toBe(true);
    expect((await at('lte', v - 0.5)).wouldFire).toBe(false);
  });

  it('window is [now - window, now): a point exactly at the start counts, a point exactly at now does not', async () => {
    const w = await world('mt-win');
    const s = await series(w);
    await points(w, s, [[now.getTime() - 60_000, 100], [now.getTime() - 1, 100], [now.getTime(), 7000], [now.getTime() - 60_001, 9000]]);
    const [r] = await evaluate(w, rule(w, { aggregation: 'sum', threshold: 0 }), now);
    expect(r).toMatchObject({ observedValue: 200, wouldFire: true });
    expect(r!.windowStart.getTime()).toBe(now.getTime() - 60_000);
    expect(r!.windowEnd.getTime()).toBe(now.getTime());
  });

  it('min_points: N-1 points give no verdict (insufficient), N points do', async () => {
    const w = await world('mt-minp');
    const s = await series(w);
    await points(w, s, [[now.getTime() - 1000, 50], [now.getTime() - 2000, 50], [now.getTime() - 3000, 50]]);
    const few = (await evaluate(w, rule(w, { min_points: 4, threshold: 1 }), now))[0]!;
    expect(few).toMatchObject({ wouldFire: false, reason: METRIC_INSUFFICIENT_POINTS, observedValue: 50 });
    const enough = (await evaluate(w, rule(w, { min_points: 3, threshold: 1 }), now))[0]!;
    expect(enough).toMatchObject({ wouldFire: true, observedValue: 50 });
    expect(enough.reason).toBeUndefined();
  });

  it('no data is never a firing, whatever the operator (a missing series, and a series without points in the window)', async () => {
    const w = await world('mt-nodata');
    for (const operator of ['gt', 'gte', 'lt', 'lte']) {
      const r = (await evaluate(w, rule(w, { operator, threshold: 0 }), now))[0]!;
      expect(r).toMatchObject({ wouldFire: false, observedValue: null, reason: METRIC_NO_DATA });
    }
    const s = await series(w);
    await points(w, s, [[now.getTime() - 3_600_000, 99]]); // outside the window
    expect((await evaluate(w, rule(w, { operator: 'lt', threshold: 1000 }), now))[0]).toMatchObject({ wouldFire: false, reason: METRIC_NO_DATA });
  });

  it('scope: environment, service filter, series name and attribute variants', async () => {
    const w = await world('mt-scope');
    const t = now.getTime();
    const prodA = await series(w, { attrs: { host: 'a' } });
    const prodB = await series(w, { attrs: { host: 'b' } });
    const prodSvcB = await series(w, { serviceId: w.svcB });
    const staging = await series(w, { environmentId: w.staging });
    const other = await series(w, { name: 'other.metric' });
    await points(w, prodA, [[t - 5000, 10]]);
    await points(w, prodB, [[t - 5000, 20]]);
    await points(w, prodSvcB, [[t - 5000, 30]]);
    await points(w, staging, [[t - 5000, 1000]]);
    await points(w, other, [[t - 5000, 5000]]);
    // all attribute variants and services of the project in production are aggregated together
    expect((await evaluate(w, rule(w, { aggregation: 'sum' }), now))[0]!.observedValue).toBe(60);
    // a service-scoped rule counts only that service
    expect((await evaluate(w, rule(w, { aggregation: 'sum' }, { serviceId: w.svc }), now))[0]!.observedValue).toBe(30);
    expect((await evaluate(w, rule(w, { aggregation: 'sum' }, { serviceId: w.svcB }), now))[0]!.observedValue).toBe(30);
    // staging is separate
    const both = await evaluate(w, rule(w, { aggregation: 'sum' }), now, [w.t.environmentId, w.staging]);
    expect(both.map((r) => [r.environmentId === w.staging ? 'staging' : 'production', r.observedValue]).sort()).toEqual([['production', 60], ['staging', 1000]]);
  });

  it('tenant isolation: a rule naming another tenant project and series sees no data under its own context', async () => {
    const a = await world('mt-isoA');
    const b = await world('mt-isoB');
    const s = await series(b);
    await points(b, s, [[now.getTime() - 1000, 999]]);
    const spoof = rule(b, { threshold: 0 });
    const res = await withTenant(dbs.worker, a.t.organizationId, (tx) => evaluateMetricThreshold(tx, { ...spoof, organizationId: a.t.organizationId }, [b.t.environmentId], now));
    expect(res[0]).toMatchObject({ wouldFire: false, reason: METRIC_NO_DATA });
  });
});

describe('inside the scheduled handler', () => {
  it('fires on a crossing with enough points (one firing, one job, state firing with last_value) and never on no data', async () => {
    const w = await world('mth-fire');
    const org = w.t.organizationId;
    const r = await mkRule(org, w.t.projectId, { conditionType: 'metric_threshold', params: { series_name: 'queue.depth', aggregation: 'max', operator: 'gte', threshold: 50, min_points: 2 }, window: 60, cooldown: 300 });
    const s = await series(w);
    await h.run(org, tickMs(0), sender); // no data
    expect(await firingRows(org, r)).toHaveLength(0);
    expect(await stateOf(org, r, w.t.environmentId)).toMatchObject({ state: 'ok', last_value: null });
    await points(w, s, [[tickMs(1) - 5000, 50]]); // one point: below min_points
    await h.run(org, tickMs(1), sender);
    expect(await firingRows(org, r)).toHaveLength(0);
    await points(w, s, [[tickMs(2) - 5000, 20]]); // two points, max 50 at equality: fires
    await h.run(org, tickMs(2), sender);
    const f = await firingRows(org, r);
    expect(f).toHaveLength(1);
    expect(f[0]).toMatchObject({ kind: 'fired', observed_value: 50, environment_id: w.t.environmentId });
    expect(await stateOf(org, r, w.t.environmentId)).toMatchObject({ state: 'firing', last_value: 50 });
  });

  it('no data / too few points leave a firing state untouched (no hysteresis progress, no last_value change) except last_evaluated_at', async () => {
    const w = await world('mth-nodata');
    const org = w.t.organizationId;
    const r = await mkRule(org, w.t.projectId, { conditionType: 'metric_threshold', params: { series_name: 'queue.depth', aggregation: 'avg', operator: 'gt', threshold: 10, min_points: 1 }, window: 30, cooldown: 300 });
    const s = await series(w);
    await points(w, s, [[tickMs(0) - 5000, 99]]);
    await h.run(org, tickMs(0), sender);
    const before = await stateOf(org, r, w.t.environmentId);
    expect(before).toMatchObject({ state: 'firing', consecutive_ok: 0, last_value: 99 });
    for (let i = 1; i <= 4; i++) await h.run(org, tickMs(i), sender); // the metric stopped reporting: windows are empty
    const after = await stateOf(org, r, w.t.environmentId);
    expect(after).toMatchObject({ state: 'firing', consecutive_ok: 0, last_value: 99 });
    expect(after!.last_fired_at).toEqual(before!.last_fired_at);
    expect(after!.cooldown_until).toEqual(before!.cooldown_until);
    expect(new Date(after!.last_evaluated_at).getTime()).toBe(tickMs(4));
    expect(await firingRows(org, r)).toHaveLength(1);
    // data returns below the threshold twice: hysteresis completes
    await points(w, s, [[tickMs(5) - 5000, 1], [tickMs(6) - 5000, 1]]);
    await h.run(org, tickMs(5), sender);
    expect(await stateOf(org, r, w.t.environmentId)).toMatchObject({ state: 'firing', consecutive_ok: 1, last_value: 1 });
    await h.run(org, tickMs(6), sender);
    expect(await stateOf(org, r, w.t.environmentId)).toMatchObject({ state: 'ok', consecutive_ok: 0 });
  });
});
