// Incident engine (task 3.9, plan A1.6): process-rule-firing against REAL PostgreSQL as nexus_worker, with a real pg-boss sender so jobs are inserted
// inside the engine's transaction. Unique tenant per test; assertions only look at this tenant's rows and jobs.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { sql } from 'drizzle-orm';
import { withTenant } from '@nexus/database';
import { uuidv7 } from '@nexus/shared';
import { PoisonError } from '../src/modules/platform/poison.js';
import { JobHandlerRegistry, type JobSender } from '../src/modules/platform/jobs.js';
import { JOB_QUEUES } from '../src/modules/platform/job-queues.js';
import { processRuleFiring, parseRuleFiringPayload } from '../src/modules/incidents/process-rule-firing.js';
import { ProcessRuleFiringHandler } from '../src/modules/incidents/process-rule-firing.handler.js';
import { dbs, pools } from './helpers.js';
import { addFiring, addGroup, addRule, auditActionsOf, eventsOf, firingOf, incidentById, incidentsOf, jobsOf, linksOf, minutesAgo, ownerExec, rig, startSender, type Rig } from './incidents-support.js';

let sender: Awaited<ReturnType<typeof startSender>>;
beforeAll(async () => { sender = await startSender(); });
afterAll(async () => { await sender.stop(); await Promise.all(Object.values(pools).map((p) => p.end())); });

const run = (r: Rig, firingId: string, now = new Date(), s: JobSender = sender.sender) => processRuleFiring(dbs.worker, s, { organizationId: r.orgId, firingId }, now);
const ide = (orgId: string) => jobsOf(JOB_QUEUES.incidentDomainEvent.name, orgId);
const rn = (orgId: string) => jobsOf(JOB_QUEUES.ruleNotify.name, orgId);

/** Marks an incident resolved `ago` minutes ago with the given resolution type (owner fixture; the CHECK needs all three fields). */
const resolve = (r: Rig, id: string, type: string, agoMin: number) => ownerExec(r.orgId, sql`UPDATE incidents SET status = 'resolved', resolved_at = ${minutesAgo(agoMin)}, resolution_type = ${type}, resolution_note = 'done' WHERE id = ${id}`);

