// A3 correlation against REAL PostgreSQL as nexus_worker (task 3.11): correlator DB part, attachSubject invariant and concurrency, tombstones, the engine
// integration, and the three job handlers. Unique tenant per test; assertions only look at that tenant's rows.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { sql } from 'drizzle-orm';
import { schema, withTenant } from '@nexus/database';
import { uuidv7 } from '@nexus/shared';
import { JOB_QUEUES } from '../src/modules/platform/job-queues.js';
import { PoisonError } from '../src/modules/platform/poison.js';
import { attachSubject, correlateAndAttach, correlateGroup, loadSubject } from '../src/modules/incidents/correlation/index.js';
import {
  CORRELATE_SINGLETON_SECONDS, DEPLOYMENT_LINK_WINDOW_S, SWEEP_MAX_GROUPS, SWEEP_SINGLETON_SECONDS, correlationSweepTick, runCorrelateErrorGroup, runCorrelationSweep, runLinkDeployment,
} from '../src/modules/incidents/correlation/jobs.js';
import { processRuleFiring } from '../src/modules/incidents/process-rule-firing.js';
import { dbs, pools } from './helpers.js';
import { addFiring, addRule, eventsOf, incidentById, incidentsOf, jobsOf, ownerExec, startSender } from './incidents-support.js';
import { MIN, activeGroupLinks, ago, allLinks, crig, edge, events, group, hex32, linkGroup, openIncident, otherProject, type CRig } from './correlation-util.js';

let sender: Awaited<ReturnType<typeof startSender>>;
beforeAll(async () => { sender = await startSender(); });
afterAll(async () => { await sender.stop(); await Promise.all(Object.values(pools).map((p) => p.end())); });

const corr = (r: CRig, groupId: string, now: Date) => runCorrelateErrorGroup(dbs.worker, { organizationId: r.orgId, groupId }, now);

/** Incident I with an anchor group A (payments) linked and one trace event; subject G (checkout) with one event of the same trace. */
async function traceWorld(label: string, o: { anchorMsAgo?: number; subjectMsAgo?: number; severity?: string } = {}) {
  const r = await crig(label);
  const now = new Date();
  const inc = await openIncident(r, { at: ago(5 * MIN, now), severity: o.severity ?? 'high' });
  const a = await group(r, { serviceId: r.svc.payments, lastSeenAt: ago(o.anchorMsAgo ?? 3 * MIN, now), firstSeenAt: ago(20 * MIN, now) });
  const linkId = await linkGroup(r, inc, a);
  const trace = hex32();
  const [aEv] = await events(r, a, [{ at: ago(o.anchorMsAgo ?? 3 * MIN, now), trace }]);
  const g = await group(r, { serviceId: r.svc.checkout, firstSeenAt: ago(o.subjectMsAgo ?? 2 * MIN, now), lastSeenAt: ago(o.subjectMsAgo ?? 2 * MIN, now) });
  const [gEv] = await events(r, g, [{ at: ago(o.subjectMsAgo ?? 2 * MIN, now), trace }]);
  return { r, now, inc, a, g, linkId, trace, aEv: aEv!, gEv: gEv! };
}

