// S-5: PostgreSQL daily-partition maintenance for the high-volume telemetry tables (ADR-002 section 3 item 5).
// Run against PG16 and PG17 (SPIKE_PG_BASE). Roles: s5_owner (owns/migrates), s5_app (runtime), s5_maint (non-owner),
// s5_system (BYPASSRLS, non-owner; models nexus_system).
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { client, superClient, setupDb, ensurePartitions, listPartitions, partitionsAhead, lintPartitions, utcDay, addDays } from './partitions.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const uuid = () => crypto.randomUUID();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = {};
const ORG = uuid();
const PROJ = uuid();
const NOW = new Date('2026-11-17T12:00:00Z');
let owner, app, sup, version;

const q = (c, text, params) => c.query(text, params);
async function insertEvent(c, occurredAt, org = ORG) {
  await c.query('BEGIN');
  try {
    await c.query(`select set_config('app.org_id', $1, true)`, [org]);
    await c.query(`insert into error_events (id, organization_id, project_id, event_id, occurred_at, message) values ($1,$2,$3,$4,$5,'m')`, [uuid(), org, PROJ, uuid(), occurredAt]);
    await c.query('COMMIT');
  } catch (e) { await c.query('ROLLBACK').catch(() => {}); throw e; }
}
const pct = (xs, p) => { const s = [...xs].sort((a, b) => a - b); return s.length ? +s[Math.min(s.length - 1, Math.floor(s.length * p))].toFixed(1) : null; };

/** Insert-latency probe: inserts every ~20 ms from its own connection until stop(); records [startedAtMs, latencyMs]. */
function startProbe(role = 's5_app') {
  const c = client(role);
  const samples = [];
  let stop = false;
  const done = (async () => {
    await c.connect();
    while (!stop) {
      const t = performance.now();
      try { await insertEvent(c, new Date('2026-11-17T12:00:30Z')); samples.push([t, performance.now() - t]); } catch (e) { samples.push([t, -1]); }
      await sleep(20);
    }
    await c.end();
  })();
  return { samples, stop: async () => { stop = true; await done; } };
}

before(async () => {
  await setupDb();
  owner = client('s5_owner'); app = client('s5_app'); sup = superClient();
  await Promise.all([owner.connect(), app.connect(), sup.connect()]);
  version = (await sup.query('show server_version')).rows[0].server_version.split(' ')[0];
});
after(async () => {
  fs.mkdirSync(path.join(here, 'results'), { recursive: true });
  fs.writeFileSync(path.join(here, 'results', `partitions-pg${version}.json`), JSON.stringify({ server_version: version, ...results }, null, 2));
  await Promise.all([owner.end(), app.end(), sup.end()]);
});

