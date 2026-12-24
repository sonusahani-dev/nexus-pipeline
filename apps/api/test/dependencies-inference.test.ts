// Observed-edge inference (task 3.10, plan A4.5 / A4.7). Real PostgreSQL under RLS; the job runs as nexus_worker, events are inserted as nexus_worker.
import { afterAll, describe, expect, it } from 'vitest';
import { Logger } from '@nestjs/common';
import { withTenant } from '@nexus/database';
import { dbs, pools } from './helpers.js';
import { ownerQuery } from './catalog-util.js';
import { addEvents, depRig, edges, hex, minutesAgo, setRow } from './dependencies-util.js';
import {
  clampSince, edgeKey, inferProjectDependencies, mergeEvidence, planObservations, type ExistingEdge, type PeerBucket, type TraceFirstSeen,
} from '../src/modules/incidents/dependencies/inference.js';
import { effectiveDependencies, isEffective } from '../src/modules/incidents/dependencies/effective.js';
import { forEachDependencyTenant, inferHandler, inferSweep, pruneHandler, pruneSweep, runInference, runPrune } from '../src/modules/incidents/dependencies/jobs.js';
import { JOB_QUEUES, PoisonError, type JobContext, type JobSender } from '../src/modules/platform/index.js';

afterAll(async () => { await Promise.all(Object.values(pools).map((p) => p.end())); });

const run = (rig: { orgId: string; projectId: string }, sinceMinutesAgo = 30, until = new Date()) =>
  inferProjectDependencies(dbs.worker, { organizationId: rig.orgId, projectId: rig.projectId, since: minutesAgo(sinceMinutesAgo), until });
const effective = (rig: { orgId: string; projectId: string }) => withTenant(dbs.worker, rig.orgId, (tx) => effectiveDependencies(tx, rig.projectId));
const sorted = (a: string, b: string): [string, string] => (a < b ? [a, b] : [b, a]);

describe('peer.service attribute: directed observed edges', () => {
  it('creates a directed edge event service -> peer; counts distinct minutes; evidence has event ids only (no raw attribute text)', async () => {
    const rig = await depRig('inf-peer');
    const m0 = Math.floor(minutesAgo(10).getTime() / 60_000) * 60_000; // minute-aligned so the same-minute pair can never straddle a boundary
    await addEvents(rig, 'api', [{ at: new Date(m0 + 5_000), peer: 'payments' }, { at: new Date(m0 + 25_000), peer: 'payments' }, { at: new Date(m0 + 2 * 60_000 + 5_000), peer: 'payments' }, { at: new Date(m0 + 5 * 60_000 + 5_000), peer: 'payments' }]);
    const res = await run(rig);
    expect(res).toMatchObject({ skipped: null, services: 3, edgesWritten: 1, observationsCounted: 3 }); // two events in the same minute count once
    const e = await edges(rig);
    expect(e).toHaveLength(1);
    expect(e[0]).toMatchObject({ source_service_id: rig.svc.api, target_service_id: rig.svc.payments, directed: true, declared: false, observed_count: 3, observed_via: 'peer_service_attr', status: 'active' });
    expect(e[0]!.evidence).toHaveLength(3);
    for (const s of e[0]!.evidence) { expect(s.via).toBe('peer_service_attr'); expect(Object.keys(s).sort()).toEqual(['at', 'event_id', 'via']); }
    expect(JSON.stringify(e[0]!.evidence)).not.toContain('payments'); // no raw attribute text is stored
  });

  it('unknown peer names create nothing; a peer naming the service itself creates nothing; names are exact (case-sensitive)', async () => {
    const rig = await depRig('inf-unknown');
    await addEvents(rig, 'api', [{ at: minutesAgo(5), peer: 'does-not-exist' }, { at: minutesAgo(5), peer: 'api' }, { at: minutesAgo(4), peer: 'PAYMENTS' }, { at: minutesAgo(3), peer: "x'; DROP TABLE services;--" }]);
    expect(await run(rig)).toMatchObject({ edgesWritten: 0 });
    expect(await edges(rig)).toEqual([]);
  });

  it('a flood of 10,000 events in one minute counts as ONE observation', async () => {
    const rig = await depRig('inf-flood');
    const base = minutesAgo(6).getTime();
    await addEvents(rig, 'api', Array.from({ length: 10_000 }, (_, i) => ({ at: new Date(Math.floor(base / 60_000) * 60_000 + (i % 59_000)), peer: 'payments' })));
    await run(rig);
    const e = await edges(rig);
    expect(e).toHaveLength(1);
    expect(e[0]!.observed_count).toBe(1);
  });

  it('the opposite direction is a separate edge: nothing is inferred from the reverse', async () => {
    const rig = await depRig('inf-dir');
    await addEvents(rig, 'api', [{ at: minutesAgo(5), peer: 'payments' }]);
    await addEvents(rig, 'payments', [{ at: minutesAgo(5), peer: 'db' }]);
    await run(rig);
    const e = await edges(rig);
    expect(e.map((x) => [x.source_service_id, x.target_service_id, x.directed])).toEqual(
      [[rig.svc.api, rig.svc.payments, true], [rig.svc.payments, rig.svc.db, true]].sort((a, b) => `${a[0]}${a[1]}`.localeCompare(`${b[0]}${b[1]}`)));
  });
});

