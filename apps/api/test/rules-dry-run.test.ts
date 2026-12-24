// Rule dry run (POST /rules/:id/test), the pure evaluators, the rate limiter, params validators and the organization-deletion participant (task 3.8).
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { RULE_LIMITS, uuidv7, validateRuleParams, validateSchedule } from '@nexus/shared';
import { withTenant } from '@nexus/database';
import { api, bootApp, dbs, pools, type Booted } from './helpers.js';
import { actorIn, addEnvironment, addEvents, addGroup, addProject, addService, auditRows, baseRule, count, createRule, ownerQuery, tenant } from './rules-util.js';
import { DryRunLimiter } from '../src/modules/rules/dry-run-limiter.js';
import { EVALUATORS, thresholdReached, windowFor, evaluateErrorCount, type EvaluableRule } from '../src/modules/rules/evaluators/index.js';

let app: Booted;
beforeAll(async () => { app = await bootApp(); });
afterAll(async () => { await app.close(); await Promise.all(Object.values(pools).map((p) => p.end())); });

const P = (orgId: string) => `/orgs/${orgId}/rules`;
const ago = (s: number) => new Date(Date.now() - s * 1000);
const TABLES = ['rules', 'rule_environments', 'rule_state', 'rule_firings', 'audit_logs'];
const snapshot = async (orgId: string) => Object.fromEntries(await Promise.all(TABLES.map(async (t) => [t, await count(orgId, t)])));

/** One org with two environments, two services and a group per (environment, service). */
async function world(label: string) {
  const t = await tenant(label);
  const staging = await addEnvironment(t, t.projectId, 'staging');
  const svcA = await addService(t, t.projectId, 'a');
  const svcB = await addService(t, t.projectId, 'b');
  const scope = (environmentId: string, serviceId: string) => ({ projectId: t.projectId, environmentId, serviceId });
  const gProdA = await addGroup(t, scope(t.environmentId, svcA));
  const gProdB = await addGroup(t, scope(t.environmentId, svcB));
  const gStagA = await addGroup(t, scope(staging, svcA));
  const admin = await actorIn(t.organizationId, 'admin');
  return { t, staging, svcA, svcB, gProdA, gProdB, gStagA, admin, scope };
}

