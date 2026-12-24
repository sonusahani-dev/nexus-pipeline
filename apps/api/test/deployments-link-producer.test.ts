// Follow-up to 3.11/3.12: the `link-deployment` PRODUCER (DeploymentWriter) and the end-to-end path to the incidents consumer. Real HTTP and PostgreSQL,
// unique tenant per test; the consumer is invoked through its handler object (the one CorrelationJobs registers), fed with the job rows the writer queued.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Logger } from '@nestjs/common';
import { sql } from 'drizzle-orm';
import { uuidv7 } from '@nexus/shared';
import { schema, withTenant } from '@nexus/database';
import { bootApp, dbs, inboxRows, pools, tenant, type Booted } from './helpers.js';
import { jobs, startSender, type Tenant } from './fast-path-util.js';
import { ownerExec, seedIncident, type Rig } from './incidents-support.js';
import { allLinks } from './correlation-util.js';
import { DeploymentWriter } from '../src/modules/deployments/index.js';
import { ErrorGroupingService } from '../src/modules/errors/index.js';
import { EventWriterRegistry, TelemetryService, processIngestRequest } from '../src/modules/telemetry/index.js';
import { JOB_QUEUES } from '../src/modules/platform/job-queues.js';
import { JobHandlerRegistry, type JobContext } from '../src/modules/platform/jobs.js';
import { CorrelationJobs, linkDeploymentHandler } from '../src/modules/incidents/correlation/jobs.js';

let api: Booted;
let producer: Awaited<ReturnType<typeof startSender>>;
let telemetry: TelemetryService;
beforeAll(async () => {
  api = await bootApp();
  producer = await startSender();
  const registry = new EventWriterRegistry();
  registry.register(new DeploymentWriter(producer.sender));
  telemetry = new TelemetryService(new ErrorGroupingService(), registry, producer.sender);
});
afterAll(async () => { await api.close(); await producer.stop(); await Promise.all(Object.values(pools).map((p) => p.end())); });

