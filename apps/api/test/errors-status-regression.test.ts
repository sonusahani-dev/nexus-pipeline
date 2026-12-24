// Task 3.7: regression flip in the ingest worker, new-group fast-path producer, transactional enqueue. Real PostgreSQL, real pg-boss producer
// (no consumers), real HTTP ingest in front. Resolved state is backdated through the owner role under tenant context (RLS stays on).
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { bootApp, pools, tenant, type Booted } from './helpers.js';
import { groupRow, ingestAndProcess, jobs, markResolved, mk, startSender, telemetryWith } from './fast-path-util.js';
import { JOB_QUEUES } from '../src/modules/platform/job-queues.js';
import { TelemetryService } from '../src/modules/telemetry/telemetry.service.js';
import { ErrorGroupingService } from '../src/modules/errors/error-grouping.service.js';
import type { JobSender } from '../src/modules/platform/jobs.js';

let api: Booted;
let producer: Awaited<ReturnType<typeof startSender>>;
let telemetry: TelemetryService;
beforeAll(async () => { api = await bootApp(); producer = await startSender(); telemetry = telemetryWith(producer.sender); });
afterAll(async () => { await producer.stop(); await api.close(); await Promise.all(Object.values(pools).map((p) => p.end())); });

const fp = (org: string) => jobs(org, JOB_QUEUES.ruleFastPath.name);
const kinds = async (org: string) => (await fp(org)).map((j) => j.data.kind as string);
const ago = (s: number) => new Date(Date.now() - s * 1000).toISOString();

describe('fast-path producer: new_error_group', () => {
  it('a newly created group enqueues exactly one job with ids only; more events for the group enqueue nothing', async () => {
    const t = await tenant('fp-new');
    await (await ingestAndProcess(api, t, [mk('A', 'fa'), mk('A', 'fa')], telemetry)).run();
    const [g] = await groupRow(t.organizationId);
    const js = await fp(t.organizationId);
    expect(js).toHaveLength(1);
    expect(Object.keys(js[0]!.data).sort()).toEqual(['kind', 'occurredAt', 'organizationId', 'subjectId']);
    expect(js[0]!.data).toMatchObject({ organizationId: t.organizationId, kind: 'new_error_group', subjectId: g.id });
    expect(js[0]!.singleton_key).toBe(`fp:${t.organizationId}:new_error_group:${g.id}:new`);
    await (await ingestAndProcess(api, t, [mk('A', 'fa')], telemetry)).run();
    expect(await fp(t.organizationId)).toHaveLength(1);
    await (await ingestAndProcess(api, t, [mk('B', 'fb')], telemetry)).run();
    expect(await fp(t.organizationId)).toHaveLength(2);
  });

  it('without a job sender (services built by hand) nothing is enqueued and ingestion still works', async () => {
    const t = await tenant('fp-nosender');
    const r = await (await ingestAndProcess(api, t, [mk('A', 'fa')], telemetryWith())).run();
    expect(r).toMatchObject({ status: 'processed', inserted: 1 });
    expect(await fp(t.organizationId)).toHaveLength(0);
  });
});

