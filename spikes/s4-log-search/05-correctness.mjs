// S-4 phase 5: correctness and safety facts + predicate-form / planner sensitivity on the main dataset.
// Usage: node 05-correctness.mjs small            (LIKE escaping, unicode, trigram behaviour on tiny tables; timeout/locks on main)
//        node 05-correctness.mjs forms <1m|5m>    (T2-vs-ILIKE term mismatch, planner sensitivity, predicate forms, short terms)
import pg from 'pg';
import { connect, S, now, summary, save, load, tenantIds, setCandidate, dropMsgIndexes, log } from './lib.mjs';

const mode = process.argv[2];
const scale = process.argv[3];
const RLS_OFF = process.env.S4_RLS === 'off'; // control: owner exempt from RLS on the scratch table
const T = `${S}.log_records`;
const c = await connect();
await c.query(`SET statement_timeout = 0`);
const gl = (v) => pg.escapeLiteral(String(v));
const esc = (s) => s.replace(/[\\%_]/g, '\\$&');

async function tx(cl, fn, org) {
  await cl.query('BEGIN');
  try { await cl.query(`select set_config('app.org_id', $1, true)`, [org]); return await fn(); } finally { await cl.query('ROLLBACK').catch(() => {}); }
}

if (mode === 'small') {
  const out = {};
  // ---------------- LIKE wildcard escaping -------------------------------------------------------------------------------
  await c.query(`DROP TABLE IF EXISTS ${S}.s4_esc`);
  await c.query(`CREATE TABLE ${S}.s4_esc (id serial PRIMARY KEY, message text NOT NULL)`);
  const rows = ['discount 100% off', 'discount 1000 off', 'file_name.txt', 'fileXname.txt', 'path C:\\temp\\new', 'path C:/temp/new', 'a_b', 'axb', 'ERR_SSL_PROTOCOL', "O'Brien; DROP TABLE x; --", 'plain text'];
  for (const m of rows) await c.query(`INSERT INTO ${S}.s4_esc (message) VALUES ($1)`, [m]);
  const match = async (sql, p) => { try { return (await c.query(sql, p)).rows.map((r) => r.message); } catch (e) { return `ERROR ${e.code}: ${e.message}`; } };
  out.like_escaping = {};
  for (const term of ['100%', '_', 'file_name', '\\temp', "'; DROP TABLE x"]) {
    out.like_escaping[term] = {
      naive_concat_ilike: await match(`SELECT message FROM ${S}.s4_esc WHERE message ILIKE '%' || $1 || '%' ORDER BY id`, [term]),
      escaped_ilike: await match(`SELECT message FROM ${S}.s4_esc WHERE message ILIKE $1 ESCAPE '\\' ORDER BY id`, [`%${esc(term)}%`]),
    };
  }
  out.like_escaping.note_trailing_backslash_naive = await match(`SELECT message FROM ${S}.s4_esc WHERE message ILIKE '%' || $1 ESCAPE '\\'`, ['abc\\']);
  out.like_escaping.table_still_exists_after_injection_string = Number((await c.query(`SELECT count(*) n FROM ${S}.s4_esc`)).rows[0].n) === rows.length;

  // ---------------- unicode + short terms on a small table with both index types -------------------------------------------
  await c.query(`DROP TABLE IF EXISTS ${S}.s4_uni`);
  await c.query(`CREATE TABLE ${S}.s4_uni (id serial PRIMARY KEY, message text NOT NULL)`);
  const uni = ['café au lait', 'CAFÉ crème', 'naïve approach', '日本語のログ出力', 'Ünïcödé text', '🙂 deployed ok', 'İstanbul request', 'straße closed', 'STRASSE open', 'ok', 'id=42', 'ab', 'a'];
  for (let i = 0; i < 3000; i++) await c.query(`INSERT INTO ${S}.s4_uni (message) SELECT md5(random()::text) || ' filler ' || $1`, [i]); // bulk so the planner prefers the index
  for (const m of uni) await c.query(`INSERT INTO ${S}.s4_uni (message) VALUES ($1)`, [m]);
  await c.query(`CREATE INDEX s4_uni_trgm ON ${S}.s4_uni USING gin (message gin_trgm_ops)`);
  await c.query(`CREATE INDEX s4_uni_tsv ON ${S}.s4_uni USING gin (to_tsvector('simple', message))`);
  await c.query(`ANALYZE ${S}.s4_uni`);
  out.trigrams = {};
  for (const w of ['café', 'CAFÉ', '日本語', '🙂', 'ab', 'a', 'timeout', 'ERR_SSL', 'id=42']) out.trigrams[w] = (await c.query(`SELECT show_trgm($1) t`, [w])).rows[0].t;
  out.unicode = {};
  async function cmp(label, term) {
    await c.query('BEGIN');
    await c.query(`SET LOCAL enable_indexscan = off; SET LOCAL enable_bitmapscan = off`);
    const a = (await c.query(`SELECT message FROM ${S}.s4_uni WHERE message ILIKE $1 ESCAPE '\\' AND message !~ ' filler ' ORDER BY id`, [`%${esc(term)}%`])).rows.map((r) => r.message);
    await c.query('ROLLBACK');
    await c.query('BEGIN');
    await c.query(`SET LOCAL enable_seqscan = off`);
    const b = (await c.query(`SELECT message FROM ${S}.s4_uni WHERE message ILIKE $1 ESCAPE '\\' AND message !~ ' filler ' ORDER BY id`, [`%${esc(term)}%`])).rows.map((r) => r.message);
    const plan = (await c.query(`EXPLAIN SELECT message FROM ${S}.s4_uni WHERE message ILIKE $1 ESCAPE '\\'`, [`%${esc(term)}%`])).rows.map((r) => r['QUERY PLAN']).join(' | ');
    await c.query('ROLLBACK');
    const tsv = (await c.query(`SELECT message FROM ${S}.s4_uni WHERE to_tsvector('simple', message) @@ plainto_tsquery('simple', $1) AND message !~ ' filler ' ORDER BY id`, [term])).rows.map((r) => r.message);
    out.unicode[label] = { term, ilike_seqscan_rows: a, ilike_forced_index_rows: b, index_equals_seqscan: JSON.stringify(a) === JSON.stringify(b), plan_with_index_allowed: plan.slice(0, 220), tsvector_simple_rows: tsv };
  }
  await cmp('accent_lowercase_cafe', 'café');
  await cmp('accent_uppercase_CAFE', 'CAFÉ');
  await cmp('cjk', '日本語');
  await cmp('cjk_2char', '日本');
  await cmp('emoji', '🙂');
  await cmp('umlaut', 'ünï');
  await cmp('turkish_dotted_I', 'istanbul');
  await cmp('eszett_vs_SS', 'STRASSE');
  out.tsvector_simple_unicode = (await c.query(`SELECT to_tsvector('simple', '日本語のログ出力 café Ünïcödé 🙂 ERR_SSL_PROTOCOL id=42 10.0.5.7 card_declined') v`)).rows[0].v;
  out.tsvector_english_distortion = (await c.query(`SELECT to_tsvector('english', 'connecting retries timeouts ECONNRESET payments failed running cards declined') v`)).rows[0].v;
  out.short_terms_small_table = {};
  for (const term of ['a', 'ok', 'id', 'ab', 'id=', 'filler', 'timeout']) {
    await c.query('BEGIN');
    await c.query(`SET LOCAL enable_seqscan = off`);
    const plan = (await c.query(`EXPLAIN SELECT count(*) FROM ${S}.s4_uni WHERE message ILIKE $1`, [`%${esc(term)}%`])).rows.map((r) => r['QUERY PLAN']).join(' | ');
    const n = Number((await c.query(`SELECT count(*) n FROM ${S}.s4_uni WHERE message ILIKE $1`, [`%${esc(term)}%`])).rows[0].n);
    await c.query('ROLLBACK');
    out.short_terms_small_table[term] = { chars: [...term].length, count: n, plan_with_seqscan_off: plan.replace(/\(cost[^)]*\)/g, '').slice(0, 260) };
  }
  await c.query(`DROP TABLE ${S}.s4_esc`);
  await c.query(`DROP TABLE ${S}.s4_uni`);

  // ---------------- statement_timeout cancellation leaves no locks / state (main table, T0, rare 7 d scan) -----------------
  const id = await tenantIds(c);
  const meta = (await c.query(`SELECT anchor FROM ${S}.s4_meta`)).rows[0];
  const A = meta.anchor;
  const watcher = await connect();
  const worker = await connect();
  const pid = (await worker.query('select pg_backend_pid() pid')).rows[0].pid;
  const lockCount = async () => Number((await watcher.query(`SELECT count(*) n FROM pg_locks WHERE pid = $1 AND locktype IN ('relation','virtualxid','transactionid') AND NOT (locktype='virtualxid')`, [pid])).rows[0].n);
  const act = async () => (await watcher.query(`SELECT state, xact_start IS NOT NULL AS in_xact, wait_event_type FROM pg_stat_activity WHERE pid = $1`, [pid])).rows[0];
  const stragglers = async () => Number((await watcher.query(`SELECT count(*) n FROM pg_stat_activity WHERE leader_pid = $1 OR (pid <> $1 AND query LIKE '%s4_logsearch.log_records%' AND state = 'active' AND pid <> pg_backend_pid())`, [pid])).rows[0].n);
  out.timeout_cancellation = { rows: [] };
  for (let k = 0; k < 5; k++) {
    await worker.query('BEGIN');
    await worker.query(`select set_config('app.org_id', $1, true)`, [id.org]);
    await worker.query(`SET LOCAL statement_timeout = '150ms'`);
    let code = null; const t = now();
    try { await worker.query(`SELECT id FROM ${T} WHERE organization_id=$1 AND project_id=$2 AND environment_id=$3 AND occurred_at >= $4 AND occurred_at < $5 AND message ILIKE $6 ORDER BY occurred_at DESC, id DESC LIMIT 101`, [id.org, id.proj, id.env, new Date(A.getTime() - 7 * 86400000), A, '%zzz-no-such-term%']); } catch (e) { code = e.code; }
    const ms = now() - t;
    const before = { locks_held_after_error_before_rollback: await lockCount(), state: (await act()).state };
    await worker.query('ROLLBACK');
    await new Promise((r) => setTimeout(r, 50));
    const after = { locks_after_rollback: await lockCount(), state: (await act()).state, in_xact: (await act()).in_xact, parallel_or_other_active_queries: await stragglers() };
    const reuse = (await worker.query('SELECT 1 AS ok')).rows[0].ok === 1;
    out.timeout_cancellation.rows.push({ sqlstate: code, cancelled_after_ms: Math.round(ms), ...before, ...after, connection_reusable: reuse });
  }
  await watcher.end(); await worker.end();
  save('correctness-small.json', out);
  console.log(JSON.stringify(out, null, 1).slice(0, 6000));
}

