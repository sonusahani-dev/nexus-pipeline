// Worker integration tests: real PostgreSQL (nexus_worker role), real pg-boss, real HTTP ingestion in front.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { createPool, schema, withTenant } from '@nexus/database';
import { uuidv7 } from '@nexus/shared';
import { bootApp, dbs, event, inboxRows, jobsFor, pools, post, tenant, type Booted } from './helpers.js';
import { WorkerService } from '../src/worker.service.js';
import { TelemetryService } from '../src/modules/telemetry/telemetry.service.js';
import { ErrorGroupingService } from '../src/modules/errors/error-grouping.service.js';
import { PoisonError, processIngestRequest } from '../src/modules/telemetry/process-request.js';
import { runPartitionMaintenance } from '../src/modules/telemetry/partition-maintenance.js';
import { QUEUES } from '../src/modules/platform/queue.js';
import { requireEnv } from '@nexus/database';

let api: Booted;
const telemetry = new TelemetryService(new ErrorGroupingService());
beforeAll(async () => { api = await bootApp(); });
afterAll(async () => { await api.close(); await Promise.all(Object.values(pools).map((p) => p.end())); });

const waitFor = async <T>(fn: () => Promise<T | null | undefined | false>, label: string, ms = 30_000): Promise<T> => {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timeout waiting for ${label}`);
    await new Promise((r) => setTimeout(r, 150));
  }
};
const groups = (org: string) => withTenant(dbs.worker, org, (tx) => tx.select().from(schema.errorGroups));
const events = (org: string) => withTenant(dbs.worker, org, (tx) => tx.select().from(schema.errorEvents));
const jobOf = (requestId: string) => ({ requestId, organizationId: '', receivedAt: '' });

async function accept(t: Awaited<ReturnType<typeof tenant>>, evs: unknown[]) {
  const r = await post(api.url, { key: t.apiKey, body: { schema_version: 1, events: evs } });
  expect(r.status).toBe(202);
  const row = (await inboxRows(t.organizationId)).find((x) => x.id === r.json.request_id)!;
  return { requestId: r.json.request_id as string, job: { requestId: row.id, organizationId: t.organizationId, receivedAt: row.receivedAt.toISOString() } };
}

describe('processIngestRequest (handler, called directly)', () => {
  it('persists typed events, groups them by fingerprint, counts correctly and stamps processed_at', async () => {
    const t = await tenant('proc');
    const a1 = event(); const a2 = event({ payload: undefined }, {}); // same fingerprint as a1 (same type/frames), different ids
    const other = event({}, { type: 'TypeError', message: 'x is not a function', stacktrace: { frames: [{ function: 'run', filename: 'src/other.ts', lineno: 5, in_app: true }] } });
    const { job } = await accept(t, [a1, event(), other]);
    const res = await processIngestRequest(dbs.worker, telemetry, job);
    expect(res).toMatchObject({ status: 'processed', received: 3, inserted: 3, duplicates: 0, groups: 2 });
    const gs = await groups(t.organizationId);
    expect(gs).toHaveLength(2);
    expect(gs.map((g) => g.occurrenceCount).sort()).toEqual([1, 2]);
    expect((await events(t.organizationId))).toHaveLength(3);
    const big = gs.find((g) => g.occurrenceCount === 2)!;
    expect(big).toMatchObject({ type: 'DatabaseConnectionTimeout', fpVersion: 'v1' });
    expect(big.culprit).toContain('src/db/pool.ts');
    const row = (await inboxRows(t.organizationId)).find((x) => x.id === job.requestId)!;
    expect(row.processedAt).not.toBeNull();
    void a2;
  });

  it('redelivery is a no-op: second run changes nothing (processed_at check), counters do not double', async () => {
    const t = await tenant('redeliver');
    const { job } = await accept(t, [event(), event()]);
    expect((await processIngestRequest(dbs.worker, telemetry, job)).status).toBe('processed');
    expect(await processIngestRequest(dbs.worker, telemetry, job)).toEqual({ status: 'noop' });
    expect(await events(t.organizationId)).toHaveLength(2);
    expect((await groups(t.organizationId))[0]!.occurrenceCount).toBe(2);
  });

  it('crash before commit leaves nothing; a later delivery processes it exactly once', async () => {
    const t = await tenant('crash');
    const { job } = await accept(t, [event(), event()]);
    const exploding = new TelemetryService(new ErrorGroupingService());
    const orig = exploding.storeErrorEvents.bind(exploding);
    exploding.storeErrorEvents = async (tx, ctx, evs) => { await orig(tx, ctx, evs); throw new Error('simulated crash after writes, before commit'); };
    await expect(processIngestRequest(dbs.worker, exploding, job)).rejects.toThrow(/simulated crash/);
    expect(await events(t.organizationId)).toHaveLength(0);
    expect(await groups(t.organizationId)).toHaveLength(0);
    expect((await inboxRows(t.organizationId))[0]!.processedAt).toBeNull();
    await processIngestRequest(dbs.worker, telemetry, job);
    expect(await events(t.organizationId)).toHaveLength(2);
  });

  it('event-level dedup: the same event_id arriving in a different request is stored once and counted once', async () => {
    const t = await tenant('dedup');
    const e = event();
    const one = await accept(t, [e]);
    const two = await accept(t, [e]); // different request (different body hash... same events), same event ids
    await processIngestRequest(dbs.worker, telemetry, one.job);
    const second = await processIngestRequest(dbs.worker, telemetry, two.job);
    expect(second).toMatchObject({ status: 'processed', inserted: 0, duplicates: 1 });
    expect(await events(t.organizationId)).toHaveLength(1);
    expect((await groups(t.organizationId))[0]!.occurrenceCount).toBe(1);
  });

  it('concurrent deliveries of the same request produce exactly one set of rows', async () => {
    const t = await tenant('concurrent');
    const { job } = await accept(t, Array.from({ length: 5 }, () => event()));
    const rs = await Promise.all([1, 2, 3].map(() => processIngestRequest(dbs.worker, telemetry, job)));
    expect(rs.filter((r) => r.status === 'processed')).toHaveLength(1);
    expect(await events(t.organizationId)).toHaveLength(5);
    expect((await groups(t.organizationId))[0]!.occurrenceCount).toBe(5);
  });

  it('concurrent requests hitting the same new group do not deadlock or lose counts', async () => {
    const t = await tenant('hotgroup');
    const reqs = await Promise.all(Array.from({ length: 6 }, () => accept(t, [event(), event(), event()])));
    await Promise.all(reqs.map((r) => processIngestRequest(dbs.worker, telemetry, r.job)));
    const gs = await groups(t.organizationId);
    expect(gs).toHaveLength(1);
    expect(gs[0]!.occurrenceCount).toBe(18);
  });

  it('tenant mismatch is poison: a request id belonging to another org is invisible, nothing is written, error is PoisonError', async () => {
    const a = await tenant('pa');
    const b = await tenant('pb');
    const { job } = await accept(a, [event()]);
    await expect(processIngestRequest(dbs.worker, telemetry, { ...job, organizationId: b.organizationId })).rejects.toBeInstanceOf(PoisonError);
    expect(await events(b.organizationId)).toHaveLength(0);
    expect(await events(a.organizationId)).toHaveLength(0);
    await expect(processIngestRequest(dbs.worker, telemetry, { requestId: uuidv7(), organizationId: a.organizationId, receivedAt: new Date().toISOString() })).rejects.toBeInstanceOf(PoisonError);
    await expect(processIngestRequest(dbs.worker, telemetry, { ...jobOf('x') } as never)).rejects.toBeInstanceOf(PoisonError);
  });

  it('group metadata: first/last seen follow occurred_at, not processing order; title follows the newest event', async () => {
    const t = await tenant('times');
    const old = event({ occurred_at: new Date(Date.now() - 3 * 3600_000).toISOString() }, { message: 'old message' });
    const fresh = event({ occurred_at: new Date(Date.now() - 60_000).toISOString() }, { message: 'fresh message' });
    const r1 = await accept(t, [fresh]);
    const r2 = await accept(t, [old]);
    await processIngestRequest(dbs.worker, telemetry, r1.job);
    await processIngestRequest(dbs.worker, telemetry, r2.job); // processed AFTER the newer one
    const g = (await groups(t.organizationId))[0]!;
    expect(g.occurrenceCount).toBe(2);
    expect(g.title).toBe('fresh message');
    expect(g.firstSeenAt.getTime()).toBeLessThan(g.lastSeenAt.getTime());
    expect(Date.now() - g.firstSeenAt.getTime()).toBeGreaterThan(2.9 * 3600_000);
  });

  it('services are auto-registered under the credential project', async () => {
    const t = await tenant('svc');
    const { job } = await accept(t, [event({ service: { name: 'checkout' } }), event({ service: { name: 'payment-api' } })]);
    await processIngestRequest(dbs.worker, telemetry, job);
    const svcs = await withTenant(dbs.worker, t.organizationId, (tx) => tx.select().from(schema.services).where(eq(schema.services.projectId, t.projectId)));
    expect(svcs.map((s) => s.name).sort()).toEqual(['checkout', 'payment-api']);
  });
});

describe('worker runtime (pg-boss consumer)', () => {
  const startWorker = async () => { const w = new WorkerService(telemetry); await w.start({ worker: requireEnv('DATABASE_URL_WORKER'), maint: requireEnv('DATABASE_URL_MAINT') }); return w; };

  it('end to end through the queue: HTTP accept -> worker consumes the job -> events grouped; the inbox row is stamped', async () => {
    const t = await tenant('queue');
    const r = await post(api.url, { key: t.apiKey, body: { schema_version: 1, events: [event(), event()] } });
    const w = await startWorker();
    try {
      await waitFor(async () => (await inboxRows(t.organizationId)).find((x) => x.id === r.json.request_id)?.processedAt, 'processed_at');
      expect(await events(t.organizationId)).toHaveLength(2);
      expect((await groups(t.organizationId))[0]!.occurrenceCount).toBe(2);
      await waitFor(async () => (await jobsFor(r.json.request_id))[0]?.state === 'completed', 'job completed');
    } finally { await w.stop(); }
  });

  it('poison job goes to the DLQ on its first failure (no retries) and does not block other jobs', async () => {
    const a = await tenant('dlq-a');
    const b = await tenant('dlq-b');
    const foreign = await accept(a, [event()]);
    await pools.owner.query(`DELETE FROM pgboss.job WHERE name = $1 AND data->>'requestId' = $2`, [QUEUES.processIngestRequest, foreign.requestId]);
    // job for org B pointing at org A's request: invisible under B -> poison
    await withTenant(dbs.worker, b.organizationId, async () => undefined);
    const poisonId = (await pools.owner.query(
      `INSERT INTO pgboss.job (id, name, data, state, retry_limit, retry_delay, retry_backoff, expire_seconds, dead_letter, policy)
       SELECT gen_random_uuid(), name, $2::jsonb, 'created', retry_limit, retry_delay, retry_backoff, expire_seconds, dead_letter, policy
         FROM pgboss.queue WHERE name = $1 RETURNING id`,
      [QUEUES.processIngestRequest, JSON.stringify({ requestId: foreign.requestId, organizationId: b.organizationId, receivedAt: foreign.job.receivedAt })])).rows[0].id as string;
    const good = await post(api.url, { key: b.apiKey, body: { schema_version: 1, events: [event()] } });
    const w = await startWorker();
    try {
      await waitFor(async () => (await inboxRows(b.organizationId)).find((x) => x.id === good.json.request_id)?.processedAt, 'good job processed');
      const dlq = await waitFor(async () => {
        const r = await pools.owner.query(`SELECT data FROM pgboss.job WHERE name = $1 AND data->>'requestId' = $2`, [QUEUES.processIngestRequestDlq, foreign.requestId]);
        return r.rows.length ? r.rows : null;
      }, 'poison in DLQ');
      expect(dlq).toHaveLength(1);
      const orig = await pools.owner.query(`SELECT retry_count, state FROM pgboss.job WHERE id = $1`, [poisonId]);
      expect(orig.rows[0].retry_count).toBe(0);
    } finally { await w.stop(); }
  });

  it('a job stuck active after a worker crash is recovered and processed exactly once (expiry + maintenance)', async () => {
    const t = await tenant('recover');
    const r = await post(api.url, { key: t.apiKey, body: { schema_version: 1, events: [event()] } });
    // simulate a killed worker: mark the job active with an already-expired start time
    await pools.owner.query(`UPDATE pgboss.job SET state = 'active', started_on = now() - interval '10 minutes', retry_count = 0 WHERE name = $1 AND data->>'requestId' = $2`, [QUEUES.processIngestRequest, r.json.request_id]);
    const w = await startWorker();
    try {
      await waitFor(async () => (await inboxRows(t.organizationId)).find((x) => x.id === r.json.request_id)?.processedAt, 'recovered job processed', 90_000);
      expect(await events(t.organizationId)).toHaveLength(1);
    } finally { await w.stop(); }
  }, 120_000);
});

describe('partition maintenance (as nexus_maint)', () => {
  it('provisions ahead idempotently with RLS on every partition, and a second run creates nothing', async () => {
    const maint = createPool(requireEnv('DATABASE_URL_MAINT'), { max: 2 });
    try {
      await runPartitionMaintenance(maint);
      const second = await runPartitionMaintenance(maint);
      expect(second.provisioned).toEqual([]);
      expect(second.problems).toEqual([]);
    } finally { await maint.end(); }
  });
});