describe('S-5 provisioning, routing, missing partitions', () => {
  it('provision today-7 .. today+7: created once, idempotent on re-run, RLS lint clean, partitions-ahead metric = 7', async () => {
    const r1 = await ensurePartitions(owner, { from: addDays(utcDay('2026-11-17'), -7), days: 15 });
    assert.equal(r1.created.length, 15);
    const r2 = await ensurePartitions(owner, { from: addDays(utcDay('2026-11-17'), -7), days: 15 });
    assert.equal(r2.created.length, 0, 'second run is a no-op');
    const parts = await listPartitions(owner);
    assert.equal(parts.length, 15);
    assert.deepEqual(lintPartitions(parts), [], 'every partition has RLS enabled+forced and a policy');
    assert.equal(await partitionsAhead(owner, NOW), 7);
  });

  it('parent indexes propagate to new partitions automatically (pk, dedup unique, org-leading time index)', async () => {
    const r = await q(owner, `select indexname from pg_indexes where tablename = 'error_events_p20261117' order by 1`);
    assert.equal(r.rows.length, 3, r.rows.map((x) => x.indexname).join(','));
  });

  it('routing: rows land in the right UTC day partition, incl. exact boundaries', async () => {
    const cases = [['2026-11-17T00:00:00Z', 'error_events_p20261117'], ['2026-11-16T23:59:59.999Z', 'error_events_p20261116'], ['2026-11-24T23:59:59Z', 'error_events_p20261124']];
    for (const [ts, expected] of cases) {
      await insertEvent(app, ts);
      const r = await q(sup, `select tableoid::regclass::text as t from error_events where occurred_at = $1`, [ts]);
      assert.equal(r.rows[0].t, expected, ts);
    }
  });

  it('missing partition: insert fails with 23514 and a multi-row batch is atomic (nothing inserted) -> poison/DLQ path, so pre-provisioning + alerting is mandatory', async () => {
    await app.query('BEGIN');
    await app.query(`select set_config('app.org_id', $1, true)`, [ORG]);
    const before = (await q(sup, 'select count(*)::int n from error_events')).rows[0].n;
    let err;
    try {
      await app.query(`insert into error_events (id, organization_id, project_id, event_id, occurred_at) values ($1,$2,$3,$4,'2026-11-17T13:00:00Z'), ($5,$2,$3,$6,'2027-01-05T00:00:00Z')`, [uuid(), ORG, PROJ, uuid(), uuid(), uuid()]);
    } catch (e) { err = e; }
    await app.query('ROLLBACK');
    assert.equal(err?.code, '23514');
    assert.match(err.message, /no partition of relation "error_events" found for row/);
    assert.equal((await q(sup, 'select count(*)::int n from error_events')).rows[0].n, before);
  });

  it('clock-policy window [-24h,+5m] only ever needs yesterday/today/tomorrow: provisioning today+2 ahead makes missing partitions impossible for in-policy events', () => {
    const day = (d) => d.toISOString().slice(0, 10);
    for (let m = 0; m < 24 * 60; m += 7) {
      const now = new Date(Date.UTC(2026, 10, 17, 0, 0) + m * 60000);
      const lo = day(new Date(now.getTime() - 24 * 3600_000));
      const hi = day(new Date(now.getTime() + 5 * 60_000));
      const need = new Set([lo, hi, day(now)]);
      const have = new Set([day(addDays(utcDay(day(now)), -1)), day(now), day(addDays(utcDay(day(now)), 1)), day(addDays(utcDay(day(now)), 2))]);
      for (const n of need) assert.ok(have.has(n), `now=${now.toISOString()} needs ${n}`);
    }
  });

  it('DEFAULT partition is a trap: rows pile up there and the missing partition can no longer be created (so we do NOT use one)', async () => {
    await owner.query(`CREATE TABLE dp (id int, ts timestamptz NOT NULL) PARTITION BY RANGE (ts); CREATE TABLE dp_default PARTITION OF dp DEFAULT; CREATE TABLE dp_a PARTITION OF dp FOR VALUES FROM ('2026-11-17 00:00:00+00') TO ('2026-11-18 00:00:00+00')`);
    await owner.query(`insert into dp values (1, '2026-12-25 10:00:00+00')`);
    assert.equal((await q(owner, 'select count(*)::int n from dp_default')).rows[0].n, 1);
    let err;
    try { await owner.query(`CREATE TABLE dp_dec PARTITION OF dp FOR VALUES FROM ('2026-12-25 00:00:00+00') TO ('2026-12-26 00:00:00+00')`); } catch (e) { err = e; }
    assert.equal(err?.code, '23514');
    assert.match(err.message, /default partition/);
  });

  it('UTC trap: bare date literals follow the SESSION TimeZone (control); ensurePartitions with explicit +00 is TZ-independent', async () => {
    await owner.query(`CREATE TABLE tzc (id int, ts timestamptz NOT NULL) PARTITION BY RANGE (ts)`);
    await owner.query(`SET TIME ZONE 'Asia/Kolkata'`);
    await owner.query(`CREATE TABLE tzc_bad PARTITION OF tzc FOR VALUES FROM ('2026-12-01') TO ('2026-12-02')`); // bare literal => IST midnight
    // the "Dec 1" partition actually spans 2026-11-30T18:30Z .. 2026-12-01T18:30Z: a row late on UTC Dec 1 has no home...
    let err;
    try { await owner.query(`insert into tzc values (1, '2026-12-01T20:00:00Z')`); } catch (e) { err = e; }
    assert.equal(err?.code, '23514', 'control: a row on UTC Dec 1 20:00 does NOT fit the partition created under a non-UTC session');
    // ...and a row on UTC Nov 30 is silently MISROUTED into the partition named for Dec 1
    await owner.query(`insert into tzc values (2, '2026-11-30T20:00:00Z')`);
    assert.equal((await q(owner, `select tableoid::regclass::text t from tzc where id = 2`)).rows[0].t, 'tzc_bad', 'control: wrong-day routing');
    // our maintenance under the SAME non-UTC session:
    await ensurePartitions(owner, { from: utcDay('2026-11-29'), days: 3 });
    await owner.query(`RESET TIME ZONE`);
    await insertEvent(app, '2026-11-30T00:00:00Z');
    await insertEvent(app, '2026-11-29T23:59:59Z');
    const r = await q(sup, `select occurred_at, tableoid::regclass::text t from error_events where occurred_at in ('2026-11-30T00:00:00Z','2026-11-29T23:59:59Z') order by occurred_at`);
    assert.deepEqual(r.rows.map((x) => x.t), ['error_events_p20261129', 'error_events_p20261130']);
  });

  it('dedup semantics: ON CONFLICT DO NOTHING dedups identical (org,project,event_id,occurred_at); different occurred_at duplicates are NOT caught (documented limitation A-3)', async () => {
    const ev = uuid();
    const ins = (ts) => app.query(`insert into error_events (id, organization_id, project_id, event_id, occurred_at) values ($1,$2,$3,$4,$5) on conflict (organization_id, project_id, event_id, occurred_at) do nothing`, [uuid(), ORG, PROJ, ev, ts]);
    await app.query('BEGIN'); await app.query(`select set_config('app.org_id', $1, true)`, [ORG]);
    const a = await ins('2026-11-17T09:00:00Z'); const b = await ins('2026-11-17T09:00:00Z'); const c = await ins('2026-11-17T09:00:01Z');
    await app.query('COMMIT');
    assert.deepEqual([a.rowCount, b.rowCount, c.rowCount], [1, 0, 1]);
  });
});