describe('dry run results for seeded events (events backdated through the owner role)', () => {
  it('error_count_threshold: N-1 events do not fire, N do; environments are counted separately; only events inside the window count', async () => {
    const w = await world('dr1');
    await addEvents(w.t, { ...w.scope(w.t.environmentId, w.svcA), groupId: w.gProdA }, [
      { at: ago(10) }, { at: ago(60) }, { at: ago(299) }, // inside the 300 s window
      { at: ago(400) }, { at: ago(3600) },                  // outside
    ]);
    await addEvents(w.t, { ...w.scope(w.staging, w.svcA), groupId: w.gStagA }, [{ at: ago(5) }]);
    const r = await createRule(app.url, w.t.organizationId, w.admin.session, baseRule(w.t, { params: { threshold: 3 } }));
    const test = await api(app.url, 'POST', `${P(w.t.organizationId)}/${r.json.id}/test`, { session: w.admin.session, body: {} });
    expect(test.status).toBe(200);
    const byEnv = Object.fromEntries(test.json.results.map((x: any) => [x.environment_id, x]));
    expect(Object.keys(byEnv).sort()).toEqual([w.t.environmentId, w.staging].sort());
    expect(byEnv[w.t.environmentId]).toMatchObject({ would_fire: true, observed_value: 3, sample_group_ids: [w.gProdA] });
    expect(byEnv[w.staging]).toMatchObject({ would_fire: false, observed_value: 1, sample_group_ids: [w.gStagA] });
    const start = Date.parse(byEnv[w.staging].window_start);
    const end = Date.parse(byEnv[w.staging].window_end);
    expect(end - start).toBe(300_000);
    expect(Math.abs(Date.now() - end)).toBeLessThan(10_000);
    // threshold 4 does not fire with 3 events (N-1), the staging-only environment filter narrows the result
    await api(app.url, 'PATCH', `${P(w.t.organizationId)}/${r.json.id}`, { session: w.admin.session, body: { expected_version: 1, params: { threshold: 4 } } });
    const t4 = await api(app.url, 'POST', `${P(w.t.organizationId)}/${r.json.id}/test`, { session: w.admin.session, body: { environment_id: w.t.environmentId } });
    expect(t4.json.results).toHaveLength(1);
    expect(t4.json.results[0]).toMatchObject({ environment_id: w.t.environmentId, would_fire: false, observed_value: 3 });
  });

  it('respects the rule environment targeting, the per-service filter, min_severity, handled and group_id', async () => {
    const w = await world('dr2');
    const base = { ...w.scope(w.t.environmentId, w.svcA) };
    await addEvents(w.t, { ...base, groupId: w.gProdA }, [{ at: ago(10), severity: 'error', handled: false }, { at: ago(20), severity: 'warn', handled: true }, { at: ago(30), severity: 'fatal', handled: false }]);
    await addEvents(w.t, { ...w.scope(w.t.environmentId, w.svcB), groupId: w.gProdB }, [{ at: ago(10) }, { at: ago(11) }]);
    await addEvents(w.t, { ...w.scope(w.staging, w.svcA), groupId: w.gStagA }, [{ at: ago(10) }]);
    const run = async (over: Record<string, unknown>) => {
      const r = await createRule(app.url, w.t.organizationId, w.admin.session, baseRule(w.t, over));
      expect(r.status, JSON.stringify(r.json)).toBe(201);
      const t = await api(app.url, 'POST', `${P(w.t.organizationId)}/${r.json.id}/test`, { session: w.admin.session, body: {} });
      return Object.fromEntries(t.json.results.map((x: any) => [x.environment_id, x.observed_value]));
    };
    expect(await run({ environment_ids: [w.staging] })).toEqual({ [w.staging]: 1 });                                  // targeted: only staging is evaluated
    expect(await run({ service_id: w.svcA })).toEqual({ [w.t.environmentId]: 3, [w.staging]: 1 });                      // service filter
    expect(await run({ service_id: w.svcB })).toEqual({ [w.t.environmentId]: 2, [w.staging]: 0 });
    expect(await run({ params: { threshold: 1, min_severity: 'error' } })).toEqual({ [w.t.environmentId]: 4, [w.staging]: 1 }); // error+fatal: 2 (A) + 2 (B)
    expect(await run({ params: { threshold: 1, min_severity: 'fatal' } })).toEqual({ [w.t.environmentId]: 1, [w.staging]: 0 });
    expect(await run({ params: { threshold: 1, handled: true } })).toEqual({ [w.t.environmentId]: 1, [w.staging]: 0 });
    expect(await run({ params: { threshold: 1, group_id: w.gProdB } })).toEqual({ [w.t.environmentId]: 2, [w.staging]: 0 });
  });

  it('empty window: zero events report observed_value 0 and would_fire false for every applicable environment, with no sample ids', async () => {
    const w = await world('dr3');
    const r = await createRule(app.url, w.t.organizationId, w.admin.session, baseRule(w.t));
    const t = await api(app.url, 'POST', `${P(w.t.organizationId)}/${r.json.id}/test`, { session: w.admin.session, body: {} });
    expect(t.json.results).toHaveLength(2);
    for (const x of t.json.results) expect(x).toMatchObject({ would_fire: false, observed_value: 0, sample_group_ids: [] });
  });

  it('new_error_group and error_regression dry runs list recent groups per environment (bounded sample list)', async () => {
    const w = await world('dr4');
    const old = await addGroup(w.t, { ...w.scope(w.t.environmentId, w.svcA), firstSeenAt: ago(7200) });
    const recent = await addGroup(w.t, { ...w.scope(w.t.environmentId, w.svcA), firstSeenAt: ago(60) });
    const regressed = await addGroup(w.t, { ...w.scope(w.staging, w.svcB), firstSeenAt: ago(9000), regressedAt: ago(30) });
    const fast = { window_seconds: undefined, eval_interval_seconds: undefined, params: {} };
    const rn = await createRule(app.url, w.t.organizationId, w.admin.session, baseRule(w.t, { ...fast, condition_type: 'new_error_group' }));
    const rr = await createRule(app.url, w.t.organizationId, w.admin.session, baseRule(w.t, { ...fast, condition_type: 'error_regression' }));
    const n = await api(app.url, 'POST', `${P(w.t.organizationId)}/${rn.json.id}/test`, { session: w.admin.session, body: {} });
    const byEnvN = Object.fromEntries(n.json.results.map((x: any) => [x.environment_id, x]));
    // world() seeds three groups first seen "now" (gProdA, gProdB, gStagA) in addition to the two above
    expect(byEnvN[w.t.environmentId].sample_group_ids).toEqual(expect.arrayContaining([recent, w.gProdA, w.gProdB]));
    expect(byEnvN[w.t.environmentId].sample_group_ids).not.toContain(old);
    expect(byEnvN[w.t.environmentId]).toMatchObject({ would_fire: true, observed_value: 3 });
    const rg = await api(app.url, 'POST', `${P(w.t.organizationId)}/${rr.json.id}/test`, { session: w.admin.session, body: {} });
    const byEnvR = Object.fromEntries(rg.json.results.map((x: any) => [x.environment_id, x]));
    expect(byEnvR[w.staging]).toMatchObject({ would_fire: true, observed_value: 1, sample_group_ids: [regressed] });
    expect(byEnvR[w.t.environmentId]).toMatchObject({ would_fire: false, observed_value: 0, sample_group_ids: [] });
    expect(n.json.results[0].window_end > n.json.results[0].window_start).toBe(true);
    // deployment_failed: no deployments exist before task 3.12, so the preview cannot fire
    const rd = await createRule(app.url, w.t.organizationId, w.admin.session, baseRule(w.t, { ...fast, condition_type: 'deployment_failed' }));
    const d = await api(app.url, 'POST', `${P(w.t.organizationId)}/${rd.json.id}/test`, { session: w.admin.session, body: {} });
    expect(d.json.results.every((x: any) => x.would_fire === false && x.reason === 'deployment_evaluation_unavailable')).toBe(true);
  });

  it('sample group ids are capped at 20', async () => {
    const w = await world('dr5');
    const base = w.scope(w.t.environmentId, w.svcA);
    for (let i = 0; i < 25; i++) {
      const g = await addGroup(w.t, base);
      await addEvents(w.t, { ...base, groupId: g }, [{ at: ago(10 + i) }]);
    }
    const r = await createRule(app.url, w.t.organizationId, w.admin.session, baseRule(w.t, { params: { threshold: 1 }, environment_ids: [w.t.environmentId] }));
    const t = await api(app.url, 'POST', `${P(w.t.organizationId)}/${r.json.id}/test`, { session: w.admin.session, body: {} });
    expect(t.json.results[0].observed_value).toBe(25);
    expect(t.json.results[0].sample_group_ids).toHaveLength(RULE_LIMITS.dryRunSampleMax);
  });
});