describe('C1 same trace', () => {
  it('attaches the group to the incident of the group it shares a trace with; the link states reason, correlator, version and exact evidence; a timeline event is written', async () => {
    const w = await traceWorld('c1-basic');
    const res = await corr(w.r, w.g, w.now);
    expect(res.kind).toBe('attached');
    const links = (await allLinks(w.r, w.inc)).filter((l) => l.refId === w.g);
    expect(links).toHaveLength(1);
    const l = links[0]!;
    expect(l).toMatchObject({ kind: 'error_group', reason: 'same_trace', correlator: 'same_trace', correlatorVersion: 1, addedByType: 'system', removedAt: null });
    const ev = l.evidence as { trace_id: string; via_group_id: string; via_incident_link_id: string; events: Array<{ event_id: string; group_id: string }>; max_gap_seconds: number };
    expect(ev.trace_id).toBe(w.trace);
    expect(ev.via_group_id).toBe(w.a);
    expect(ev.via_incident_link_id).toBe(w.linkId);
    expect(ev.events.map((e) => e.event_id).sort()).toEqual([w.aEv, w.gEv].sort());
    expect(ev.max_gap_seconds).toBe(60);
    expect(Object.keys(l.evidence as object).sort()).toEqual(['events', 'max_gap_seconds', 'trace_id', 'via_group_id', 'via_incident_link_id']); // ids and timestamps only: no message, no attributes
    const kinds = (await eventsOf(w.r.orgId, w.inc)).map((e) => e.kind);
    expect(kinds).toContain('link_attached');
    expect((await incidentById(w.r.orgId, w.inc)).version).toBe(1); // correlation adds a link, it does not edit the incident
  });

  it('boundary: an anchor event 14 min old correlates, 16 min old does not; a trace without any anchor event does nothing', async () => {
    const ok = await traceWorld('c1-14', { anchorMsAgo: 14 * MIN, subjectMsAgo: 1 * MIN });
    expect((await corr(ok.r, ok.g, ok.now)).kind).toBe('attached');
    const late = await traceWorld('c1-16', { anchorMsAgo: 16 * MIN, subjectMsAgo: 1 * MIN });
    expect((await corr(late.r, late.g, late.now)).kind).toBe('none');
    expect(await activeGroupLinks(late.r, late.g)).toHaveLength(0);
    const r = await crig('c1-noanchor'); const now = new Date();
    await openIncident(r, { at: ago(MIN, now) });
    const g = await group(r, { serviceId: r.svc.checkout }); await events(r, g, [{ at: ago(MIN, now), trace: hex32() }]);
    expect((await corr(r, g, now)).kind).toBe('none');
  });

  it('exactly 15 minutes is inside the window (inclusive), one millisecond more is outside', async () => {
    const w = await traceWorld('c1-exact', { anchorMsAgo: 15 * MIN, subjectMsAgo: 1 * MIN });
    expect((await corr(w.r, w.g, w.now)).kind).toBe('attached');
    const x = await traceWorld('c1-exact2', { anchorMsAgo: 15 * MIN + 1, subjectMsAgo: 1 * MIN });
    expect((await corr(x.r, x.g, x.now)).kind).toBe('none');
  });

  it('the same trace id in ANOTHER organization never correlates', async () => {
    const a = await crig('c1-iso-a'); const b = await crig('c1-iso-b'); const now = new Date();
    const trace = hex32();
    // org B holds the anchor with the same trace id
    const incB = await openIncident(b, { at: ago(MIN, now) });
    const gb = await group(b, { serviceId: b.svc.payments, lastSeenAt: ago(MIN, now) }); await linkGroup(b, incB, gb); await events(b, gb, [{ at: ago(MIN, now), trace }]);
    // org A has an incident (so candidates exist) but its anchor group has no event on that trace
    const incA = await openIncident(a, { at: ago(MIN, now) });
    const ga = await group(a, { serviceId: a.svc.payments, lastSeenAt: ago(MIN, now) }); await linkGroup(a, incA, ga); await events(a, ga, [{ at: ago(MIN, now), trace: hex32() }]);
    const subject = await group(a, { serviceId: a.svc.checkout }); await events(a, subject, [{ at: ago(MIN, now), trace }]);
    expect((await corr(a, subject, now)).kind).toBe('none');
    expect(await allLinks(b, incB)).toHaveLength(1);
  });

  it('environment and project separation: a staging group never joins a production incident, nor a group of another project', async () => {
    const r = await crig('c1-sep'); const now = new Date(); const trace = hex32();
    const prod = await openIncident(r, { at: ago(MIN, now) });
    const anchor = await group(r, { serviceId: r.svc.payments, lastSeenAt: ago(MIN, now) }); await linkGroup(r, prod, anchor); await events(r, anchor, [{ at: ago(MIN, now), trace }]);
    const staging = await group(r, { serviceId: r.svc.checkout, environmentId: r.envId2 });
    await events(r, staging, [{ at: ago(MIN, now), trace, environmentId: r.envId2 }]);
    expect((await corr(r, staging, now)).kind).toBe('none');
    // and the other way round: an incident in staging is not a candidate for a production group
    const stagingInc = await openIncident(r, { at: ago(MIN, now), environmentId: r.envId2 });
    const sAnchor = await group(r, { serviceId: r.svc.db, environmentId: r.envId2, lastSeenAt: ago(MIN, now) }); await linkGroup(r, stagingInc, sAnchor);
    const t2 = hex32(); await events(r, sAnchor, [{ at: ago(MIN, now), trace: t2, environmentId: r.envId2 }]);
    const prodGroup = await group(r, { serviceId: r.svc.cache }); await events(r, prodGroup, [{ at: ago(MIN, now), trace: t2 }]);
    expect((await corr(r, prodGroup, now)).kind).toBe('none');
    expect(await activeGroupLinks(r, prodGroup)).toHaveLength(0);
    // project separation: same organization, other project (own environment): trace shared with the production group of project 1
    const p2 = await otherProject(r);
    const alien = await group(r, { serviceId: p2.serviceId, projectId: p2.projectId, environmentId: p2.envId });
    await events(r, alien, [{ at: ago(MIN, now), trace, projectId: p2.projectId, environmentId: p2.envId, serviceId: p2.serviceId }]);
    expect((await corr(r, alien, now)).kind).toBe('none');
    expect(await activeGroupLinks(r, alien)).toHaveLength(0);
  });

  it('precedence among incidents: highest severity, then lowest number (golden, 3 candidates sharing the trace)', async () => {
    const r = await crig('c1-golden'); const now = new Date(); const trace = hex32();
    const sev: Array<[string, number]> = [['high', 5], ['critical', 9], ['critical', 7]];
    const ids: string[] = [];
    for (const [severity, number] of sev) {
      const inc = await openIncident(r, { at: ago(MIN, now), severity, number });
      const a = await group(r, { serviceId: r.svc.payments, lastSeenAt: ago(MIN, now) }); await linkGroup(r, inc, a); await events(r, a, [{ at: ago(MIN, now), trace }]);
      ids.push(inc);
    }
    const g = await group(r, { serviceId: r.svc.checkout }); await events(r, g, [{ at: ago(30_000, now), trace }]);
    const res = await corr(r, g, now);
    expect(res.kind).toBe('attached');
    expect((await activeGroupLinks(r, g))[0]!.incidentId).toBe(ids[2]); // critical #7 beats critical #9 and high #5
  });

  it('a candidate must have a recent signal: an incident quiet for 31 minutes is not a candidate; a resolved incident is never one', async () => {
    const w = await traceWorld('c1-stale');
    await ownerExec(w.r.orgId, sql`UPDATE incidents SET last_signal_at = ${ago(31 * MIN, w.now)} WHERE id = ${w.inc}`);
    expect((await corr(w.r, w.g, w.now)).kind).toBe('none');
    const x = await traceWorld('c1-resolved');
    await ownerExec(x.r.orgId, sql`UPDATE incidents SET status = 'resolved', resolved_at = now(), resolution_type = 'fixed', resolution_note = 'n' WHERE id = ${x.inc}`);
    expect((await corr(x.r, x.g, x.now)).kind).toBe('none');
  });
});

