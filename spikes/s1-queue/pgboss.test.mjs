// S-1: pg-boss + Drizzle validation. Producer runs as s1_app, workers as s1_worker (non-owner, RLS enforced,
// NO DDL privileges: migrate/createSchema disabled at runtime).
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { sql } from 'drizzle-orm';
import { drizzle as drizzleProxy } from 'drizzle-orm/pg-proxy';
import { PgBoss } from 'pg-boss';
import { pool } from '../lib/config.mjs';
import { setupDb, runtimeBoss, rolePool, drizzleFor, withTenant, bossDbFromTx, waitFor, url, DB } from './common.mjs';
import { processRequest, countEvents } from './handlers.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const uuid = () => crypto.randomUUID();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = {};

let appPool, workerPool, app, workerDb, producer, ownerBoss, su;

async function accept(org, { n = 3, queue = 'ingest', send = true, sendOpts = {}, throwAfter = false } = {}) {
  const requestId = uuid();
  let jobId;
  await withTenant(app, org, async (tx) => {
    await tx.execute(sql`insert into ingest_requests (id, organization_id, payload) values (${requestId}, ${org}, ${JSON.stringify({ n })}::jsonb)`);
    if (send) jobId = await producer.send(queue, { requestId, organizationId: org }, { db: bossDbFromTx(tx), ...sendOpts });
    if (throwAfter) throw new Error('simulated failure after enqueue, before commit');
  });
  return { requestId, jobId };
}

async function jobState(queue, id) {
  const j = await producer.getJobById(queue, id);
  return j ? { state: j.state, retryCount: j.retryCount, output: j.output } : null;
}

