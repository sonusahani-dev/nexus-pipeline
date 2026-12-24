// Task 3.12: DeploymentCorrelator (suspects, regression-since-deploy marker) and the impact query against hand-computed fixtures. Rows are seeded through the owner
// role under tenant context (RLS stays on); the code under test runs as nexus_app / nexus_worker inside withTenant. Unique tenants per test.
import { afterAll, describe, expect, it } from 'vitest';
import { createPool, makeDb, requireEnv, schema, withTenant } from '@nexus/database';
import { uuidv7 } from '@nexus/shared';
import { dbs, pools, tenant } from './helpers.js';
import { ownerQuery } from './catalog-util.js';
import { DeploymentCorrelator, computeImpact } from '../src/modules/deployments/index.js';
import type { Tenant } from './fast-path-util.js';

const appPool = createPool(requireEnv('DATABASE_URL_APP'), { max: 3 });
const appDb = makeDb(appPool);
afterAll(async () => { await appPool.end(); await Promise.all(Object.values(pools).map((p) => p.end())); });

const correlator = new DeploymentCorrelator();
const MIN = 60_000;
/** A fixed instant a few hours back: inside the provisioned error_events partitions and inside the 30-day retention. */
const T = new Date(Date.now() - 3 * 3_600_000);
const at = (offsetMin: number, base: Date = T) => new Date(base.getTime() + offsetMin * MIN);

async function svc(t: Tenant, name: string): Promise<string> {
  const id = uuidv7();
  await ownerQuery(t.organizationId, `INSERT INTO services (id, organization_id, project_id, name, technology) VALUES ($1,$2,$3,$4,'nodejs')`, [id, t.organizationId, t.projectId, name]);
  return id;
}
async function env(t: Tenant, name: 'staging' | 'development'): Promise<string> {
  const id = uuidv7();
  await ownerQuery(t.organizationId, `INSERT INTO environments (id, organization_id, project_id, name) VALUES ($1,$2,$3,$4)`, [id, t.organizationId, t.projectId, name]);
  return id;
}
interface D { id: string; occurredAt: Date }
async function dep(t: Tenant, o: { release: string; occurredAt: Date; serviceId?: string | null; environmentId?: string; status?: string; previousRelease?: string | null }): Promise<D> {
  const id = uuidv7();
  await ownerQuery(t.organizationId, `INSERT INTO deployments (id, organization_id, project_id, environment_id, service_id, event_id, release, status, previous_release, occurred_at, received_at)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,now())`, [id, t.organizationId, t.projectId, o.environmentId ?? t.environmentId, o.serviceId ?? null, uuidv7(), o.release, o.status ?? 'succeeded', o.previousRelease ?? null, o.occurredAt]);
  return { id, occurredAt: o.occurredAt };
}
async function group(t: Tenant, o: { serviceId: string; environmentId?: string; firstSeenAt: Date; lastSeenAt?: Date; firstRelease?: string | null; lastRelease?: string | null; regressedAt?: Date | null }): Promise<string> {
  const id = uuidv7();
  await ownerQuery(t.organizationId, `INSERT INTO error_groups (id, organization_id, project_id, environment_id, service_id, fingerprint, fp_version, type, title, first_seen_at, last_seen_at, first_seen_release, last_seen_release, regressed_at)
    VALUES ($1,$2,$3,$4,$5,$6,'v1','Err','boom',$7,$8,$9,$10,$11)`, [id, t.organizationId, t.projectId, o.environmentId ?? t.environmentId, o.serviceId, `fp-${id}`, o.firstSeenAt, o.lastSeenAt ?? o.firstSeenAt, o.firstRelease ?? null, o.lastRelease ?? null, o.regressedAt ?? null]);
  return id;
}
async function ev(t: Tenant, o: { serviceId: string; groupId: string; occurredAt: Date; severity?: string; release?: string | null; environmentId?: string }): Promise<void> {
  await ownerQuery(t.organizationId, `INSERT INTO error_events (id, organization_id, project_id, environment_id, service_id, group_id, event_id, ingest_request_id, occurred_at, received_at, severity, type, message, release)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,now(),$10,'Err','m',$11)`, [uuidv7(), t.organizationId, t.projectId, o.environmentId ?? t.environmentId, o.serviceId, o.groupId, uuidv7(), uuidv7(), o.occurredAt, o.severity ?? 'error', o.release ?? null]);
}
const asApp = <R>(t: Tenant, fn: Parameters<typeof withTenant<R>>[2]) => withTenant(appDb, t.organizationId, fn);