const depEv = (status: string, over: Record<string, unknown> = {}, service = 'payment-service') => ({
  schema_version: 1, event_id: uuidv7(), event_type: 'deployment', occurred_at: new Date().toISOString(), service: { name: service }, release: 'v1.5.0',
  payload: { release: 'v1.5.0', status }, ...over,
});
async function ingest(t: Tenant, evs: unknown[]) {
  const res = await fetch(`${api.url}/api/v1/ingest/events`, {
    method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${t.apiKey}`, 'idempotency-key': `idem-${uuidv7()}` },
    body: JSON.stringify({ schema_version: 1, events: evs }),
  });
  const json = await res.json() as { request_id: string; accepted: number };
  expect(res.status).toBe(202);
  return json;
}
async function process(t: Tenant, requestId: string) {
  const row = (await inboxRows(t.organizationId)).find((x) => x.id === requestId)!;
  const out = await processIngestRequest(dbs.worker, telemetry, { requestId: row.id, organizationId: t.organizationId, receivedAt: row.receivedAt.toISOString() });
  return { row, out };
}
const rowsOf = (t: Tenant) => withTenant(dbs.worker, t.organizationId, (tx) => tx.select().from(schema.deployments));
const linkJobs = (t: Tenant) => jobs(t.organizationId, JOB_QUEUES.linkDeployment.name);
const rigOf = (t: Tenant): Rig => ({ orgId: t.organizationId, projectId: t.projectId, envId: t.environmentId, envId2: uuidv7(), serviceId: uuidv7(), serviceId2: uuidv7() });
/** The service the deployment events name exists first (the writer's upsert reuses it), so incidents of that service exist before the deployment arrives. */
async function withService(t: Tenant): Promise<string> {
  const id = uuidv7();
  await withTenant(dbs.owner, t.organizationId, (tx) => tx.insert(schema.services).values({ id, organizationId: t.organizationId, projectId: t.projectId, name: 'payment-service' }));
  return id;
}
const ctx = { db: dbs.worker, log: new Logger('test') } as unknown as JobContext;

describe('link-deployment producer (DeploymentWriter)', () => {
  it('enqueues exactly one job per NEW finished deployment (failed, rolled_back, succeeded) with the exact consumer payload and singleton key; started enqueues none', async () => {
    const t = await tenant('ldp-one');
    const a = await ingest(t, ['started', 'succeeded', 'rolled_back', 'failed'].map((s) => depEv(s)));
    const { out } = await process(t, a.request_id);
    expect(out).toMatchObject({ inserted: 4 });
    const deps = await rowsOf(t);
    const js = await linkJobs(t);
    expect(js).toHaveLength(3);
    for (const j of js) {
      const d = deps.find((x) => x.id === j.data.deploymentId)!;
      expect(d.status).not.toBe('started');
      expect(j.data).toEqual({ organizationId: t.organizationId, deploymentId: d.id, projectId: t.projectId, environmentId: t.environmentId, serviceId: d.serviceId, occurredAt: d.occurredAt.toISOString(), status: d.status, release: 'v1.5.0' });
      expect(j.singleton_key).toBe(`ld:${t.organizationId}:${d.id}`);
    }
    expect(js.map((j) => (j.data as { status: string }).status).sort()).toEqual(['failed', 'rolled_back', 'succeeded']);
  });

  it('a duplicate redelivery, a forced replay and the same event id in a new request enqueue nothing more', async () => {
    const t = await tenant('ldp-dup');
    const e = depEv('succeeded');
    const a = await ingest(t, [e]);
    const { row } = await process(t, a.request_id);
    expect(await linkJobs(t)).toHaveLength(1);
    await processIngestRequest(dbs.worker, telemetry, { requestId: row.id, organizationId: t.organizationId, receivedAt: row.receivedAt.toISOString() });
    await withTenant(dbs.worker, t.organizationId, (tx) => telemetry.dispatch(tx, { organizationId: t.organizationId, projectId: t.projectId, environmentId: t.environmentId, requestId: row.id, receivedAt: row.receivedAt }, (row.payload as { events: unknown[] }).events));
    const b = await ingest(t, [e]);
    await process(t, b.request_id);
    expect(await linkJobs(t)).toHaveLength(1);
    expect(await rowsOf(t)).toHaveLength(1);
  });

  it('is atomic with the deployment row: a rollback removes both, the retry produces one row and one job', async () => {
    const t = await tenant('ldp-atomic');
    const a = await ingest(t, [depEv('succeeded')]);
    const row = (await inboxRows(t.organizationId)).find((x) => x.id === a.request_id)!;
    const stored = (row.payload as { events: unknown[] }).events;
    await expect(withTenant(dbs.worker, t.organizationId, async (tx) => {
      await telemetry.dispatch(tx, { organizationId: t.organizationId, projectId: t.projectId, environmentId: t.environmentId, requestId: row.id, receivedAt: row.receivedAt }, stored);
      throw new Error('boom');
    })).rejects.toThrow('boom');
    expect(await rowsOf(t)).toHaveLength(0);
    expect(await linkJobs(t)).toHaveLength(0);
    await process(t, a.request_id);
    expect(await rowsOf(t)).toHaveLength(1);
    expect(await linkJobs(t)).toHaveLength(1);
  });
});

describe('end to end: incident first, deployment after, the consumer links it', () => {
  const run = async (t: Tenant) => { for (const j of await linkJobs(t)) await linkDeploymentHandler.handle(j.data, ctx, { id: j.id }); };
  const depLinks = async (t: Tenant, incidentId: string) => (await allLinks(rigOf(t), incidentId)).filter((l) => l.kind === 'deployment');

  it('the handler is registered on the link-deployment queue; links a deployment that arrives after an incident opened; idempotent on re-run', async () => {
    const registry = new JobHandlerRegistry();
    new CorrelationJobs(registry).onModuleInit();
    expect(registry.handlers().some((h) => h.queue.name === JOB_QUEUES.linkDeployment.name)).toBe(true);
    const t = await tenant('ldp-e2e');
    const r = rigOf(t); const svc = await withService(t);
    const inc = await seedIncident(r, { serviceId: svc, openedAt: new Date(Date.now() - 5 * 60_000) });
    // occurred_at precedes the incident (a late deployment event): the consumer window is [occurredAt, occurredAt + 60 min].
    const a = await ingest(t, [depEv('failed', { occurred_at: new Date(Date.now() - 20 * 60_000).toISOString() })]);
    await process(t, a.request_id);
    const [d] = await rowsOf(t);
    await run(t);
    const links = await depLinks(t, inc);
    expect(links).toHaveLength(1);
    expect(links[0]).toMatchObject({ refId: d!.id, reason: 'deployment_window', correlator: 'deployment_window', addedByType: 'system' });
    expect(links[0]!.evidence).toMatchObject({ deployment_id: d!.id, release: 'v1.5.0', status: 'failed' });
    await run(t);
    expect(await depLinks(t, inc)).toHaveLength(1);
  });

  it('respects a tombstone, never links an incident of another environment, nor one opened outside the window or already resolved', async () => {
    const t = await tenant('ldp-e2e-neg');
    const r = rigOf(t); const svc = await withService(t);
    const stagingEnv = uuidv7();
    await withTenant(dbs.owner, t.organizationId, (tx) => tx.insert(schema.environments).values({ id: stagingEnv, organizationId: t.organizationId, projectId: t.projectId, name: 'staging' }));
    const prod = await seedIncident(r, { serviceId: svc, openedAt: new Date(Date.now() - 3 * 60_000) });
    const staging = await seedIncident(r, { serviceId: svc, environmentId: stagingEnv, openedAt: new Date(Date.now() - 3 * 60_000) });
    const old = await seedIncident(r, { serviceId: svc, openedAt: new Date(Date.now() - 3 * 3600_000) });
    const resolved = await seedIncident(r, { serviceId: svc, status: 'resolved', openedAt: new Date(Date.now() - 2 * 60_000) });
    const a = await ingest(t, [depEv('succeeded', { occurred_at: new Date(Date.now() - 10 * 60_000).toISOString() })]);
    await process(t, a.request_id);
    await run(t);
    expect(await depLinks(t, prod)).toHaveLength(1);
    expect((await rowsOf(t))[0]!.serviceId).toBe(svc);
    for (const id of [staging, old, resolved]) expect(await depLinks(t, id)).toHaveLength(0);
    const link = (await depLinks(t, prod))[0]!;
    await ownerExec(t.organizationId, sql`UPDATE incident_links SET removed_at = now(), removed_by = ${uuidv7()} WHERE id = ${link.id}`);
    await run(t);
    expect((await depLinks(t, prod)).filter((l) => l.removedAt === null)).toHaveLength(0);
    expect(await depLinks(t, prod)).toHaveLength(1);
  });
});