describe('create, merge, reopen', () => {
  it('creates an incident from a firing: number, severity, title, correlation key, links, firing link, timeline, audit, and exactly the two jobs', async () => {
    const r = await rig('eng-create');
    const ruleId = await addRule(r, { name: 'New error', severity: 'high', scope: 'service' });
    const groupId = await addGroup(r, r.serviceId, 'DatabaseConnectionTimeout');
    const firingId = await addFiring(r, ruleId, { subject: { type: 'error_group', id: groupId }, observed: 1 });
    const res = await run(r, firingId);
    expect(res.outcome).toBe('created');
    const [inc] = await incidentsOf(r.orgId);
    expect(inc).toMatchObject({ id: res.incidentId, number: 1, status: 'triggered', severity: 'high', severityRank: 3, title: 'New error: DatabaseConnectionTimeout', projectId: r.projectId, environmentId: r.envId, serviceId: r.serviceId, createdByType: 'rule', createdById: ruleId, version: 1, reopenedCount: 0 });
    expect(inc!.correlationKey).toBe(`${r.projectId}:${r.envId}:service:${r.serviceId}`);
    expect(inc!.originDedupKey).toBe(`${ruleId}:${(await firingOf(r.orgId, firingId)).dedupKey}`);
    expect((await firingOf(r.orgId, firingId)).incidentId).toBe(inc!.id);
    const links = await linksOf(r.orgId, inc!.id);
    expect(links.map((l) => `${l.kind}:${l.refId}:${l.reason}:${l.correlator}`).sort()).toEqual([`error_group:${groupId}:rule_fired:rule`, `rule_firing:${firingId}:rule_fired:rule`].sort());
    expect(links[0]!.evidence).toMatchObject({ rule_id: ruleId, firing_id: firingId, condition_type: 'new_error_group' });
    const ev = await eventsOf(r.orgId, inc!.id);
    expect(ev).toHaveLength(1);
    expect(ev[0]).toMatchObject({ kind: 'created', actorType: 'rule', actorId: ruleId, dedupKey: `firing:${firingId}` });
    expect(await auditActionsOf(r.orgId, inc!.id)).toEqual(['incident.created']);
    const d = await ide(r.orgId); const n = await rn(r.orgId);
    expect(d).toHaveLength(1); expect(n).toHaveLength(1);
    expect(d[0]!.data).toEqual({ organizationId: r.orgId, incidentId: inc!.id, incidentEventId: ev[0]!.id, kind: 'created', suppressed: false });
    expect(d[0]!.singleton_key).toBe(`ide:${ev[0]!.id}`);
    expect(n[0]!.data).toEqual({ organizationId: r.orgId, firingId, ruleId, incidentId: inc!.id, suppressed: false });
    expect(n[0]!.singleton_key).toBe(`rn:${firingId}`);
  });

  it('attaches a second firing with the same correlation key to the open incident (signal_recorded, last_signal_at, version, no new incident-domain-event)', async () => {
    const r = await rig('eng-merge');
    const ruleId = await addRule(r);
    const t0 = new Date();
    const f1 = await addFiring(r, ruleId);
    const first = await run(r, f1, t0);
    const f2 = await addFiring(r, ruleId);
    const second = await run(r, f2, new Date(t0.getTime() + 5 * 60_000));
    expect(second).toEqual({ outcome: 'attached', incidentId: first.incidentId });
    expect(await incidentsOf(r.orgId)).toHaveLength(1);
    const inc = await incidentById(r.orgId, first.incidentId!);
    expect(inc.version).toBe(2);
    expect(inc.lastSignalAt.getTime()).toBe(t0.getTime() + 5 * 60_000);
    expect((await eventsOf(r.orgId, inc.id)).map((e) => e.kind)).toEqual(['created', 'signal_recorded']);
    expect((await firingOf(r.orgId, f2)).incidentId).toBe(inc.id);
    expect(await ide(r.orgId)).toHaveLength(1); // 'created' only: signal_recorded is timeline-only
    expect((await rn(r.orgId)).map((j) => j.data.firingId).sort()).toEqual([f1, f2].sort()); // one rule-notify per firing
  });

  it('a stale open incident (last signal older than 30 minutes) is left open and a NEW incident is created for the same key', async () => {
    const r = await rig('eng-stale');
    const ruleId = await addRule(r);
    const now = new Date();
    const first = await run(r, await addFiring(r, ruleId), minutesAgo(31, now));
    const second = await run(r, await addFiring(r, ruleId), now);
    expect(second.outcome).toBe('created');
    expect(second.incidentId).not.toBe(first.incidentId);
    expect((await incidentsOf(r.orgId)).map((i) => [i.number, i.status])).toEqual([[1, 'triggered'], [2, 'triggered']]);
    // 29 minutes is still inside the window
    const third = await run(r, await addFiring(r, ruleId), new Date(now.getTime() + 29 * 60_000));
    expect(third).toEqual({ outcome: 'attached', incidentId: second.incidentId });
  });

  it('reopens a recently resolved incident (fixed or mitigated, within 60 minutes): investigating, reopened_count, previous resolution kept in the event, notifiable job', async () => {
    for (const type of ['fixed', 'mitigated']) {
      const r = await rig(`eng-reopen-${type}`);
      const ruleId = await addRule(r);
      const first = await run(r, await addFiring(r, ruleId));
      await resolve(r, first.incidentId!, type, 59);
      const f = await addFiring(r, ruleId);
      const res = await run(r, f);
      expect(res).toEqual({ outcome: 'reopened', incidentId: first.incidentId });
      const inc = await incidentById(r.orgId, first.incidentId!);
      expect(inc).toMatchObject({ status: 'investigating', resolvedAt: null, resolutionType: null, resolutionNote: null, reopenedCount: 1 });
      expect(inc.lastReopenedAt).not.toBeNull();
      const ev = (await eventsOf(r.orgId, inc.id)).find((e) => e.kind === 'reopened')!;
      expect(ev).toMatchObject({ actorType: 'rule', dedupKey: `firing:${f}` });
      expect(ev.data).toMatchObject({ by: 'rule', previous: { resolution_type: type, resolution_note: 'done' } });
      const kinds = (await ide(r.orgId)).map((j) => j.data.kind);
      expect(kinds).toEqual(['created', 'reopened']);
      expect(await auditActionsOf(r.orgId, inc.id)).toEqual(['incident.created', 'incident.status_changed']);
    }
  });

  it('does NOT reopen at 61 minutes, for false_positive / duplicate / no_action resolutions, or from postmortem: a new incident is created instead', async () => {
    const cases: Array<[string, string, number]> = [['fixed', 'resolved', 61], ['false_positive', 'resolved', 5], ['duplicate', 'resolved', 5], ['no_action', 'resolved', 5], ['fixed', 'postmortem', 5]];
    for (const [type, status, ago] of cases) {
      const r = await rig(`eng-noreopen-${type}-${status}`);
      const ruleId = await addRule(r);
      const first = await run(r, await addFiring(r, ruleId));
      await resolve(r, first.incidentId!, type, ago);
      if (status === 'postmortem') await ownerExec(r.orgId, sql`UPDATE incidents SET status = 'postmortem', postmortem = 'p' WHERE id = ${first.incidentId}`);
      const res = await run(r, await addFiring(r, ruleId));
      expect(res.outcome, `${type}/${status}/${ago}`).toBe('created');
      expect(res.incidentId).not.toBe(first.incidentId);
      expect((await incidentById(r.orgId, first.incidentId!)).status).toBe(status);
    }
  });

  it('two environments give two incidents (the environment is part of the correlation key); scope rule, service and project separate or merge as defined', async () => {
    const r = await rig('eng-envs');
    const ruleId = await addRule(r, { scope: 'service' });
    const g1 = await addGroup(r, r.serviceId); const g2 = await addGroup(r, r.serviceId, 'X', r.envId2);
    const a = await run(r, await addFiring(r, ruleId, { subject: { type: 'error_group', id: g1 } }));
    const b = await run(r, await addFiring(r, ruleId, { environmentId: r.envId2, subject: { type: 'error_group', id: g2 } }));
    expect(a.incidentId).not.toBe(b.incidentId);
    const incs = await incidentsOf(r.orgId);
    expect(incs.map((i) => i.environmentId).sort()).toEqual([r.envId, r.envId2].sort());

    // service scope: two services => two incidents; same service => one
    const r2 = await rig('eng-scope');
    const svcRule = await addRule(r2, { scope: 'service' });
    const gs1 = await addGroup(r2, r2.serviceId); const gs2 = await addGroup(r2, r2.serviceId2); const gs1b = await addGroup(r2, r2.serviceId);
    const s1 = await run(r2, await addFiring(r2, svcRule, { subject: { type: 'error_group', id: gs1 } }));
    const s2 = await run(r2, await addFiring(r2, svcRule, { subject: { type: 'error_group', id: gs2 } }));
    const s1b = await run(r2, await addFiring(r2, svcRule, { subject: { type: 'error_group', id: gs1b } }));
    expect(s1.incidentId).not.toBe(s2.incidentId);
    expect(s1b).toEqual({ outcome: 'attached', incidentId: s1.incidentId });
    // project scope: everything of the project and environment merges; incident has no primary service
    const projRuleA = await addRule(r2, { scope: 'project', serviceId: null }); const projRuleB = await addRule(r2, { scope: 'project' });
    const p1 = await run(r2, await addFiring(r2, projRuleA, { subject: { type: 'error_group', id: gs1 } }));
    const p2 = await run(r2, await addFiring(r2, projRuleB, { subject: { type: 'error_group', id: gs2 } }));
    expect(p2).toEqual({ outcome: 'attached', incidentId: p1.incidentId });
    expect((await incidentById(r2.orgId, p1.incidentId!)).serviceId).toBeNull();
    expect((await incidentById(r2.orgId, p1.incidentId!)).correlationKey).toBe(`${r2.projectId}:${r2.envId}:project:${r2.projectId}`);
    // rule scope: two rules never share an incident even for the same service
    const ruleX = await addRule(r2, { scope: 'rule' }); const ruleY = await addRule(r2, { scope: 'rule' });
    const x = await run(r2, await addFiring(r2, ruleX)); const y = await run(r2, await addFiring(r2, ruleY)); const x2 = await run(r2, await addFiring(r2, ruleX));
    expect(x.incidentId).not.toBe(y.incidentId);
    expect(x2).toEqual({ outcome: 'attached', incidentId: x.incidentId });
  });

  it('two rules whose firings share the same dedup key shape can each create their own incident (origin key carries the rule id)', async () => {
    const r = await rig('eng-origin');
    const a = await addRule(r, { scope: 'rule' }); const b = await addRule(r, { scope: 'rule' });
    const shared = `${r.envId}:new_error_group:same-group`;
    const ra = await run(r, await addFiring(r, a, { dedup: shared }));
    const rb = await run(r, await addFiring(r, b, { dedup: shared }));
    expect([ra.outcome, rb.outcome]).toEqual(['created', 'created']);
    expect(ra.incidentId).not.toBe(rb.incidentId);
  });
});

