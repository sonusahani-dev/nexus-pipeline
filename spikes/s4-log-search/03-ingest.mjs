// S-4 phase 3: worker insert throughput with each message-index set. Batches of 100 rows, multi-row VALUES with bind
// parameters, ON CONFLICT (organization_id, project_id, event_id, occurred_at) DO NOTHING, like the planned writer.
// Usage: node 03-ingest.mjs [reps=5]
// Index sets (all created on the leaf partition so fastupdate can be set per index):
//   T0 none | T1 trgm gin (fastupdate on/off) | T2 gin(to_tsvector expr) (fastupdate on/off)
//   T2b generated stored tsvector column + gin on the column (fastupdate on) ; T2b0 the generated column with no index
import crypto from 'node:crypto';
import { connect, S, TABLE_COLS, BTREE_DDL, now, summary, save, sleep, machine, pgContext, otherActivity, log, mb, genSelect, COLS, pct } from './lib.mjs';

const REPS = Number(process.argv[2] ?? 5);
const STEADY_S = 15, SAT_S = 8, BATCH = 100;
const c = await connect();
await c.query(`SET statement_timeout = 0`);
const ORG = (await c.query(`select md5('org-1')::uuid o, md5('proj-1-1')::uuid p, md5('env-1-1-1')::uuid e`)).rows[0];
const SVC = (await c.query(`select array_agg(md5('svc-1-' || k)::uuid order by k) s from generate_series(1,20) k`)).rows[0].s;
const PART_FROM = '2030-01-01+00', PART_TO = '2031-01-01+00';
const BASE_T = Date.parse('2030-01-01T06:00:00Z');

// ---- scratch tables -----------------------------------------------------------------------------------------------
async function mkTable(name, withTsv) {
  await c.query(`DROP TABLE IF EXISTS ${S}.${name}`);
  await c.query(`CREATE TABLE ${S}.${name} (${TABLE_COLS}${withTsv ? `, message_tsv tsvector GENERATED ALWAYS AS (to_tsvector('simple', message)) STORED` : ''}) PARTITION BY RANGE (occurred_at)`);
  await c.query(`CREATE TABLE ${S}.${name}_p1 PARTITION OF ${S}.${name} FOR VALUES FROM ('${PART_FROM}') TO ('${PART_TO}')`);
  for (const sql of BTREE_DDL(`${S}.${name}`)) await c.query(sql);
}
await c.query(`DROP TABLE IF EXISTS ${S}.s4_ing_seed`);
await c.query(`CREATE TABLE ${S}.s4_ing_seed (${TABLE_COLS})`);
const seedN = 300_000;
await c.query(`INSERT INTO ${S}.s4_ing_seed (${COLS}) ${genSelect(seedN, '2030-01-01T00:00:00Z', '2030-01-01T06:00:00Z', 2_000_000_000)}`);
await mkTable('s4_ing', false);
await mkTable('s4_ing2', true);
log('seed ready', seedN);

