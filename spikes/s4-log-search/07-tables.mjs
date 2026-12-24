// S-4: print markdown tables from results/*.json (helper for writing the validation document). Usage: node 07-tables.mjs
import { load } from './lib.mjs';

const cell = (s) => (s?.error ? 'err' : s ? `${s.p50} / ${s.p95} / ${s.p99}${s.timeouts_of_n && !s.timeouts_of_n.startsWith('0/') ? ` (TO ${s.timeouts_of_n})` : ''}` : '-');
for (const f of ['queries-1m.json', 'queries-1m-norls.json', 'queries-5m.json', 'queries-5m-norls.json']) {
  const r = load(f);
  if (!r) continue;
  const cands = Object.keys(r.candidates);
  console.log(`\n### ${f} (rls: ${r.rls})\n`);
  console.log(`| Shape | ${cands.map((c) => `${c} p50 / p95 / p99 ms`).join(' | ')} |`);
  console.log(`|---|${cands.map(() => '---').join('|')}|`);
  const names = Object.keys(r.candidates[cands[0]].shapes);
  for (const n of names) console.log(`| ${n} | ${cands.map((c) => cell(r.candidates[c].shapes[n])).join(' | ')} |`);
  console.log(`\nn per cell: ${names.map((n) => `${n}=${r.candidates[cands[0]].shapes[n].n}`).join(', ')}`);
  console.log('\nSizes per 1M rows (MB):');
  for (const c of cands) console.log(`- ${c}: ${JSON.stringify(r.candidates[c].sizes.per_1m_rows_mb)} total ${r.candidates[c].sizes.total_mb} MB; build ms ${JSON.stringify(r.candidates[c].build_reps_ms)}; index breakdown ${JSON.stringify(r.candidates[c].sizes.index_breakdown_mb)}`);
  console.log('\nExplain digests:');
  for (const c of cands) for (const [n, v] of Object.entries(r.candidates[c].explain)) console.log(`- ${c} ${n}: partitions=${v.partition_count}, removed=${v.subplans_removed}, idx=${JSON.stringify(v.indexes)}, exec=${v.execution_ms}`);
  if (r.pruning) console.log('\nPruning:', JSON.stringify(Object.fromEntries(Object.entries(r.pruning).map(([k, v]) => [k, { partitions: v.partition_count, removed: v.subplans_removed, exec: v.execution_ms }]))));
}
const ing = load('ingest.json');
if (ing) {
  console.log('\n### ingest');
  console.log('| Set | steady 200/s achieved (ev/s) | steady batch p95 ms | max lag ms | sat 1 conn ev/s | sat 4 conn ev/s | sat4 batch p95 ms | bulk 100k rows/s | build ms @300k | msg index MB | partition total MB | rows |');
  console.log('|---|---|---|---|---|---|---|---|---|---|---|---|');
  for (const [k, v] of Object.entries(ing.sets)) {
    const s = v.summary;
    console.log(`| ${k} | ${s.steady_200_events_per_s.p50} | ${s.steady_200_batch_p95_ms.p50} | ${s.steady_200_max_lag_ms.p50} | ${s.saturation_1conn_events_per_s.p50} (${s.saturation_1conn_events_per_s.min}-${s.saturation_1conn_events_per_s.max}) | ${s.saturation_4conn_events_per_s.p50} (${s.saturation_4conn_events_per_s.min}-${s.saturation_4conn_events_per_s.max}) | ${s.saturation_4conn_batch_p95_ms.p50} | ${s.bulk_100k_rows_per_s.p50} | ${v.index_build_ms_at_300k_rows} | ${v.partition_after.msg_index_mb} | ${v.partition_after.total_mb} | ${v.partition_after.rows} |`);
  }
  console.log('\npending:', JSON.stringify(ing.pending_list_read_effect));
  for (const [k, v] of Object.entries(ing.sets)) console.log(k, 'pending cleans', JSON.stringify(v.pending_after_saturation));
}
const det = load('detach.json');
if (det) { console.log('\n### detach'); for (const [k, v] of Object.entries(det.variants)) console.log(k, JSON.stringify({ detach: v.detach_ms, drop: v.drop_ms, total: v.total_ms, mb: v.reps.map((x) => x.partition_total_mb) })); }
