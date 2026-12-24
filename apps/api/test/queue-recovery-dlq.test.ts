// Task 3.18, ADR-004 failure matrix: for EVERY Phase 3 queue family, real pg-boss + real PostgreSQL + the real WorkerService.runHandler (the exact function
// the worker runs for each job) prove
//   (1) installed queue configuration matches JOB_QUEUES (retry limit, backoff, expiry, dead-letter queue),
//   (2) a transient handler failure is retried exactly retryLimit more times (no retry storm) and then lands in the family's DLQ with the payload intact,
//   (3) a poison payload handled by the REAL handler goes to the DLQ on the FIRST failure (no retry) with the payload intact, and a healthy job beside it is not blocked.
// Isolation: each family gets a throwaway queue pair `qrtest-<hex>-<name>` created with the family's own options and deadLetter (the shared development queues carry a
// backlog of periodic tick jobs from earlier runs; this keeps the test from consuming or delaying anything real). Only the per-job retry DELAY is shortened (1 s, no
// backoff) so the whole matrix runs in under a minute; retry limit, expiry and dead-letter routing come from the queue exactly as installed.
// Redelivery idempotence per family is covered by existing suites and is referenced (not duplicated) in docs/phase3-evidence/3.18-e2e.md.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomBytes, randomUUID } from 'node:crypto';
import { Logger } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { PgBoss } from 'pg-boss';
import { createPool, makeDb, requireEnv } from '@nexus/database';
import { WorkerModule } from '../src/worker.module.js';
import { WorkerService } from '../src/worker.service.js';
import { ALL_JOB_QUEUES, JOB_QUEUES, JobHandlerRegistry, PgBossJobSender, type JobContext, type JobHandler, type QueueDef } from '../src/modules/platform/index.js';
import { TelemetryService } from '../src/modules/telemetry/telemetry.service.js';
import { pools, tenant } from './helpers.js';

// The families the plan names (3.18): rule fast path / evaluate / process-firing, correlation, incident-domain-event, notifications deliver, link-deployment, purge.
// The remaining Phase 3 queues are covered by the same loop when a handler is registered for them.
const REQUIRED = ['rule-fast-path', 'evaluate-rules', 'process-rule-firing', 'correlate-error-group', 'incident-domain-event', 'deliver-notification', 'link-deployment', 'purge-organization'] as const;

const RUN = randomBytes(4).toString('hex');
let app: Awaited<ReturnType<typeof NestFactory.createApplicationContext>>;
let boss: PgBoss;
let worker: WorkerService;
let ctx: JobContext;
let workerPool: ReturnType<typeof createPool>;
let live: { orgId: string };
const real = new Map<string, JobHandler>();
const families: Array<{ def: QueueDef; testQueue: QueueDef; handler: JobHandler }> = [];
const calls = new Map<string, number>(); // job id -> handler invocations (counted around the REAL handler, so retries are observable)

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const waitFor = async <T>(fn: () => Promise<T | null | undefined | false>, label: string, ms = 90_000): Promise<T> => {
  const end = Date.now() + ms;
  for (;;) { const v = await fn(); if (v) return v; if (Date.now() > end) throw new Error(`timeout waiting for ${label}`); await sleep(300); }
};
const job = async (id: string) => (await pools.owner.query(`SELECT state, retry_count, retry_limit, dead_letter, data FROM pgboss.job WHERE id = $1`, [id])).rows[0] as { state: string; retry_count: number; retry_limit: number; dead_letter: string; data: unknown } | undefined;
const dlqRows = async (dlq: string, marker: string) => (await pools.owner.query(`SELECT data FROM pgboss.job WHERE name = $1 AND data->>'marker' = $2`, [dlq, marker])).rows as Array<{ data: unknown }>;

