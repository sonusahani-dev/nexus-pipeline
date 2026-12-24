// S-4 phase 2: the 10 query shapes (+ variants) per candidate index set, storage, build time, EXPLAIN.
// Usage: node 02-queries.mjs <1m|5m> [T0,T1,T2]
import fs from 'node:fs';
import path from 'node:path';
import { load, connect, S, RES, now, summary, save, tenantIds, sizes, indexSizes, setCandidate, dropMsgIndexes, machine, pgContext, otherActivity, log, mb, schemaBytes } from './lib.mjs';

const scale = process.argv[2];
const RLS_OFF = process.env.S4_RLS === 'off'; // control: table owner exempt from RLS (NO FORCE) so non-leakproof LIKE/ILIKE may become index quals
const SUF = (RLS_OFF ? '-norls' : '') + (process.env.S4_TAG ? '-' + process.env.S4_TAG : '');
const BUILD_REPS = Number(process.env.S4_BUILD_REPS ?? (scale === '1m' ? 5 : 1));
const cands = (process.argv[3] ?? 'T0,T1,T2').split(',');
const ROWS = scale === '1m' ? 1_000_000 : 5_000_000;
const T = `${S}.log_records`;
const c = await connect();
await c.query(`SET statement_timeout = 0`);
if (RLS_OFF) await c.query(`ALTER TABLE ${S}.log_records NO FORCE ROW LEVEL SECURITY`);
const meta = (await c.query(`SELECT anchor FROM ${S}.s4_meta`)).rows[0];
const A = meta.anchor;
const W24 = [new Date(A.getTime() - 86400000), A];
const W7 = [new Date(A.getTime() - 7 * 86400000), A];
const id = await tenantIds(c);
const esc = (s) => s.replace(/[\\%_]/g, '\\$&');

// ---- parameter pools drawn from the data (tenant org-1/proj-1/prod, last 24 h) --------------------------------------
await c.query(`select set_config('app.org_id', $1, false)`, [id.org]);
const pool = {};
pool.rare = (await c.query(`SELECT DISTINCT substring(message from 'request_id=([0-9a-f]{12})') v FROM ${T} WHERE organization_id=$1 AND project_id=$2 AND environment_id=$3 AND occurred_at >= $4 AND occurred_at < $5 AND message LIKE '%request_id=%' LIMIT 40`, [id.org, id.proj, id.env, ...W24])).rows.map((r) => r.v).sort(() => Math.random() - 0.5).slice(0, 12);
pool.trace = (await c.query(`SELECT DISTINCT trace_id v FROM ${T} WHERE organization_id=$1 AND trace_id IS NOT NULL AND occurred_at >= $2 AND occurred_at < $3 LIMIT 40`, [id.org, ...W24])).rows.map((r) => r.v).sort(() => Math.random() - 0.5).slice(0, 12);
pool.build = (await c.query(`SELECT DISTINCT attributes->>'build' v FROM ${T} WHERE organization_id=$1 AND project_id=$2 AND environment_id=$3 AND occurred_at >= $4 AND occurred_at < $5 LIMIT 40`, [id.org, id.proj, id.env, ...W24])).rows.map((r) => r.v).sort(() => Math.random() - 0.5).slice(0, 12);

// ---- candidate-specific text predicate -----------------------------------------------------------------------------
const textPred = (cand, n) => (cand === 'T2' ? `to_tsvector('simple', message) @@ plainto_tsquery('simple', $${n})` : `message ILIKE $${n} ESCAPE '\\'`);
const textVal = (cand, term) => (cand === 'T2' ? term : `%${esc(term)}%`);
const base = (win, tenant = { org: id.org, proj: id.proj, env: id.env }) => ({
  where: `organization_id = $1 AND project_id = $2 AND environment_id = $3 AND occurred_at >= $4 AND occurred_at < $5`,
  params: [tenant.org, tenant.proj, tenant.env, win[0], win[1]],
});
const listSql = (where, extra = '', limit = 101) => `SELECT id, occurred_at, severity, service_id, left(message, 200) AS message FROM ${T} WHERE ${where} ${extra} ORDER BY occurred_at DESC, id DESC LIMIT ${limit}`;