describe('S-5 privileges and RLS on partitions', () => {
  const tryCreate = async (role, member) => {
    const c = client(role); await c.connect();
    try { await c.query(`CREATE TABLE error_events_p20261231 PARTITION OF error_events FOR VALUES FROM ('2026-12-31 00:00:00+00') TO ('2027-01-01 00:00:00+00')`); return 'created'; }
    catch (e) { return e.code; } finally { await c.query('DROP TABLE IF EXISTS error_events_p20261231').catch(() => {}); await c.end(); }
  };

  it('who may create partitions: runtime role, a non-owner maintenance role AND the BYPASSRLS system role are all denied; only the owner (or a member of the owner role) can', async () => {
    assert.equal(await tryCreate('s5_app'), '42501');
    assert.equal(await tryCreate('s5_maint'), '42501');
    assert.equal(await tryCreate('s5_system'), '42501', 'BYPASSRLS does not grant DDL: ADR-003 3.1 maintenance-role description needs correcting');
    await sup.query('GRANT s5_owner TO s5_maint');
    assert.equal(await tryCreate('s5_maint'), 'created', 'membership in the owner role (INHERIT) is sufficient');
    await sup.query('REVOKE s5_owner FROM s5_maint');
    results.partition_ddl_requires = 'ownership of the parent table (owner role or member of it); BYPASSRLS is irrelevant';
  });

  it('runtime role has no direct access to partitions and cannot attach/detach/drop', async () => {
    let e1; try { await app.query('select 1 from error_events_p20261117 limit 1'); } catch (e) { e1 = e; }
    assert.equal(e1?.code, '42501');
    let e2; try { await app.query('DROP TABLE error_events_p20261117'); } catch (e) { e2 = e; }
    assert.equal(e2?.code, '42501');
  });

  it('lint negative control: a partition created without RLS is flagged by lintPartitions', async () => {
    await owner.query(`CREATE TABLE error_events_p20261228 PARTITION OF error_events FOR VALUES FROM ('2026-12-28 00:00:00+00') TO ('2026-12-29 00:00:00+00')`);
    assert.deepEqual(lintPartitions(await listPartitions(owner)), ['error_events_p20261228']);
    await owner.query('DROP TABLE error_events_p20261228');
  });
});