describe('trace co-occurrence: undirected canonical pairs', () => {
  it('a trace in two services creates ONE undirected edge, smaller id first, whichever service erred first; direction is never invented', async () => {
    const rig = await depRig('inf-co');
    const t1 = hex(); const t2 = hex();
    await addEvents(rig, 'api', [{ at: minutesAgo(9), trace: t1 }, { at: minutesAgo(5), trace: t2 }]);
    await addEvents(rig, 'payments', [{ at: minutesAgo(8), trace: t1 }, { at: minutesAgo(6), trace: t2 }]); // payments first in t2 (reverse order)
    await run(rig);
    const e = await edges(rig);
    const [lo, hi] = sorted(rig.svc.api!, rig.svc.payments!);
    expect(e).toHaveLength(1);
    expect(e[0]).toMatchObject({ source_service_id: lo, target_service_id: hi, directed: false, observed_count: 2, observed_via: 'trace_cooccurrence' });
    expect(e[0]!.evidence.map((s) => s.trace_id).sort()).toEqual([t1, t2].sort());
    expect((await effective(rig)).filter((x) => x.directed)).toEqual([]); // no directed edge appears anywhere
  });

  it('a trace that stays inside one service, uppercase/short/invalid trace ids and traces outside the window create nothing', async () => {
    const rig = await depRig('inf-co-none');
    const t = hex();
    await addEvents(rig, 'api', [{ at: minutesAgo(5), trace: t }, { at: minutesAgo(4), trace: t }, { at: minutesAgo(5), trace: 'short' }, { at: minutesAgo(5), trace: '<script>alert(1)</script>' }, { at: minutesAgo(120), trace: 'a'.repeat(32) }]);
    await addEvents(rig, 'payments', [{ at: minutesAgo(5), trace: 'short' }, { at: minutesAgo(5), trace: '<script>alert(1)</script>' }, { at: minutesAgo(119), trace: 'a'.repeat(32) }]);
    await run(rig);
    expect(await edges(rig)).toEqual([]);
  });

  it('three services in one trace give the three canonical pairs', async () => {
    const rig = await depRig('inf-co3');
    const t = hex();
    for (const [i, s] of ['api', 'payments', 'db'].entries()) await addEvents(rig, s, [{ at: minutesAgo(7 - i), trace: t }]);
    await run(rig);
    const e = await edges(rig);
    expect(e).toHaveLength(3);
    for (const x of e) { expect(x.directed).toBe(false); expect(x.source_service_id < x.target_service_id).toBe(true); expect(x.observed_count).toBe(1); }
  });

  it('upper-case hex trace ids are normalized and match across services', async () => {
    const rig = await depRig('inf-co-case');
    const t = hex();
    await addEvents(rig, 'api', [{ at: minutesAgo(5), trace: t.toUpperCase() }]);
    await addEvents(rig, 'payments', [{ at: minutesAgo(4), trace: t }]);
    await run(rig);
    expect((await edges(rig))[0]).toMatchObject({ observed_count: 1, directed: false });
  });
});