describe('impact (hand-computed fixture)', () => {
  it('reproduces the fixture: before/after counts, release counts, per-service counts, new and regressed groups; excludes other service, other environment, outside windows and warn events', async () => {
    const t = await tenant('dep-impact');
    const A = await svc(t, 'svc-a'); const B = await svc(t, 'svc-b');
    const stg = await env(t, 'staging');
    const d = await dep(t, { release: 'v2', previousRelease: 'v1', occurredAt: T, serviceId: A });
    const g0 = await group(t, { serviceId: A, firstSeenAt: at(-600), lastSeenAt: at(20), firstRelease: 'v0', lastRelease: 'v1' });
    const gNew = await group(t, { serviceId: A, firstSeenAt: at(3), lastSeenAt: at(10), firstRelease: 'v2', lastRelease: 'v2' });
    const gLate = await group(t, { serviceId: A, firstSeenAt: at(120), firstRelease: 'v2', lastRelease: 'v2' });             // first seen 2 h later: excluded
    const gOtherSvc = await group(t, { serviceId: B, firstSeenAt: at(4), firstRelease: 'v2', lastRelease: 'v2' });           // another service: excluded when service is set
    const gOtherRel = await group(t, { serviceId: A, firstSeenAt: at(5), firstRelease: 'v1', lastRelease: 'v1' });           // new but not in this release
    const gOtherEnv = await group(t, { serviceId: A, environmentId: stg, firstSeenAt: at(4), firstRelease: 'v2', lastRelease: 'v2' });
    const gReg = await group(t, { serviceId: A, firstSeenAt: at(-900), lastSeenAt: at(10), firstRelease: 'v0', lastRelease: 'v2', regressedAt: at(10) });
    // events of service A in production
    for (const m of [-10, -2]) await ev(t, { serviceId: A, groupId: g0, occurredAt: at(m), release: 'v1' });                  // before: 2
    for (const m of [3, 5, 10]) await ev(t, { serviceId: A, groupId: gNew, occurredAt: at(m), release: 'v2' });               // after on release: 3
    for (const m of [4, 20]) await ev(t, { serviceId: A, groupId: g0, occurredAt: at(m), release: 'v1', severity: 'fatal' });  // after on previous release: 2 (fatal counts)
    await ev(t, { serviceId: A, groupId: g0, occurredAt: at(6), severity: 'warn', release: 'v2' });                          // warn: excluded
    await ev(t, { serviceId: A, groupId: g0, occurredAt: at(31), release: 'v2' });                                           // after the window: excluded
    await ev(t, { serviceId: A, groupId: g0, occurredAt: at(-31), release: 'v1' });                                          // before the window: excluded
    await ev(t, { serviceId: A, groupId: gOtherEnv, occurredAt: at(5), release: 'v2', environmentId: stg });                 // other environment: excluded
    // service B (same environment): counted only for a service-less deployment
    await ev(t, { serviceId: B, groupId: gOtherSvc, occurredAt: at(-5) });
    await ev(t, { serviceId: B, groupId: gOtherSvc, occurredAt: at(5), release: 'v2' });
    void gLate; void gOtherRel; void gReg;

    const imp = await asApp(t, (tx) => computeImpact(tx, { id: d.id, projectId: t.projectId, environmentId: t.environmentId, serviceId: A, release: 'v2', previousRelease: 'v1', occurredAt: T }, 30));
    expect(imp).toMatchObject({ deploymentId: d.id, windowMinutes: 30, eventsExpired: false, errorBefore: 2, errorAfter: 5, errorAfterOnRelease: 3, errorAfterOnPreviousRelease: 2,
      byService: [{ serviceId: A, service: 'svc-a', before: 2, after: 5 }], note: 'Association by time and release, not causation.' });
    expect(imp.windows.before).toEqual({ from: at(-30).toISOString(), to: T.toISOString() });
    expect(imp.windows.after).toEqual({ from: T.toISOString(), to: at(30).toISOString() });
    expect(imp.windows.afterComplete).toBe(true);
    expect(imp.newGroups.map((g) => g.id).sort()).toEqual([gNew].sort());
    expect(imp.newGroups[0]).toMatchObject({ service: 'svc-a', firstSeenAt: at(3).toISOString(), occurrenceCount: 0 });
    expect(imp.regressedGroups.map((g) => g.id)).toEqual([gReg]);
    // without a service filter: service B joins both counts and groups, ordering is by service name
    const all = await asApp(t, (tx) => computeImpact(tx, { id: d.id, projectId: t.projectId, environmentId: t.environmentId, serviceId: null, release: 'v2', previousRelease: 'v1', occurredAt: T }, 30));
    expect(all).toMatchObject({ errorBefore: 3, errorAfter: 6, errorAfterOnRelease: 4, errorAfterOnPreviousRelease: 2, byService: [{ service: 'svc-a', before: 2, after: 5 }, { service: 'svc-b', before: 1, after: 1 }] });
    expect(all.newGroups.map((g) => g.id).sort()).toEqual([gNew, gOtherSvc].sort());
    // a wider window picks up the late group; a narrower one drops events (5 min, inclusive end: the events at minutes 3, 4 and 5; before: minute -2)
    const wide = await asApp(t, (tx) => computeImpact(tx, { id: d.id, projectId: t.projectId, environmentId: t.environmentId, serviceId: A, release: 'v2', previousRelease: 'v1', occurredAt: T }, 120));
    expect(wide.newGroups.map((g) => g.id).sort()).toEqual([gNew, gLate].sort());
    const narrow = await asApp(t, (tx) => computeImpact(tx, { id: d.id, projectId: t.projectId, environmentId: t.environmentId, serviceId: A, release: 'v2', previousRelease: 'v1', occurredAt: T }, 5));
    expect(narrow).toMatchObject({ errorBefore: 1, errorAfter: 3 });
  });

  it('is deterministic (same output twice), does not write, and flags a deployment older than the event retention (counts null, group-level data kept)', async () => {
    const t = await tenant('dep-impact-old');
    const A = await svc(t, 'svc-a');
    const old = new Date(Date.now() - 40 * 86_400_000);
    const d = await dep(t, { release: 'v1', occurredAt: old, serviceId: A });
    const g = await group(t, { serviceId: A, firstSeenAt: at(5, old), firstRelease: 'v1', lastRelease: 'v1' });
    const run = () => asApp(t, (tx) => computeImpact(tx, { id: d.id, projectId: t.projectId, environmentId: t.environmentId, serviceId: A, release: 'v1', previousRelease: null, occurredAt: old }, 30));
    const [x, y] = [await run(), await run()];
    expect(x).toEqual(y);
    expect(x).toMatchObject({ eventsExpired: true, errorBefore: null, errorAfter: null, errorAfterOnRelease: null, byService: null });
    expect(x.newGroups.map((r) => r.id)).toEqual([g]);
    const cnt = await ownerQuery(t.organizationId, 'SELECT count(*)::int AS n FROM deployments');
    expect(cnt.rows[0].n).toBe(1);
  });

  it('a very recent deployment reports the after window as incomplete', async () => {
    const t = await tenant('dep-impact-recent');
    const A = await svc(t, 'svc-a');
    const recent = new Date(Date.now() - 2 * MIN);
    const d = await dep(t, { release: 'v1', occurredAt: recent, serviceId: A });
    const imp = await asApp(t, (tx) => computeImpact(tx, { id: d.id, projectId: t.projectId, environmentId: t.environmentId, serviceId: A, release: 'v1', previousRelease: null, occurredAt: recent }, 30));
    expect(imp.windows.afterComplete).toBe(false);
    expect(imp).toMatchObject({ errorBefore: 0, errorAfter: 0, byService: [] });
  });
});