describe('C2 dependency (one hop)', () => {
  /** Anchor in service payments, subject in checkout, edges chosen by the caller. */
  async function depWorld(label: string) {
    const r = await crig(label); const now = new Date();
    const inc = await openIncident(r, { at: ago(5 * MIN, now) });
    const a = await group(r, { serviceId: r.svc.payments, lastSeenAt: ago(2 * MIN, now) }); await linkGroup(r, inc, a);
    const g = await group(r, { serviceId: r.svc.checkout, firstSeenAt: ago(MIN, now), lastSeenAt: ago(MIN, now) }); await events(r, g, [{ at: ago(MIN, now), trace: null }]);
    return { r, now, inc, a, g };
  }

  it('a declared edge attaches with the edge, provenance, direction and gap in the evidence', async () => {
    const w = await depWorld('c2-declared');
    const e = await edge(w.r, w.r.svc.checkout, w.r.svc.payments, { declared: true });
    expect((await corr(w.r, w.g, w.now)).kind).toBe('attached');
    const l = (await activeGroupLinks(w.r, w.g))[0]!;
    expect(l).toMatchObject({ reason: 'dependency', correlator: 'dependency', correlatorVersion: 1, incidentId: w.inc });
    expect(l.evidence).toMatchObject({ edge_id: e, edge_source: 'declared', directed: true, direction: 'dependency_of', anchor_group_id: w.a, anchor_service_id: w.r.svc.payments, group_service_id: w.r.svc.checkout });
    expect((l.evidence as { gap_seconds: number }).gap_seconds).toBeGreaterThanOrEqual(0);
  });

  it('dismissed and ineffective edges are ignored: dismissed, observed with 2 evidence, observed stale (8 days); observed with 3 and fresh attaches', async () => {
    for (const [label, spec, expected] of [
      ['dismissed', { declared: true, status: 'dismissed' as const }, 'none'],
      ['obs2', { declared: false, observed: 2 }, 'none'],
      ['stale', { declared: false, observed: 5, observedLastAt: new Date(Date.now() - 8 * 86_400_000) }, 'none'],
      ['obs3', { declared: false, observed: 3 }, 'attached'],
    ] as const) {
      const w = await depWorld(`c2-${label}`);
      await edge(w.r, w.r.svc.checkout, w.r.svc.payments, spec);
      expect((await corr(w.r, w.g, w.now)).kind, label).toBe(expected);
    }
  });

  it('a two-hop chain does not attach; an edge only to a service without an anchor does not either', async () => {
    const w = await depWorld('c2-hops');
    await edge(w.r, w.r.svc.checkout, w.r.svc.db); await edge(w.r, w.r.svc.db, w.r.svc.payments);
    expect((await corr(w.r, w.g, w.now)).kind).toBe('none');
    expect(await activeGroupLinks(w.r, w.g)).toHaveLength(0);
  });

  it('an edge between services of ANOTHER environment incident does not apply (environment separation)', async () => {
    const w = await depWorld('c2-env');
    await edge(w.r, w.r.svc.checkout, w.r.svc.payments);
    const staging = await group(w.r, { serviceId: w.r.svc.checkout, environmentId: w.r.envId2, firstSeenAt: ago(MIN, w.now), lastSeenAt: ago(MIN, w.now) });
    await events(w.r, staging, [{ at: ago(MIN, w.now), environmentId: w.r.envId2 }]);
    expect((await corr(w.r, staging, w.now)).kind).toBe('none');
  });
});