describe('dry run is read-only and bounded', () => {
  it('NEVER writes: row counts of rules, rule_environments, rule_state, rule_firings and audit_logs are identical before and after, for every condition type', async () => {
    const w = await world('dr6');
    await addEvents(w.t, { ...w.scope(w.t.environmentId, w.svcA), groupId: w.gProdA }, Array.from({ length: 6 }, (_, i) => ({ at: ago(5 + i) })));
    const fast = { window_seconds: undefined, eval_interval_seconds: undefined, params: {} };
    const ids: string[] = [];
    for (const over of [
      baseRule(w.t, { params: { threshold: 1 } }), baseRule(w.t, { ...fast, condition_type: 'new_error_group' }), baseRule(w.t, { ...fast, condition_type: 'error_regression' }),
      baseRule(w.t, { ...fast, condition_type: 'deployment_failed' }),
      baseRule(w.t, { condition_type: 'metric_threshold', params: { series_name: 's', aggregation: 'avg', operator: 'gt', threshold: 1, min_points: 1 } }),
    ]) ids.push((await createRule(app.url, w.t.organizationId, w.admin.session, over)).json.id);
    const before = await snapshot(w.t.organizationId);
    for (const id of ids) {
      expect((await api(app.url, 'POST', `${P(w.t.organizationId)}/${id}/test`, { session: w.admin.session, body: {} })).status).toBe(200);
      expect((await api(app.url, 'POST', `${P(w.t.organizationId)}/${id}/test`, { session: w.admin.session, body: { environment_id: w.staging } })).status).toBe(200);
    }
    expect(await snapshot(w.t.organizationId)).toEqual(before);
    // the version of the rule did not move either
    const g = await api(app.url, 'GET', `${P(w.t.organizationId)}/${ids[0]}`, { session: w.admin.session });
    expect(g.json.version).toBe(1);
  });

  it('environment_id must be an environment the rule applies to (404 otherwise): other project, other tenant, not targeted, unknown, malformed', async () => {
    const w = await world('dr7');
    const other = await addProject(w.t, 'other');
    const foreign = await tenant('dr7-foreign');
    const targeted = await createRule(app.url, w.t.organizationId, w.admin.session, baseRule(w.t, { environment_ids: [w.staging] }));
    const before = await snapshot(w.t.organizationId);
    for (const [label, env] of [['other project', other.environmentId], ['other tenant', foreign.environmentId], ['not targeted', w.t.environmentId], ['unknown', uuidv7()], ['malformed', 'zzz']] as const) {
      const r = await api(app.url, 'POST', `${P(w.t.organizationId)}/${targeted.json.id}/test`, { session: w.admin.session, body: { environment_id: env } });
      expect(r.status, label).toBe(label === 'malformed' ? 400 : 404);
    }
    expect((await api(app.url, 'POST', `${P(w.t.organizationId)}/${targeted.json.id}/test`, { session: w.admin.session, body: { environment_id: w.staging } })).status).toBe(200);
    expect((await api(app.url, 'POST', `${P(w.t.organizationId)}/${targeted.json.id}/test`, { session: w.admin.session, body: { organization_id: uuidv7() } })).status).toBe(400);
    expect(await snapshot(w.t.organizationId)).toEqual(before);
  });

  it('is rate-limited to 10 per minute per organization (429 rate_limited with Retry-After); another organization is not affected', async () => {
    const a = await world('dr8a');
    const b = await world('dr8b');
    const ra = await createRule(app.url, a.t.organizationId, a.admin.session, baseRule(a.t));
    const rb = await createRule(app.url, b.t.organizationId, b.admin.session, baseRule(b.t));
    const statuses: number[] = [];
    let last: any;
    for (let i = 0; i < 12; i++) { last = await api(app.url, 'POST', `${P(a.t.organizationId)}/${ra.json.id}/test`, { session: a.admin.session, body: {} }); statuses.push(last.status); }
    expect(statuses).toEqual([...Array(10).fill(200), 429, 429]);
    expect(last.json.code).toBe('rate_limited');
    expect(Number(last.headers.get('retry-after'))).toBeGreaterThanOrEqual(1);
    expect((await api(app.url, 'POST', `${P(b.t.organizationId)}/${rb.json.id}/test`, { session: b.admin.session, body: {} })).status).toBe(200);
    // unknown rules do not consume the budget of the organization
    expect((await api(app.url, 'POST', `${P(b.t.organizationId)}/${uuidv7()}/test`, { session: b.admin.session, body: {} })).status).toBe(404);
  });
});