describe('S-5 maintenance failure and recovery', () => {
  it('hazard: CREATE TABLE IF NOT EXISTS ... PARTITION OF silently skips when a same-named non-partition table exists (control); ensurePartitions detects and reports it', async () => {
    await owner.query(`CREATE TABLE error_events_p20261210 (like error_events including defaults)`); // stray standalone table
    await owner.query(`CREATE TABLE IF NOT EXISTS error_events_p20261210 PARTITION OF error_events FOR VALUES FROM ('2026-12-10 00:00:00+00') TO ('2026-12-11 00:00:00+00')`);
    let parts = await listPartitions(owner);
    assert.ok(!parts.some((p) => p.name === 'error_events_p20261210'), 'naive IF NOT EXISTS reported success but NO partition exists');
    const r = await ensurePartitions(owner, { from: utcDay('2026-12-09'), days: 4, onError: 'collect' });
    assert.equal(r.failed.length, 1);
    assert.equal(r.failed[0].code, '42P07');
    assert.ok(r.created.includes('error_events_p20261211') && r.created.includes('error_events_p20261212'), 'job continues past the failure');
    // recovery: remove the stray table and re-run
    await owner.query('DROP TABLE error_events_p20261210');
    const r2 = await ensurePartitions(owner, { from: utcDay('2026-12-09'), days: 4, onError: 'collect' });
    assert.deepEqual(r2.created, ['error_events_p20261210']);
    assert.deepEqual(r2.failed, []);
  });

  it('overlapping bounds are rejected (42P17) and leave nothing behind (per-partition transaction)', async () => {
    await owner.query(`CREATE TABLE ov_parent (ts timestamptz NOT NULL) PARTITION BY RANGE (ts)`);
    await owner.query(`CREATE TABLE ov_a PARTITION OF ov_parent FOR VALUES FROM ('2026-11-17 00:00:00+00') TO ('2026-11-19 00:00:00+00')`);
    let err; try { await owner.query(`CREATE TABLE ov_b PARTITION OF ov_parent FOR VALUES FROM ('2026-11-18 00:00:00+00') TO ('2026-11-19 00:00:00+00')`); } catch (e) { err = e; }
    assert.equal(err?.code, '42P17');
    assert.equal((await q(owner, `select count(*)::int n from pg_class where relname = 'ov_b'`)).rows[0].n, 0);
  });

  it('concurrent maintenance runs: with a pg advisory lock the second run skips cleanly; without it the outcome is still consistent (measured)', async () => {
    const from = utcDay('2027-02-01');
    const a = client('s5_owner'); const b = client('s5_owner'); await a.connect(); await b.connect();
    const guarded = async (c) => { const g = await c.query('select pg_try_advisory_lock(424242) as ok'); if (!g.rows[0].ok) return { skipped: true }; try { return await ensurePartitions(c, { from, days: 10, onError: 'collect' }); } finally { await c.query('select pg_advisory_unlock(424242)'); } };
    const [r1, r2] = await Promise.all([guarded(a), guarded(b)]);
    results.advisory_lock_concurrency = { run1: r1.skipped ? 'skipped' : { created: r1.created.length, failed: r1.failed.length }, run2: r2.skipped ? 'skipped' : { created: r2.created.length, failed: r2.failed.length } };
    const parts = (await listPartitions(owner)).filter((p) => p.name >= 'error_events_p20270201' && p.name <= 'error_events_p20270210');
    assert.equal(parts.length, 10, 'all partitions exist exactly once');
    // unguarded: two concurrent runs over a fresh range
    const from2 = utcDay('2027-03-01');
    const [u1, u2] = await Promise.all([ensurePartitions(a, { from: from2, days: 10, onError: 'collect' }), ensurePartitions(b, { from: from2, days: 10, onError: 'collect' })]);
    results.unguarded_concurrency = { run1: { created: u1.created.length, failed: u1.failed.map((f) => f.code) }, run2: { created: u2.created.length, failed: u2.failed.map((f) => f.code) } };
    assert.equal((await listPartitions(owner)).filter((p) => p.name >= 'error_events_p20270301' && p.name <= 'error_events_p20270310').length, 10);
    assert.equal(u1.created.length + u2.created.length, 10, 'each partition created exactly once across both runs');
    await a.end(); await b.end();
  });

  it('partitions-ahead metric drops when provisioning stops (alert signal) and recovers after a run', async () => {
    const later = new Date('2026-12-09T12:00:00Z'); // partitions exist for Dec 10, 11, 12 after the recovery test
    const ahead = await partitionsAhead(owner, later);
    assert.equal(ahead, 3, `ahead=${ahead}`);
    const farLater = new Date('2027-05-01T12:00:00Z');
    assert.equal(await partitionsAhead(owner, farLater), 0, 'no partitions ahead => alert');
    await ensurePartitions(owner, { from: utcDay('2027-05-02'), days: 3 });
    assert.equal(await partitionsAhead(owner, farLater), 3);
  });
});

