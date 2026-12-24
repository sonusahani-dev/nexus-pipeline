// S-1 comparison: custom inbox poller subjected to the same scenarios as pg-boss (same roles, same RLS tables).
// Each test uses its OWN queue name and always stops its workers (no cross-test interference).
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { sql } from 'drizzle-orm';
import { pool } from '../lib/config.mjs';
import { setupDb, rolePool, drizzleFor, withTenant, waitFor, DB } from './common.mjs';
import { processRequest, countEvents, PoisonError } from './handlers.mjs';
import { INBOX_DDL, enqueue, startWorker } from './custom-inbox.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const uuid = () => crypto.randomUUID();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = {};
let appPool, workerPool, app, workerDb, su;

async function accept(org, { n = 3, maxAttempts = 4, queue, throwAfter = false } = {}) {
  const requestId = uuid();
  let jobId;
  await withTenant(app, org, async (tx) => {
    await tx.execute(sql`insert into ingest_requests (id, organization_id, payload) values (${requestId}, ${org}, ${JSON.stringify({ n })}::jsonb)`);
    jobId = await enqueue(tx, org, requestId, { maxAttempts, queue });
    if (throwAfter) throw new Error('boom');
  });
  return { requestId, jobId };
}
const job = async (id) => (await su.query('select * from inbox_jobs where id=$1', [id])).rows[0];
const data = (j) => ({ requestId: j.request_id, organizationId: j.organization_id });
async function withWorkers(opts, n, fn) {
  const ws = Array.from({ length: n }, () => startWorker({ db: workerDb, ...opts }));
  try { return await fn(); } finally { await Promise.all(ws.map((w) => w.stop())); }
}