const shapes = (cand) => {
  const out = [];
  const add = (name, desc, mk) => out.push({ name, desc, mk });
  add('s01_service_level_24h', 'service + level=error, 24 h, newest 101', (i) => { const b = base(W24); return { sql: listSql(b.where + ' AND service_id = $6 AND severity = $7'), params: [...b.params, id.svc[i % 5], 'error'] }; });
  add('s02_text_common_24h', "text 'timeout' (about 6 % of rows), 24 h, no service", () => { const b = base(W24); return { sql: listSql(b.where + ' AND ' + textPred(cand, 6)), params: [...b.params, textVal(cand, 'timeout')] }; });
  add('s02b_text_common_service_24h', "text 'timeout' + service + level, 24 h", () => { const b = base(W24); return { sql: listSql(b.where + ' AND service_id = $6 AND severity = $7 AND ' + textPred(cand, 8)), params: [...b.params, id.svc[0], 'warn', textVal(cand, 'timeout')] }; });
  add('s02s_text_common_24h_small_tenant', "text 'timeout', 24 h, small tenant (org-3, about 5 % of rows)", () => { const b = base(W24, { org: id.small_org, proj: id.small_proj, env: id.small_env }); return { sql: listSql(b.where + ' AND ' + textPred(cand, 6)), params: [...b.params, textVal(cand, 'timeout')], org: id.small_org }; });
  add('s03_text_rare_24h', 'text: one request id (about 1 match), 24 h, no service', (i) => { const b = base(W24); return { sql: listSql(b.where + ' AND ' + textPred(cand, 6)), params: [...b.params, textVal(cand, pool.rare[i % pool.rare.length])] }; });
  add('s04_text_medium_7d', "text 'card_declined' (about 1.3 % of rows), 7 d, no service", () => { const b = base(W7); return { sql: listSql(b.where + ' AND ' + textPred(cand, 6)), params: [...b.params, textVal(cand, 'card_declined')] }; });
  add('s04b_text_rare_7d', 'text: one request id, 7 d, no service (worst case for a scan)', (i) => { const b = base(W7); return { sql: listSql(b.where + ' AND ' + textPred(cand, 6)), params: [...b.params, textVal(cand, pool.rare[i % pool.rare.length])] }; });
  add('s05_trace_id_7d', 'trace id lookup (org, trace_id), 7 d', (i) => ({ sql: `SELECT id, occurred_at, severity, left(message, 200) AS message FROM ${T} WHERE organization_id = $1 AND trace_id = $2 AND occurred_at >= $3 AND occurred_at < $4 ORDER BY occurred_at DESC, id DESC LIMIT 101`, params: [id.org, pool.trace[i % pool.trace.length], ...W7] }));
  add('s06a_attr_enterprise_24h', "attributes @> customer_tier=enterprise (about 5 %), 24 h", () => { const b = base(W24); return { sql: listSql(b.where + ' AND attributes @> $6::jsonb'), params: [...b.params, JSON.stringify({ customer_tier: 'enterprise' })] }; });
  add('s06b_attr_rare_24h', "attributes->>'build' = one value (about 1 match), 24 h", (i) => { const b = base(W24); return { sql: listSql(b.where + " AND attributes->>'build' = $6"), params: [...b.params, pool.build[i % pool.build.length]] }; });
  add('s07a_deep_page5_structured', 'keyset page 5 (100/page), env + 24 h, no other filter', null);
  add('s07b_deep_page5_text_common', "keyset page 5, text 'timeout', 24 h", null);
  add('s08a_histogram_24h', 'count per severity per 12-minute bucket (120 buckets), 24 h', () => { const b = base(W24); return { sql: `SELECT date_bin('12 minutes', occurred_at, timestamptz '2000-01-01') AS bucket, severity, count(*) FROM ${T} WHERE ${b.where} GROUP BY 1, 2 ORDER BY 1, 2`, params: b.params }; });
  add('s08b_histogram_text_common_24h', "histogram with text 'timeout', 24 h", () => { const b = base(W24); return { sql: `SELECT date_bin('12 minutes', occurred_at, timestamptz '2000-01-01') AS bucket, severity, count(*) FROM ${T} WHERE ${b.where} AND ${textPred(cand, 6)} GROUP BY 1, 2 ORDER BY 1, 2`, params: [...b.params, textVal(cand, 'timeout')] }; });
  add('s09_latest_100_24h', 'latest 100, env, 24 h, no filter', () => { const b = base(W24); return { sql: listSql(b.where, '', 100), params: b.params }; });
  add('s10a_count_24h', 'count(*) env, 24 h', () => { const b = base(W24); return { sql: `SELECT count(*) FROM ${T} WHERE ${b.where}`, params: b.params }; });
  add('s10b_count_text_common_24h', "count(*) with text 'timeout', 24 h", () => { const b = base(W24); return { sql: `SELECT count(*) FROM ${T} WHERE ${b.where} AND ${textPred(cand, 6)}`, params: [...b.params, textVal(cand, 'timeout')] }; });
  return out;
};