// ---- row generator for the writer (JS side; same templates family as the SQL generator) -----------------------------------
const hex = (n) => crypto.randomBytes(n).toString('hex').slice(0, n * 2);
const rnd = (n) => Math.floor(Math.random() * n);
const SEV = ['debug', 'info', 'warn', 'error', 'fatal'];
function msg(sev) {
  const h = hex(6), n = rnd(1e9);
  if (sev === 'info') return [`GET /api/v1/orders/${n % 1e6} 200 ${n % 900}ms`, `request completed method=GET path=/api/v1/orders status=200 duration_ms=${n % 900} request_id=${h}`, `user u_${hex(5)} logged in from 10.${n % 255}.${(n / 255 | 0) % 255}.7`, `cache hit key=session:${hex(4)} ttl=${n % 3600}`, `job processed id=${h} queue=default attempts=1 duration_ms=${n % 2000}`, 'health check ok'][rnd(6)];
  if (sev === 'debug') return [`sql executed rows=${n % 500} elapsed_ms=${n % 50} stmt=select id, status from orders where tenant_id = $1`, `feature flag evaluated flag=new_checkout user=u_${hex(5)} result=true`, `websocket frame received bytes=${n % 65536} conn=${hex(4)}`][rnd(3)];
  if (sev === 'warn') return [`slow query detected duration_ms=${800 + n % 4000} table=orders request_id=${h}`, `retrying request attempt=${1 + n % 3} request_id=${h} reason=connection timeout`, `rate limit approaching tenant=${hex(3)} usage=${n % 100}%`, `deprecated API used endpoint=/v1/legacy caller=svc-${n % 20}`][rnd(4)];
  if (sev === 'error') return [`upstream request timeout after ${1000 + n % 30000}ms host=payments.internal request_id=${h}`, `ECONNRESET while calling payments upstream request_id=${h}`, `Error: connect ETIMEDOUT 10.0.${n % 255}.9:5432\n    at TCPConnectWrap.afterConnect (node:net:1555:16)\n    at Pool._connect (/app/node_modules/pg-pool/index.js:45:11)\n    at Repository.findOrder (/app/dist/orders/repository.js:88:23)\n    at OrdersService.get (/app/dist/orders/service.js:41:17)\n    at async OrdersController.get (/app/dist/orders/controller.js:19:12)\n    at async Router.handle (/app/node_modules/express/lib/router/index.js:284:5)`, `TypeError: Cannot read properties of undefined (reading 'id')\n    at mapOrder (/app/dist/orders/mapper.js:12:30)\n    at OrdersService.list (/app/dist/orders/service.js:77:22)`, `payment failed order_id=ord_${n % 1e8} code=card_declined customer=cus_${hex(7)}`, `unique constraint violation constraint=orders_pkey key=(id)=(${hex(4)}-${hex(2)})`][rnd(6)];
  return `out of memory: heap limit reached rss_mb=${1500 + n % 800} pid=${n % 30000}`;
}
const sevPick = () => { const r = Math.random(); return r < 0.15 ? 'debug' : r < 0.77 ? 'info' : r < 0.92 ? 'warn' : r < 0.995 ? 'error' : 'fatal'; };
let clock = BASE_T; // monotonic synthetic "now" inside the 2030 partition
const keysOf = (b) => b.slice(0, 3).map((x) => ({ event_id: x.event_id, t: x.t }));
function makeBatch(dupFrom = null) {
  const rows = [];
  for (let i = 0; i < BATCH; i++) {
    const sev = sevPick();
    const t = new Date((clock += 4)).toISOString();
    const dup = dupFrom && i < 3 ? dupFrom[i] : null; // 3 % duplicates (redelivered events) -> ON CONFLICT DO NOTHING path
    const traceId = Math.random() < 0.7 ? `trace_${hex(8)}` : null;
    rows.push({ id: crypto.randomUUID(), event_id: dup ? dup.event_id : crypto.randomUUID(), t: dup ? dup.t : t, sev, m: msg(sev), tr: traceId, sp: traceId ? hex(8) : null, svc: SVC[Math.min(19, Math.floor(-Math.log(Math.random()) * 3.5) )], rest: { 'http.status': 200, customer_tier: Math.random() < 0.7 ? 'free' : 'pro', region: 'us-east-1', build: hex(4).slice(0, 7) } });
  }
  return rows;
}
const COLN = 14;
function insertSql(table, nRows) {
  const vals = [];
  for (let i = 0; i < nRows; i++) vals.push('(' + Array.from({ length: COLN }, (_, k) => `$${i * COLN + k + 1}`).join(',') + ')');
  return `INSERT INTO ${S}.${table} (id, organization_id, project_id, environment_id, service_id, event_id, occurred_at, received_at, severity, message, logger, trace_id, span_id, attributes) VALUES ${vals.join(',')} ON CONFLICT (organization_id, project_id, event_id, occurred_at) DO NOTHING`;
}
const sqlCache = {};
function flatten(rows) {
  const p = [];
  for (const r of rows) p.push(r.id, ORG.o, ORG.p, ORG.e, r.svc, r.event_id, r.t, r.t, r.sev, r.m, 'app.http', r.tr, r.sp, JSON.stringify(r.rest));
  return p;
}
async function insertBatch(cl, table, rows) {
  const t = now();
  const r = await cl.query({ text: (sqlCache[table] ??= insertSql(table, BATCH)), values: flatten(rows) });
  return { ms: now() - t, inserted: r.rowCount };
}