describe('effectiveness: 3 observations within 7 days; dismissed never; declared always', () => {
  const traceEvents = async (rig: Awaited<ReturnType<typeof depRig>>, n: number, startMinutesAgo = 20) => {
    for (let i = 0; i < n; i++) {
      const t = hex();
      await addEvents(rig, 'api', [{ at: minutesAgo(startMinutesAgo - i * 2), trace: t }]);
      await addEvents(rig, 'payments', [{ at: minutesAgo(startMinutesAgo - i * 2, 5), trace: t }]);
    }
  };

  it('boundary: 2 distinct traces are not effective, the 3rd makes the edge effective (separate runs, later events)', async () => {
    const rig = await depRig('eff-boundary');
    await traceEvents(rig, 2, 20);
    await run(rig, 60);
    expect((await edges(rig))[0]!.observed_count).toBe(2);
    expect(await effective(rig)).toEqual([]);
    const t = hex();
    await addEvents(rig, 'api', [{ at: minutesAgo(3), trace: t }]);
    await addEvents(rig, 'payments', [{ at: minutesAgo(3, 5), trace: t }]);
    await run(rig, 60);
    expect((await edges(rig))[0]!.observed_count).toBe(3);
    expect(await effective(rig)).toHaveLength(1);
  });

  it('7-day expiry: an observed edge with last observation older than 7 days is no longer effective; a declared one is', async () => {
    const rig = await depRig('eff-expiry');
    await traceEvents(rig, 3);
    await run(rig, 60);
    const [e] = await edges(rig);
    expect(await effective(rig)).toHaveLength(1);
    await setRow(rig.orgId, e!.id, "observed_last_at = now() - interval '7 days 1 minute', observed_first_at = now() - interval '8 days'");
    expect(await effective(rig)).toEqual([]);
    await setRow(rig.orgId, e!.id, "observed_last_at = now() - interval '6 days 23 hours'");
    expect(await effective(rig)).toHaveLength(1);
    await setRow(rig.orgId, e!.id, "observed_last_at = now() - interval '40 days', observed_first_at = now() - interval '41 days'");
    expect(await effective(rig)).toEqual([]);
  });

  it('declared edge is effective without any observation, and stays effective with an ancient observation', async () => {
    const rig = await depRig('eff-declared');
    await ownerQuery(rig.orgId, `INSERT INTO service_dependencies (id, organization_id, project_id, source_service_id, target_service_id, directed, declared, declared_by, declared_at) VALUES (gen_random_uuid(), $1,$2,$3,$4,true,true,gen_random_uuid(),now())`, [rig.orgId, rig.projectId, rig.svc.api, rig.svc.payments]);
    expect(await effective(rig)).toEqual([expect.objectContaining({ sourceServiceId: rig.svc.api, targetServiceId: rig.svc.payments, directed: true, declared: true })]);
    await ownerQuery(rig.orgId, `UPDATE service_dependencies SET observed_count = 1, observed_via = 'peer_service_attr', observed_first_at = now() - interval '90 days', observed_last_at = now() - interval '90 days' WHERE project_id = $1`, [rig.projectId]);
    expect(await effective(rig)).toHaveLength(1);
  });

  it('a dismissed observed edge keeps counting but never becomes effective until restored', async () => {
    const rig = await depRig('eff-dismissed');
    await traceEvents(rig, 2, 30);
    await run(rig, 60);
    const [e] = await edges(rig);
    await ownerQuery(rig.orgId, `UPDATE service_dependencies SET status = 'dismissed', dismissed_by = gen_random_uuid(), dismissed_at = now() WHERE id = $1`, [e!.id]);
    const t = hex();
    await addEvents(rig, 'api', [{ at: minutesAgo(3), trace: t }]);
    await addEvents(rig, 'payments', [{ at: minutesAgo(3, 5), trace: t }]);
    await run(rig, 60);
    const after = (await edges(rig))[0]!;
    expect(after).toMatchObject({ status: 'dismissed', observed_count: 3 }); // counters moved, state did not
    expect(await effective(rig)).toEqual([]);
    await ownerQuery(rig.orgId, `UPDATE service_dependencies SET status = 'active', dismissed_by = NULL, dismissed_at = NULL WHERE id = $1`, [e!.id]);
    expect(await effective(rig)).toHaveLength(1);
  });

  it('inference on an existing declared edge updates only observation columns (declared data untouched)', async () => {
    const rig = await depRig('eff-declared-obs');
    const by = (await ownerQuery(rig.orgId, `SELECT gen_random_uuid() AS u`)).rows[0].u as string;
    await ownerQuery(rig.orgId, `INSERT INTO service_dependencies (id, organization_id, project_id, source_service_id, target_service_id, directed, declared, declared_by, declared_at, declared_note) VALUES (gen_random_uuid(), $1,$2,$3,$4,true,true,$5,now(),'mine')`, [rig.orgId, rig.projectId, rig.svc.api, rig.svc.payments, by]);
    await addEvents(rig, 'api', [{ at: minutesAgo(5), peer: 'payments' }]);
    await run(rig);
    const e = await edges(rig);
    expect(e).toHaveLength(1);
    expect(e[0]).toMatchObject({ declared: true, observed_count: 1, status: 'active' });
    expect((await ownerQuery(rig.orgId, `SELECT declared_by, declared_note FROM service_dependencies WHERE project_id = $1`, [rig.projectId])).rows[0]).toEqual({ declared_by: by, declared_note: 'mine' });
  });
});

