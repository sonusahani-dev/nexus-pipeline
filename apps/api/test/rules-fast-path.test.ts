// Task 3.7: the `rule-fast-path` handler. Runs as nexus_worker (dbs.worker) against real PostgreSQL with a real pg-boss producer (no consumers).
// Subjects (groups, catalog rows) and rules are prepared through the owner role under tenant context; RLS stays on everywhere.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Logger } from '@nestjs/common';
import { uuidv7 } from '@nexus/shared';
import { dbs, pools, tenant } from './helpers.js';
import { ownerQuery } from './catalog-util.js';
import { addEnvironment, createRule, firings, jobs, startSender, type Tenant } from './fast-path-util.js';
import { RuleFastPathHandler } from '../src/modules/rules/fast-path.handler.js';
import { dedupKey, minSeverityRank, parseFastPathPayload } from '../src/modules/rules/fast-path.js';
import { JOB_QUEUES } from '../src/modules/platform/job-queues.js';
import { JobHandlerRegistry, type JobContext } from '../src/modules/platform/jobs.js';
import { PoisonError } from '../src/modules/platform/poison.js';
import { WorkerService } from '../src/worker.service.js';

let producer: Awaited<ReturnType<typeof startSender>>;
let handler: RuleFastPathHandler;
let registry: JobHandlerRegistry;
let ctx: JobContext;
beforeAll(async () => {
  producer = await startSender();
  registry = new JobHandlerRegistry();
  handler = new RuleFastPathHandler(registry);
  ctx = { db: dbs.worker, log: new Logger('test'), sender: producer.sender };
});
afterAll(async () => { await producer.stop(); await Promise.all(Object.values(pools).map((p) => p.end())); });

interface G { id: string; projectId: string; environmentId: string; serviceId: string }
async function newService(t: Tenant, name = `svc-${uuidv7().slice(-8)}`, projectId = t.projectId): Promise<string> {
  const id = uuidv7();
  await ownerQuery(t.organizationId, `INSERT INTO services (id, organization_id, project_id, name, technology) VALUES ($1,$2,$3,$4,'nodejs')`, [id, t.organizationId, projectId, name]);
  return id;
}
async function newGroup(t: Tenant, o: { environmentId?: string; serviceId?: string; projectId?: string; regressedAt?: Date | null; severity?: string } = {}): Promise<G> {
  const g: G = { id: uuidv7(), projectId: o.projectId ?? t.projectId, environmentId: o.environmentId ?? t.environmentId, serviceId: o.serviceId ?? (await newService(t, undefined, o.projectId)) };
  await ownerQuery(t.organizationId, `INSERT INTO error_groups (id, organization_id, project_id, environment_id, service_id, fingerprint, fp_version, type, first_seen_at, last_seen_at, regressed_at)
    VALUES ($1,$2,$3,$4,$5,$6,'v1','Err', now(), now(), $7)`, [g.id, t.organizationId, g.projectId, g.environmentId, g.serviceId, `fp-${g.id}`, o.regressedAt ?? null]);
  if (o.severity) {
    await ownerQuery(t.organizationId, `INSERT INTO error_events (id, organization_id, project_id, environment_id, service_id, group_id, event_id, ingest_request_id, occurred_at, received_at, severity, type, message)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8, now(), now(), $9, 'Err', 'm')`, [uuidv7(), t.organizationId, g.projectId, g.environmentId, g.serviceId, g.id, uuidv7(), uuidv7(), o.severity]);
  }
  return g;
}
const payload = (t: Tenant, g: { id: string }, kind: 'new_error_group' | 'error_regression' = 'new_error_group') => ({ organizationId: t.organizationId, kind, subjectId: g.id, occurredAt: new Date().toISOString() });
const run = (data: unknown) => handler.handle(data, ctx);
const ruleFirings = (t: Tenant) => jobs(t.organizationId, JOB_QUEUES.processRuleFiring.name);
const stateRow = async (t: Tenant, ruleId: string) => (await ownerQuery(t.organizationId, `SELECT * FROM rule_state WHERE organization_id = $1 AND rule_id = $2`, [t.organizationId, ruleId])).rows;
async function newProject(t: Tenant): Promise<{ projectId: string; environmentId: string }> {
  const projectId = uuidv7(); const environmentId = uuidv7();
  await ownerQuery(t.organizationId, `INSERT INTO projects (id, organization_id, name, slug) VALUES ($1,$2,'p2',$3)`, [projectId, t.organizationId, `p-${projectId.slice(-8)}`]);
  await ownerQuery(t.organizationId, `INSERT INTO environments (id, organization_id, project_id, name) VALUES ($1,$2,$3,'production')`, [environmentId, t.organizationId, projectId]);
  return { projectId, environmentId };
}