describe('severity (escalate-only)', () => {
  it('a rule raises high to critical (event + notifiable job) and never lowers; medium to high is notifiable, to a lower or equal severity changes nothing', async () => {
    const r = await rig('eng-sev');
    const high = await addRule(r, { scope: 'project', severity: 'high' }); const crit = await addRule(r, { scope: 'project', severity: 'critical' }); const low = await addRule(r, { scope: 'project', severity: 'low' });
    const first = await run(r, await addFiring(r, high));
    const raised = await run(r, await addFiring(r, crit));
    expect(raised.incidentId).toBe(first.incidentId);
    expect((await incidentById(r.orgId, first.incidentId!)).severity).toBe('critical');
    await run(r, await addFiring(r, low));
    await run(r, await addFiring(r, high));
    const inc = await incidentById(r.orgId, first.incidentId!);
    expect(inc.severity).toBe('critical');
    const ev = await eventsOf(r.orgId, inc.id);
    expect(ev.filter((e) => e.kind === 'severity_changed')).toHaveLength(1);
    expect(ev.find((e) => e.kind === 'severity_changed')!.data).toMatchObject({ by: 'rule', from: 'high', to: 'critical', rule_id: crit });
    expect(ev.find((e) => e.kind === 'severity_changed')!.actorType).toBe('rule');
    expect((await ide(r.orgId)).map((j) => j.data.kind)).toEqual(['created', 'severity_changed']);
    expect(await auditActionsOf(r.orgId, inc.id)).toContain('incident.severity_changed');
    // medium -> high is notifiable; low -> medium is recorded but NOT notifiable
    const r2 = await rig('eng-sev2');
    const lowR = await addRule(r2, { scope: 'project', severity: 'low' }); const medR = await addRule(r2, { scope: 'project', severity: 'medium' }); const highR = await addRule(r2, { scope: 'project', severity: 'high' });
    await run(r2, await addFiring(r2, lowR)); await run(r2, await addFiring(r2, medR)); await run(r2, await addFiring(r2, highR));
    expect((await incidentsOf(r2.orgId))[0]!.severity).toBe('high');
    expect((await ide(r2.orgId)).map((j) => j.data.kind)).toEqual(['created', 'severity_changed']); // only the escalation to high
    expect((await eventsOf(r2.orgId, (await incidentsOf(r2.orgId))[0]!.id)).filter((e) => e.kind === 'severity_changed')).toHaveLength(2);
  });
});