describe('idempotency and concurrency', () => {
  it('replaying the same window 100 times changes no row (peer and co-occurrence)', async () => {
    const rig = await depRig('idem');
    const tr = hex();
    await addEvents(rig, 'api', [{ at: minutesAgo(12), peer: 'payments' }, { at: minutesAgo(11), peer: 'payments' }, { at: minutesAgo(9), trace: tr }]);
    await addEvents(rig, 'payments', [{ at: minutesAgo(8), trace: tr }]);
    const until = new Date();
    await run(rig, 30, until);
    const snapshot = JSON.stringify(await edges(rig));
    expect(JSON.parse(snapshot)).toHaveLength(2);
    for (let i = 0; i < 100; i++) await run(rig, 30, until);
    expect(JSON.stringify(await edges(rig))).toBe(snapshot);
  });

  it('a later, overlapping window counts only what is new (partial minute and partial trace never double count)', async () => {
    const rig = await depRig('idem-overlap');
    const base = Math.floor(minutesAgo(10).getTime() / 60_000) * 60_000;
    await addEvents(rig, 'api', [{ at: new Date(base + 10_000), peer: 'payments' }]);
    await run(rig, 30);
    // another event inside the SAME minute, then a new minute: only the new minute counts
    await addEvents(rig, 'api', [{ at: new Date(base + 40_000), peer: 'payments' }, { at: new Date(base + 70_000), peer: 'payments' }]);
    await run(rig, 30);
    await run(rig, 30);
    expect((await edges(rig))[0]!.observed_count).toBe(2);
  });

  it('parallel jobs for one project: exactly one row per edge and counters equal a single run', async () => {
    const rig = await depRig('conc');
    const tr = hex();
    await addEvents(rig, 'api', [{ at: minutesAgo(12), peer: 'payments' }, { at: minutesAgo(9), peer: 'payments' }, { at: minutesAgo(8), trace: tr }]);
    await addEvents(rig, 'payments', [{ at: minutesAgo(7), trace: tr }]);
    const until = new Date();
    const results = await Promise.all(Array.from({ length: 6 }, () => run(rig, 30, until)));
    expect(results.filter((r) => r.skipped === null).length).toBeGreaterThanOrEqual(1);
    const e = await edges(rig);
    expect(e).toHaveLength(2);
    expect(e.find((x) => x.directed)!.observed_count).toBe(2);
    expect(e.find((x) => !x.directed)!.observed_count).toBe(1);
  });

  it('concurrent runs where the API inserts the same declared edge at the same time never lose either write', async () => {
    const rig = await depRig('conc-declare');
    await addEvents(rig, 'api', [{ at: minutesAgo(5), peer: 'payments' }]);
    const [a, b] = await Promise.all([
      run(rig),
      ownerQuery(rig.orgId, `INSERT INTO service_dependencies (id, organization_id, project_id, source_service_id, target_service_id, directed, declared, declared_by, declared_at) VALUES (gen_random_uuid(), $1,$2,$3,$4,true,true,gen_random_uuid(),now()) ON CONFLICT DO NOTHING`, [rig.orgId, rig.projectId, rig.svc.api, rig.svc.payments]),
    ]);
    expect(a.skipped).toBeNull();
    expect(b).toBeDefined();
    const e = await edges(rig);
    expect(e).toHaveLength(1);
    expect(e[0]!.observed_count).toBeGreaterThanOrEqual(1);
  });
});