describe('pure helpers', () => {
  it('dedup keys follow FD-1 (environment id first) and the regression key carries the cycle', () => {
    expect(dedupKey('new_error_group', 'E', 'G')).toBe('E:new_error_group:G');
    expect(dedupKey('error_regression', 'E', 'G', 1700000000000)).toBe('E:regression:G:1700000000000');
    expect(dedupKey('deployment_failed', 'E', 'D')).toBe('E:deployment_failed:D');
    expect(() => dedupKey('error_regression', 'E', 'G')).toThrow();
  });
  it('payload validation rejects malformed shapes with PoisonError', () => {
    const o = uuidv7(); const s = uuidv7(); const ok = { organizationId: o, kind: 'new_error_group', subjectId: s, occurredAt: new Date().toISOString() };
    expect(parseFastPathPayload(ok)).toMatchObject({ kind: 'new_error_group' });
    for (const bad of [null, 'x', [], {}, { ...ok, kind: 'other' }, { ...ok, organizationId: 'nope' }, { ...ok, subjectId: 1 }, { ...ok, occurredAt: 'yesterday' },
      { ...ok, kind: 'deployment_failed' }, { ...ok, kind: 'deployment_failed', projectId: s, environmentId: 'x' }, { ...ok, kind: 'deployment_failed', projectId: s, environmentId: s, serviceId: 'x' }]) {
      expect(() => parseFastPathPayload(bad), JSON.stringify(bad)).toThrow(PoisonError);
    }
    expect(minSeverityRank({ min_severity: 'error' })).toBe(3);
    expect(minSeverityRank({})).toBeNull();
    expect(minSeverityRank({ min_severity: 'bogus' })).toBeNull();
  });
});

