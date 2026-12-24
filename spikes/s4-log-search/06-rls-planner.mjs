// S-4 phase 6: does row-level security (as planned: FORCE RLS + tenant policy) change whether the planner may use a
// message GIN index for non-leakproof operators? Small scratch table, three RLS shapes, T1 and T2 predicates.
// Usage: node 06-rls-planner.mjs
import { connect, S, now, summary, save, tenantIds, log } from './lib.mjs';

const c = await connect();
await c.query(`SET statement_timeout = 0`);
const id = await tenantIds(c);
const out = { leakproof: {}, variants: {} };
const fns = ['texticlike', 'textlike', 'texticregexeq', 'ts_match_vq', 'jsonb_contains', 'texteq', 'uuid_eq' /* = */, 'timestamptz_ge', 'int4eq'];
out.leakproof = Object.fromEntries((await c.query(`SELECT proname, proleakproof FROM pg_proc WHERE proname = ANY($1) AND pronamespace = 'pg_catalog'::regnamespace`, [fns])).rows.map((r) => [r.proname, r.proleakproof]));
out.leakproof.similarity_op = (await c.query(`SELECT proleakproof FROM pg_proc WHERE proname = 'similarity_op'`)).rows[0]?.proleakproof;

await c.query(`DROP TABLE IF EXISTS ${S}.s4_rls_t`);
await c.query(`CREATE TABLE ${S}.s4_rls_t (organization_id uuid NOT NULL, occurred_at timestamptz NOT NULL, message text NOT NULL)`);
await c.query('BEGIN');
await c.query(`select set_config('app.org_id', $1, true)`, [id.org]);
await c.query(`INSERT INTO ${S}.s4_rls_t SELECT organization_id, occurred_at, message FROM ${S}.log_records WHERE organization_id = $1 LIMIT 300000`, [id.org]);
await c.query('COMMIT');
await c.query(`CREATE INDEX ON ${S}.s4_rls_t (organization_id, occurred_at DESC)`);
await c.query(`CREATE INDEX s4_rls_trgm ON ${S}.s4_rls_t USING gin (message gin_trgm_ops)`);
await c.query(`CREATE INDEX s4_rls_tsv ON ${S}.s4_rls_t USING gin (to_tsvector('simple', message))`);
await c.query(`ANALYZE ${S}.s4_rls_t`);
const rare = (await c.query(`SELECT substring(message from 'request_id=([0-9a-f]{12})') v FROM ${S}.s4_rls_t WHERE message LIKE '%request_id=%' LIMIT 8`)).rows.map((r) => r.v);

const setups = {
  rls_off: [`ALTER TABLE ${S}.s4_rls_t DISABLE ROW LEVEL SECURITY`],
  rls_forced_tenant_policy_as_planned: [`ALTER TABLE ${S}.s4_rls_t ENABLE ROW LEVEL SECURITY`, `ALTER TABLE ${S}.s4_rls_t FORCE ROW LEVEL SECURITY`, `DROP POLICY IF EXISTS p ON ${S}.s4_rls_t`, `CREATE POLICY p ON ${S}.s4_rls_t FOR SELECT USING (organization_id = (SELECT nullif(current_setting('app.org_id', true), '')::uuid))`],
  rls_forced_policy_direct_setting_cast: [`DROP POLICY IF EXISTS p ON ${S}.s4_rls_t`, `CREATE POLICY p ON ${S}.s4_rls_t FOR SELECT USING (organization_id = nullif(current_setting('app.org_id', true), '')::uuid)`],
  rls_forced_policy_using_true: [`DROP POLICY IF EXISTS p ON ${S}.s4_rls_t`, `CREATE POLICY p ON ${S}.s4_rls_t FOR SELECT USING (true)`],
};
const preds = {
  ilike_trgm: [`message ILIKE $2`, (t) => `%${t}%`],
  tsvector_simple: [`to_tsvector('simple', message) @@ plainto_tsquery('simple', $2)`, (t) => t],
};
for (const [sn, ddl] of Object.entries(setups)) {
  for (const d of ddl) await c.query(d);
  out.variants[sn] = {};
  for (const [pn, [pred, enc]] of Object.entries(preds)) {
    const sql = `SELECT organization_id, occurred_at FROM ${S}.s4_rls_t WHERE organization_id = $1 AND ${pred} ORDER BY occurred_at DESC LIMIT 101`;
    let plan, ms = [];
    for (let i = 0; i < 7; i++) {
      await c.query('BEGIN');
      await c.query(`select set_config('app.org_id', $1, true)`, [id.org]);
      if (i === 0) plan = (await c.query(`EXPLAIN (COSTS OFF) ${sql}`, [id.org, enc(rare[0])])).rows.map((r) => r['QUERY PLAN']).join('\n');
      const t = now();
      await c.query(sql, [id.org, enc(rare[i % rare.length])]);
      ms.push(now() - t);
      await c.query('ROLLBACK');
    }
    out.variants[sn][pn] = { uses_message_gin_index: /s4_rls_(trgm|tsv)/.test(plan), plan: plan.split('\n').slice(0, 12).join('\n'), ...summary(ms.slice(1)) };
    log(sn, pn, out.variants[sn][pn].uses_message_gin_index, out.variants[sn][pn].p50);
  }
}
await c.query(`DROP TABLE ${S}.s4_rls_t`);
save('rls-planner.json', out);
console.log(JSON.stringify(out.leakproof));
await c.end();