// ---- index sets ---------------------------------------------------------------------------------------------------
const SETS = {
  T0:      { table: 's4_ing',  idx: null },
  T1:      { table: 's4_ing',  idx: `CREATE INDEX s4_ing_msg ON ${S}.s4_ing_p1 USING gin (message gin_trgm_ops)` },
  T1_fu0:  { table: 's4_ing',  idx: `CREATE INDEX s4_ing_msg ON ${S}.s4_ing_p1 USING gin (message gin_trgm_ops) WITH (fastupdate = off)` },
  T2:      { table: 's4_ing',  idx: `CREATE INDEX s4_ing_msg ON ${S}.s4_ing_p1 USING gin (to_tsvector('simple', message))` },
  T2_fu0:  { table: 's4_ing',  idx: `CREATE INDEX s4_ing_msg ON ${S}.s4_ing_p1 USING gin (to_tsvector('simple', message)) WITH (fastupdate = off)` },
  T2b0:    { table: 's4_ing2', idx: null },
  T2b:     { table: 's4_ing2', idx: `CREATE INDEX s4_ing2_msg ON ${S}.s4_ing2_p1 USING gin (message_tsv)` },
};
const only = process.env.S4_SETS?.split(',');
const out = { machine: machine(), pg: await pgContext(c), params: { reps: REPS, batch_rows: BATCH, steady_seconds: STEADY_S, saturation_seconds: SAT_S, prefill_rows: seedN, seed_note: 'each set starts from the same 300k prefilled rows with btree indexes, then the message index is built, then the workload runs; the partition grows during the workload' }, sets: {} };

async function reset(setName) {
  const { table, idx } = SETS[setName];
  await c.query(`TRUNCATE ${S}.s4_ing, ${S}.s4_ing2`);
  const cols = COLS;
  await c.query(`INSERT INTO ${S}.${table} (${cols}) SELECT ${cols} FROM ${S}.s4_ing_seed ORDER BY occurred_at`);
  await c.query(`DROP INDEX IF EXISTS ${S}.s4_ing_msg`);
  await c.query(`DROP INDEX IF EXISTS ${S}.s4_ing2_msg`);
  await c.query(`VACUUM ANALYZE ${S}.${table}`);
  clock = BASE_T;
  let build = null;
  if (idx) { await c.query(`SET maintenance_work_mem = '256MB'`); const t = now(); await c.query(idx); build = Math.round(now() - t); }
  return build;
}
const leafIdx = (table) => (table === 's4_ing' ? 's4_ing_msg' : 's4_ing2_msg');
async function pendingClean(setName) {
  if (!SETS[setName].idx) return null;
  const name = `${S}.${leafIdx(SETS[setName].table)}`;
  const t = now();
  const r = await c.query(`SELECT gin_clean_pending_list('${name}'::regclass) AS pages`);
  return { pages: Number(r.rows[0].pages), clean_ms: Math.round(now() - t) };
}

async function steady(cl, table) {
  const nb = STEADY_S * 2; // 200 events/s = 2 batches/s
  const batches = []; for (let i = 0; i < nb; i++) batches.push(makeBatch(i > 0 ? keysOf(batches[i - 1]) : null));
  const lat = []; let rows = 0, behind = 0;
  const t0 = now();
  for (let i = 0; i < nb; i++) {
    const due = t0 + i * 500;
    const wait = due - now();
    if (wait > 0) await sleep(wait); else behind = Math.max(behind, -wait);
    const r = await insertBatch(cl, table, batches[i]);
    lat.push(r.ms); rows += r.inserted;
  }
  const el = (now() - t0) / 1000;
  return { events_per_s: +(nb * BATCH / el).toFixed(1), rows_inserted: rows, batch_ms: summary(lat), max_lag_ms: Math.round(behind) };
}
async function saturate(clients, table, secs) {
  const lat = []; let rows = 0, sent = 0;
  const end = now() + secs * 1000;
  const t0 = now();
  await Promise.all(clients.map(async (cl) => {
    let prev = null;
    while (now() < end) {
      const b = makeBatch(prev);
      prev = keysOf(b);
      const r = await insertBatch(cl, table, b);
      lat.push(r.ms); rows += r.inserted; sent += BATCH;
    }
  }));
  const el = (now() - t0) / 1000;
  return { events_per_s: +(sent / el).toFixed(0), rows_inserted: rows, batch_ms: summary(lat) };
}
async function bulk(table, rep) {
  const shift = (rep + 1) * 12; // hours
  const t = now();
  await c.query(`INSERT INTO ${S}.${table} (${COLS}) SELECT gen_random_uuid(), organization_id, project_id, environment_id, service_id, gen_random_uuid(), occurred_at + ${shift} * interval '1 hour', received_at + ${shift} * interval '1 hour', severity, message, body, logger, trace_id, span_id, attributes FROM ${S}.s4_ing_seed ORDER BY occurred_at LIMIT 100000`);
  return { ms: Math.round(now() - t), rows_per_s: Math.round(100000 / ((now() - t) / 1000)) };
}

const clients = [];
for (let i = 0; i < 4; i++) clients.push(await connect());
for (const cl of clients) await cl.query(`SET statement_timeout = '30s'`);