describe('actions and suppression', () => {
  it('open_incident false records no incident; rule-notify carries incidentId null; no notify action means no job; an absent open_incident is not an open request', async () => {
    const r = await rig('eng-noopen');
    const withNotify = await addRule(r, { actions: { open_incident: false, notify: { channel_ids: [] } } });
    const noNotify = await addRule(r, { actions: { open_incident: false } });
    const notifyOnly = await addRule(r, { actions: { notify: { channel_ids: [] } } });
    const f1 = await addFiring(r, withNotify); const f2 = await addFiring(r, noNotify); const f3 = await addFiring(r, notifyOnly);
    expect((await run(r, f1))).toEqual({ outcome: 'no_incident', incidentId: null });
    await run(r, f2); await run(r, f3);
    expect(await incidentsOf(r.orgId)).toHaveLength(0);
    expect((await firingOf(r.orgId, f1)).incidentId).toBeNull();
    const n = await rn(r.orgId);
    expect(n.map((j) => j.data.firingId).sort()).toEqual([f1, f3].sort());
    expect(n.find((j) => j.data.firingId === f1)!.data).toEqual({ organizationId: r.orgId, firingId: f1, ruleId: withNotify, incidentId: null, suppressed: false });
    expect(await ide(r.orgId)).toHaveLength(0);
    await run(r, f1); // redelivery: the singleton key keeps it at one job
    expect((await rn(r.orgId)).filter((j) => j.data.firingId === f1)).toHaveLength(1);
  });

  it('a rule with open_incident true and no notify action creates the incident but enqueues no rule-notify', async () => {
    const r = await rig('eng-nonotify');
    const ruleId = await addRule(r, { actions: { open_incident: true } });
    await run(r, await addFiring(r, ruleId));
    expect(await incidentsOf(r.orgId)).toHaveLength(1);
    expect(await rn(r.orgId)).toHaveLength(0);
    expect(await ide(r.orgId)).toHaveLength(1);
  });

  it('suppression: signals still attach and events are written, but jobs carry suppressed=true; after expiry notifications are restored', async () => {
    const r = await rig('eng-suppress');
    const ruleId = await addRule(r, { scope: 'project', severity: 'medium' }); const crit = await addRule(r, { scope: 'project', severity: 'critical' });
    const now = new Date();
    const first = await run(r, await addFiring(r, ruleId), now);
    await ownerExec(r.orgId, sql`UPDATE incidents SET suppressed_until = ${new Date(now.getTime() + 3600_000)}, suppress_reason = 'maintenance' WHERE id = ${first.incidentId}`);
    const f2 = await addFiring(r, ruleId);
    await run(r, f2, new Date(now.getTime() + 60_000));
    await run(r, await addFiring(r, crit), new Date(now.getTime() + 120_000)); // escalation while suppressed
    const inc = await incidentById(r.orgId, first.incidentId!);
    expect(inc.severity).toBe('critical');
    expect((await eventsOf(r.orgId, inc.id)).map((e) => e.kind)).toEqual(['created', 'signal_recorded', 'signal_recorded', 'severity_changed']);
    const n = await rn(r.orgId);
    expect(n.map((j) => j.data.suppressed)).toEqual([false, true, true]);
    const d = await ide(r.orgId);
    expect(d.map((j) => [j.data.kind, j.data.suppressed])).toEqual([['created', false], ['severity_changed', true]]);
    // expiry: a firing after suppressed_until is not suppressed
    const r2 = await rig('eng-suppress-expiry');
    const rule2 = await addRule(r2);
    const t0 = new Date();
    const i2 = await run(r2, await addFiring(r2, rule2), t0);
    await ownerExec(r2.orgId, sql`UPDATE incidents SET suppressed_until = ${new Date(t0.getTime() + 60_000)}, suppress_reason = 'x' WHERE id = ${i2.incidentId}`);
    await run(r2, await addFiring(r2, rule2), new Date(t0.getTime() + 30_000));
    await run(r2, await addFiring(r2, rule2), new Date(t0.getTime() + 90_000));
    expect((await rn(r2.orgId)).map((j) => j.data.suppressed)).toEqual([false, true, false]);
  });
});