describe('regression-since-deploy marker (introducedBy)', () => {
  it('a group first seen 5 min after the deployment has the marker; 90 min after has none; before the deployment none; another environment none', async () => {
    const t = await tenant('dep-marker');
    const A = await svc(t, 'svc-a');
    const stg = await env(t, 'staging');
    const d = await dep(t, { release: 'v9', occurredAt: T, serviceId: A });
    const near = await group(t, { serviceId: A, firstSeenAt: at(5), firstRelease: 'v9' });
    const edge = await group(t, { serviceId: A, firstSeenAt: at(60), firstRelease: 'v9' });
    const far = await group(t, { serviceId: A, firstSeenAt: at(90), firstRelease: 'v9' });
    const before = await group(t, { serviceId: A, firstSeenAt: at(-1), firstRelease: 'v9' });
    const otherRel = await group(t, { serviceId: A, firstSeenAt: at(5), firstRelease: 'v8' });
    const noRel = await group(t, { serviceId: A, firstSeenAt: at(5), firstRelease: null });
    const otherEnv = await group(t, { serviceId: A, environmentId: stg, firstSeenAt: at(5), firstRelease: 'v9' });
    const refs = [near, edge, far, before, otherRel, noRel].map((id, i) => ({ groupId: id, projectId: t.projectId, environmentId: t.environmentId, firstSeenRelease: [ 'v9', 'v9', 'v9', 'v9', 'v8', null ][i]!, firstSeenAt: [at(5), at(60), at(90), at(-1), at(5), at(5)][i]! }));
    refs.push({ groupId: otherEnv, projectId: t.projectId, environmentId: stg, firstSeenRelease: 'v9', firstSeenAt: at(5) });
    const m = await asApp(t, (tx) => correlator.introducedBy(tx, refs));
    expect([...m.keys()].sort()).toEqual([near, edge].sort());
    expect(m.get(near)).toEqual({ deploymentId: d.id, release: 'v9', occurredAt: T.toISOString(), minutesBefore: 5 });
    expect(m.get(edge)!.minutesBefore).toBe(60);
  });

  it('the EARLIEST deployment with the release wins, and a late-arriving deployment event makes the marker appear on the next read', async () => {
    const t = await tenant('dep-marker-late');
    const A = await svc(t, 'svc-a');
    const g = await group(t, { serviceId: A, firstSeenAt: at(30), firstRelease: 'v7' });
    const ref = [{ groupId: g, projectId: t.projectId, environmentId: t.environmentId, firstSeenRelease: 'v7', firstSeenAt: at(30) }];
    expect((await asApp(t, (tx) => correlator.introducedBy(tx, ref))).size).toBe(0);
    const late = await dep(t, { release: 'v7', occurredAt: at(10), serviceId: A });          // arrives after the error group exists
    expect((await asApp(t, (tx) => correlator.introducedBy(tx, ref))).get(g)).toMatchObject({ deploymentId: late.id, minutesBefore: 20 });
    const earlier = await dep(t, { release: 'v7', occurredAt: at(5), serviceId: null });
    const after = await dep(t, { release: 'v7', occurredAt: at(40), serviceId: A });          // after the group: never a candidate
    void after;
    expect((await asApp(t, (tx) => correlator.introducedBy(tx, ref))).get(g)).toMatchObject({ deploymentId: earlier.id, minutesBefore: 25 });
    expect((await asApp(t, (tx) => correlator.introducedBy(tx, []))).size).toBe(0);
  });

  it('cross-tenant: org B with the same release string sees nothing of org A', async () => {
    const a = await tenant('dep-marker-a'); const b = await tenant('dep-marker-b');
    const sa = await svc(a, 'svc'); const sb = await svc(b, 'svc');
    await dep(a, { release: 'same', occurredAt: T, serviceId: sa });
    const gb = await group(b, { serviceId: sb, firstSeenAt: at(5), firstRelease: 'same' });
    const m = await asApp(b, (tx) => correlator.introducedBy(tx, [{ groupId: gb, projectId: b.projectId, environmentId: b.environmentId, firstSeenRelease: 'same', firstSeenAt: at(5) }]));
    expect(m.size).toBe(0);
    // org B asking with org A's ids finds nothing either (RLS)
    const ga = await group(a, { serviceId: sa, firstSeenAt: at(5), firstRelease: 'same' });
    const leak = await asApp(b, (tx) => correlator.introducedBy(tx, [{ groupId: ga, projectId: a.projectId, environmentId: a.environmentId, firstSeenRelease: 'same', firstSeenAt: at(5) }]));
    expect(leak.size).toBe(0);
    expect(await asApp(b, (tx) => correlator.suspects(tx, { projectId: a.projectId, environmentId: a.environmentId, at: at(10) }))).toEqual([]);
  });
});