describe('S-1 custom inbox poller (fallback)', () => {
  before(async () => {
    await setupDb();
    su = pool('superuser', DB, { max: 2 });
    const owner = rolePool('s1_owner', { max: 1 });
    await owner.query(INBOX_DDL);
    await owner.end();
    appPool = rolePool('s1_app', { max: 12 });
    workerPool = rolePool('s1_worker', { max: 12 });
    app = drizzleFor(appPool);
    workerDb = drizzleFor(workerPool);
  });
  after(async () => {
    fs.mkdirSync(path.join(here, 'results'), { recursive: true });
    const v = (await su.query('show server_version')).rows[0].server_version.split(' ')[0];
    fs.writeFileSync(path.join(here, 'results', `custom-inbox-pg${v}.json`), JSON.stringify(results, null, 2));
    await Promise.all([appPool.end(), workerPool.end(), su.end()]);
  });

  it('atomic commit + rollback: row and queue entry commit/rollback together (single transaction, no adapter)', async () => {
    const org = uuid();
    const queue = 'q_atomic';
    const { jobId } = await accept(org, { queue });
    assert.equal((await job(jobId)).status, 'pending');
    await assert.rejects(() => accept(org, { queue, throwAfter: true }), /boom/);
    const n = (await su.query('select count(*)::int n from inbox_jobs where organization_id=$1', [org])).rows[0].n;
    assert.equal(n, 1, 'only the committed job exists');
  });

  it('visibility: uncommitted enqueue not claimable until COMMIT', async () => {
    const org = uuid();
    const queue = 'q_vis';
    const seen = [];
    await withWorkers({ queue, pollMs: 200, handler: async (j) => { seen.push(j.id); } }, 1, async () => {
      await withTenant(app, org, async (tx) => {
        const requestId = uuid();
        await tx.execute(sql`insert into ingest_requests (id, organization_id, payload) values (${requestId}, ${org}, '{}'::jsonb)`);
        await enqueue(tx, org, requestId, { queue });
        await sleep(1200);
        assert.equal(seen.length, 0, 'claimed before commit');
      });
      await waitFor(() => seen.length === 1, { label: 'delivery after commit' });
    });
  });

  it('worker processing under RLS as s1_worker + retry with backoff then dead (DLQ = status dead)', async () => {
    const org = uuid();
    const queue = 'q_retry';
    const { jobId } = await accept(org, { maxAttempts: 3, queue });
    const attempts = [];
    await withWorkers({ queue, pollMs: 200, backoffBaseSeconds: 1, handler: async (j) => { attempts.push({ n: j.attempts, at: Date.now() }); throw new Error('always fails'); } }, 1, async () => {
      await waitFor(async () => (await job(jobId)).status === 'dead', { timeoutMs: 30000, label: 'dead' });
    });
    assert.deepEqual(attempts.map((a) => a.n), [1, 2, 3]);
    results.retry_gaps_ms = attempts.slice(1).map((a, i) => a.at - attempts[i].at);
  });

  it('happy path under RLS as s1_worker: idempotent handler inserts typed rows once, job done', async () => {
    const org = uuid();
    const queue = 'q_ok';
    const { requestId, jobId } = await accept(org, { n: 5, queue });
    await withWorkers({ queue, pollMs: 200, handler: async (j) => { await processRequest(workerDb, data(j)); } }, 1, async () => {
      await waitFor(async () => (await job(jobId)).status === 'done', { label: 'done' });
    });
    assert.equal(await countEvents(workerDb, org, requestId), 5);
  });

  it('poison: immediate dead on first failure, no retries (foreign request id invisible under job tenant)', async () => {
    const org = uuid();
    const other = uuid();
    const queue = 'q_poison';
    const foreign = await accept(other, { queue: 'q_poison_unused' });
    let jobId;
    await withTenant(app, org, async (tx) => { jobId = await enqueue(tx, org, foreign.requestId, { queue }); });
    let calls = 0;
    await withWorkers({ queue, pollMs: 200, isPoison: (e) => e instanceof PoisonError, handler: async (j) => { calls++; await processRequest(workerDb, data(j)); } }, 1, async () => {
      await waitFor(async () => (await job(jobId)).status === 'dead', { label: 'poison dead' });
    });
    assert.equal(calls, 1);
  });

  it('duplicate delivery: commit then failure before completion -> retried -> no-op; exactly one set of rows', async () => {
    const org = uuid();
    const queue = 'q_dup';
    const { requestId, jobId } = await accept(org, { n: 4, queue });
    const log = [];
    let first = true;
    await withWorkers({ queue, pollMs: 200, backoffBaseSeconds: 1, handler: async (j) => {
      log.push(await processRequest(workerDb, data(j)));
      if (first) { first = false; throw new Error('crash after commit, before completion'); }
    } }, 1, async () => {
      await waitFor(async () => (await job(jobId)).status === 'done', { timeoutMs: 20000, label: 'done' });
    });
    assert.deepEqual(log, ['processed', 'noop']);
    assert.equal(await countEvents(workerDb, org, requestId), 4);
  });

  it('concurrency: 4 competing workers x2 claim disjoint jobs (SKIP LOCKED): each of 200 jobs handled exactly once', async () => {
    const org = uuid();
    const queue = 'q_conc';
    for (let i = 0; i < 200; i++) await accept(org, { n: 1, queue });
    const handled = new Map();
    await withWorkers({ queue, pollMs: 100, batch: 10, concurrency: 2, handler: async (j) => { handled.set(j.id, (handled.get(j.id) ?? 0) + 1); } }, 4, async () => {
      await waitFor(() => handled.size >= 200, { timeoutMs: 30000, label: '200 handled' });
      await sleep(500);
    });
    assert.ok([...handled.values()].every((c) => c === 1), 'a job was handled more than once');
  });

  for (const mode of ['before_commit', 'after_commit']) {
    it(`crash recovery (kill -9, ${mode}): lease expiry returns job to a survivor; rows exist exactly once`, async () => {
      const org = uuid();
      const queue = `q_crash_${mode}`;
      const { requestId, jobId } = await accept(org, { n: 3, maxAttempts: 4, queue });
      const child = spawn(process.execPath, [path.join(here, 'crash-worker-custom.mjs')], { env: { ...process.env, CRASH_MODE: mode, QUEUE: queue }, stdio: ['ignore', 'pipe', 'pipe'] });
      const died = await Promise.race([
        new Promise((resolve) => child.on('exit', () => resolve(true))),
        sleep(20000).then(() => false),
      ]);
      if (!died) child.kill('SIGKILL');
      assert.ok(died, 'child should have crashed on its own');
      assert.equal((await job(jobId)).status, 'active');
      const killedAt = Date.now();
      const log = [];
      await withWorkers({ queue, pollMs: 300, leaseSeconds: 5, handler: async (j) => { log.push(await processRequest(workerDb, data(j))); } }, 1, async () => {
        await waitFor(async () => (await job(jobId)).status === 'done', { timeoutMs: 40000, label: 'recovery' });
      });
      results[`recovery_ms_${mode}`] = Date.now() - killedAt;
      assert.equal(await countEvents(workerDb, org, requestId), 3);
      assert.deepEqual(log, [mode === 'before_commit' ? 'processed' : 'noop']);
    });
  }

  it('transactional completion variant: completion in the SAME tx as business writes (no after-commit duplicate window)', async () => {
    const org = uuid();
    const queue = 'q_txcomplete';
    const { requestId, jobId } = await accept(org, { n: 2, queue });
    await withWorkers({ queue, pollMs: 200, handler: async (j) => {
      await withTenant(workerDb, org, async (tx) => {
        await tx.execute(sql`insert into events (id, organization_id, request_id, seq) values (gen_random_uuid(), ${org}, ${requestId}, 0), (gen_random_uuid(), ${org}, ${requestId}, 1) on conflict do nothing`);
        await tx.execute(sql`update inbox_jobs set status='done', completed_at=now(), locked_until=null where id=${j.id}`);
      });
    } }, 1, async () => {
      await waitFor(async () => (await job(jobId)).status === 'done', { label: 'done' });
    });
    assert.equal(await countEvents(workerDb, org, requestId), 2);
  });

  it('measure: end-to-end throughput, 3000 jobs, 8 producers, 2 workers x concurrency 2 x batch 10, poll 0.5 s (same shape as pg-boss run)', async () => {
    const total = 3000;
    const org = uuid();
    const queue = 'q_tput';
    let done = 0;
    const t0 = performance.now();
    let enqueueMs;
    await withWorkers({ queue, pollMs: 500, batch: 10, concurrency: 2, handler: async (j) => { await processRequest(workerDb, data(j)); done++; } }, 2, async () => {
      let next = 0;
      await Promise.all(Array.from({ length: 8 }, async () => { while (next < total) { next++; await accept(org, { n: 2, queue }); } }));
      enqueueMs = performance.now() - t0;
      await waitFor(() => done >= total, { timeoutMs: 120000, label: 'drain' });
    });
    const drainMs = performance.now() - t0;
    results.throughput_custom = { jobs: total, enqueue_jobs_per_s: +(total / (enqueueMs / 1000)).toFixed(1), end_to_end_jobs_per_s: +(total / (drainMs / 1000)).toFixed(1) };
  });

  it('measure: pickup latency at the ADR target rate (20 jobs/s for 15 s), poll 0.5 s', async () => {
    const org = uuid();
    const queue = 'q_rate';
    const sent = new Map();
    const lats = [];
    await withWorkers({ queue, pollMs: 500, batch: 10, handler: async (j) => { lats.push(Date.now() - sent.get(j.id)); } }, 1, async () => {
      for (let s = 0; s < 15; s++) {
        const t = Date.now();
        await Promise.all(Array.from({ length: 20 }, async () => {
          await withTenant(app, org, async (tx) => { const rq = uuid(); await tx.execute(sql`insert into ingest_requests (id, organization_id, payload) values (${rq}, ${org}, '{}'::jsonb)`); const id = await enqueue(tx, org, rq, { queue }); sent.set(id, Date.now()); });
        }));
        await sleep(Math.max(0, 1000 - (Date.now() - t)));
      }
      await waitFor(() => lats.length >= 300, { timeoutMs: 30000, label: 'rate drain' });
    });
    lats.sort((a, b) => a - b);
    results.latency_custom_at_20_jobs_per_s = { n: lats.length, p50_ms: lats[Math.floor(lats.length * 0.5)], p95_ms: lats[Math.floor(lats.length * 0.95)], p99_ms: lats[Math.floor(lats.length * 0.99)] };
  });
});