async function runOnce(sql, params, org = id.org) {
  await c.query('BEGIN');
  try {
    await c.query(`select set_config('app.org_id', $1, true)`, [org]);
    await c.query(`SET LOCAL statement_timeout = '5s'`);
    const t = now();
    let r, err = null;
    try { r = await c.query(sql, params); } catch (e) { err = e; }
    const ms = now() - t;
    await c.query('ROLLBACK');
    if (err) { if (err.code === '57014') return { ms: 5000, timeout: true, rows: 0 }; throw err; }
    return { ms, timeout: false, rows: r.rows.length === 1 && 'count' in r.rows[0] ? Number(r.rows[0].count) : r.rows.length, last: r.rows.at(-1) };
  } catch (e) { await c.query('ROLLBACK').catch(() => {}); throw e; }
}

async function deepCursor(cand, text) {
  // fetch pages 1-4 (untimed) to obtain the cursor for page 5
  const b = base(W24);
  let cur = null;
  for (let p = 0; p < 4; p++) {
    const cond = b.where + (text ? ' AND ' + textPred(cand, 6) : '') + (cur ? ` AND (occurred_at, id) < ($${text ? 7 : 6}, $${text ? 8 : 7})` : '');
    const params = [...b.params, ...(text ? [textVal(cand, 'timeout')] : []), ...(cur ? [cur.occurred_at, cur.id] : [])];
    const r = await runOnce(listSql(cond, '', 100), params);
    if (r.timeout) return { cursor: null, timeout: true };
    cur = r.last;
  }
  const cond = b.where + (text ? ' AND ' + textPred(cand, 6) : '') + ` AND (occurred_at, id) < ($${text ? 7 : 6}, $${text ? 8 : 7})`;
  return { sql: listSql(cond, '', 100), params: [...b.params, ...(text ? [textVal(cand, 'timeout')] : []), cur.occurred_at, cur.id] };
}

async function measure(name, mk, cand) {
  const first = await runOnce(mk(0).sql, mk(0).params, mk(0).org);
  const n = first.timeout ? 5 : first.ms < 300 ? 20 : first.ms < 2000 ? 10 : 5;
  const ms = [];
  let timeouts = first.timeout ? 1 : 0;
  let rowsSeen = [];
  for (let i = 1; i <= n; i++) {
    const q = mk(i);
    const r = await runOnce(q.sql, q.params, q.org);
    ms.push(r.ms);
    if (r.timeout) timeouts++;
    rowsSeen.push(r.rows);
  }
  return { first_ms: +first.ms.toFixed(1), first_timeout: first.timeout, ...summary(ms), timeouts_of_n: `${timeouts}/${n + 1}`, rows_min_max: [Math.min(...rowsSeen), Math.max(...rowsSeen)] };
}