describe('bounds', () => {
  it('co-occurrence is capped at 100 distinct traces per run; the remainder is counted by the next run (oldest first)', async () => {
    const rig = await depRig('bound-traces');
    const n = 130;
    const base = minutesAgo(50).getTime();
    for (let i = 0; i < n; i++) {
      const t = hex();
      await addEvents(rig, 'api', [{ at: new Date(base + i * 10_000), trace: t }]);
      await addEvents(rig, 'payments', [{ at: new Date(base + i * 10_000 + 1000), trace: t }]);
    }
    await run(rig, 120);
    expect((await edges(rig))[0]!.observed_count).toBe(100);
    await run(rig, 120);
    expect((await edges(rig))[0]!.observed_count).toBe(n);
    expect((await edges(rig))[0]!.evidence).toHaveLength(5);
  }, 120_000);

  it('large synthetic data: 20,000 events over 5 services is processed within a bounded time and bounded rows', async () => {
    const rig = await depRig('bound-large', ['s1', 's2', 's3', 's4', 's5']);
    for (const s of ['s1', 's2', 's3', 's4', 's5']) {
      await addEvents(rig, s, Array.from({ length: 4000 }, (_, i) => ({ at: minutesAgo(1 + (i % 9), i % 50), trace: hex(8), peer: i % 7 === 0 ? 's' + (1 + (i % 5)) : undefined })));
    }
    const t0 = Date.now();
    const res = await run(rig, 15);
    expect(Date.now() - t0).toBeLessThan(15_000);
    const e = await edges(rig);
    expect(e.length).toBeLessThanOrEqual(5 * 4 + 10); // at most the directed pairs plus the undirected pairs
    expect(res.edgesWritten).toBe(e.length);
    for (const x of e) expect(x.evidence.length).toBeLessThanOrEqual(5);
  }, 120_000);

  it('the window is clamped: a requested lookback of 10 years reads at most 24 hours, a window in the future reads nothing', async () => {
    const until = new Date('2026-06-01T00:00:00Z');
    expect(clampSince(new Date('2016-01-01T00:00:00Z'), until).toISOString()).toBe('2026-05-31T00:00:00.000Z');
    expect(clampSince(new Date('2030-01-01T00:00:00Z'), until).toISOString()).toBe(until.toISOString());
    const rig = await depRig('bound-future');
    await addEvents(rig, 'api', [{ at: minutesAgo(5), peer: 'payments' }]);
    const res = await inferProjectDependencies(dbs.worker, { organizationId: rig.orgId, projectId: rig.projectId, since: new Date(Date.now() + 3_600_000), until: new Date() });
    expect(res.edgesWritten).toBe(0);
  });

  it('a project with fewer than two services is a no-op', async () => {
    const rig = await depRig('bound-one', ['only']);
    expect(await run(rig)).toMatchObject({ services: 1, edgesWritten: 0 });
  });
});