describe('time proximity never attaches (over-merge guard)', () => {
  it('two groups with the same onset and no trace or edge: nothing is attached', async () => {
    const r = await crig('prox'); const now = new Date();
    const inc = await openIncident(r, { at: ago(30_000, now) });
    const a = await group(r, { serviceId: r.svc.payments, firstSeenAt: ago(30_000, now), lastSeenAt: ago(20_000, now) }); await linkGroup(r, inc, a); await events(r, a, [{ at: ago(30_000, now), trace: hex32() }]);
    const g = await group(r, { serviceId: r.svc.checkout, firstSeenAt: ago(10_000, now) }); await events(r, g, [{ at: ago(10_000, now), trace: hex32() }]);
    expect((await corr(r, g, now)).kind).toBe('none');
    expect(await activeGroupLinks(r, g)).toHaveLength(0);
  });

  it('through the engine: two independent faults 30 s apart (no trace, no edge) are two incidents', async () => {
    const r = await crig('prox-engine'); const now = new Date();
    const rule = await addRule(r, { scope: 'service' });
    const g1 = await group(r, { serviceId: r.svc.payments, firstSeenAt: ago(40_000, now) }); await events(r, g1, [{ at: ago(40_000, now), trace: hex32() }]);
    const g2 = await group(r, { serviceId: r.svc.checkout, firstSeenAt: ago(10_000, now) }); await events(r, g2, [{ at: ago(10_000, now), trace: hex32() }]);
    const f1 = await addFiring(r, rule, { subject: { type: 'error_group', id: g1 } }); const f2 = await addFiring(r, rule, { subject: { type: 'error_group', id: g2 } });
    await processRuleFiring(dbs.worker, sender.sender, { organizationId: r.orgId, firingId: f1 }, now);
    await processRuleFiring(dbs.worker, sender.sender, { organizationId: r.orgId, firingId: f2 }, now);
    expect(await incidentsOf(r.orgId)).toHaveLength(2);
  });
});

describe('engine integration (plan A1.6 step c)', () => {
  it('a firing whose group shares a trace with an open incident attaches to it instead of creating a second incident; the group link carries the correlation evidence', async () => {
    const r = await crig('eng-trace'); const now = new Date(); const trace = hex32();
    const rule = await addRule(r, { scope: 'service', severity: 'high' });
    const a = await group(r, { serviceId: r.svc.payments, firstSeenAt: ago(3 * MIN, now), lastSeenAt: ago(2 * MIN, now) }); await events(r, a, [{ at: ago(2 * MIN, now), trace }]);
    const fa = await addFiring(r, rule, { subject: { type: 'error_group', id: a } });
    const first = await processRuleFiring(dbs.worker, sender.sender, { organizationId: r.orgId, firingId: fa }, ago(2 * MIN, now));
    expect(first.outcome).toBe('created');
    const b = await group(r, { serviceId: r.svc.checkout, firstSeenAt: ago(MIN, now), lastSeenAt: ago(MIN, now) }); const [bEv] = await events(r, b, [{ at: ago(MIN, now), trace }]);
    const fb = await addFiring(r, rule, { subject: { type: 'error_group', id: b } });
    const second = await processRuleFiring(dbs.worker, sender.sender, { organizationId: r.orgId, firingId: fb }, now);
    expect(second).toEqual({ outcome: 'attached', incidentId: first.incidentId });
    expect(await incidentsOf(r.orgId)).toHaveLength(1);
    const link = (await allLinks(r, first.incidentId!)).find((l) => l.refId === b)!;
    expect(link).toMatchObject({ reason: 'same_trace', correlator: 'same_trace' });
    expect((link.evidence as { events: Array<{ event_id: string }> }).events.map((e) => e.event_id)).toContain(bEv);
    expect((await allLinks(r, first.incidentId!)).some((l) => l.kind === 'rule_firing' && l.refId === fb)).toBe(true);
  });

  it('two groups of one trace processed concurrently in different workers end in the same incident (project advisory lock): no split incidents', async () => {
    const r = await crig('eng-conc'); const now = new Date(); const trace = hex32();
    const rule = await addRule(r, { scope: 'service' });
    const gs = [await group(r, { serviceId: r.svc.payments }), await group(r, { serviceId: r.svc.checkout }), await group(r, { serviceId: r.svc.db })];
    for (const g of gs) await events(r, g, [{ at: ago(10_000, now), trace }]);
    // the first group opens the incident (scope service: its own key), the other two correlate to it by trace
    const f0 = await addFiring(r, rule, { subject: { type: 'error_group', id: gs[0]! } });
    await processRuleFiring(dbs.worker, sender.sender, { organizationId: r.orgId, firingId: f0 }, now);
    const rest = await Promise.all(gs.slice(1).map(async (g) => processRuleFiring(dbs.worker, sender.sender, { organizationId: r.orgId, firingId: await addFiring(r, rule, { subject: { type: 'error_group', id: g } }) }, now)));
    expect(rest.map((x) => x.outcome)).toEqual(['attached', 'attached']);
    expect(await incidentsOf(r.orgId)).toHaveLength(1);
    expect((await allLinks(r)).filter((l) => l.kind === 'error_group')).toHaveLength(3);
  });
});