function planDigest(text) {
  const lines = text.split('\n');
  const parts = new Set(); const idx = new Set();
  for (const l of lines) {
    for (const m of l.matchAll(/(?:on|of) (?:s4_logsearch\.)?(log_records_p\d{8})/g)) parts.add(m[1]);
    for (const m of l.matchAll(/(?:Index(?: Only)? Scan(?: Backward)?|Bitmap Index Scan) (?:using|on) (\S+)/g)) idx.add(m[1].replace(/log_records_p\d{8}_/, ''));
  }
  const rm = text.match(/Subplans Removed: (\d+)/);
  const et = text.match(/Execution Time: ([\d.]+) ms/);
  const pt = text.match(/Planning Time: ([\d.]+) ms/);
  return { partitions_in_plan: [...parts].sort(), partition_count: parts.size, subplans_removed: rm ? Number(rm[1]) : 0, indexes: [...idx], execution_ms: et ? Number(et[1]) : null, planning_ms: pt ? Number(pt[1]) : null };
}
async function explain(sql, params, org = id.org) {
  await c.query('BEGIN');
  try {
    await c.query(`select set_config('app.org_id', $1, true)`, [org]);
    await c.query(`SET LOCAL statement_timeout = '8s'`);
    let txt;
    try { txt = (await c.query(`EXPLAIN (ANALYZE, BUFFERS, SETTINGS) ${sql}`, params)).rows.map((r) => r['QUERY PLAN']).join('\n'); }
    catch (e) { txt = `ERROR ${e.code}: ${e.message}`; }
    await c.query('ROLLBACK');
    return txt;
  } catch (e) { await c.query('ROLLBACK').catch(() => {}); throw e; }
}

const result = { scale, rls: RLS_OFF ? "off (control)" : "on, FORCE (as planned)", rows: ROWS, window_24h: W24, anchor: A, machine: machine(), pg: await pgContext(c), candidates: load(`queries-${scale}${SUF}.json`)?.candidates ?? {}, pruning: load(`queries-${scale}${SUF}.json`)?.pruning };
await c.query(`ANALYZE ${T}`);
const explainFile = [];

for (const cand of cands) {
  log('=== candidate', cand, scale);
  const R = { build_ms: null, build_reps_ms: [], sizes: null, shapes: {}, explain: {} };
  R.activity_before = await otherActivity(c);
  if (cand !== 'T0') {
    const reps = BUILD_REPS;
    for (let r = 0; r < reps; r++) {
      const ms = await setCandidate(c, T, cand);
      R.build_reps_ms.push(Math.round(ms));
      log(' build', cand, 'rep', r + 1, Math.round(ms), 'ms');
      if (r < reps - 1) await dropMsgIndexes(c);
    }
    R.build_ms = summary(R.build_reps_ms);
  } else await dropMsgIndexes(c);
  await c.query(`ANALYZE ${T}`);
  const sz = await sizes(c, T);
  const isz = await indexSizes(c, T);
  const msgIdx = (isz['s4_msg_trgm'] ?? isz['s4_msg_tsv'] ?? 0);
  R.sizes = { heap_mb: mb(sz.heap), btree_indexes_mb: mb(sz.indexes - msgIdx), message_index_mb: mb(msgIdx), total_mb: mb(sz.total), per_1m_rows_mb: { heap: mb(sz.heap / ROWS * 1e6), btree: mb((sz.indexes - msgIdx) / ROWS * 1e6), message_index: mb(msgIdx / ROWS * 1e6), total: mb(sz.total / ROWS * 1e6) }, index_breakdown_mb: Object.fromEntries(Object.entries(isz).map(([k, v]) => [k, mb(v)])), schema_total_mb: mb(await schemaBytes(c)) };
  log(' sizes', JSON.stringify(R.sizes.per_1m_rows_mb));
  for (const sh of shapes(cand)) {
    let mk = sh.mk;
    if (!mk) {
      const dc = await deepCursor(cand, sh.name.includes('text'));
      mk = dc.sql ? () => ({ sql: dc.sql, params: dc.params }) : () => ({ sql: 'SELECT pg_sleep(6)', params: [] });
    }
    try {
      R.shapes[sh.name] = { desc: sh.desc, ...(await measure(sh.name, mk, cand)) };
    } catch (e) {
      R.shapes[sh.name] = { desc: sh.desc, error: `${e.code ?? ''} ${e.message}` };
    }
    const s = R.shapes[sh.name];
    log(' ', sh.name, s.error ?? `p50=${s.p50} p95=${s.p95} p99=${s.p99} to=${s.timeouts_of_n} n=${s.n}`);
  }
  // EXPLAIN excerpts: partition pruning + index use
  const ex = shapes(cand).filter((s) => ['s01_service_level_24h', 's02_text_common_24h', 's03_text_rare_24h', 's04b_text_rare_7d', 's05_trace_id_7d', 's09_latest_100_24h'].includes(s.name));
  for (const sh of ex) {
    const q = sh.mk(0);
    const txt = await explain(q.sql, q.params, q.org);
    R.explain[sh.name] = planDigest(txt);
    explainFile.push(`\n######## ${scale} ${cand} ${sh.name}\n${txt}\n`);
  }
  R.activity_after = await otherActivity(c);
  result.candidates[cand] = R;
  save(`queries-${scale}${SUF}.json`, result); // incremental
}