describe('suspects', () => {
  it('returns deterministic ordered suspects with reasons; excludes other services, other environments, deployments after the signal and outside the window', async () => {
    const t = await tenant('dep-suspects');
    const A = await svc(t, 'svc-a'); const B = await svc(t, 'svc-b');
    const stg = await env(t, 'staging');
    const signal = at(60);
    const d1 = await dep(t, { release: 'a1', occurredAt: at(10), serviceId: A });                 // 50 min before; introduced a group -> score 3 + 1
    const d2 = await dep(t, { release: 'p1', occurredAt: at(50), serviceId: null, status: 'failed' }); // project-wide, failed -> 2
    const d3 = await dep(t, { release: 'b1', occurredAt: at(55), serviceId: B });                 // other service
    const d4 = await dep(t, { release: 'old', occurredAt: at(-200), serviceId: A });              // outside the window
    const d5 = await dep(t, { release: 'stg', occurredAt: at(55), serviceId: A, environmentId: stg });
    const d6 = await dep(t, { release: 'future', occurredAt: at(61), serviceId: A });             // after the signal
    await group(t, { serviceId: A, firstSeenAt: at(20), lastSeenAt: at(58), firstRelease: 'a1', lastRelease: 'a1' });
    void d3; void d4; void d5; void d6;
    const q = { projectId: t.projectId, environmentId: t.environmentId, serviceId: A, at: signal, windowMinutes: 90 };
    const got = await asApp(t, (tx) => correlator.suspects(tx, q));
    expect(got.map((s) => s.deploymentId)).toEqual([d1.id, d2.id]);
    expect(got[0]).toMatchObject({ release: 'a1', score: 6, minutesBefore: 50, introducedGroups: 1, releaseGroups: 1, serviceName: 'svc-a', reasons: ['deployed_before_signal', 'introduced_error_group', 'release_matches_error_group', 'same_service'] });
    expect(got[1]).toMatchObject({ release: 'p1', score: 2, minutesBefore: 10, serviceId: null, reasons: ['deployed_before_signal', 'project_wide', 'deployment_failed'] });
    expect(await asApp(t, (tx) => correlator.suspects(tx, q))).toEqual(got); // deterministic
    // no service filter: every service of the environment is a candidate, ordered by score then closeness
    const all = await asApp(t, (tx) => correlator.suspects(tx, { ...q, serviceId: null }));
    expect(all.map((s) => s.deploymentId)).toEqual([d1.id, d2.id, d3.id]);
    // a one-hour default window drops d1? (50 min old: kept); a 20 minute window keeps only d2 and d3
    const tight = await asApp(t, (tx) => correlator.suspects(tx, { ...q, serviceId: null, windowMinutes: 20 }));
    expect(tight.map((s) => s.deploymentId)).toEqual([d2.id, d3.id]);
    expect(await asApp(t, (tx) => correlator.suspects(tx, { ...q, environmentId: stg, serviceId: null }))).toHaveLength(1);
  });

  it('ties break on recency then id; invalid input returns an empty list; windows are clamped', async () => {
    const t = await tenant('dep-suspects-tie');
    const A = await svc(t, 'svc-a');
    const older = await dep(t, { release: 'r1', occurredAt: at(10), serviceId: A });
    const newer = await dep(t, { release: 'r2', occurredAt: at(20), serviceId: A });
    const same1 = await dep(t, { release: 'r3', occurredAt: at(20), serviceId: A });
    const got = await asApp(t, (tx) => correlator.suspects(tx, { projectId: t.projectId, environmentId: t.environmentId, serviceId: A, at: at(30), windowMinutes: 60 }));
    const expectedTop = [newer.id, same1.id].sort().reverse();
    expect(got.map((s) => s.deploymentId)).toEqual([...expectedTop, older.id]);
    for (const bad of [{ projectId: 'x' }, { environmentId: 'y' }, { serviceId: 'z' }, { at: new Date('nope') }]) {
      expect(await asApp(t, (tx) => correlator.suspects(tx, { projectId: t.projectId, environmentId: t.environmentId, at: at(30), ...bad } as never))).toEqual([]);
    }
    const huge = await asApp(t, (tx) => correlator.suspects(tx, { projectId: t.projectId, environmentId: t.environmentId, at: at(30), windowMinutes: 10_000_000 }));
    expect(huge).toHaveLength(3);
    const zero = await asApp(t, (tx) => correlator.suspects(tx, { projectId: t.projectId, environmentId: t.environmentId, at: at(30), windowMinutes: 0 }));
    expect(zero).toHaveLength(3); // 0 falls back to the 60 minute default
    expect(schema.deployments).toBeDefined();
  });
});