describe('tombstones and the one-active-link invariant', () => {
  it('a removed link is never re-added by the correlator, the engine or attachSubject; another candidate may still be chosen', async () => {
    const w = await traceWorld('tomb');
    expect((await corr(w.r, w.g, w.now)).kind).toBe('attached');
    const link = (await activeGroupLinks(w.r, w.g))[0]!;
    await ownerExec(w.r.orgId, sql`UPDATE incident_links SET removed_at = now(), removed_by = ${uuidv7()} WHERE id = ${link.id}`);
    for (let i = 0; i < 3; i++) expect((await corr(w.r, w.g, w.now)).kind).toBe('none'); // the only candidate is the tombstoned incident
    const rows = (await allLinks(w.r, w.inc)).filter((l) => l.refId === w.g);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.removedAt).not.toBeNull();
    const direct = await withTenant(dbs.worker, w.r.orgId, (tx) => attachSubject(tx, { id: w.inc, organizationId: w.r.orgId, projectId: w.r.projectId, environmentId: w.r.envId }, { kind: 'error_group', id: w.g }, 'same_trace', {}));
    expect(direct.outcome).toBe('tombstoned');
    // a second candidate incident with the same trace anchor IS chosen
    const inc2 = await openIncident(w.r, { at: ago(MIN, w.now), severity: 'low' });
    const a2 = await group(w.r, { serviceId: w.r.svc.db, lastSeenAt: ago(MIN, w.now) }); await linkGroup(w.r, inc2, a2); await events(w.r, a2, [{ at: ago(MIN, w.now), trace: w.trace }]);
    expect((await corr(w.r, w.g, w.now)).kind).toBe('attached');
    expect((await activeGroupLinks(w.r, w.g))[0]!.incidentId).toBe(inc2);
  });

  it('a group active in an open incident is not linked to a second one (active_elsewhere, names the incident); once the first is resolved it can be', async () => {
    const r = await crig('inv'); const now = new Date();
    const i1 = await openIncident(r, { at: ago(MIN, now), number: 1 }); const i2 = await openIncident(r, { at: ago(MIN, now), number: 2 });
    const g = await group(r);
    const target = (id: string) => ({ id, organizationId: r.orgId, projectId: r.projectId, environmentId: r.envId });
    const a = await withTenant(dbs.worker, r.orgId, (tx) => attachSubject(tx, target(i1), { kind: 'error_group', id: g }, 'same_trace', {}));
    expect(a.outcome).toBe('attached');
    const b = await withTenant(dbs.worker, r.orgId, (tx) => attachSubject(tx, target(i2), { kind: 'error_group', id: g }, 'dependency', {}));
    expect(b).toEqual({ outcome: 'active_elsewhere', otherIncidentId: i1, otherIncidentNumber: 1 });
    expect(await activeGroupLinks(r, g)).toHaveLength(1);
    await ownerExec(r.orgId, sql`UPDATE incidents SET status = 'resolved', resolved_at = now(), resolution_type = 'fixed', resolution_note = 'n' WHERE id = ${i1}`);
    const c = await withTenant(dbs.worker, r.orgId, (tx) => attachSubject(tx, target(i2), { kind: 'error_group', id: g }, 'dependency', {}));
    expect(c.outcome).toBe('attached');
  });

  it('20 concurrent attachSubject for the same subject and incident: exactly one active link and one timeline event', async () => {
    const r = await crig('inv-conc'); const now = new Date();
    const inc = await openIncident(r, { at: ago(MIN, now) }); const g = await group(r);
    const target = { id: inc, organizationId: r.orgId, projectId: r.projectId, environmentId: r.envId };
    const out = await Promise.all(Array.from({ length: 20 }, () => withTenant(dbs.worker, r.orgId, (tx) => attachSubject(tx, target, { kind: 'error_group', id: g }, 'same_trace', { n: 1 }))));
    expect(out.filter((o) => o.outcome === 'attached')).toHaveLength(1);
    expect(out.filter((o) => o.outcome === 'exists')).toHaveLength(19);
    expect(await activeGroupLinks(r, g)).toHaveLength(1);
    expect((await eventsOf(r.orgId, inc)).filter((e) => e.kind === 'link_attached')).toHaveLength(1);
  });

  it('20 concurrent attachSubject for one subject across TWO incidents: still exactly one active link overall', async () => {
    const r = await crig('inv-conc2'); const now = new Date();
    const incs = [await openIncident(r, { at: ago(MIN, now), number: 1 }), await openIncident(r, { at: ago(MIN, now), number: 2 })];
    const g = await group(r);
    const out = await Promise.all(Array.from({ length: 20 }, (_, i) => withTenant(dbs.worker, r.orgId, (tx) => attachSubject(tx, { id: incs[i % 2]!, organizationId: r.orgId, projectId: r.projectId, environmentId: r.envId }, { kind: 'error_group', id: g }, 'dependency', {}))));
    expect(out.filter((o) => o.outcome === 'attached')).toHaveLength(1);
    expect(await activeGroupLinks(r, g)).toHaveLength(1);
  });

  it('deployments are not subject to the group invariant: the same deployment links to several incidents', async () => {
    const r = await crig('inv-dep'); const now = new Date(); const dep = uuidv7();
    const i1 = await openIncident(r, { at: ago(MIN, now) }); const i2 = await openIncident(r, { at: ago(MIN, now) });
    for (const i of [i1, i2]) {
      const o = await withTenant(dbs.worker, r.orgId, (tx) => attachSubject(tx, { id: i, organizationId: r.orgId, projectId: r.projectId, environmentId: r.envId }, { kind: 'deployment', id: dep }, 'deployment_window', { deployment_id: dep }));
      expect(o.outcome).toBe('attached');
    }
  });
});