if (mode === 'forms') {
  if (RLS_OFF) await c.query(`ALTER TABLE ${S}.log_records NO FORCE ROW LEVEL SECURITY`);
  const out = { scale, T2_vs_ILIKE: {}, planner_sensitivity_T0: {}, forms_T1: {}, short_terms_T1: {} };
  const id = await tenantIds(c);
  const A = (await c.query(`SELECT anchor FROM ${S}.s4_meta`)).rows[0].anchor;
  const W24 = [new Date(A.getTime() - 86400000), A];
  const W7 = [new Date(A.getTime() - 7 * 86400000), A];
  await dropMsgIndexes(c);
  await c.query(`select set_config('app.org_id', $1, false)`, [id.org]);
  await c.query(`ANALYZE ${T}`);
  const P = [id.org, id.proj, id.env, ...W24];
  const WH = `organization_id = $1 AND project_id = $2 AND environment_id = $3 AND occurred_at >= $4 AND occurred_at < $5`;
  const run = async (sql, params, set = []) => {
    await c.query('BEGIN');
    try {
      await c.query(`select set_config('app.org_id', $1, true)`, [id.org]);
      await c.query(`SET LOCAL statement_timeout = '5s'`);
      for (const s of set) await c.query(`SET LOCAL ${s}`);
      const t = now();
      let rows = null, to = false;
      try { rows = (await c.query(sql, params)).rows; } catch (e) { if (e.code === '57014') to = true; else throw e; }
      return { ms: now() - t, to, rows };
    } finally { await c.query('ROLLBACK').catch(() => {}); }
  };
  const explainPlan = async (sql, params, set = []) => {
    await c.query('BEGIN');
    try {
      await c.query(`select set_config('app.org_id', $1, true)`, [id.org]);
      await c.query(`SET LOCAL statement_timeout = '8s'`);
      for (const s of set) await c.query(`SET LOCAL ${s}`);
      return (await c.query(`EXPLAIN (ANALYZE, COSTS OFF, TIMING OFF) ${sql}`, params)).rows.map((r) => r['QUERY PLAN']).join('\n');
    } catch (e) { return `ERROR ${e.code}`; } finally { await c.query('ROLLBACK').catch(() => {}); }
  };
  const planKind = (p) => (/Bitmap Index Scan on \S*s4_msg_trgm|Bitmap Index Scan on \S*s4_msg_tsv/.test(p) ? 'message GIN index (bitmap)' : /Index Scan Backward/.test(p) ? 'ordered btree index scan' : /Parallel Seq Scan|Seq Scan/.test(p) ? 'seq scan' : /Bitmap Index Scan/.test(p) ? 'btree bitmap' : 'other');
  const rep = async (fn, n) => { const ms = []; let to = 0; for (let i = 0; i < n; i++) { const r = await fn(i); ms.push(r.ms); if (r.to) to++; } return { ...summary(ms), timeouts: `${to}/${n}` }; };

  // rare/common request-id samples
  const rare = (await c.query(`SELECT DISTINCT substring(message from 'request_id=([0-9a-f]{12})') v FROM ${T} WHERE organization_id=$1 AND project_id=$2 AND environment_id=$3 AND occurred_at >= $4 AND occurred_at < $5 AND message LIKE '%request_id=%' LIMIT 30`, P)).rows.map((r) => r.v).slice(0, 10);

  // (1) T2 vs ILIKE term mismatch (counts over the tenant 24 h window, no index involved)
  const terms = ['timeout', 'card_declined', 'ECONNRESET', 'ETIMEDOUT', 'orders_pkey', 'connection timeout', 'declin', 'conn', 'payments.internal', '10.0.5', 'request_id=' + rare[0], rare[0], rare[0].slice(0, 8), 'duration_ms=7', 'u_', 'status=200'];
  for (const term of terms) {
    const base = `SELECT count(*) n FROM ${T} WHERE ${WH}`;
    const il = Number((await run(`${base} AND message ILIKE $6 ESCAPE '\\'`, [...P, `%${esc(term)}%`])).rows?.[0]?.n ?? NaN);
    const both = Number((await run(`${base} AND message ILIKE $6 ESCAPE '\\' AND to_tsvector('simple', message) @@ plainto_tsquery('simple', $7)`, [...P, `%${esc(term)}%`, term])).rows?.[0]?.n ?? NaN);
    const ts = Number((await run(`${base} AND to_tsvector('simple', message) @@ plainto_tsquery('simple', $6)`, [...P, term])).rows?.[0]?.n ?? NaN);
    out.T2_vs_ILIKE[term] = { ilike_substring_matches: il, tsvector_simple_matches: ts, matched_by_both: both, recall_of_tsvector_vs_substring: il ? +(both / il).toFixed(3) : null, precision_of_tsvector_vs_substring: ts ? +(both / ts).toFixed(3) : null };
    log(' mismatch', term, JSON.stringify(out.T2_vs_ILIKE[term]));
  }

  // (2) planner sensitivity in T0 state: seq scan vs ordered index scan vs no parallel
  const q = (extra) => `SELECT id, occurred_at, severity, left(message,200) AS message FROM ${T} WHERE ${WH} AND ${extra} ORDER BY occurred_at DESC, id DESC LIMIT 101`;
  const variants = { default: [], enable_seqscan_off_ordered_index: ['enable_seqscan = off', 'enable_bitmapscan = off'], max_parallel_workers_per_gather_0: ['max_parallel_workers_per_gather = 0'] };
  const cases = { common_24h_timeout: [q('message ILIKE $6'), () => [...P, '%timeout%']], rare_24h_request_id: [q('message ILIKE $6'), (i) => [...P, `%${rare[i % rare.length]}%`]] };
  for (const [cn, [sql, mk]] of Object.entries(cases)) {
    out.planner_sensitivity_T0[cn] = {};
    for (const [vn, set] of Object.entries(variants)) {
      const plan = await explainPlan(sql, mk(0), set);
      const r = await rep((i) => run(sql, mk(i), set), 7);
      out.planner_sensitivity_T0[cn][vn] = { plan_kind: planKind(plan), ...r };
      log(' sens', cn, vn, r.p50);
    }
  }
  // 7 d rare with the same variants (scan-all worst case)
  {
    const P7 = [id.org, id.proj, id.env, ...W7];
    const sql = q('message ILIKE $6');
    out.planner_sensitivity_T0.rare_7d_request_id = {};
    for (const [vn, set] of Object.entries(variants)) {
      const r = await rep((i) => run(sql, [...P7, `%${rare[i % rare.length]}%`], set), 5);
      out.planner_sensitivity_T0.rare_7d_request_id[vn] = r;
      log(' sens rare7d', vn, r.p50, r.timeouts);
    }
  }

  // (3) predicate forms with the trigram index present
  await setCandidate(c, T, 'T1');
  await c.query(`ANALYZE ${T}`);
  const forms = {
    f1_ilike_escaped_bind_pattern: ["message ILIKE $6 ESCAPE '\\'", (t) => `%${esc(t)}%`],
    f2_ilike_concat_bind_term_unescaped: ["message ILIKE '%' || $6 || '%'", (t) => t],
    f3_like_case_sensitive: ['message LIKE $6', (t) => `%${esc(t)}%`],
    f4_lower_like_lower: ['lower(message) LIKE lower($6)', (t) => `%${esc(t)}%`],
    f5_strpos_lower: ['strpos(lower(message), lower($6)) > 0', (t) => t],
    f6_regex_case_insensitive: ['message ~* $6', (t) => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')],
  };
  for (const [tn, termFn, W] of [['rare_request_id_24h', (i) => rare[i % rare.length], W24], ['common_timeout_24h', () => 'timeout', W24]]) {
    out.forms_T1[tn] = {};
    for (const [fn, [pred, enc]] of Object.entries(forms)) {
      const sql = q(pred);
      const Pw = [id.org, id.proj, id.env, ...W];
      const plan = await explainPlan(sql, [...Pw, enc(termFn(0))]);
      const r = await rep((i) => run(sql, [...Pw, enc(termFn(i))]), 7);
      out.forms_T1[tn][fn] = { plan_kind: planKind(plan), ...r };
      log(' form', tn, fn, planKind(plan), r.p50);
    }
    // generic plan (what a prepared statement can degrade to after 5 executions)
    await c.query('BEGIN');
    await c.query(`select set_config('app.org_id', $1, true)`, [id.org]);
    await c.query(`SET LOCAL plan_cache_mode = force_generic_plan`);
    await c.query('DEALLOCATE ALL');
    await c.query(`PREPARE s4_g (uuid,uuid,uuid,timestamptz,timestamptz,text) AS ${q("message ILIKE $6 ESCAPE '\\'")}`);
    const gms = [];
    for (let i = 0; i < 7; i++) { const t = now(); await c.query(`EXECUTE s4_g(${gl(id.org)},${gl(id.proj)},${gl(id.env)},${gl(W[0].toISOString())},${gl(W[1].toISOString())},${gl('%' + esc(termFn(i)) + '%')})`); gms.push(now() - t); }
    const gplan = (await c.query(`EXPLAIN (COSTS OFF) EXECUTE s4_g(${gl(id.org)},${gl(id.proj)},${gl(id.env)},${gl(W[0].toISOString())},${gl(W[1].toISOString())},${gl('%' + esc(termFn(0)) + '%')})`)).rows.map((r) => r['QUERY PLAN']).join('\n');
    await c.query('ROLLBACK');
    out.forms_T1[tn].f1_generic_plan = { plan_kind: planKind(gplan), ...summary(gms) };
  }

  // (4) short terms on the real dataset with the trigram index (1, 2, 3, 4+ chars)
  for (const term of ['k', 'ok', 'id', 'tim', 'time', 'timeout', rare[0]]) {
    const sql = q('message ILIKE $6');
    const Pw = [...P];
    const plan = await explainPlan(sql, [...Pw, `%${esc(term)}%`]);
    const r = await rep(() => run(sql, [...Pw, `%${esc(term)}%`]), 5);
    const nm = Number((await run(`SELECT count(*) n FROM ${T} WHERE ${WH} AND message ILIKE $6`, [...Pw, `%${esc(term)}%`])).rows?.[0]?.n ?? NaN);
    out.short_terms_T1[term] = { chars: term.length, matching_rows_24h: nm, plan_kind: planKind(plan), ...r };
    log(' short', term, planKind(plan), r.p50, r.timeouts);
  }
  await dropMsgIndexes(c);
  out.rls = RLS_OFF ? 'off (control)' : 'on, FORCE (as planned)';
  if (RLS_OFF) await c.query(`ALTER TABLE ${S}.log_records FORCE ROW LEVEL SECURITY`);
  save(`correctness-forms-${scale}${RLS_OFF ? '-norls' : ''}.json`, out);
}
await c.end();