beforeAll(async () => {
  live = { orgId: (await tenant('qr-live')).organizationId }; // a LIVE organization: the deleted-organization gate must let these jobs through
  app = await NestFactory.createApplicationContext(WorkerModule, { logger: false });
  for (const h of app.get(JobHandlerRegistry).handlers()) real.set(h.queue.name, h);
  workerPool = createPool(requireEnv('DATABASE_URL_WORKER'), { max: 5, applicationName: 'qr-test' });
  boss = new PgBoss({ connectionString: requireEnv('DATABASE_URL_OWNER'), max: 4, application_name: 'qr-test-queue', migrate: false, createSchema: false, schedule: false, supervise: false });
  boss.on('error', () => undefined);
  await boss.start();
  const sender = new PgBossJobSender();
  sender.setBoss(boss);
  worker = new WorkerService(app.get(TelemetryService), new JobHandlerRegistry(), sender);
  ctx = { db: makeDb(workerPool), log: new Logger('qr-test'), sender };

  for (const def of ALL_JOB_QUEUES) {
    const h = real.get(def.name);
    if (!h) continue;
    const testQueue: QueueDef = { ...def, name: `qrtest-${RUN}-${def.name}`, dlq: `qrtest-${RUN}-${def.name}-dlq` };
    await boss.createQueue(testQueue.dlq, {});
    await boss.createQueue(testQueue.name, { ...def.options, deadLetter: testQueue.dlq });
    // the REAL handler, observed: counts invocations, and fails transiently on demand (marker payloads) before reaching it
    const observed: JobHandler = {
      queue: testQueue,
      async handle(data, c, j) {
        calls.set(j.id, (calls.get(j.id) ?? 0) + 1);
        if (data && typeof data === 'object' && (data as { transient?: boolean }).transient) throw new Error('injected transient failure (database unavailable)');
        return h.handle(data, c, j);
      },
    };
    families.push({ def, testQueue, handler: observed });
    await boss.work<object>(testQueue.name, { ...def.work, pollingIntervalSeconds: 1, perJobResults: true }, (jobs) => worker.runHandler(observed, ctx, jobs));
  }
}, 180_000);

afterAll(async () => {
  try { await boss?.stop({ graceful: true, timeout: 10_000 }); } catch { /* best effort */ }
  const cleanup = new PgBoss({ connectionString: requireEnv('DATABASE_URL_OWNER'), max: 2, migrate: false, createSchema: false, schedule: false, supervise: false });
  cleanup.on('error', () => undefined);
  await cleanup.start();
  try { for (const f of families) { await cleanup.deleteQueue(f.testQueue.name).catch(() => undefined); await cleanup.deleteQueue(f.testQueue.dlq).catch(() => undefined); } } finally { await cleanup.stop({ graceful: true, timeout: 10_000 }); }
  await workerPool?.end();
  await app?.close();
  await Promise.all(Object.values(pools).map((p) => p.end()));
}, 120_000);

const send = async (f: { testQueue: QueueDef }, data: object, opts: Record<string, unknown> = {}) => {
  const id = await boss.send(f.testQueue.name, data, { priority: 100, retryDelay: 1, retryBackoff: false, ...opts });
  if (!id) throw new Error('send returned null');
  return id;
};

describe('Phase 3 queue families: installed configuration and registration', () => {
  it('every family named by the plan has a registered handler and an installed queue + DLQ matching JOB_QUEUES', async () => {
    for (const name of REQUIRED) expect(real.has(name), `${name} has a registered handler`).toBe(true);
    expect(families.length).toBeGreaterThanOrEqual(REQUIRED.length);
    for (const f of families) {
      const q = (await pools.owner.query(`SELECT retry_limit, retry_delay, retry_backoff, retry_delay_max, expire_seconds, dead_letter FROM pgboss.queue WHERE name = $1`, [f.def.name])).rows[0];
      expect(q, `${f.def.name} installed`).toBeDefined();
      expect(q.retry_limit, `${f.def.name} retry_limit`).toBe(f.def.options.retryLimit);
      expect(q.retry_delay, `${f.def.name} retry_delay`).toBe(f.def.options.retryDelay);
      expect(q.retry_backoff, `${f.def.name} retry_backoff`).toBe(f.def.options.retryBackoff);
      expect(q.expire_seconds, `${f.def.name} expire_seconds`).toBe(f.def.options.expireInSeconds);
      expect(q.dead_letter, `${f.def.name} dead_letter`).toBe(f.def.dlq);
      expect((await pools.owner.query(`SELECT 1 FROM pgboss.queue WHERE name = $1`, [f.def.dlq])).rowCount, `${f.def.dlq} installed`).toBe(1);
    }
  });
});