describe('S-5 retention under load (lock behavior)', () => {
  before(async () => {
    await ensurePartitions(owner, { from: utcDay('2026-10-20'), days: 10 });
    for (const d of ['2026-10-21', '2026-10-22', '2026-10-23', '2026-10-24']) for (let i = 0; i < 50; i++) await insertEvent(app, `${d}T0${i % 9}:00:00Z`);
  });

  const window = (probe, t0, t1) => probe.samples.filter(([t]) => t >= t0 && t <= t1).map(([, l]) => l);

  it('baseline insert latency (no maintenance) for reference', async () => {
    const p = startProbe(); await sleep(2500); await p.stop();
    const l = p.samples.map((s) => s[1]).filter((x) => x >= 0);
    results.retention_baseline_insert_ms = { n: l.length, p50: pct(l, 0.5), p99: pct(l, 0.99), max: pct(l, 1) };
    assert.ok(l.length > 20);
  });

  it('uncontended: plain DROP of an expired partition under live inserts causes no errors and negligible stall', async () => {
    const p = startProbe(); await sleep(800);
    const t0 = performance.now();
    await owner.query(`SET lock_timeout = '2s'`); await owner.query('DROP TABLE error_events_p20261021'); await owner.query('RESET lock_timeout');
    const t1 = performance.now(); await sleep(800); await p.stop();
    const l = window(p, t0 - 50, t1 + 50);
    results.retention_uncontended_plain_drop = { drop_ms: +(t1 - t0).toFixed(1), insert_errors: p.samples.filter((s) => s[1] < 0).length, max_insert_ms_during: pct(l, 1) };
    assert.equal(p.samples.filter((s) => s[1] < 0).length, 0);
  });

  it('CONTENDED plain DROP (a long reader holds a lock on the old partition): DROP waits, queued lock stalls INSERTS until lock_timeout; lock_timeout bounds the damage', async () => {
    const reader = client('s5_app'); await reader.connect();
    await reader.query('BEGIN'); await reader.query(`select set_config('app.org_id', $1, true)`, [ORG]);
    await reader.query(`select count(*) from error_events where occurred_at < '2026-10-23'`); // holds locks on parent + old partitions
    const p = startProbe(); await sleep(600);
    await owner.query(`SET lock_timeout = '2s'`);
    const t0 = performance.now(); let err;
    try { await owner.query('DROP TABLE error_events_p20261022'); } catch (e) { err = e; }
    const t1 = performance.now(); await owner.query('RESET lock_timeout');
    await sleep(600); await p.stop(); await reader.query('ROLLBACK'); await reader.end();
    const l = window(p, t0 - 20, t1 + 20);
    results.retention_contended_plain_drop = { drop_error: err?.code, waited_ms: +(t1 - t0).toFixed(0), max_insert_ms_during_wait: pct(l, 1), p50_insert_ms_during_wait: pct(l, 0.5), insert_errors: p.samples.filter((s) => s[1] < 0).length };
    assert.equal(err?.code, '55P03', 'DROP must fail on lock_timeout, not hang forever');
  });

  it('CONTENDED DETACH ... CONCURRENTLY: inserts are NOT stalled; cancelled detach leaves an interrupted state that FINALIZE completes after the reader ends', async () => {
    const reader = client('s5_app'); await reader.connect();
    await reader.query('BEGIN'); await reader.query(`select set_config('app.org_id', $1, true)`, [ORG]);
    await reader.query(`select count(*) from error_events where occurred_at < '2026-10-24'`);
    const p = startProbe(); await sleep(600);
    await owner.query(`SET statement_timeout = '2500ms'`);
    const t0 = performance.now(); let err;
    try { await owner.query('ALTER TABLE error_events DETACH PARTITION error_events_p20261023 CONCURRENTLY'); } catch (e) { err = e; }
    const t1 = performance.now(); await owner.query('RESET statement_timeout');
    await sleep(400); await p.stop();
    const l = window(p, t0 - 20, t1 + 20);
    const mid = (await listPartitions(owner)).find((x) => x.name === 'error_events_p20261023');
    await reader.query('ROLLBACK'); await reader.end();
    results.retention_contended_detach_concurrently = { cancel_code: err?.code, waited_ms: +(t1 - t0).toFixed(0), max_insert_ms_during_wait: pct(l, 1), p50_insert_ms_during_wait: pct(l, 0.5), insert_errors: p.samples.filter((s) => s[1] < 0).length, detach_pending_after_cancel: mid?.detach_pending ?? 'n/a' };
    assert.equal(err?.code, '57014', 'cancelled by statement_timeout');
    assert.equal(p.samples.filter((s) => s[1] < 0).length, 0);
    assert.equal(mid?.detach_pending, true, 'partition is left in detach-pending state');
    // recovery: FINALIZE, then DROP
    await owner.query('ALTER TABLE error_events DETACH PARTITION error_events_p20261023 FINALIZE');
    await owner.query('DROP TABLE error_events_p20261023');
    assert.ok(!(await listPartitions(owner)).some((x) => x.name === 'error_events_p20261023'));
    results.retention_finalize_recovery = 'FINALIZE then DROP succeeded';
  });

  it('uncontended DETACH CONCURRENTLY + DROP (the recommended retention path): works under live inserts, zero errors', async () => {
    const p = startProbe(); await sleep(600);
    const t0 = performance.now();
    await owner.query('ALTER TABLE error_events DETACH PARTITION error_events_p20261024 CONCURRENTLY');
    await owner.query('DROP TABLE error_events_p20261024');
    const t1 = performance.now(); await sleep(600); await p.stop();
    const l = window(p, t0 - 20, t1 + 20);
    results.retention_uncontended_detach_concurrently = { total_ms: +(t1 - t0).toFixed(1), max_insert_ms_during: pct(l, 1), insert_errors: p.samples.filter((s) => s[1] < 0).length };
    assert.equal(p.samples.filter((s) => s[1] < 0).length, 0);
  });

  it('DETACH CONCURRENTLY cannot run inside a transaction block (maintenance must run it in autocommit)', async () => {
    await owner.query('BEGIN');
    let err; try { await owner.query('ALTER TABLE error_events DETACH PARTITION error_events_p20261020 CONCURRENTLY'); } catch (e) { err = e; }
    await owner.query('ROLLBACK');
    assert.equal(err?.code, '25001');
  });
});