describe('idempotency and concurrency (real PostgreSQL)', () => {
  it('the same firing delivered 10 times concurrently: exactly one incident, one timeline event, one domain-event job, one rule-notify job, two links', async () => {
    const r = await rig('eng-dup');
    const ruleId = await addRule(r);
    const groupId = await addGroup(r);
    const f = await addFiring(r, ruleId, { subject: { type: 'error_group', id: groupId } });
    const results = await Promise.all(Array.from({ length: 10 }, () => run(r, f)));
    expect(results.filter((x) => x.outcome === 'created')).toHaveLength(1);
    expect(new Set(results.map((x) => x.incidentId)).size).toBe(1);
    const incs = await incidentsOf(r.orgId);
    expect(incs).toHaveLength(1);
    expect(await eventsOf(r.orgId, incs[0]!.id)).toHaveLength(1);
    expect(await linksOf(r.orgId, incs[0]!.id)).toHaveLength(2);
    expect(await ide(r.orgId)).toHaveLength(1);
    expect(await rn(r.orgId)).toHaveLength(1);
    expect(await auditActionsOf(r.orgId)).toEqual(['incident.created']);
    expect((await run(r, f)).outcome).toBe('noop'); // redelivery after commit
  });

  it('property: random firings of one key, each delivered 1..5 times in shuffled concurrent order: one incident, one event per distinct firing, one notify per distinct firing', async () => {
    for (let iter = 0; iter < 8; iter++) {
      const r = await rig(`eng-prop-${iter}`);
      const ruleId = await addRule(r, { scope: 'project' });
      const n = 1 + Math.floor(Math.random() * 4);
      const firings = await Promise.all(Array.from({ length: n }, () => addFiring(r, ruleId)));
      const deliveries = firings.flatMap((f) => Array.from({ length: 1 + Math.floor(Math.random() * 5) }, () => f)).sort(() => Math.random() - 0.5);
      await Promise.all(deliveries.map((f) => run(r, f)));
      const incs = await incidentsOf(r.orgId);
      expect(incs, `iteration ${iter}`).toHaveLength(1);
      const ev = await eventsOf(r.orgId, incs[0]!.id);
      expect(ev.filter((e) => e.kind === 'created')).toHaveLength(1);
      expect(ev, `iteration ${iter}`).toHaveLength(n); // created + (n - 1) signal_recorded
      expect(new Set(ev.map((e) => e.dedupKey)).size).toBe(n);
      expect((await rn(r.orgId)).map((j) => j.data.firingId).sort()).toEqual([...firings].sort());
      expect((await ide(r.orgId)).filter((j) => j.data.kind === 'created')).toHaveLength(1);
      for (const f of firings) expect((await firingOf(r.orgId, f)).incidentId).toBe(incs[0]!.id);
    }
  });

  it('advisory lock: 20 concurrent distinct firings with the same correlation key produce 1 incident and 19 attaches, repeated for 10 rounds', async () => {
    const r = await rig('eng-lock');
    for (let round = 0; round < 10; round++) {
      const ruleId = await addRule(r, { scope: 'rule' }); // a fresh key per round
      const firings = await Promise.all(Array.from({ length: 20 }, () => addFiring(r, ruleId)));
      const results = await Promise.all(firings.map((f) => run(r, f)));
      expect(results.filter((x) => x.outcome === 'created'), `round ${round}`).toHaveLength(1);
      expect(results.filter((x) => x.outcome === 'attached'), `round ${round}`).toHaveLength(19);
      expect(new Set(results.map((x) => x.incidentId)).size).toBe(1);
    }
    const incs = await incidentsOf(r.orgId);
    expect(incs).toHaveLength(10);
    expect(incs.map((i) => i.number)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]); // per-org numbering: no duplicates, no gaps without rollbacks
  });

  it('per-organization numbering: two organizations both start at 1; concurrent creates in one organization get strictly distinct numbers', async () => {
    const a = await rig('eng-num-a'); const b = await rig('eng-num-b');
    const ra = await addRule(a); const rb = await addRule(b);
    const [x, y] = await Promise.all([run(a, await addFiring(a, ra)), run(b, await addFiring(b, rb))]);
    expect((await incidentById(a.orgId, x.incidentId!)).number).toBe(1);
    expect((await incidentById(b.orgId, y.incidentId!)).number).toBe(1);
    const rules = await Promise.all(Array.from({ length: 12 }, () => addRule(a, { scope: 'rule' })));
    const firings = await Promise.all(rules.map((rule) => addFiring(a, rule)));
    await Promise.all(firings.map((f) => run(a, f)));
    const nums = (await incidentsOf(a.orgId)).map((i) => i.number);
    expect(nums).toEqual([1, ...Array.from({ length: 12 }, (_, i) => i + 2)]);
  });

  it('different projects/environments do not serialize each other and never share an incident (both environments, concurrently)', async () => {
    const r = await rig('eng-parallel-env');
    const ruleId = await addRule(r, { scope: 'project' });
    const f1 = await Promise.all(Array.from({ length: 5 }, () => addFiring(r, ruleId)));
    const f2 = await Promise.all(Array.from({ length: 5 }, () => addFiring(r, ruleId, { environmentId: r.envId2 })));
    await Promise.all([...f1, ...f2].map((f) => run(r, f)));
    const incs = await incidentsOf(r.orgId);
    expect(incs).toHaveLength(2);
    expect(new Set(incs.map((i) => i.environmentId))).toEqual(new Set([r.envId, r.envId2]));
  });
});