describe('regression flip (scenario 7)', () => {
  it('exactly once per resolve cycle: flip + one job, no second job for the next event, a new resolve starts a new cycle', async () => {
    const t = await tenant('fp-cycle');
    await (await ingestAndProcess(api, t, [mk('A', 'fa')], telemetry)).run();
    const [g] = await groupRow(t.organizationId);
    expect(await kinds(t.organizationId)).toEqual(['new_error_group']);

    await markResolved(t.organizationId, g.id, 120);
    await (await ingestAndProcess(api, t, [mk('A', 'fa')], telemetry)).run();
    const flipped = await groupRow(t.organizationId, g.id);
    expect(flipped).toMatchObject({ status: 'unresolved', regressed: true, occurrence_count: '2' });
    expect(flipped.regressed_at).toBeInstanceOf(Date);
    let js = await fp(t.organizationId);
    expect(js.map((j) => j.data.kind)).toEqual(['new_error_group', 'error_regression']);
    const reg1 = js[1]!;
    expect(reg1.data).toMatchObject({ subjectId: g.id, organizationId: t.organizationId, occurredAt: flipped.regressed_at.toISOString() });
    expect(reg1.singleton_key).toBe(`fp:${t.organizationId}:error_regression:${g.id}:${flipped.regressed_at.getTime()}`);

    await (await ingestAndProcess(api, t, [mk('A', 'fa')], telemetry)).run(); // already unresolved: counts only
    expect((await fp(t.organizationId))).toHaveLength(2);
    expect((await groupRow(t.organizationId, g.id)).occurrence_count).toBe('3');

    await markResolved(t.organizationId, g.id, 120); // second cycle
    await (await ingestAndProcess(api, t, [mk('A', 'fa')], telemetry)).run();
    js = await fp(t.organizationId);
    expect(js.map((j) => j.data.kind)).toEqual(['new_error_group', 'error_regression', 'error_regression']);
    expect(js[2]!.singleton_key).not.toBe(reg1.singleton_key);
    expect((await groupRow(t.organizationId, g.id)).regressed_at.getTime()).toBeGreaterThan(flipped.regressed_at.getTime());
  });

  it('events inside the 60 s grace window (and older than resolved_at) only count: no flip, no job', async () => {
    const t = await tenant('fp-grace');
    await (await ingestAndProcess(api, t, [mk('A', 'fa')], telemetry)).run();
    const [g] = await groupRow(t.organizationId);
    await markResolved(t.organizationId, g.id, 10);
    await (await ingestAndProcess(api, t, [mk('A', 'fa')], telemetry)).run();
    expect(await groupRow(t.organizationId, g.id)).toMatchObject({ status: 'resolved', regressed: false, occurrence_count: '2' });
    await (await ingestAndProcess(api, t, [mk('A', 'fa', { occurred_at: ago(300) })], telemetry)).run(); // old backlog event
    expect(await groupRow(t.organizationId, g.id)).toMatchObject({ status: 'resolved', occurrence_count: '3' });
    expect(await kinds(t.organizationId)).toEqual(['new_error_group']);
  });

  it('a batch whose newest event is past the grace window flips even when an older event of the batch is inside it', async () => {
    const t = await tenant('fp-batch');
    await (await ingestAndProcess(api, t, [mk('A', 'fa')], telemetry)).run();
    const [g] = await groupRow(t.organizationId);
    await markResolved(t.organizationId, g.id, 90);
    await (await ingestAndProcess(api, t, [mk('A', 'fa', { occurred_at: ago(60) }), mk('A', 'fa')], telemetry)).run();
    expect(await groupRow(t.organizationId, g.id)).toMatchObject({ status: 'unresolved', regressed: true });
    expect((await kinds(t.organizationId)).filter((k) => k === 'error_regression')).toHaveLength(1);
  });

  it('ignored groups never flip and never emit', async () => {
    const t = await tenant('fp-ignored');
    await (await ingestAndProcess(api, t, [mk('A', 'fa')], telemetry)).run();
    const [g] = await groupRow(t.organizationId);
    const { ownerQuery } = await import('./catalog-util.js');
    await ownerQuery(t.organizationId, `UPDATE error_groups SET status = 'ignored' WHERE id = $1`, [g.id]);
    await (await ingestAndProcess(api, t, [mk('A', 'fa'), mk('A', 'fa')], telemetry)).run();
    expect(await groupRow(t.organizationId, g.id)).toMatchObject({ status: 'ignored', regressed: false, occurrence_count: '3' });
    expect(await kinds(t.organizationId)).toEqual(['new_error_group']);
  });

  it('redelivery of the same request after commit is a no-op; re-sending the same event ids as a new request inserts nothing and cannot flip', async () => {
    const t = await tenant('fp-redeliver');
    await (await ingestAndProcess(api, t, [mk('A', 'fa')], telemetry)).run();
    const [g] = await groupRow(t.organizationId);
    await markResolved(t.organizationId, g.id, 120);
    const ev = mk('A', 'fa');
    const first = await ingestAndProcess(api, t, [ev], telemetry);
    expect(await first.run()).toMatchObject({ status: 'processed', inserted: 1 });
    expect(await first.run()).toEqual({ status: 'noop' });
    const after = await groupRow(t.organizationId, g.id);
    expect(after).toMatchObject({ status: 'unresolved', regressed: true, occurrence_count: '2' });
    expect(await kinds(t.organizationId)).toEqual(['new_error_group', 'error_regression']);

    await markResolved(t.organizationId, g.id, 120); // resolved again; the same event arrives again in another request
    const again = await ingestAndProcess(api, t, [ev], telemetry);
    expect(await again.run()).toMatchObject({ status: 'processed', inserted: 0, duplicates: 1 });
    expect(await groupRow(t.organizationId, g.id)).toMatchObject({ status: 'resolved', occurrence_count: '2' });
    expect(await kinds(t.organizationId)).toEqual(['new_error_group', 'error_regression']);
  });

  it('crash after the writers (before commit) rolls back the flip AND the job; the next delivery flips once with one job', async () => {
    const t = await tenant('fp-crash');
    await (await ingestAndProcess(api, t, [mk('A', 'fa')], telemetry)).run();
    const [g] = await groupRow(t.organizationId);
    await markResolved(t.organizationId, g.id, 120);
    const exploding = telemetryWith(producer.sender);
    const orig = exploding.storeErrorEvents.bind(exploding);
    exploding.storeErrorEvents = async (tx, ctx, evs) => { const r = await orig(tx, ctx, evs); throw new Error('simulated crash after writes, before commit'); void r; };
    const p = await ingestAndProcess(api, t, [mk('A', 'fa')], exploding);
    await expect(p.run()).rejects.toThrow(/simulated crash/);
    expect(await groupRow(t.organizationId, g.id)).toMatchObject({ status: 'resolved', regressed: false, occurrence_count: '1' });
    expect(await kinds(t.organizationId)).toEqual(['new_error_group']);
    const { processIngestRequest } = await import('../src/modules/telemetry/process-request.js');
    const { dbs } = await import('./helpers.js');
    await processIngestRequest(dbs.worker, telemetry, p.job);
    expect(await groupRow(t.organizationId, g.id)).toMatchObject({ status: 'unresolved', regressed: true, occurrence_count: '2' });
    expect(await kinds(t.organizationId)).toEqual(['new_error_group', 'error_regression']);
  });

  it('transactional enqueue: a failing sender aborts the whole request (no event rows, no group, no job); the job row exists iff the events committed', async () => {
    const t = await tenant('fp-txn');
    const failing: JobSender = { async send() { throw new Error('queue unavailable'); } };
    const bad = new TelemetryService(new ErrorGroupingService(), undefined, failing);
    const p = await ingestAndProcess(api, t, [mk('A', 'fa')], bad);
    await expect(p.run()).rejects.toThrow(/queue unavailable/);
    expect(await groupRow(t.organizationId)).toHaveLength(0);
    expect(await fp(t.organizationId)).toHaveLength(0);
    const { processIngestRequest } = await import('../src/modules/telemetry/process-request.js');
    const { dbs } = await import('./helpers.js');
    await processIngestRequest(dbs.worker, telemetry, p.job);
    expect(await groupRow(t.organizationId)).toHaveLength(1);
    expect(await fp(t.organizationId)).toHaveLength(1);
  });
});