describe('S-1 pg-boss + Drizzle', () => {
  before(async () => {
    await setupDb();
    appPool = rolePool('s1_app', { max: 12 });
    workerPool = rolePool('s1_worker', { max: 12 });
    app = drizzleFor(appPool);
    workerDb = drizzleFor(workerPool);
    su = pool('superuser', DB, { max: 2 });
    producer = runtimeBoss('s1_app');
    await producer.start();
    ownerBoss = new PgBoss({ connectionString: url('s1_owner'), supervise: false, schedule: false });
    ownerBoss.on('error', () => {});
    await ownerBoss.start();
  });

  after(async () => {
    fs.mkdirSync(path.join(here, 'results'), { recursive: true });
    const v = (await su.query('show server_version')).rows[0].server_version.split(' ')[0];
    fs.writeFileSync(path.join(here, 'results', `pgboss-pg${v}.json`), JSON.stringify(results, null, 2));
    await producer.stop({ graceful: true, wait: true });
    await ownerBoss.stop({ graceful: true, wait: true });
    await Promise.all([appPool.end(), workerPool.end(), su.end()]);
  });

  it('runtime roles: producer/worker are non-owner non-superuser and start pg-boss with NO DDL (migrate/createSchema off)', async () => {
    const r = await appPool.query(`select rolsuper, rolbypassrls from pg_roles where rolname = current_user`);
    assert.deepEqual(r.rows[0], { rolsuper: false, rolbypassrls: false });
    const ddl = await appPool.query(`select has_schema_privilege('pgboss','CREATE') as can_create`);
    assert.equal(ddl.rows[0].can_create, false);
  });

  it('atomic commit: business row and job commit together via a Drizzle transaction (db adapter)', async () => {
    const org = uuid();
    const { requestId, jobId } = await accept(org);
    assert.ok(jobId, 'send returned a job id');
    const st = await jobState('ingest', jobId);
    assert.equal(st.state, 'created');
    const rows = await withTenant(app, org, (tx) => tx.execute(sql`select id from ingest_requests where id=${requestId}`));
    assert.equal(rows.rows.length, 1);
    await producer.deleteJob('ingest', jobId);
  });

  it('rollback: when the Drizzle transaction rolls back, BOTH the business row and the job vanish', async () => {
    const org = uuid();
    let requestId;
    let jobId;
    await assert.rejects(async () => {
      await withTenant(app, org, async (tx) => {
        requestId = uuid();
        await tx.execute(sql`insert into ingest_requests (id, organization_id, payload) values (${requestId}, ${org}, '{}'::jsonb)`);
        jobId = await producer.send('ingest', { requestId, organizationId: org }, { db: bossDbFromTx(tx) });
        throw new Error('boom');
      });
    }, /boom/);
    assert.equal(await producer.getJobById('ingest', jobId), null, 'job must not exist after rollback');
    const rows = await withTenant(app, org, (tx) => tx.execute(sql`select id from ingest_requests where id=${requestId}`));
    assert.equal(rows.rows.length, 0);
  });

  it('control: WITHOUT the db option the dual write leaves an orphan job after rollback (why transactional enqueue matters)', async () => {
    const org = uuid();
    let jobId;
    await assert.rejects(async () => {
      await withTenant(app, org, async (tx) => {
        const requestId = uuid();
        await tx.execute(sql`insert into ingest_requests (id, organization_id, payload) values (${requestId}, ${org}, '{}'::jsonb)`);
        jobId = await producer.send('ingest', { requestId, organizationId: org }); // own pool connection
        throw new Error('boom');
      });
    }, /boom/);
    const orphan = await producer.getJobById('ingest', jobId);
    assert.ok(orphan, 'orphan job exists although the business transaction rolled back');
    await producer.deleteJob('ingest', jobId);
  });

  it('visibility: a job enqueued in an uncommitted transaction is not delivered until COMMIT', async () => {
    await ownerBoss.createQueue('q_vis', { retryLimit: 0 });
    const org = uuid();
    const seen = [];
    const worker = runtimeBoss('s1_worker');
    await worker.start();
    await worker.work('q_vis', { pollingIntervalSeconds: 0.5 }, async (jobs) => { for (const j of jobs) seen.push({ id: j.id, at: Date.now() }); });
    let commitAt;
    await withTenant(app, org, async (tx) => {
      const requestId = uuid();
      await tx.execute(sql`insert into ingest_requests (id, organization_id, payload) values (${requestId}, ${org}, '{}'::jsonb)`);
      await producer.send('q_vis', { requestId, organizationId: org }, { db: bossDbFromTx(tx) });
      await sleep(1800); // several worker polls happen while the transaction is open
      assert.equal(seen.length, 0, 'job delivered before commit');
      commitAt = Date.now();
    });
    await waitFor(() => seen.length === 1, { label: 'delivery after commit' });
    assert.ok(seen[0].at >= commitAt);
    await worker.stop({ graceful: true, wait: true });
  });

  it('worker processing under RLS as s1_worker: idempotent handler inserts typed rows once and marks processed', async () => {
    const org = uuid();
    const { requestId, jobId } = await accept(org, { n: 5 });
    const worker = runtimeBoss('s1_worker');
    await worker.start();
    await worker.work('ingest', { pollingIntervalSeconds: 0.5 }, async (jobs) => { for (const j of jobs) await processRequest(workerDb, j.data); });
    await waitFor(async () => (await jobState('ingest', jobId))?.state === 'completed', { label: 'job completion' });
    assert.equal(await countEvents(workerDb, org, requestId), 5);
    await worker.stop({ graceful: true, wait: true });
  });

  it('retry + dead-letter: always-failing handler is attempted 1 + retryLimit times, then lands in the DLQ with its payload', async () => {
    const org = uuid();
    const { jobId } = await accept(org, { queue: 'ingest_fast_retry' });
    const worker = runtimeBoss('s1_worker');
    await worker.start();
    const attempts = [];
    await worker.work('ingest_fast_retry', { pollingIntervalSeconds: 0.5 }, async (jobs) => {
      for (const j of jobs) { attempts.push({ retryCount: j.retryCount, at: Date.now() }); throw new Error('always fails'); }
    });
    await waitFor(async () => (await jobState('ingest_fast_retry', jobId))?.state === 'failed', { timeoutMs: 30000, label: 'terminal failure' });
    assert.equal(attempts.length, 3, 'initial attempt + retryLimit(2) retries');
    assert.deepEqual(attempts.map((a) => a.retryCount), [0, 1, 2]);
    const dlq = await waitFor(async () => {
      const r = await su.query(`select data from pgboss.job where name = 'ingest_dlq' and data->>'organizationId' = $1`, [org]);
      return r.rows.length ? r.rows : null;
    }, { label: 'DLQ entry' });
    assert.equal(dlq.length, 1);
    results.retry_gaps_ms = attempts.slice(1).map((a, i) => a.at - attempts[i].at);
    await worker.stop({ graceful: true, wait: true });
  });

  it('poison: perJobResults "deadletter" routes straight to the DLQ with NO retries (tenant-mismatch pattern)', async () => {
    const org = uuid();
    const other = uuid();
    // job whose request id belongs to ANOTHER tenant: invisible under the job's org -> PoisonError
    const foreign = await accept(other);
    let jobId;
    await withTenant(app, org, async (tx) => {
      jobId = await producer.send('ingest', { requestId: foreign.requestId, organizationId: org }, { db: bossDbFromTx(tx) });
    });
    await producer.deleteJob('ingest', foreign.jobId); // keep other tenant's job out of this worker
    const worker = runtimeBoss('s1_worker');
    await worker.start();
    let calls = 0;
    await worker.work('ingest', { pollingIntervalSeconds: 0.5, perJobResults: true }, async (jobs) => {
      const out = [];
      for (const j of jobs) {
        calls++;
        try { await processRequest(workerDb, j.data); out.push({ id: j.id, status: 'completed' }); }
        catch (e) { out.push({ id: j.id, status: e.name === 'PoisonError' ? 'deadletter' : 'failed' }); }
      }
      return out;
    });
    await waitFor(async () => {
      const r = await su.query(`select 1 from pgboss.job where name = 'ingest_dlq' and data->>'organizationId' = $1`, [org]);
      return r.rows.length;
    }, { label: 'poison in DLQ' });
    assert.equal(calls, 1, 'poison must not be retried');
    await worker.stop({ graceful: true, wait: true });
  });

  it('duplicate delivery: handler commits then fails before ack -> redelivery is a no-op; exactly one set of rows', async () => {
    const org = uuid();
    const { requestId, jobId } = await accept(org, { queue: 'ingest_fast_retry', n: 4 });
    const worker = runtimeBoss('s1_worker');
    await worker.start();
    const log = [];
    await worker.work('ingest_fast_retry', { pollingIntervalSeconds: 0.5 }, async (jobs) => {
      for (const j of jobs) {
        const r = await processRequest(workerDb, j.data);
        log.push(r);
        if (log.length === 1) throw new Error('crash after commit, before ack'); // at-least-once redelivery
      }
    });
    await waitFor(async () => (await jobState('ingest_fast_retry', jobId))?.state === 'completed', { timeoutMs: 20000, label: 'completion after redelivery' });
    assert.deepEqual(log, ['processed', 'noop']);
    assert.equal(await countEvents(workerDb, org, requestId), 4, 'no duplicate rows');
    await worker.stop({ graceful: true, wait: true });
  });

  it('transactional worker: writes via the handler db commit WITH job completion; throw rolls both back and retries', async () => {
    await ownerBoss.createQueue('q_tx', { retryLimit: 3, retryDelay: 1 });
    const org = uuid();
    const reqId = uuid();
    let jobId;
    await withTenant(app, org, async (tx) => {
      await tx.execute(sql`insert into ingest_requests (id, organization_id, payload) values (${reqId}, ${org}, '{}'::jsonb)`);
      jobId = await producer.send('q_tx', { requestId: reqId, organizationId: org }, { db: bossDbFromTx(tx) });
    });
    const worker = runtimeBoss('s1_worker');
    await worker.start();
    let attempt = 0;
    const sideEffectsDuringFirst = [];
    await worker.work('q_tx', { pollingIntervalSeconds: 0.5, transactional: true }, async (jobs, db) => {
      for (const j of jobs) {
        attempt++;
        await db.executeSql(`select set_config('app.org_id', $1, true)`, [j.data.organizationId]);
        await db.executeSql(`insert into side_effects (organization_id, request_id, note) values ($1, $2, $3)`, [j.data.organizationId, j.data.requestId, `attempt ${attempt}`]);
        if (attempt === 1) {
          const inTx = await db.executeSql(`select count(*)::int as n from side_effects`);
          sideEffectsDuringFirst.push(inTx.rows[0].n);
          throw new Error('fail attempt 1 -> everything rolls back');
        }
      }
    });
    await waitFor(async () => (await jobState('q_tx', jobId))?.state === 'completed', { timeoutMs: 20000, label: 'tx worker completion' });
    const rows = await withTenant(workerDb, org, (tx) => tx.execute(sql`select note from side_effects order by id`));
    assert.deepEqual(rows.rows.map((r) => r.note), ['attempt 2'], 'attempt-1 write rolled back; only attempt-2 committed');
    assert.deepEqual(sideEffectsDuringFirst, [1]);
    await worker.stop({ graceful: true, wait: true });
  });

  it('transactional worker + Drizzle: pg-proxy over the handler db lets Drizzle queries run inside the job transaction', async () => {
    await ownerBoss.createQueue('q_tx_drizzle', { retryLimit: 0 });
    const org = uuid();
    const reqId = uuid();
    let jobId;
    await withTenant(app, org, async (tx) => {
      await tx.execute(sql`insert into ingest_requests (id, organization_id, payload) values (${reqId}, ${org}, '{"n":2}'::jsonb)`);
      jobId = await producer.send('q_tx_drizzle', { requestId: reqId, organizationId: org }, { db: bossDbFromTx(tx) });
    });
    const worker = runtimeBoss('s1_worker');
    await worker.start();
    let note = 'handler-did-not-run';
    await worker.work('q_tx_drizzle', { pollingIntervalSeconds: 0.5, transactional: true }, async (jobs, db) => {
      // pg-proxy callback: executeSql returns object rows; pg-proxy 'all' wants arrays, 'execute' mode accepts rows as arrays too
      const proxied = drizzleProxy(async (query, params, method) => {
        const r = await db.executeSql(query, params);
        return { rows: method === 'all' ? r.rows.map((row) => Object.values(row)) : r.rows };
      });
      for (const j of jobs) {
        await proxied.execute(sql`select set_config('app.org_id', ${j.data.organizationId}, true)`);
        const q = await proxied.execute(sql`select count(*)::int as n from ingest_requests where id = ${j.data.requestId}`);
        note = JSON.stringify(q.rows ?? q);
      }
    });
    await waitFor(async () => (await jobState('q_tx_drizzle', jobId))?.state === 'completed', { label: 'proxy worker completion' });
    assert.ok(note.includes('1'), `drizzle pg-proxy query ran inside job tx: ${note}`);
    await worker.stop({ graceful: true, wait: true });
  });

  for (const mode of ['before_commit', 'after_commit']) {
    it(`crash recovery (kill -9, ${mode}): job is recovered after expiry by a surviving worker; rows exist exactly once`, async () => {
      const org = uuid();
      const { requestId, jobId } = await accept(org, { queue: 'ingest_short_expiry', n: 3 });
      const child = spawn(process.execPath, [path.join(here, 'crash-worker.mjs')], {
        env: { ...process.env, CRASH_MODE: mode, QUEUE: 'ingest_short_expiry' },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      const exit = await new Promise((resolve) => child.on('exit', (code, signal) => resolve({ code, signal })));
      assert.ok(exit.signal === 'SIGKILL' || exit.code !== 0, `child must die abnormally: ${JSON.stringify(exit)}`);
      const afterKill = await jobState('ingest_short_expiry', jobId);
      assert.equal(afterKill.state, 'active', 'job stuck active after worker death (not yet expired)');
      const killedAt = Date.now();
      // surviving worker WITH supervision (expiry of stuck active jobs is a maintenance duty)
      // NOTE: expiry of stuck active jobs runs on maintenanceIntervalSeconds (default = hours!), not on
      // superviseIntervalSeconds. Tuned here; production must set it deliberately (finding F-S1-3).
      const survivor = runtimeBoss('s1_worker', { supervise: true, superviseIntervalSeconds: 1, maintenanceIntervalSeconds: 2, monitorIntervalSeconds: 1 });
      let superviseError = null;
      survivor.on('error', (e) => { superviseError = e.message; });
      try {
        await survivor.start();
        const log = [];
        await survivor.work('ingest_short_expiry', { pollingIntervalSeconds: 0.5 }, async (jobs) => { for (const j of jobs) log.push(await processRequest(workerDb, j.data)); });
        await waitFor(async () => (await jobState('ingest_short_expiry', jobId))?.state === 'completed', { timeoutMs: 40000, label: 'recovery' });
        results[`recovery_ms_${mode}`] = Date.now() - killedAt;
        results[`supervise_error_${mode}`] = superviseError;
        assert.equal(await countEvents(workerDb, org, requestId), 3, 'exactly one set of rows');
        assert.deepEqual(log, [mode === 'before_commit' ? 'processed' : 'noop']);
      } finally {
        await survivor.stop({ graceful: true, wait: true });
      }
    });
  }

  it('queue created AFTER initial grants is usable by runtime roles without re-granting (parent-table privileges suffice)', async () => {
    await ownerBoss.createQueue('q_late', { retryLimit: 0 });
    const org = uuid();
    const jobId = await withTenant(app, org, (tx) => producer.send('q_late', { organizationId: org }, { db: bossDbFromTx(tx) }));
    assert.ok(jobId);
    await producer.deleteJob('q_late', jobId);
  });

  it('measure: end-to-end throughput, 3000 batch jobs, 8 concurrent producers (Drizzle tx + enqueue), 2 workers x batchSize 10', async () => {
    const total = 3000;
    const org = uuid();
    const procRows = [];
    const workers = [];
    let done = 0;
    for (let w = 0; w < 2; w++) {
      const b = runtimeBoss('s1_worker');
      await b.start();
      await b.work('ingest', { pollingIntervalSeconds: 0.5, batchSize: 10, localConcurrency: 2 }, async (jobs) => {
        await Promise.all(jobs.map((j) => processRequest(workerDb, j.data)));
        done += jobs.length;
      });
      workers.push(b);
    }
    const t0 = performance.now();
    let next = 0;
    await Promise.all(Array.from({ length: 8 }, async () => {
      while (next < total) { next++; await accept(org, { n: 2 }); }
    }));
    const enqueueMs = performance.now() - t0;
    await waitFor(() => done >= total, { timeoutMs: 120000, label: 'drain' });
    const drainMs = performance.now() - t0;
    const lat = await su.query(`select
        percentile_cont(0.5) within group (order by extract(epoch from (started_on - created_on))*1000) as p50_pickup_ms,
        percentile_cont(0.95) within group (order by extract(epoch from (started_on - created_on))*1000) as p95_pickup_ms,
        percentile_cont(0.99) within group (order by extract(epoch from (completed_on - created_on))*1000) as p99_total_ms
      from pgboss.job where name='ingest' and data->>'organizationId' = $1 and state='completed'`, [org]);
    results.throughput_pgboss = {
      jobs: total, enqueue_jobs_per_s: +(total / (enqueueMs / 1000)).toFixed(1), end_to_end_jobs_per_s: +(total / (drainMs / 1000)).toFixed(1),
      p50_pickup_ms: Math.round(lat.rows[0].p50_pickup_ms), p95_pickup_ms: Math.round(lat.rows[0].p95_pickup_ms), p99_total_ms: Math.round(lat.rows[0].p99_total_ms),
    };
    for (const b of workers) await b.stop({ graceful: true, wait: true });
    assert.ok(done >= total);
  });

  it('measure: same throughput shape with burstWhenBatchFull enabled (default is off => poll-interval-bound)', async () => {
    await ownerBoss.createQueue('q_burst', { retryLimit: 3, retryDelay: 1, expireInSeconds: 3600 });
    const total = 3000;
    const org = uuid();
    let done = 0;
    const workers = [];
    for (let w = 0; w < 2; w++) {
      const b = runtimeBoss('s1_worker');
      await b.start();
      await b.work('q_burst', { pollingIntervalSeconds: 0.5, batchSize: 10, localConcurrency: 2, burstWhenBatchFull: true }, async (jobs) => {
        await Promise.all(jobs.map((j) => processRequest(workerDb, j.data)));
        done += jobs.length;
      });
      workers.push(b);
    }
    try {
      const t0 = performance.now();
      let next = 0;
      await Promise.all(Array.from({ length: 8 }, async () => { while (next < total) { next++; await accept(org, { n: 2, queue: 'q_burst' }); } }));
      const enqueueMs = performance.now() - t0;
      await waitFor(() => done >= total, { timeoutMs: 120000, label: 'drain (burst)' });
      const drainMs = performance.now() - t0;
      results.throughput_pgboss_burstWhenBatchFull = { jobs: total, enqueue_jobs_per_s: +(total / (enqueueMs / 1000)).toFixed(1), end_to_end_jobs_per_s: +(total / (drainMs / 1000)).toFixed(1) };
    } finally {
      for (const b of workers) await b.stop({ graceful: true, wait: true });
    }
  });

  it('measure: pickup latency at the ADR target rate (20 batch jobs/s for 15 s), polling 0.5 s', async () => {
    await ownerBoss.createQueue('q_rate', { retryLimit: 0 });
    const org = uuid();
    const lats = [];
    const worker = runtimeBoss('s1_worker');
    await worker.start();
    const startedAt = new Map();
    await worker.work('q_rate', { pollingIntervalSeconds: 0.5, batchSize: 10 }, async (jobs) => { for (const j of jobs) lats.push(Date.now() - startedAt.get(j.id)); });
    const perSecond = 20;
    for (let s = 0; s < 15; s++) {
      const t = Date.now();
      await Promise.all(Array.from({ length: perSecond }, async () => {
        await withTenant(app, org, async (tx) => {
          const id = await producer.send('q_rate', { organizationId: org }, { db: bossDbFromTx(tx) });
          startedAt.set(id, Date.now());
        });
      }));
      await sleep(Math.max(0, 1000 - (Date.now() - t)));
    }
    await waitFor(() => lats.length >= 15 * perSecond, { timeoutMs: 30000, label: 'rate drain' });
    lats.sort((a, b) => a - b);
    results.latency_pgboss_at_20_jobs_per_s = { n: lats.length, p50_ms: lats[Math.floor(lats.length * 0.5)], p95_ms: lats[Math.floor(lats.length * 0.95)], p99_ms: lats[Math.floor(lats.length * 0.99)] };
    await worker.stop({ graceful: true, wait: true });
  });
});