describe('S-5 planning, pruning, insert overhead', () => {
  it('measure: planning time and pruning with 31 / 90 / 365 daily partitions (indexed org+project+time-window query)', async () => {
    const out = {};
    for (const n of [31, 90, 365]) {
      const t = `pp_${n}`;
      await owner.query(`CREATE TABLE ${t} (id uuid NOT NULL, organization_id uuid NOT NULL, project_id uuid NOT NULL, occurred_at timestamptz NOT NULL, PRIMARY KEY (occurred_at, id)) PARTITION BY RANGE (occurred_at)`);
      await owner.query(`CREATE INDEX ${t}_i ON ${t} (organization_id, project_id, occurred_at DESC)`);
      for (let i = 0; i < n; i++) {
        const d = addDays(utcDay('2026-01-01'), i); const nx = addDays(d, 1);
        await owner.query(`CREATE TABLE ${t}_${i} PARTITION OF ${t} FOR VALUES FROM ('${d.toISOString().slice(0, 10)} 00:00:00+00') TO ('${nx.toISOString().slice(0, 10)} 00:00:00+00')`);
      }
      await owner.query(`analyze ${t}`);
      const planning = async (sql) => { const xs = []; let parts = 0; for (let i = 0; i < 20; i++) { const r = await owner.query(`explain (analyze, summary, format json) ${sql}`); xs.push(r.rows[0]['QUERY PLAN'][0]['Planning Time']); parts = JSON.stringify(r.rows[0]['QUERY PLAN'][0].Plan).split(`"Relation Name":"${t}_`).length - 1; } xs.sort((a, b) => a - b); return { planning_ms_median: +xs[10].toFixed(2), partitions_in_plan: parts }; };
      out[`partitions_${n}`] = {
        bounded_24h_window: await planning(`select * from ${t} where organization_id='${ORG}' and project_id='${PROJ}' and occurred_at >= '2026-01-10T00:00:00Z' and occurred_at < '2026-01-11T00:00:00Z' order by occurred_at desc limit 50`),
        unbounded_no_time_predicate: await planning(`select * from ${t} where organization_id='${ORG}' and project_id='${PROJ}' order by occurred_at desc limit 50`),
      };
    }
    results.planning = out;
    assert.ok(out.partitions_365.bounded_24h_window.partitions_in_plan <= 2, 'pruning must restrict a 24h window to <= 2 partitions');
    assert.ok(out.partitions_365.unbounded_no_time_predicate.partitions_in_plan >= 300, 'control: without a time predicate every partition is planned (bounded-query rule is mandatory)');
  });

  it('measure: bulk insert throughput, 31-partition parent vs plain table (server-side generate_series, 200k rows)', async () => {
    await owner.query(`CREATE TABLE plain_events (like error_events including defaults)`);
    await owner.query(`CREATE TABLE bulk_events (like error_events including defaults) PARTITION BY RANGE (occurred_at)`);
    for (let i = 0; i < 31; i++) { const d = addDays(utcDay('2026-12-01'), i); await owner.query(`CREATE TABLE bulk_events_${i} PARTITION OF bulk_events FOR VALUES FROM ('${d.toISOString().slice(0, 10)} 00:00:00+00') TO ('${addDays(d, 1).toISOString().slice(0, 10)} 00:00:00+00')`); }
    const ins = (t) => `insert into ${t} (id, organization_id, project_id, event_id, occurred_at, message) select gen_random_uuid(), '${ORG}', '${PROJ}', gen_random_uuid(), timestamptz '2026-12-01 00:00:00+00' + (g % 31) * interval '1 day' + (g % 86400) * interval '1 second', 'm' from generate_series(1, 200000) g`;
    const time = async (t) => { const t0 = performance.now(); await owner.query(ins(t)); return performance.now() - t0; };
    const plain = await time('plain_events'); const part = await time('bulk_events');
    results.bulk_insert_200k = { plain_ms: Math.round(plain), partitioned_31_ms: Math.round(part), overhead_ratio: +(part / plain).toFixed(2) };
    assert.equal((await q(owner, 'select count(*)::int n from bulk_events')).rows[0].n, 200000);
  });
});

