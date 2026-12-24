// S-4 phase 4: partition detach + drop time with and without a message GIN index (DETACH PARTITION CONCURRENTLY, then DROP).
// 5 populated daily partitions per variant (rows copied from the seed table with time shift), GIN created on the parent so
// every partition has its own GIN. Usage: node 04-detach.mjs [rows_per_partition=150000]
import { connect, S, TABLE_COLS, BTREE_DDL, now, summary, save, machine, log, mb } from './lib.mjs';

const ROWS = Number(process.argv[2] ?? 150000);
const c = await connect();
await c.query(`SET statement_timeout = 0`);
const D = '2030-02-';
const out = { machine: machine(), rows_per_partition: ROWS, variants: {} };
const VARIANTS = {
  T0: null,
  T1: `CREATE INDEX s4_det_msg ON ${S}.s4_det USING gin (message gin_trgm_ops)`,
  T2: `CREATE INDEX s4_det_msg ON ${S}.s4_det USING gin (to_tsvector('simple', message))`,
};
const seedExists = (await c.query(`SELECT to_regclass('${S}.s4_ing_seed') r`)).rows[0].r;
if (!seedExists) throw new Error('run 03-ingest.mjs first (needs s4_ing_seed)');
for (const [name, gin] of Object.entries(VARIANTS)) {
  await c.query(`DROP TABLE IF EXISTS ${S}.s4_det`);
  await c.query(`CREATE TABLE ${S}.s4_det (${TABLE_COLS}) PARTITION BY RANGE (occurred_at)`);
  for (let d = 1; d <= 5; d++) await c.query(`CREATE TABLE ${S}.s4_det_p${d} PARTITION OF ${S}.s4_det FOR VALUES FROM ('${D}0${d}+00') TO ('${D}0${d + 1}+00')`);
  for (const sql of BTREE_DDL(`${S}.s4_det`)) await c.query(sql);
  if (gin) await c.query(gin);
  const reps = [];
  for (let d = 1; d <= 5; d++) {
    // fill partition d: seed rows shifted into day d
    await c.query(`INSERT INTO ${S}.s4_det SELECT gen_random_uuid(), organization_id, project_id, environment_id, service_id, gen_random_uuid(),
        timestamptz '${D}0${d}+00' + (occurred_at - timestamptz '2030-01-01+00'), timestamptz '${D}0${d}+00' + (received_at - timestamptz '2030-01-01+00'),
        severity, message, body, logger, trace_id, span_id, attributes FROM ${S}.s4_ing_seed ORDER BY occurred_at LIMIT ${ROWS}`);
    const sz = Number((await c.query(`SELECT pg_total_relation_size('${S}.s4_det_p${d}') b`)).rows[0].b);
    await c.query(`SET lock_timeout = '10s'`);
    let t = now();
    await c.query(`ALTER TABLE ${S}.s4_det DETACH PARTITION ${S}.s4_det_p${d} CONCURRENTLY`);
    const detach = now() - t;
    t = now();
    await c.query(`DROP TABLE ${S}.s4_det_p${d}`);
    const drop = now() - t;
    reps.push({ partition_total_mb: mb(sz), detach_concurrently_ms: Math.round(detach), drop_ms: Math.round(drop) });
    log(name, 'partition', d, JSON.stringify(reps.at(-1)));
  }
  out.variants[name] = { reps, detach_ms: summary(reps.map((r) => r.detach_concurrently_ms)), drop_ms: summary(reps.map((r) => r.drop_ms)), total_ms: summary(reps.map((r) => r.detach_concurrently_ms + r.drop_ms)) };
  save('detach.json', out);
}
await c.query(`DROP TABLE IF EXISTS ${S}.s4_det`);
await c.end();