describe('rule-fast-path handler (as nexus_worker)', () => {
  it('registers itself for the rule-fast-path queue and the worker runtime dead-letters its PoisonError on the first failure', async () => {
    expect(registry.handlers().map((h) => h.queue.name)).toContain('rule-fast-path');
    expect(() => new RuleFastPathHandler(registry)).toThrow(/already registered/);
    const worker = Object.create(WorkerService.prototype) as WorkerService;
    (worker as unknown as { log: Logger }).log = new Logger('test');
    const res = await worker.runHandler(handler, ctx, [{ id: 'j1', data: { nonsense: true } } as never]);
    expect(res).toEqual([{ id: 'j1', status: 'deadletter' }]);
  });

  it('fires matching rules once: firing row with the FD-1 dedup key, rule_state firing with cooldown, one process-rule-firing job with ids only', async () => {
    const t = await tenant('fpx-basic');
    const g = await newGroup(t);
    const ruleId = await createRule(t.organizationId, t.projectId, { cooldown: 600 });
    await run(payload(t, g));
    const f = await firings(t.organizationId, ruleId);
    expect(f).toHaveLength(1);
    expect(f[0]).toMatchObject({ kind: 'fired', environment_id: t.environmentId, subject_type: 'error_group', subject_id: g.id, dedup_key: `${t.environmentId}:new_error_group:${g.id}` });
    const [st] = await stateRow(t, ruleId);
    expect(st).toMatchObject({ state: 'firing', environment_id: t.environmentId });
    expect(st.last_fired_at).toBeInstanceOf(Date);
    expect(st.cooldown_until.getTime() - st.last_fired_at.getTime()).toBe(600_000);
    const js = await ruleFirings(t);
    expect(js).toHaveLength(1);
    expect(js[0]!.data).toEqual({ organizationId: t.organizationId, firingId: f[0]!.id });
  });

  it('dedup: the same job twice gives one firing and one process-rule-firing job', async () => {
    const t = await tenant('fpx-dedup');
    const g = await newGroup(t);
    await createRule(t.organizationId, t.projectId);
    await run(payload(t, g)); await run(payload(t, g));
    expect(await firings(t.organizationId)).toHaveLength(1);
    expect(await ruleFirings(t)).toHaveLength(1);
  });

  it('only rules of the kind, of the group project, enabled and not deleted fire', async () => {
    const t = await tenant('fpx-select');
    const g = await newGroup(t);
    const p2 = await newProject(t);
    const match = await createRule(t.organizationId, t.projectId);
    await createRule(t.organizationId, t.projectId, { enabled: false });
    await createRule(t.organizationId, t.projectId, { deleted: true, enabled: true });
    await createRule(t.organizationId, t.projectId, { conditionType: 'error_regression' });
    await createRule(t.organizationId, p2.projectId); // other project
    await run(payload(t, g));
    expect((await firings(t.organizationId)).map((f) => f.rule_id)).toEqual([match]);
  });

  it('service filter: null fires for any service, equal fires, another service does not', async () => {
    const t = await tenant('fpx-service');
    const g = await newGroup(t);
    const other = await newService(t);
    const any = await createRule(t.organizationId, t.projectId);
    const same = await createRule(t.organizationId, t.projectId, { serviceId: g.serviceId });
    await createRule(t.organizationId, t.projectId, { serviceId: other });
    await run(payload(t, g));
    expect((await firings(t.organizationId)).map((f) => f.rule_id).sort()).toEqual([any, same].sort());
  });

  it('environment targeting (FD-1): staging-only rule does not fire for production; empty fires for all; two environments give two firings', async () => {
    const t = await tenant('fpx-env');
    const staging = await addEnvironment(t, 'staging');
    const gProd = await newGroup(t);
    const gStaging = await newGroup(t, { environmentId: staging });
    const stagingOnly = await createRule(t.organizationId, t.projectId, { envIds: [staging] });
    const prodOnly = await createRule(t.organizationId, t.projectId, { envIds: [t.environmentId] });
    const everywhere = await createRule(t.organizationId, t.projectId);
    await run(payload(t, gProd));
    expect((await firings(t.organizationId)).map((f) => f.rule_id).sort()).toEqual([prodOnly, everywhere].sort());
    await run(payload(t, gStaging));
    const all = await firings(t.organizationId);
    expect(all.filter((f) => f.rule_id === stagingOnly)).toHaveLength(1);
    const ev = all.filter((f) => f.rule_id === everywhere);
    expect(ev.map((f) => f.environment_id).sort()).toEqual([t.environmentId, staging].sort());
    expect(new Set(ev.map((f) => f.dedup_key)).size).toBe(2);
    expect(all.filter((f) => f.rule_id === prodOnly)).toHaveLength(1);
    expect(await ruleFirings(t)).toHaveLength(all.length);
    // cooldown state is per rule x environment
    expect((await stateRow(t, everywhere)).map((s) => s.environment_id).sort()).toEqual([t.environmentId, staging].sort());
  });

  it('scope comes from the group row, not from the payload: extra payload fields (project/environment) are ignored', async () => {
    const t = await tenant('fpx-scope');
    const staging = await addEnvironment(t, 'staging');
    const g = await newGroup(t); // production group
    const stagingOnly = await createRule(t.organizationId, t.projectId, { envIds: [staging] });
    await run({ ...payload(t, g), projectId: t.projectId, environmentId: staging, serviceId: g.serviceId });
    expect((await firings(t.organizationId, stagingOnly))).toHaveLength(0);
  });

  it('new_error_group honors params.min_severity', async () => {
    const t = await tenant('fpx-sev');
    const gWarn = await newGroup(t, { severity: 'warn' });
    const gFatal = await newGroup(t, { severity: 'fatal' });
    const rule = await createRule(t.organizationId, t.projectId, { params: { min_severity: 'error' } });
    await run(payload(t, gWarn));
    expect(await firings(t.organizationId, rule)).toHaveLength(0);
    await run(payload(t, gFatal));
    expect(await firings(t.organizationId, rule)).toHaveLength(1);
  });

  it('error_regression: one firing per regression cycle (regressed_at in the key), a regression job without a cycle is a no-op', async () => {
    const t = await tenant('fpx-regr');
    const c1 = new Date(Date.now() - 5000);
    const g = await newGroup(t, { regressedAt: c1 });
    const rule = await createRule(t.organizationId, t.projectId, { conditionType: 'error_regression' });
    await createRule(t.organizationId, t.projectId); // new_error_group rule must not fire on a regression
    await run(payload(t, g, 'error_regression')); await run(payload(t, g, 'error_regression'));
    let f = await firings(t.organizationId, rule);
    expect(f).toHaveLength(1);
    expect(f[0]!.dedup_key).toBe(`${t.environmentId}:regression:${g.id}:${c1.getTime()}`);
    expect(await firings(t.organizationId)).toHaveLength(1);
    const c2 = new Date(); // next cycle
    await ownerQuery(t.organizationId, `UPDATE error_groups SET regressed_at = $2 WHERE id = $1`, [g.id, c2]);
    await run(payload(t, g, 'error_regression'));
    f = await firings(t.organizationId, rule);
    expect(f).toHaveLength(2);
    expect(f[1]!.dedup_key).toBe(`${t.environmentId}:regression:${g.id}:${c2.getTime()}`);
    const nocycle = await newGroup(t);
    await run(payload(t, nocycle, 'error_regression'));
    expect(await firings(t.organizationId, rule)).toHaveLength(2);
  });

  describe('poison cases (PoisonError, nothing written)', () => {
    it('malformed payloads', async () => {
      for (const bad of [undefined, null, {}, { kind: 'new_error_group' }, 'x']) await expect(run(bad)).rejects.toBeInstanceOf(PoisonError);
    });
    it('subject that does not exist, and a tenant-B payload naming a group of tenant A', async () => {
      const a = await tenant('fpx-iso-a'); const b = await tenant('fpx-iso-b');
      const gA = await newGroup(a);
      const ruleA = await createRule(a.organizationId, a.projectId);
      const ruleB = await createRule(b.organizationId, b.projectId);
      await expect(run(payload(b, gA))).rejects.toBeInstanceOf(PoisonError);
      await expect(run(payload(a, { id: uuidv7() }))).rejects.toBeInstanceOf(PoisonError);
      expect(await firings(a.organizationId, ruleA)).toHaveLength(0);
      expect(await firings(b.organizationId, ruleB)).toHaveLength(0);
      expect(await ruleFirings(a)).toHaveLength(0);
      expect(await ruleFirings(b)).toHaveLength(0);
    });
    it('a non-UUID organization is a PoisonError and not a tenant context failure', async () => {
      await expect(run({ organizationId: 'x', kind: 'new_error_group', subjectId: uuidv7(), occurredAt: new Date().toISOString() })).rejects.toBeInstanceOf(PoisonError);
    });
  });

  describe('deployment_failed (canonical hint payload, hand-made)', () => {
    const dep = (t: Tenant, over: Record<string, unknown> = {}) => ({ organizationId: t.organizationId, kind: 'deployment_failed', subjectId: uuidv7(), occurredAt: new Date().toISOString(), projectId: t.projectId, environmentId: t.environmentId, ...over });

    it('fires with the dedup key {environment}:deployment_failed:{id}, subject_type deployment, once per deployment', async () => {
      const t = await tenant('fpx-dep');
      const svc = await newService(t);
      const rule = await createRule(t.organizationId, t.projectId, { conditionType: 'deployment_failed' });
      const svcRule = await createRule(t.organizationId, t.projectId, { conditionType: 'deployment_failed', serviceId: svc });
      const p = dep(t, { serviceId: svc });
      await run(p); await run(p);
      const f = await firings(t.organizationId);
      expect(f.map((x) => x.rule_id).sort()).toEqual([rule, svcRule].sort());
      expect(f.every((x) => x.subject_type === 'deployment' && x.subject_id === p.subjectId && x.dedup_key === `${t.environmentId}:deployment_failed:${p.subjectId}`)).toBe(true);
      expect(await ruleFirings(t)).toHaveLength(2);
      await run(dep(t)); // no service hint: service-scoped rule does not match
      expect((await firings(t.organizationId, svcRule))).toHaveLength(1);
      expect((await firings(t.organizationId, rule))).toHaveLength(2);
    });

    it('environment targeting applies to the hinted environment', async () => {
      const t = await tenant('fpx-dep-env');
      const staging = await addEnvironment(t, 'staging');
      const rule = await createRule(t.organizationId, t.projectId, { conditionType: 'deployment_failed', envIds: [staging] });
      await run(dep(t));
      expect(await firings(t.organizationId, rule)).toHaveLength(0);
      await run(dep(t, { environmentId: staging }));
      expect(await firings(t.organizationId, rule)).toHaveLength(1);
    });

    it('hints are validated under tenant RLS: cross-project environment, cross-tenant environment, cross-project service, unknown ids are PoisonError', async () => {
      const t = await tenant('fpx-dep-bad'); const other = await tenant('fpx-dep-other');
      const p2 = await newProject(t);
      const svcP2 = await newService(t, undefined, p2.projectId);
      const rule = await createRule(t.organizationId, t.projectId, { conditionType: 'deployment_failed' });
      for (const bad of [
        dep(t, { environmentId: p2.environmentId }),                     // environment of another project
        dep(t, { environmentId: other.environmentId }),                  // environment of another tenant
        dep(t, { projectId: other.projectId }),                          // project of another tenant
        dep(t, { serviceId: svcP2 }),                                    // service of another project
        dep(t, { environmentId: uuidv7() }), dep(t, { projectId: uuidv7() }),
        dep({ organizationId: other.organizationId, projectId: t.projectId, environmentId: t.environmentId } as Tenant),
      ]) await expect(run(bad)).rejects.toBeInstanceOf(PoisonError);
      expect(await firings(t.organizationId, rule)).toHaveLength(0);
      expect(await ruleFirings(t)).toHaveLength(0);
    });
  });
});