describe('tenant isolation', () => {
  it('tenant B events (same service names, same trace ids, peer.service) never create or change edges in tenant A', async () => {
    const a = await depRig('iso-a');
    const b = await depRig('iso-b');
    const tr = hex();
    for (const s of ['api', 'payments']) await addEvents(b, s, [{ at: minutesAgo(5), trace: tr, peer: s === 'api' ? 'payments' : 'db' }]);
    await addEvents(a, 'api', [{ at: minutesAgo(5), trace: tr }]); // same trace id, only one service in A
    await run(a);
    expect(await edges(a)).toEqual([]);
    await run(b);
    expect((await edges(b)).length).toBeGreaterThan(0);
    expect(await edges(a)).toEqual([]);
    // the edge rows of B reference only B's services
    for (const e of await edges(b)) { expect(Object.values(b.svc)).toContain(e.source_service_id); expect(Object.values(b.svc)).toContain(e.target_service_id); }
  });

  it('a peer.service value naming a service that exists only in another organization creates nothing', async () => {
    const a = await depRig('iso-peer-a', ['api', 'web']);
    await depRig('iso-peer-b', ['api', 'ledger']);
    await addEvents(a, 'api', [{ at: minutesAgo(5), peer: 'ledger' }]);
    await run(a);
    expect(await edges(a)).toEqual([]);
  });

  it('a job whose payload names another project of the SAME organization cannot see foreign project events', async () => {
    const rig = await depRig('iso-proj');
    await addEvents(rig, 'api', [{ at: minutesAgo(5), peer: 'payments' }]);
    const other = '00000000-0000-4000-8000-000000000001';
    const res = await inferProjectDependencies(dbs.worker, { organizationId: rig.orgId, projectId: other, since: minutesAgo(30), until: new Date() });
    expect(res.services).toBe(0);
    expect(await edges(rig)).toEqual([]);
  });
});