describe('transient handler failure: retried exactly retryLimit more times, then DLQ with the payload intact', () => {
  it('all families (concurrently): attempts == retryLimit + 1, original job failed, one DLQ copy, payload identical, no further attempts afterwards', async () => {
    const sent = await Promise.all(families.map(async (f) => {
      const payload = { organizationId: live.orgId, marker: `t-${randomUUID()}`, transient: true, ids: [randomUUID(), randomUUID()], nested: { a: 1, b: ['x'] } };
      return { f, payload, id: await send(f, payload) };
    }));
    // the longest family (retryLimit 8) needs 9 attempts at ~1 s retry delay + polling
    await Promise.all(sent.map(({ f, payload }) => waitFor(async () => (await dlqRows(f.testQueue.dlq, payload.marker)).length > 0, `${f.def.name} in DLQ`, 120_000)));
    await sleep(3000); // a retry storm would show up as extra invocations or extra DLQ copies now
    for (const { f, payload, id } of sent) {
      const orig = (await job(id))!;
      const attempts = f.def.options.retryLimit + 1;
      expect(calls.get(id), `${f.def.name} handler invocations`).toBe(attempts);
      expect(orig.state, `${f.def.name} original state`).toBe('failed');
      expect(orig.retry_count, `${f.def.name} retry_count`).toBe(f.def.options.retryLimit);
      const dlq = await dlqRows(f.testQueue.dlq, payload.marker);
      expect(dlq, `${f.def.name} DLQ copies`).toHaveLength(1);
      expect(dlq[0]!.data, `${f.def.name} DLQ payload`).toEqual(payload);
      expect(orig.data).toEqual(payload);
    }
  }, 180_000);
});

describe('worker crash: a job stuck active past its expiry is recovered by supervision and handled', () => {
  it('all families: an expired active job (killed worker) is retried and handled exactly once by the live worker (retryLimit 0 families dead-letter it with the payload), never duplicated', async () => {
    const sent = await Promise.all(families.map(async (f) => {
      // held for later: a long start delay keeps it from being fetched until we mark it active ourselves
      const payload = { organizationId: randomUUID(), marker: `c-${randomUUID()}`, ids: [randomUUID()] };
      const id = await send(f, payload, { startAfter: 3600 });
      await pools.owner.query(`UPDATE pgboss.job SET state = 'active', started_on = now() - interval '1 day', start_after = now() - interval '1 day' WHERE id = $1`, [id]);
      return { f, payload, id };
    }));
    for (const { f } of sent) await boss.supervise(f.testQueue.name); // the worker's maintenance tick: expire active jobs past expire_seconds
    for (const { f, id } of sent) await waitFor(async () => { const j = await job(id); return j && j.state !== 'active' && j.state !== 'retry' && j.state !== 'created'; }, `${f.def.name} recovered job settled`, 60_000);
    await sleep(2000);
    for (const { f, id, payload } of sent) {
      const j = (await job(id))!;
      expect((await pools.owner.query(`SELECT count(*)::int AS n FROM pgboss.job WHERE name = $1 AND data->>'marker' = $2`, [f.testQueue.name, payload.marker])).rows[0].n, `${f.def.name} no duplicate job`).toBe(1);
      if (f.def.options.retryLimit === 0) {
        // deliver-notification: queue-level retries are OFF by design (the delivery row carries attempts, backoff and the lease). An expired job therefore goes straight to the
        // DLQ with its payload; the row it belonged to is re-enqueued by the stale-delivery maintenance task (see notifications-deliver.test.ts "crash recovery").
        expect(calls.get(id) ?? 0, `${f.def.name} handler invocations`).toBe(0);
        expect(j.state, f.def.name).toBe('failed');
        expect((await dlqRows(f.testQueue.dlq, payload.marker))[0]?.data, `${f.def.name} DLQ payload`).toEqual(payload);
        continue;
      }
      expect(j.retry_count, `${f.def.name} retry_count after recovery`).toBe(1);
      expect(calls.get(id), `${f.def.name} handler invocations (the crashed attempt never reached the handler)`).toBe(1);
      expect(['completed', 'failed']).toContain(j.state);
      if (j.state === 'failed') expect(await dlqRows(f.testQueue.dlq, payload.marker), `${f.def.name} DLQ copy`).toHaveLength(1);
    }
  }, 120_000);
});