describe('DryRunLimiter (bounded, sliding window)', () => {
  it('allows `limit` hits per window, reports retry-after, forgets old hits, and never tracks more than maxKeys organizations', () => {
    const l = new DryRunLimiter(3, 1000, 4);
    expect([l.take('a', 0), l.take('a', 100), l.take('a', 200)].map((x) => x.ok)).toEqual([true, true, true]);
    const denied = l.take('a', 300);
    expect(denied).toEqual({ ok: false, retryAfterSeconds: 1 });
    expect(l.take('a', 1001).ok).toBe(true);   // the first hit left the window
    expect(l.take('a', 1002).ok).toBe(false);  // hits at 100, 200, 1001 are still inside the window
    expect(l.take('a', 1101).ok).toBe(true);   // the hit at 100 left it
    for (let i = 0; i < 20; i++) l.take(`org-${i}`, 2000);
    expect(l.size()).toBeLessThanOrEqual(4);
  });
});

describe('pure evaluator functions', () => {
  const rule = (t: { organizationId: string; projectId: string }, over: Partial<EvaluableRule> = {}): EvaluableRule => ({ organizationId: t.organizationId, projectId: t.projectId, serviceId: null, conditionType: 'error_count_threshold', params: { threshold: 2 }, windowSeconds: 60, ...over });
  const run = (t: { organizationId: string }, r: EvaluableRule, envs: string[], now: Date) => withTenant(dbs.owner, t.organizationId, (tx) => EVALUATORS[r.conditionType]!(tx, r, envs, now));

  it('thresholdReached is inclusive and windowFor is [now - window, now)', () => {
    expect([thresholdReached(0, 1), thresholdReached(1, 1), thresholdReached(2, 1), thresholdReached(99, 100), thresholdReached(100, 100)]).toEqual([false, true, true, false, true]);
    const now = new Date('2026-11-18T12:00:00Z');
    expect(windowFor(now, 300)).toEqual({ start: new Date('2026-11-18T11:55:00Z'), end: now });
  });

  it('window edges: an event exactly at the start counts, exactly at the end does not; boundary threshold fires at N and not N-1', async () => {
    const w = await world('ev1');
    const now = new Date('2026-11-18T12:00:00.000Z');
    const grp = { ...w.scope(w.t.environmentId, w.svcA), groupId: w.gProdA };
    await addEvents(w.t, grp, [{ at: new Date('2026-11-18T11:59:00.000Z') }, { at: new Date('2026-11-18T11:59:30.000Z') }, { at: new Date('2026-11-18T12:00:00.000Z') }, { at: new Date('2026-11-18T11:58:59.999Z') }]);
    const [res] = await run(w.t, rule(w.t), [w.t.environmentId], now);
    expect(res).toMatchObject({ observedValue: 2, wouldFire: true, windowStart: new Date('2026-11-18T11:59:00.000Z'), windowEnd: now });
    const [three] = await run(w.t, rule(w.t, { params: { threshold: 3 } }), [w.t.environmentId], now);
    expect(three).toMatchObject({ observedValue: 2, wouldFire: false });
  });

  it('empty windows and unknown environments report zero; no environments means no results; environments are separated; tenants are separated', async () => {
    const w = await world('ev2');
    const other = await world('ev2-other');
    const now = new Date();
    await addEvents(other.t, { ...other.scope(other.t.environmentId, other.svcA), groupId: other.gProdA }, [{ at: ago(5) }, { at: ago(6) }, { at: ago(7) }]);
    expect(await run(w.t, rule(w.t), [], now)).toEqual([]);
    const res = await run(w.t, rule(w.t), [w.t.environmentId, w.staging, uuidv7()], now);
    expect(res.map((r) => [r.observedValue, r.wouldFire])).toEqual([[0, false], [0, false], [0, false]]);
    // the other tenant's events are invisible even when the organization/project ids of the rule are spoofed (RLS under the caller's context)
    const spoof = await run(w.t, rule({ organizationId: other.t.organizationId, projectId: other.t.projectId }), [other.t.environmentId], now);
    expect(spoof.map((r) => r.observedValue)).toEqual([0]);
    await addEvents(w.t, { ...w.scope(w.t.environmentId, w.svcA), groupId: w.gProdA }, [{ at: ago(5) }, { at: ago(6) }]);
    const sep = await run(w.t, rule(w.t), [w.t.environmentId, w.staging], now);
    expect(sep.map((r) => [r.environmentId, r.observedValue])).toEqual([[w.t.environmentId, 2], [w.staging, 0]]);
  });

  it('per-service filter, severity floor and group filter narrow the count', async () => {
    const w = await world('ev3');
    const now = new Date();
    await addEvents(w.t, { ...w.scope(w.t.environmentId, w.svcA), groupId: w.gProdA }, [{ at: ago(5), severity: 'warn' }, { at: ago(6), severity: 'error' }]);
    await addEvents(w.t, { ...w.scope(w.t.environmentId, w.svcB), groupId: w.gProdB }, [{ at: ago(5), severity: 'fatal' }, { at: ago(6), severity: 'error' }, { at: ago(7), severity: 'info' }]);
    const n = async (over: Partial<EvaluableRule>) => (await run(w.t, rule(w.t, over), [w.t.environmentId], now))[0]!.observedValue;
    expect(await n({})).toBe(5);
    expect(await n({ serviceId: w.svcA })).toBe(2);
    expect(await n({ serviceId: w.svcB })).toBe(3);
    expect(await n({ params: { threshold: 1, min_severity: 'error' } })).toBe(3);
    expect(await n({ params: { threshold: 1, group_id: w.gProdB } })).toBe(3);
    expect(await n({ serviceId: w.svcA, params: { threshold: 1, group_id: w.gProdB } })).toBe(0);
  });

  it('metric_threshold evaluator is enabled: no series means no data, which never fires (reason metric_no_data)', async () => {
    const w = await world('ev4');
    const r = rule(w.t, { conditionType: 'metric_threshold', params: { series_name: 's', aggregation: 'max', operator: 'gt', threshold: 0, min_points: 1 } });
    const res = await run(w.t, r, [w.t.environmentId], new Date());
    expect(res).toHaveLength(1);
    expect(res[0]).toMatchObject({ wouldFire: false, observedValue: null, reason: 'metric_no_data', sampleGroupIds: [] });
    expect(typeof evaluateErrorCount).toBe('function');
  });

  it('the evaluation transaction is bounded by a statement timeout', async () => {
    const w = await world('ev5');
    const seen = await withTenant(dbs.owner, w.t.organizationId, async (tx) => {
      await evaluateErrorCount(tx, rule(w.t), [w.t.environmentId], new Date());
      return (await tx.execute((await import('drizzle-orm')).sql`show statement_timeout`)).rows[0] as { statement_timeout: string };
    });
    expect(seen.statement_timeout).toBe('5s');
  });
});