for (const setName of Object.keys(SETS)) {
  if (only && !only.includes(setName)) continue;
  const { table } = SETS[setName];
  log('=== set', setName);
  const R = { activity_before: await otherActivity(c), steady_200: [], saturation_1conn: [], saturation_4conn: [], bulk_100k: [], pending_after_saturation: [] };
  R.index_build_ms_at_300k_rows = await reset(setName);
  const sizeBefore = Number((await c.query(`SELECT pg_total_relation_size('${S}.${table}_p1') b`)).rows[0].b);
  for (let rep = 0; rep < REPS; rep++) {
    R.steady_200.push(await steady(clients[0], table));
    R.saturation_1conn.push(await saturate([clients[0]], table, SAT_S));
    R.saturation_4conn.push(await saturate(clients, table, SAT_S));
    R.pending_after_saturation.push(await pendingClean(setName));
    R.bulk_100k.push(await bulk(table, rep));
    log(' rep', rep + 1, 'steady', R.steady_200[rep].events_per_s, 'p95', R.steady_200[rep].batch_ms.p95, '| sat1', R.saturation_1conn[rep].events_per_s, '| sat4', R.saturation_4conn[rep].events_per_s, '| bulk', R.bulk_100k[rep].rows_per_s);
  }
  const cnt = Number((await c.query(`SELECT count(*) n FROM ${S}.${table}_p1`)).rows[0].n);
  const heap = Number((await c.query(`SELECT pg_relation_size('${S}.${table}_p1') b`)).rows[0].b);
  const total = Number((await c.query(`SELECT pg_total_relation_size('${S}.${table}_p1') b`)).rows[0].b);
  R.partition_after = { rows: cnt, heap_mb: mb(heap), total_mb: mb(total), total_before_workload_mb: mb(sizeBefore), msg_index_mb: SETS[setName].idx ? mb(Number((await c.query(`SELECT pg_relation_size('${S}.${leafIdx(table)}') b`)).rows[0].b)) : 0 };
  const agg = (key, f) => summary(R[key].map(f));
  R.summary = {
    steady_200_events_per_s: agg('steady_200', (x) => x.events_per_s),
    steady_200_batch_p95_ms: agg('steady_200', (x) => x.batch_ms.p95),
    steady_200_max_lag_ms: agg('steady_200', (x) => x.max_lag_ms),
    saturation_1conn_events_per_s: agg('saturation_1conn', (x) => x.events_per_s),
    saturation_4conn_events_per_s: agg('saturation_4conn', (x) => x.events_per_s),
    saturation_4conn_batch_p95_ms: agg('saturation_4conn', (x) => x.batch_ms.p95),
    bulk_100k_rows_per_s: agg('bulk_100k', (x) => x.rows_per_s),
  };
  R.activity_after = await otherActivity(c);
  out.sets[setName] = R;
  save(process.env.S4_OUT ?? 'ingest.json', out);
}

// ---- GIN pending-list effect on reads: rare term right after a burst vs after gin_clean_pending_list ---------------------
if (!only || only.includes('T1')) {
  const R = {};
  for (const setName of ['T1', 'T2']) {
    await reset(setName);
    const table = 's4_ing';
    for (let k = 0; k < 6; k++) await saturate(clients, table, 3);
    const probe = (await c.query(`SELECT substring(message from 'request_id=([0-9a-f]{12})') v FROM ${S}.${table}_p1 WHERE message LIKE '%request_id=%' ORDER BY occurred_at DESC LIMIT 1`)).rows[0].v;
    const q = setName === 'T1' ? `SELECT count(*) FROM ${S}.${table} WHERE message ILIKE $1` : `SELECT count(*) FROM ${S}.${table} WHERE to_tsvector('simple', message) @@ plainto_tsquery('simple', $1)`;
    const val = setName === 'T1' ? `%${probe}%` : probe;
    const run = async () => { const ms = []; for (let i = 0; i < 7; i++) { const t = now(); await c.query(q, [val]); ms.push(now() - t); } return summary(ms.slice(1)); };
    const before = await run();
    const clean = await pendingClean(setName);
    const after = await run();
    R[setName] = { query_after_burst_before_clean_ms: before, clean, query_after_clean_ms: after };
    log(' pending effect', setName, JSON.stringify(R[setName]));
  }
  out.pending_list_read_effect = R;
}
for (const cl of clients) await cl.end();
save(process.env.S4_OUT ?? 'ingest.json', out);
await c.end();
log('ingest done');