describe('correlate-error-group handler', () => {
  it('10 concurrent jobs for the same group produce exactly one link; redelivery is a no-op (already_linked)', async () => {
    const w = await traceWorld('h-conc');
    const out = await Promise.all(Array.from({ length: 10 }, () => corr(w.r, w.g, w.now)));
    expect(out.filter((o) => o.kind === 'attached')).toHaveLength(1);
    expect(out.filter((o) => o.kind === 'already_linked')).toHaveLength(9);
    expect(await activeGroupLinks(w.r, w.g)).toHaveLength(1);
    expect((await corr(w.r, w.g, w.now)).kind).toBe('already_linked');
  });

  it('deterministic replay: the decision is identical on two runs over the same snapshot (modulo ids and timestamps of the link row)', async () => {
    const w = await traceWorld('h-replay');
    const subject = (await withTenant(dbs.worker, w.r.orgId, (tx) => loadSubject(tx, w.r.orgId, w.g)))!;
    const d1 = await withTenant(dbs.worker, w.r.orgId, (tx) => correlateGroup(tx, subject, w.now));
    const d2 = await withTenant(dbs.worker, w.r.orgId, (tx) => correlateGroup(tx, subject, w.now));
    expect(d1).not.toBeNull();
    expect(d2).toEqual(d1);
  });

  it('poison cases: malformed payloads, extra fields, a group of another tenant, an unknown group (all PoisonError, nothing written)', async () => {
    const w = await traceWorld('h-poison'); const other = await traceWorld('h-poison-other');
    const bad: unknown[] = [null, 'x', [], {}, { organizationId: w.r.orgId }, { groupId: w.g }, { organizationId: 'nope', groupId: w.g }, { organizationId: w.r.orgId, groupId: w.g, extra: 1 }];
    for (const b of bad) await expect(runCorrelateErrorGroup(dbs.worker, b, w.now)).rejects.toBeInstanceOf(PoisonError);
    await expect(runCorrelateErrorGroup(dbs.worker, { organizationId: w.r.orgId, groupId: other.g }, w.now)).rejects.toBeInstanceOf(PoisonError);
    await expect(runCorrelateErrorGroup(dbs.worker, { organizationId: w.r.orgId, groupId: uuidv7() }, w.now)).rejects.toBeInstanceOf(PoisonError);
    expect(await activeGroupLinks(other.r, other.g)).toHaveLength(0);
    expect(await activeGroupLinks(w.r, w.g)).toHaveLength(0);
  });

  it('rollback: a failure after the link was written leaves no link, no event', async () => {
    const w = await traceWorld('h-rollback');
    await expect(withTenant(dbs.worker, w.r.orgId, async (tx) => {
      const subject = (await loadSubject(tx, w.r.orgId, w.g))!;
      expect((await correlateAndAttach(tx, subject, w.now)).kind).toBe('attached');
      throw new Error('boom after attach');
    })).rejects.toThrow('boom after attach');
    expect(await activeGroupLinks(w.r, w.g)).toHaveLength(0);
    expect((await eventsOf(w.r.orgId, w.inc)).filter((e) => e.kind === 'link_attached')).toHaveLength(0);
    expect((await corr(w.r, w.g, w.now)).kind).toBe('attached'); // the retry succeeds
  });

  it('constants: the fast-path singleton is 30 s and the sweep singleton 60 s', () => {
    expect(CORRELATE_SINGLETON_SECONDS).toBe(30);
    expect(SWEEP_SINGLETON_SECONDS).toBe(60);
  });
});