describe('params validators (shared)', () => {
  it('error_count_threshold: boundaries and normalisation', () => {
    expect(validateRuleParams('error_count_threshold', { threshold: 1 }).ok).toBe(true);
    expect(validateRuleParams('error_count_threshold', { threshold: 100000 }).ok).toBe(true);
    expect(validateRuleParams('error_count_threshold', { threshold: 100001 }).ok).toBe(false);
    expect(validateRuleParams('error_count_threshold', { threshold: 0 }).ok).toBe(false);
    expect(validateRuleParams('error_count_threshold', { threshold: NaN }).ok).toBe(false);
    expect(validateRuleParams('error_count_threshold', { threshold: 5, group_id: 'ABCDEF01-0000-4000-8000-000000000000', min_severity: 'warn', handled: false })).toEqual({ ok: true, params: { threshold: 5, group_id: 'abcdef01-0000-4000-8000-000000000000', min_severity: 'warn', handled: false } });
    expect(validateRuleParams('error_count_threshold', { threshold: 5 }, 2).ok).toBe(false);
    expect(validateRuleParams('nope', {}).ok).toBe(false);
    expect(validateRuleParams('error_count_threshold', null).ok).toBe(false);
    expect(validateRuleParams('error_count_threshold', [1]).ok).toBe(false);
  });
  it('schedule: fast-path types forbid window and interval, scheduled types require both within bounds', () => {
    expect(validateSchedule('new_error_group', null, undefined)).toEqual([]);
    expect(validateSchedule('error_regression', 60, null).map((e) => e.path)).toEqual(['window_seconds']);
    expect(validateSchedule('error_count_threshold', 30, 30)).toEqual([]);
    expect(validateSchedule('error_count_threshold', 86400, 86400)).toEqual([]);
    expect(validateSchedule('metric_threshold', 29, 29).map((e) => e.path)).toEqual(['window_seconds', 'eval_interval_seconds']);
    expect(validateSchedule('metric_threshold', undefined, undefined).map((e) => e.path)).toEqual(['window_seconds', 'eval_interval_seconds']);
  });
});