// pruning control (T0 only; independent of the message index): bounded vs unbounded vs generic-plan run-time pruning
if (cands.includes('T0')) {
  const b = base(W24);
  const q1 = listSql(b.where + ' AND service_id = $6 AND severity = $7');
  const p1 = [...b.params, id.svc[0], 'error'];
  const bounded = await explain(q1, p1);
  const unbounded = await explain(`SELECT id FROM ${T} WHERE organization_id = $1 AND project_id = $2 AND environment_id = $3 AND service_id = $4 AND severity = $5 ORDER BY occurred_at DESC, id DESC LIMIT 101`, [id.org, id.proj, id.env, id.svc[0], 'error']);
  await c.query('BEGIN');
  await c.query(`select set_config('app.org_id', $1, true)`, [id.org]);
  await c.query(`SET LOCAL plan_cache_mode = force_generic_plan`);
  await c.query(`PREPARE s4_gen (uuid, uuid, uuid, timestamptz, timestamptz, uuid, text) AS ${q1.replace(/\$6/g, '$6').replace(/\$7/g, '$7')}`);
  const gen = (await c.query(`EXPLAIN (ANALYZE, BUFFERS, COSTS OFF) EXECUTE s4_gen('${id.org}','${id.proj}','${id.env}','${W24[0].toISOString()}','${W24[1].toISOString()}','${id.svc[0]}','error')`)).rows.map((r) => r['QUERY PLAN']).join('\n');
  await c.query('ROLLBACK');
  result.pruning = { bounded_24h_custom_plan: planDigest(bounded), no_time_predicate: planDigest(unbounded), bounded_24h_generic_plan_runtime_pruning: planDigest(gen) };
  explainFile.push(`\n######## ${scale} pruning: bounded 24h\n${bounded}\n\n######## ${scale} pruning: NO time predicate\n${unbounded}\n\n######## ${scale} pruning: generic plan (run-time pruning)\n${gen}\n`);
}
await dropMsgIndexes(c);
if (RLS_OFF) await c.query(`ALTER TABLE ${S}.log_records FORCE ROW LEVEL SECURITY`);
save(`queries-${scale}${SUF}.json`, result);
fs.appendFileSync(path.join(RES, `explain-${scale}${SUF}.txt`), explainFile.join(''));
log('done', scale);
await c.end();