describe('job handlers, sweeps and pruning', () => {
  const ctxWith = (sent: Array<{ queue: string; data: Record<string, unknown>; opts: Record<string, unknown> | undefined }>): JobContext => {
    const sender: JobSender = { send: async (_tx, queue, data, opts) => { sent.push({ queue: queue.name, data: data as Record<string, unknown>, opts: opts as Record<string, unknown> | undefined }); return 'job'; } };
    return { db: dbs.worker, log: new Logger('test'), sender };
  };

  it('handler: invalid payloads and unknown/foreign organizations are PoisonError (dead-letter, no retry)', async () => {
    const ctx = ctxWith([]);
    for (const bad of [{}, { organizationId: 'nope' }, { organizationId: '00000000-0000-4000-8000-000000000009', extra: 1 }, null, 'x']) {
      await expect(inferHandler.handle(bad, ctx, { id: 'j' }), JSON.stringify(bad)).rejects.toBeInstanceOf(PoisonError);
      await expect(pruneHandler.handle(bad, ctx, { id: 'j' }), JSON.stringify(bad)).rejects.toBeInstanceOf(PoisonError);
    }
    await expect(inferHandler.handle({ organizationId: '00000000-0000-4000-8000-000000000009' }, ctx, { id: 'j' })).rejects.toBeInstanceOf(PoisonError);
    await expect(pruneHandler.handle({ organizationId: '00000000-0000-4000-8000-000000000009' }, ctx, { id: 'j' })).rejects.toBeInstanceOf(PoisonError);
  });

  it('handler: infers for every eligible project of the organization; queues are the plan queues', async () => {
    expect(inferHandler.queue).toBe(JOB_QUEUES.inferServiceDependencies);
    expect(pruneHandler.queue).toBe(JOB_QUEUES.pruneServiceDependencies);
    const rig = await depRig('job-infer');
    await addEvents(rig, 'api', [{ at: minutesAgo(3), peer: 'payments' }]);
    await inferHandler.handle({ organizationId: rig.orgId }, ctxWith([]), { id: 'j' });
    expect(await edges(rig)).toHaveLength(1);
    const results = await runInference(dbs.worker, { organizationId: rig.orgId });
    expect(results).toHaveLength(1);
    expect(await edges(rig).then((e) => e[0]!.observed_count)).toBe(1); // replay: unchanged
  });

  it('prune deletes undeclared rows older than 30 days and keeps declared, recent and dismissed-recent rows', async () => {
    const rig = await depRig('job-prune', ['a', 'b', 'c', 'd']);
    const ins = (src: string, tgt: string, extra: string, daysAgo: number) => ownerQuery(rig.orgId, `INSERT INTO service_dependencies (id, organization_id, project_id, source_service_id, target_service_id, directed, observed_count, observed_first_at, observed_last_at, observed_via ${extra ? ', declared, declared_by, declared_at' : ''})
      VALUES (gen_random_uuid(), $1,$2,$3,$4,true,5, now() - make_interval(days => $5 + 1), now() - make_interval(days => $5), 'peer_service_attr' ${extra ? ', true, gen_random_uuid(), now()' : ''})`, [rig.orgId, rig.projectId, rig.svc[src], rig.svc[tgt], daysAgo]);
    await ins('a', 'b', '', 31);        // stale undeclared -> deleted
    await ins('b', 'c', 'declared', 90); // stale but declared -> kept
    await ins('c', 'd', '', 29);        // recent -> kept
    await ins('d', 'a', '', 400);       // ancient undeclared -> deleted
    expect(await runPrune(dbs.worker, { organizationId: rig.orgId })).toBe(2);
    expect((await edges(rig)).map((e) => [e.source_service_id, e.target_service_id]).sort()).toEqual([[rig.svc.b, rig.svc.c], [rig.svc.c, rig.svc.d]].sort());
    await pruneHandler.handle({ organizationId: rig.orgId }, ctxWith([]), { id: 'j' });
    expect(await edges(rig)).toHaveLength(2);
  });

  it('sweeps enqueue one job per eligible organization with singleton keys; ineligible organizations get none', async () => {
    const eligible = await depRig('sweep-yes');
    const ineligible = await depRig('sweep-no', ['solo']);
    const sent: Array<{ queue: string; data: Record<string, unknown>; opts: Record<string, unknown> | undefined }> = [];
    await inferSweep.run(ctxWith(sent));
    const mine = sent.filter((s) => s.data.organizationId === eligible.orgId);
    expect(mine).toHaveLength(1);
    expect(mine[0]).toMatchObject({ queue: 'infer-service-dependencies', opts: { singletonKey: `infer-deps:${eligible.orgId}`, singletonSeconds: expect.any(Number) } });
    expect(Object.keys(mine[0]!.data).sort()).toEqual(['organizationId', 'since']);
    expect(sent.some((s) => s.data.organizationId === ineligible.orgId)).toBe(false);
    const sent2: typeof sent = [];
    await pruneSweep.run(ctxWith(sent2));
    expect(sent2.filter((s) => s.data.organizationId === eligible.orgId)).toEqual([expect.objectContaining({ queue: 'prune-service-dependencies', data: { organizationId: eligible.orgId } })]);
    let n = 0;
    await forEachDependencyTenant(dbs.worker, async () => { n++; });
    expect(n).toBeGreaterThanOrEqual(1);
  });
});