describe('organization deletion disables rules (3.0b participant)', () => {
  it('deleting the organization disables every live rule in the same transaction, keeps rows for the purge, and reports a secret-free counter in the audit row', async () => {
    const t = await tenant('rdel');
    const owner = await actorIn(t.organizationId, 'owner');
    const r1 = await createRule(app.url, t.organizationId, owner.session, baseRule(t));
    const r2 = await createRule(app.url, t.organizationId, owner.session, baseRule(t, { enabled: false }));
    const r3 = await createRule(app.url, t.organizationId, owner.session, baseRule(t));
    await api(app.url, 'DELETE', `${P(t.organizationId)}/${r3.json.id}`, { session: owner.session });
    const del = await api(app.url, 'DELETE', `/orgs/${t.organizationId}`, { session: owner.session });
    expect(del.status).toBe(204);
    const rows = (await ownerQuery(t.organizationId, 'SELECT id, enabled, deleted_at FROM rules WHERE organization_id = $1', [t.organizationId])).rows;
    expect(rows).toHaveLength(3);
    expect(rows.every((x) => x.enabled === false)).toBe(true);
    expect(rows.find((x) => x.id === r1.json.id)).toBeTruthy();
    expect(rows.find((x) => x.id === r2.json.id)).toBeTruthy();
    const audit = (await auditRows(t.organizationId)).find((a) => a.action === 'org.deleted')!;
    expect(audit.data.rules).toEqual({ rulesDisabled: 1 });
  });
});
