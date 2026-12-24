// S-4 phase 1: scratch table (7 daily partitions, shaped like the planned log_records), Zipf table, stage-1 load
// (1M rows in the last 24 h) or stage-2 load (4M more rows over the older days). Usage: node 01-setup.mjs stage1|stage2
import { connect, S, TABLE_COLS, BTREE_DDL, ORG_CTX, createPartitions, genSelect, COLS, sizes, log, save, load, schemaBytes, mb } from './lib.mjs';

const stage = process.argv[2];
const T = `${S}.log_records`;
const c = await connect();
await c.query(`SET statement_timeout = 0`);

if (stage === 'stage1') {
  await c.query(`DROP TABLE IF EXISTS ${T}`);
  await c.query(`DROP TABLE IF EXISTS ${S}.s4_meta`);
  await c.query(`DROP TABLE IF EXISTS ${S}.s4_zipf`);
  // Zipf(s=1) over 20 services: lower bounds of cumulative probability
  await c.query(`CREATE TABLE ${S}.s4_zipf AS
    SELECT array_agg(lb ORDER BY k) AS lb FROM (
      SELECT k, coalesce(sum(1.0 / k) OVER (ORDER BY k ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING), 0) / (SELECT sum(1.0 / j) FROM generate_series(1,20) j) AS lb
      FROM generate_series(1,20) k) z`);
  const anchor = new Date(Math.floor(Date.now() / 60000) * 60000); // fixed "now" for all windows
  const d0 = new Date(Date.UTC(anchor.getUTCFullYear(), anchor.getUTCMonth(), anchor.getUTCDate() - 6));
  await c.query(`CREATE TABLE ${S}.s4_meta AS SELECT '${anchor.toISOString()}'::timestamptz AS anchor, '${d0.toISOString()}'::timestamptz AS d0`);
  await c.query(`CREATE TABLE ${T} (${TABLE_COLS}) PARTITION BY RANGE (occurred_at)`);
  await createPartitions(c, T, d0, 7);
  await c.query(`ALTER TABLE ${T} ENABLE ROW LEVEL SECURITY; ALTER TABLE ${T} FORCE ROW LEVEL SECURITY;
    CREATE POLICY tenant_isolation ON ${T} FOR SELECT USING (organization_id = ${ORG_CTX});
    CREATE POLICY spike_loader_insert ON ${T} FOR INSERT WITH CHECK (true)`);
  log('table, 7 partitions, RLS created; anchor', anchor.toISOString());
  // load 1M rows in the last 24 h, no indexes yet (build afterwards = faster, and a build-time datum)
  const t0 = new Date(anchor.getTime() - 86400000).toISOString();
  const t1 = anchor.toISOString();
  const N = 1_000_000, CH = 250_000;
  const t = performance.now();
  for (let i = 0; i < N / CH; i++) {
    const a = new Date(new Date(t0).getTime() + (i * (86400000)) / (N / CH)).toISOString();
    const b = new Date(new Date(t0).getTime() + ((i + 1) * 86400000) / (N / CH)).toISOString();
    await c.query(`INSERT INTO ${T} (${COLS}) ${genSelect(CH, a, b, i * CH)}`);
    log('stage1 chunk', i + 1, 'done');
  }
  const loadMs = performance.now() - t;
  const tb = performance.now();
  await c.query(`SET maintenance_work_mem = '256MB'`);
  for (const sql of BTREE_DDL(T)) await c.query(sql);
  const btreeMs = performance.now() - tb;
  await c.query(`ANALYZE ${T}`);
  const sz = await sizes(c, T);
  save('setup-stage1.json', { anchor, d0, rows: N, load_ms: Math.round(loadMs), btree_build_ms: Math.round(btreeMs), sizes_mb: { heap: mb(sz.heap), indexes: mb(sz.indexes), total: mb(sz.total) } });
  log('stage1 done', { loadMs: Math.round(loadMs), btreeMs: Math.round(btreeMs), total_mb: mb(sz.total) });
} else if (stage === 'stage2') {
  // disk cap (about 3 GB): the pk and dedup indexes are not used by the 10 read shapes; drop them before the 4M-row load.
  // Their size per 1M rows is taken from the 1M-row phase (setup-stage1.json / queries-1m.json index breakdown).
  await c.query(`ALTER TABLE ${T} DROP CONSTRAINT log_records_pkey`);
  await c.query(`DROP INDEX ${S}.log_records_dedup`);
  const meta = (await c.query(`SELECT anchor, d0 FROM ${S}.s4_meta`)).rows[0];
  const t0 = meta.d0.toISOString();
  const t1 = new Date(meta.anchor.getTime() - 86400000).toISOString();
  const N = 4_000_000, CH = 250_000;
  const span = new Date(t1).getTime() - new Date(t0).getTime();
  const t = performance.now();
  for (let i = 0; i < N / CH; i++) {
    const a = new Date(new Date(t0).getTime() + (i * span) / (N / CH)).toISOString();
    const b = new Date(new Date(t0).getTime() + ((i + 1) * span) / (N / CH)).toISOString();
    await c.query(`INSERT INTO ${T} (${COLS}) ${genSelect(CH, a, b, 1_000_000_000 + i * CH)}`);
    if (i % 4 === 3) log('stage2 chunk', i + 1, 'of', N / CH);
  }
  const loadMs = performance.now() - t;
  await c.query(`ANALYZE ${T}`);
  const sz = await sizes(c, T);
  save('setup-stage2.json', { rows_added: N, load_ms_with_btree_indexes: Math.round(loadMs), sizes_mb: { heap: mb(sz.heap), indexes: mb(sz.indexes), total: mb(sz.total) }, schema_mb: mb(await schemaBytes(c)) });
  log('stage2 done', { loadMs: Math.round(loadMs), total_mb: mb(sz.total) });
}
await c.end();