describe('correlation-sweep', () => {
  it('attaches a recent ungrouped group that shares a trace with an open incident, skips groups already linked, other environments, and quiet groups', async () => {
    const w = await traceWorld('sw-basic');
    const staging = await group(w.r, { serviceId: w.r.svc.checkout, environmentId: w.r.envId2 }); await events(w.r, staging, [{ at: ago(MIN, w.now), trace: w.trace, environmentId: w.r.envId2 }]);
    const quiet = await group(w.r, { serviceId: w.r.svc.db, lastSeenAt: ago(6 * MIN, w.now), firstSeenAt: ago(6 * MIN, w.now) }); await events(w.r, quiet, [{ at: ago(6 * MIN, w.now), trace: w.trace }]);
    const res = await runCorrelationSweep(dbs.worker, { organizationId: w.r.orgId, tickAt: w.now.toISOString() }, w.now);
    expect(res.attached).toBe(1);
    expect(await activeGroupLinks(w.r, w.g)).toHaveLength(1);
    expect(await activeGroupLinks(w.r, staging)).toHaveLength(0);
    expect(await activeGroupLinks(w.r, quiet)).toHaveLength(0);
    const again = await runCorrelationSweep(dbs.worker, { organizationId: w.r.orgId, tickAt: w.now.toISOString() }, w.now);
    expect(again.attached).toBe(0);
    expect(await activeGroupLinks(w.r, w.g)).toHaveLength(1);
  });

  it('is bounded: 230 ungrouped recent groups are considered 200 per run', async () => {
    const r = await crig('sw-bound'); const now = new Date();
    await openIncident(r, { at: ago(MIN, now) });
    await withTenant(dbs.worker, r.orgId, async (tx) => {
      await tx.insert(schema.errorGroups).values(Array.from({ length: 230 }, () => {
        const id = uuidv7();
        return { id, organizationId: r.orgId, projectId: r.projectId, environmentId: r.envId, serviceId: r.svc.checkout, fingerprint: id.replace(/-/g, ''), fpVersion: 'v1', type: 'E', title: 't', firstSeenAt: ago(MIN, now), lastSeenAt: ago(MIN, now), occurrenceCount: 1 };
      }));
    });
    const res = await runCorrelationSweep(dbs.worker, { organizationId: r.orgId }, now);
    expect(SWEEP_MAX_GROUPS).toBe(200);
    expect(res.considered).toBe(200);
    expect(res.attached).toBe(0);
  });

  it('is a no-op for an organization without open incidents and rejects malformed payloads', async () => {
    const r = await crig('sw-none'); const now = new Date();
    await group(r);
    expect((await runCorrelationSweep(dbs.worker, { organizationId: r.orgId }, now)).considered).toBe(0);
    for (const b of [null, {}, { organizationId: 5 }, { organizationId: r.orgId, extra: 1 }]) await expect(runCorrelationSweep(dbs.worker, b, now)).rejects.toBeInstanceOf(PoisonError);
  });

  it('the tick enqueues one job per organization with singleton key cs:{orgId} and a 60 s window; the real queue keeps ONE job per key', async () => {
    const r = await crig('sw-tick');
    await openIncident(r, { at: ago(MIN, new Date()) });
    const calls: Array<{ queue: string; data: Record<string, unknown>; opts: Record<string, unknown> }> = [];
    const spy = { send: async (_tx: unknown, q: { name: string }, data: object, opts: Record<string, unknown> = {}) => { calls.push({ queue: q.name, data: data as Record<string, unknown>, opts }); return 'x'; } };
    await correlationSweepTick.run({ db: dbs.worker, sender: spy as never, log: { log: () => undefined } as never });
    const mine = calls.filter((c) => c.data.organizationId === r.orgId);
    expect(mine).toHaveLength(1);
    expect(mine[0]!.queue).toBe(JOB_QUEUES.correlationSweep.name);
    expect(mine[0]!.opts).toEqual({ singletonKey: `cs:${r.orgId}`, singletonSeconds: 60, retentionSeconds: 300, deleteAfterSeconds: 3600 });
    expect(Object.keys(mine[0]!.data).sort()).toEqual(['organizationId', 'tickAt']);
    for (let i = 0; i < 3; i++) await sender.sender.send(null, JOB_QUEUES.correlationSweep, { organizationId: r.orgId, tickAt: new Date().toISOString() }, { singletonKey: `cs:${r.orgId}`, singletonSeconds: 60 });
    expect(await jobsOf(JOB_QUEUES.correlationSweep.name, r.orgId)).toHaveLength(1);
  });
});

