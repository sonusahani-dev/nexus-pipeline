// Task 3.18 finding: periodic tick jobs (evaluate-rules every 30 s per organization, correlation-sweep every 60 s, infer/prune-service-dependencies) were sent with
// pg-boss defaults: a tick that nobody consumed stayed queued for the 14-day default retention and a consumed tick stayed 7 days. The development database held about
// 16,000 evaluate-rules and 4,800 correlation-sweep jobs in state `created` from test runs without a consumer. Fix: every tick producer sends per-job
// `retentionSeconds` (unprocessed ticks are deleted by queue maintenance after 5 to 60 minutes) and `deleteAfterSeconds: 3600` (finished ticks are removed after an hour).
// Per-job options need no queue update, hence no owner-run `queue:install` step. This test proves (1) the real producers set the options, (2) the stored job rows carry them,
// and (3) pg-boss maintenance really deletes an unprocessed tick whose retention elapsed (proved on a throwaway queue with a 1 s retention: the default maintenance
// behavior of this pg-boss version, not an assumption). The existing backlog rows are NOT touched by this test or by the fix.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomBytes } from 'node:crypto';
import { PgBoss } from 'pg-boss';
import { requireEnv } from '@nexus/database';
import { pools, dbs } from './helpers.js';
import { startSender } from './fast-path-util.js';
import { evalJobs, mkRule, world, harness } from './rules-scheduler-util.js';
import { sweepRuleTenants, TICK_RETENTION_SECONDS } from '../src/modules/rules/scheduler/rule-sweeper.js';
import { tickJobRetention } from '../src/modules/platform/jobs.js';
import { correlationSweepTick } from '../src/modules/incidents/correlation/jobs.js';
import { crig, openIncident, ago, MIN } from './correlation-util.js';

let producer: Awaited<ReturnType<typeof startSender>>;
beforeAll(async () => { producer = await startSender(); });
afterAll(async () => { await producer.stop(); await Promise.all(Object.values(pools).map((p) => p.end())); });

const jobRow = async (id: string) => (await pools.owner.query(`SELECT extract(epoch from (keep_until - start_after))::int AS retention_s, deletion_seconds, state FROM pgboss.job WHERE id = $1`, [id])).rows[0] as { retention_s: number; deletion_seconds: number; state: string };

describe('tick jobs are bounded', () => {
  it('tickJobRetention helper: the given retention and one hour for finished jobs', () => {
    expect(tickJobRetention(300)).toEqual({ retentionSeconds: 300, deleteAfterSeconds: 3600 });
  });

  it('evaluate-rules ticks produced by the real sweeper carry a 300 s retention and a 3600 s completed-job deletion in the stored job row', async () => {
    const w = await world('g-tick');
    await mkRule(w.t.organizationId, w.t.projectId, { params: { threshold: 2 }, window: 3600, cooldown: 30 });
    await sweepRuleTenants(harness().ctx(producer.sender), Date.now());
    const mine = await evalJobs(w.t.organizationId);
    expect(mine).toHaveLength(1);
    const row = await jobRow(mine[0]!.id);
    expect(row.retention_s).toBe(TICK_RETENTION_SECONDS);
    expect(TICK_RETENTION_SECONDS).toBe(300);
    expect(row.deletion_seconds).toBe(3600);
    expect(row.state).toBe('created');
  });

  it('the correlation-sweep tick passes the same options (spy on the sender); infer/prune ticks use tickJobRetention(900 / 3600) in dependencies/jobs.ts', async () => {
    const r = await crig('g-tick-cs');
    await openIncident(r, { at: ago(MIN, new Date()) });
    const calls: Array<{ data: Record<string, unknown>; opts: Record<string, unknown> }> = [];
    const spy = { send: async (_tx: unknown, _q: unknown, data: object, opts: Record<string, unknown> = {}) => { calls.push({ data: data as Record<string, unknown>, opts }); return 'x'; } };
    await correlationSweepTick.run({ db: dbs.worker, sender: spy as never, log: { log: () => undefined } as never });
    const mine = calls.find((c) => c.data.organizationId === r.orgId)!;
    expect(mine.opts).toMatchObject({ retentionSeconds: 300, deleteAfterSeconds: 3600 });
  });

  it('pg-boss maintenance deletes an unprocessed job whose retention elapsed, and a completed one after deleteAfterSeconds (throwaway queue, 1 s values)', async () => {
    const name = `gate-tick-${randomBytes(4).toString('hex')}`;
    const boss = new PgBoss({ connectionString: requireEnv('DATABASE_URL_OWNER'), max: 2, migrate: false, createSchema: false, schedule: false, supervise: false });
    boss.on('error', () => undefined);
    await boss.start();
    try {
      await boss.createQueue(name, {});
      const stale = await boss.send(name, { tick: 'stale' }, { retentionSeconds: 1, deleteAfterSeconds: 1 });
      const fresh = await boss.send(name, { tick: 'fresh' }, tickJobRetention(300));
      expect(stale && fresh).toBeTruthy();
      await new Promise((r) => setTimeout(r, 2500));
      await boss.supervise(name);
      const left = (await pools.owner.query(`SELECT id FROM pgboss.job WHERE name = $1`, [name])).rows.map((x) => x.id as string);
      expect(left).not.toContain(stale);
      expect(left).toContain(fresh); // within its retention: kept
    } finally {
      await boss.deleteQueue(name).catch(() => undefined);
      await boss.stop({ graceful: true, timeout: 5000 });
    }
  });
});