describe('poison cases and rollback', () => {
  it('malformed payloads are PoisonError (dead-letter on the first failure)', async () => {
    const bad: unknown[] = [null, undefined, 'x', 5, [], {}, { organizationId: uuidv7() }, { firingId: uuidv7() }, { organizationId: 'nope', firingId: uuidv7() }, { organizationId: uuidv7(), firingId: 'nope' }];
    for (const p of bad) {
      expect(() => parseRuleFiringPayload(p)).toThrow(PoisonError);
      await expect(processRuleFiring(dbs.worker, sender.sender, p)).rejects.toBeInstanceOf(PoisonError);
    }
  });

  it('a missing firing and a firing that belongs to ANOTHER tenant are PoisonError, and nothing is created in either tenant', async () => {
    const a = await rig('eng-poison-a'); const b = await rig('eng-poison-b');
    const ruleA = await addRule(a);
    const fA = await addFiring(a, ruleA);
    await expect(processRuleFiring(dbs.worker, sender.sender, { organizationId: a.orgId, firingId: uuidv7() })).rejects.toBeInstanceOf(PoisonError);
    await expect(processRuleFiring(dbs.worker, sender.sender, { organizationId: b.orgId, firingId: fA })).rejects.toBeInstanceOf(PoisonError); // payload names tenant B, the firing is A's
    await expect(processRuleFiring(dbs.worker, sender.sender, { organizationId: uuidv7(), firingId: fA })).rejects.toBeInstanceOf(PoisonError);
    expect(await incidentsOf(a.orgId)).toHaveLength(0);
    expect(await incidentsOf(b.orgId)).toHaveLength(0);
    expect((await firingOf(a.orgId, fA)).incidentId).toBeNull();
    expect(await ide(a.orgId)).toHaveLength(0); expect(await rn(b.orgId)).toHaveLength(0);
  });

  it('a firing whose environment belongs to another project than its rule is PoisonError', async () => {
    const r = await rig('eng-poison-env');
    const project2 = uuidv7(); const env2 = uuidv7();
    await ownerExec(r.orgId, sql`INSERT INTO projects (id, organization_id, name, slug) VALUES (${project2}, ${r.orgId}, 'p2', 'p2')`);
    await ownerExec(r.orgId, sql`INSERT INTO environments (id, organization_id, project_id, name) VALUES (${env2}, ${r.orgId}, ${project2}, 'production')`);
    const ruleId = await addRule(r);
    const f = await addFiring(r, ruleId, { environmentId: env2 });
    await expect(run(r, f)).rejects.toBeInstanceOf(PoisonError);
    expect(await incidentsOf(r.orgId)).toHaveLength(0);
  });

  it('a failure after the incident was written rolls EVERYTHING back (no incident, events, links, audit, counter or jobs); a retry then succeeds exactly once', async () => {
    const r = await rig('eng-rollback');
    const ruleId = await addRule(r);
    const f = await addFiring(r, ruleId);
    let calls = 0;
    const failing: JobSender = { send: async (tx, queue, data, opts) => { calls++; if (queue.name === JOB_QUEUES.ruleNotify.name) throw new Error('simulated crash before commit'); return sender.sender.send(tx, queue, data, opts); } };
    await expect(run(r, f, new Date(), failing)).rejects.toThrow('simulated crash');
    expect(calls).toBe(2); // the domain-event job was inserted in the transaction, then rolled back with it
    expect(await incidentsOf(r.orgId)).toHaveLength(0);
    expect(await ide(r.orgId)).toHaveLength(0); expect(await rn(r.orgId)).toHaveLength(0);
    expect(await auditActionsOf(r.orgId)).toEqual([]);
    expect((await firingOf(r.orgId, f)).incidentId).toBeNull();
    expect((await withTenant(dbs.worker, r.orgId, (tx) => tx.execute(sql`SELECT count(*)::int AS n FROM incident_counters`))).rows[0]).toEqual({ n: 0 });
    expect((await run(r, f)).outcome).toBe('created');
    expect(await incidentsOf(r.orgId)).toHaveLength(1);
    expect((await incidentsOf(r.orgId))[0]!.number).toBe(1);
    expect(await ide(r.orgId)).toHaveLength(1); expect(await rn(r.orgId)).toHaveLength(1);
  });

  it('the handler registers on the process-rule-firing queue and runs the engine through the job context', async () => {
    const registry = new JobHandlerRegistry();
    const handler = new ProcessRuleFiringHandler(registry);
    expect(registry.handlers().map((h) => h.queue.name)).toContain('process-rule-firing');
    const r = await rig('eng-handler');
    const ruleId = await addRule(r);
    const f = await addFiring(r, ruleId);
    await handler.handle({ organizationId: r.orgId, firingId: f }, { db: dbs.worker, log: console as never, sender: sender.sender }, { id: 'job-1' });
    expect(await incidentsOf(r.orgId)).toHaveLength(1);
    await expect(handler.handle({ organizationId: r.orgId }, { db: dbs.worker, log: console as never, sender: sender.sender }, { id: 'job-2' })).rejects.toBeInstanceOf(PoisonError);
  });

  it('no code path outside incident-core writes incidents.status (the shared transition function is the only one)', async () => {
    const fs = await import('node:fs'); const path = await import('node:path'); const { fileURLToPath } = await import('node:url');
    const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'src', 'modules', 'incidents');
    for (const file of fs.readdirSync(dir).filter((f) => f.endsWith('.ts') && f !== 'incident-core.ts')) {
      const src = fs.readFileSync(path.join(dir, file), 'utf8');
      expect(/\.set\(\{[^}]*\bstatus\s*:/s.test(src), `${file} sets incidents.status directly`).toBe(false);
      expect(/SET\s+status\s*=/i.test(src), `${file} issues UPDATE ... SET status`).toBe(false);
    }
  });
});