describe('link-deployment consumer', () => {
  const payload = (r: CRig, o: Record<string, unknown> = {}) => ({
    organizationId: r.orgId, deploymentId: uuidv7(), projectId: r.projectId, environmentId: r.envId, serviceId: null, occurredAt: new Date().toISOString(), status: 'succeeded', release: 'v1.2.3', ...o,
  });

  it('links the deployment to open incidents opened in [occurredAt, occurredAt + 60 min] (inclusive), idempotently, with evidence', async () => {
    const r = await crig('ld-window'); const dep = new Date(Date.now() - 2 * 3600_000);
    const inWin = await openIncident(r, { at: new Date(dep.getTime() + 20 * MIN) });
    const edgeLo = await openIncident(r, { at: new Date(dep.getTime()) });
    const edgeHi = await openIncident(r, { at: new Date(dep.getTime() + DEPLOYMENT_LINK_WINDOW_S * 1000) });
    const before = await openIncident(r, { at: new Date(dep.getTime() - 1) });
    const after = await openIncident(r, { at: new Date(dep.getTime() + DEPLOYMENT_LINK_WINDOW_S * 1000 + 1) });
    const resolved = await openIncident(r, { at: new Date(dep.getTime() + MIN), status: 'resolved' });
    const p = payload(r, { occurredAt: dep.toISOString() });
    const res = await runLinkDeployment(dbs.worker, p);
    expect(res).toMatchObject({ incidents: 3, linked: 3, existing: 0 });
    for (const [inc, yes] of [[inWin, true], [edgeLo, true], [edgeHi, true], [before, false], [after, false], [resolved, false]] as const) {
      const links = (await allLinks(r, inc)).filter((l) => l.kind === 'deployment');
      expect(links, inc).toHaveLength(yes ? 1 : 0);
    }
    const l = (await allLinks(r, inWin)).find((x) => x.kind === 'deployment')!;
    expect(l).toMatchObject({ refId: p.deploymentId, reason: 'deployment_window', correlator: 'deployment_window', correlatorVersion: 1, addedByType: 'system' });
    expect(l.evidence).toEqual({ deployment_id: p.deploymentId, release: 'v1.2.3', status: 'succeeded', service_id: null, deployed_at: dep.toISOString(), incident_opened_at: new Date(dep.getTime() + 20 * MIN).toISOString(), delta_seconds: 1200 });
    const again = await runLinkDeployment(dbs.worker, p);
    expect(again).toMatchObject({ linked: 0, existing: 3 });
    expect((await allLinks(r)).filter((x) => x.kind === 'deployment')).toHaveLength(3);
  });

  it('a deployment of a service only links to incidents of that service (or whose active groups run it); a tombstoned deployment link stays removed', async () => {
    const r = await crig('ld-svc'); const dep = new Date(Date.now() - 3600_000);
    const own = await openIncident(r, { at: new Date(dep.getTime() + MIN), serviceId: r.svc.payments });
    const other = await openIncident(r, { at: new Date(dep.getTime() + MIN), serviceId: r.svc.checkout });
    const viaGroup = await openIncident(r, { at: new Date(dep.getTime() + MIN), serviceId: null });
    const g = await group(r, { serviceId: r.svc.payments }); await linkGroup(r, viaGroup, g);
    const p = payload(r, { occurredAt: dep.toISOString(), serviceId: r.svc.payments });
    expect(await runLinkDeployment(dbs.worker, p)).toMatchObject({ incidents: 2, linked: 2 });
    expect((await allLinks(r, other)).filter((l) => l.kind === 'deployment')).toHaveLength(0);
    expect((await allLinks(r, own)).filter((l) => l.kind === 'deployment')).toHaveLength(1);
    const link = (await allLinks(r, own)).find((l) => l.kind === 'deployment')!;
    await ownerExec(r.orgId, sql`UPDATE incident_links SET removed_at = now(), removed_by = ${uuidv7()} WHERE id = ${link.id}`);
    expect(await runLinkDeployment(dbs.worker, p)).toMatchObject({ linked: 0, tombstoned: 1, existing: 1 });
    expect((await allLinks(r, own)).filter((l) => l.kind === 'deployment' && l.removedAt === null)).toHaveLength(0);
  });

  it('poison: malformed payloads, an environment that is not of the project, an organization that does not own the ids', async () => {
    const r = await crig('ld-poison'); const o = await crig('ld-poison-other');
    for (const b of [null, {}, payload(r, { deploymentId: 'x' }), payload(r, { occurredAt: 'yesterday' }), payload(r, { status: '' }), payload(r, { serviceId: 5 }), { ...payload(r), organizationId: undefined }]) {
      await expect(runLinkDeployment(dbs.worker, b)).rejects.toBeInstanceOf(PoisonError);
    }
    await expect(runLinkDeployment(dbs.worker, payload(r, { environmentId: o.envId }))).rejects.toBeInstanceOf(PoisonError);
    await expect(runLinkDeployment(dbs.worker, { ...payload(r), organizationId: o.orgId })).rejects.toBeInstanceOf(PoisonError); // r's project is invisible under o's tenant
    const p2 = await otherProject(r);
    await expect(runLinkDeployment(dbs.worker, payload(r, { environmentId: p2.envId }))).rejects.toBeInstanceOf(PoisonError); // environment of ANOTHER project
  });
});

describe('performance on seeded data', () => {
  it('a correlation decision (C1 + C2 inputs) with 40 open incidents, 200 linked groups and 4000 events stays far below the 5 s p95 bound', async () => {
    const r = await crig('perf'); const now = new Date(); const trace = hex32();
    await edge(r, r.svc.checkout, r.svc.payments);
    const hot: string[] = [];
    for (let i = 0; i < 40; i++) {
      const inc = await openIncident(r, { at: ago((1 + (i % 20)) * MIN, now), severity: i % 3 === 0 ? 'critical' : 'high' });
      for (let k = 0; k < 5; k++) {
        const g = await group(r, { serviceId: k % 2 ? r.svc.payments : r.svc.db, lastSeenAt: ago((1 + k) * MIN, now), firstSeenAt: ago(30 * MIN, now) });
        await linkGroup(r, inc, g);
        await events(r, g, Array.from({ length: 20 }, (_, e) => ({ at: ago((e + 1) * 30_000, now), trace: e === 3 && i === 17 && k === 1 ? trace : hex32() })));
        hot.push(g);
      }
    }
    const g = await group(r, { serviceId: r.svc.checkout, firstSeenAt: ago(MIN, now) });
    await events(r, g, [{ at: ago(MIN, now), trace }, ...Array.from({ length: 49 }, () => ({ at: ago(2 * MIN, now), trace: hex32() }))]);
    const subject = (await withTenant(dbs.worker, r.orgId, (tx) => loadSubject(tx, r.orgId, g)))!;
    const samples: number[] = [];
    let decision;
    for (let i = 0; i < 15; i++) {
      const t0 = performance.now();
      decision = await withTenant(dbs.worker, r.orgId, (tx) => correlateGroup(tx, subject, now));
      samples.push(performance.now() - t0);
    }
    samples.sort((a, b) => a - b);
    const p95 = samples[Math.ceil(samples.length * 0.95) - 1]!;
    console.log(`correlation decision (40 incidents, 200 linked groups, 4000+50 events): median ${samples[7]!.toFixed(1)} ms, p95 ${p95.toFixed(1)} ms, max ${samples[samples.length - 1]!.toFixed(1)} ms`);
    expect(decision).toMatchObject({ reason: 'same_trace' });
    expect(p95).toBeLessThan(1000);
  }, 120_000);
});