describe('poison payload through the REAL handler: DLQ on the first failure, payload intact, healthy jobs unaffected', () => {
  it('all families: a malformed payload (required fields missing) is invoked once, never retried, and dead-lettered with the payload intact', async () => {
    const sent = await Promise.all(families.map(async (f) => {
      const payload = { marker: `p-${randomUUID()}`, malformed: true }; // no organizationId, no ids: no schema accepts it
      return { f, payload, id: await send(f, payload, { retryDelay: 1 }) };
    }));
    await Promise.all(sent.map(({ f, payload }) => waitFor(async () => (await dlqRows(f.testQueue.dlq, payload.marker)).length > 0, `${f.def.name} poison in DLQ`, 60_000)));
    await sleep(3000);
    for (const { f, payload, id } of sent) {
      const orig = (await job(id))!;
      expect(calls.get(id), `${f.def.name} poison invocations`).toBe(1);
      expect(orig.state, `${f.def.name} poison original state`).toBe('failed');
      expect(orig.retry_count, `${f.def.name} poison retry_count`).toBe(0);
      const dlq = await dlqRows(f.testQueue.dlq, payload.marker);
      expect(dlq, `${f.def.name} poison DLQ copies`).toHaveLength(1);
      expect(dlq[0]!.data, `${f.def.name} poison DLQ payload`).toEqual(payload);
    }
  }, 120_000);

  it('a well-formed payload for an unknown tenant is a deterministic outcome: invoked once, never retried (completed no-op or dead-lettered with the payload)', async () => {
    const fam = (n: string) => families.find((f) => f.def.name === n)!;
    for (const name of ['rule-fast-path', 'process-rule-firing', 'incident-domain-event', 'deliver-notification', 'correlate-error-group', 'link-deployment'] as const) {
      const f = fam(name);
      const unknownTenant = { organizationId: randomUUID(), groupId: randomUUID(), firingId: randomUUID(), deliveryId: randomUUID(), ruleId: randomUUID(), incidentId: randomUUID(), deploymentId: randomUUID(), projectId: randomUUID(), environmentId: randomUUID(), serviceId: null, occurredAt: new Date().toISOString(), status: 'succeeded', release: 'r', marker: `u-${randomUUID()}` };
      const id = await send(f, unknownTenant);
      await waitFor(async () => { const j = await job(id); return j && (j.state === 'completed' || j.state === 'failed'); }, `${name} unknown tenant settled`, 30_000);
      await sleep(2500);
      const j = (await job(id))!;
      expect(calls.get(id), `${name} unknown-tenant invocations`).toBe(1); // never retried: deterministic outcome, no retry storm
      expect(['completed', 'failed'], name).toContain(j.state);
      if (j.state === 'failed') expect(await dlqRows(f.testQueue.dlq, unknownTenant.marker), `${name} dead-lettered with payload`).toHaveLength(1);
    }
  }, 120_000);

  it('a poison job does not block a healthy job queued behind it in the same family', async () => {
    const f = families.find((x) => x.def.name === 'incident-domain-event')!;
    const poison = { marker: `pb-${randomUUID()}`, malformed: true };
    const healthyMarker = `hb-${randomUUID()}`;
    const poisonId = await send(f, poison);
    // a healthy job for this family is "valid payload for a tenant that does not exist": it must settle (completed or its own DLQ), not wait behind the poison
    const healthyId = await send(f, { organizationId: randomUUID(), eventId: randomUUID(), marker: healthyMarker });
    await waitFor(async () => (await dlqRows(f.testQueue.dlq, poison.marker)).length > 0, 'poison dead-lettered', 30_000);
    await waitFor(async () => { const j = await job(healthyId); return j && j.state !== 'created' && j.state !== 'active'; }, 'healthy job settled', 30_000);
    expect((await job(poisonId))!.retry_count).toBe(0);
  }, 90_000);

  it('the real per-queue policy table is what the worker runs: deliver-notification never retries at queue level (retryLimit 0), the others retry', () => {
    expect(JOB_QUEUES.deliverNotification.options.retryLimit).toBe(0);
    for (const q of ALL_JOB_QUEUES.filter((x) => x.name !== 'deliver-notification' && x.name !== 'rotate-channel-keys')) expect(q.options.retryLimit, q.name).toBeGreaterThanOrEqual(2);
  });
});