describe('pure planning and predicates', () => {
  const S = [{ id: 'a0000000-0000-4000-8000-000000000001', name: 'a' }, { id: 'b0000000-0000-4000-8000-000000000002', name: 'b' }];
  const none = new Map<string, ExistingEdge>();
  const peer = (bucket: number, over: Partial<PeerBucket> = {}): PeerBucket => ({ sourceServiceId: S[0]!.id, peerName: 'b', bucket, firstAt: new Date(bucket * 60_000 + 1000), lastAt: new Date(bucket * 60_000 + 30_000), eventId: 'e' + bucket, ...over });

  it('planObservations is deterministic: input order does not matter', () => {
    const peers = [peer(5), peer(7), peer(6)];
    const traces: TraceFirstSeen[] = [{ serviceId: S[0]!.id, traceId: 'a'.repeat(16), firstAt: new Date(1000), eventId: 'x' }, { serviceId: S[1]!.id, traceId: 'a'.repeat(16), firstAt: new Date(2000), eventId: 'y' }];
    const one = planObservations({ services: S, peers, traces, existing: none });
    const two = planObservations({ services: [...S].reverse(), peers: [...peers].reverse(), traces: [...traces].reverse(), existing: none });
    expect(JSON.stringify(two)).toBe(JSON.stringify(one));
    expect(one.map((d) => [d.directed, d.count])).toEqual([[true, 3], [false, 1]]); // ordered by edge key
  });

  it('watermark: buckets at or before the watermark minute are skipped, later ones counted; co-occurrence needs a strictly later time', () => {
    const existing = new Map<string, ExistingEdge>([[edgeKey(S[0]!.id, S[1]!.id, true), { sourceServiceId: S[0]!.id, targetServiceId: S[1]!.id, directed: true, observedLastAt: new Date(6 * 60_000 + 30_000), observedFirstAt: null, observedCount: 2, evidence: [] }]]);
    const d = planObservations({ services: S, peers: [peer(5), peer(6), peer(7)], traces: [], existing });
    expect(d).toHaveLength(1);
    expect(d[0]!.count).toBe(1);
    const t = (svc: number, ms: number): TraceFirstSeen => ({ serviceId: S[svc]!.id, traceId: 'b'.repeat(16), firstAt: new Date(ms), eventId: 'e' });
    const co = new Map<string, ExistingEdge>([[edgeKey(S[0]!.id, S[1]!.id, false), { sourceServiceId: S[0]!.id, targetServiceId: S[1]!.id, directed: false, observedLastAt: new Date(2000), observedFirstAt: null, observedCount: 1, evidence: [] }]]);
    expect(planObservations({ services: S, peers: [], traces: [t(0, 1000), t(1, 2000)], existing: co })).toEqual([]);
    expect(planObservations({ services: S, peers: [], traces: [t(0, 1000), t(1, 2001)], existing: co })).toHaveLength(1);
  });

  it('mergeEvidence keeps the newest 5 without duplicates', () => {
    const s = (i: number) => ({ via: 'peer_service_attr' as const, event_id: `e${i}`, at: new Date(i * 1000).toISOString() });
    const merged = mergeEvidence([s(1), s(2), s(3)], [s(3), s(4), s(5), s(6), s(7)]);
    expect(merged.map((x) => x.event_id)).toEqual(['e3', 'e4', 'e5', 'e6', 'e7']);
  });

  it('isEffective boundaries: 2 vs 3 observations, 7 days, dismissed, declared', () => {
    const now = new Date('2026-06-10T00:00:00Z');
    const e = (over: Partial<Parameters<typeof isEffective>[0]> = {}) => isEffective({ status: 'active', declared: false, observedCount: 3, observedLastAt: new Date(now.getTime() - 3600_000), ...over }, now);
    expect(e()).toBe(true);
    expect(e({ observedCount: 2 })).toBe(false);
    expect(e({ observedLastAt: new Date(now.getTime() - 7 * 86_400_000) })).toBe(false); // exactly 7 days: not newer than the cutoff
    expect(e({ observedLastAt: new Date(now.getTime() - 7 * 86_400_000 + 1) })).toBe(true);
    expect(e({ observedLastAt: null })).toBe(false);
    expect(e({ status: 'dismissed' })).toBe(false);
    expect(e({ status: 'dismissed', declared: true })).toBe(false);
    expect(e({ declared: true, observedCount: 0, observedLastAt: null })).toBe(true);
    expect(e({ declared: true, observedLastAt: new Date(0) })).toBe(true);
  });
});
