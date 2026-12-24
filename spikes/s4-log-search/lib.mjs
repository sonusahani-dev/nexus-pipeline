// S-4 spike (log search): shared helpers. Spike code only, NOT production code.
// Every database object created here lives in schema s4_logsearch (or has an s4_ prefix) in the shared dev database,
// connected as nexus_owner (DATABASE_URL_OWNER from the repo .env). Nothing outside that schema is touched.
import pg from 'pg';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const here = path.dirname(fileURLToPath(import.meta.url));
export const S = 's4_logsearch';
export const RES = path.join(here, 'results');
fs.mkdirSync(RES, { recursive: true });

function ownerUrl() {
  if (process.env.S4_DATABASE_URL) return process.env.S4_DATABASE_URL;
  const env = fs.readFileSync(path.join(here, '..', '..', '.env'), 'utf8');
  return env.match(/^DATABASE_URL_OWNER=(.*)$/m)[1].trim();
}
export async function connect(opts = {}) {
  const c = new pg.Client({ connectionString: ownerUrl(), ...opts });
  await c.connect();
  await c.query(`SET search_path = ${S}, public`); // pg_trgm operators live in s4_logsearch
  return c;
}

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export const now = () => performance.now();

// nearest-rank percentile
export function pct(xs, p) {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  return +s[Math.min(s.length - 1, Math.max(0, Math.ceil(p * s.length) - 1))].toFixed(2);
}
export const summary = (xs) => ({ n: xs.length, p50: pct(xs, 0.5), p95: pct(xs, 0.95), p99: pct(xs, 0.99), min: pct(xs, 0), max: pct(xs, 1), mean: xs.length ? +(xs.reduce((a, b) => a + b, 0) / xs.length).toFixed(2) : null });

export function save(name, obj) {
  fs.writeFileSync(path.join(RES, name), JSON.stringify(obj, null, 2));
}
export function load(name) {
  const f = path.join(RES, name);
  return fs.existsSync(f) ? JSON.parse(fs.readFileSync(f, 'utf8')) : null;
}

export function machine() {
  const cpus = os.cpus();
  return { host_os: `${os.type()} ${os.release()}`, cpu_model: cpus[0]?.model, logical_cpus: cpus.length, ram_gb: +(os.totalmem() / 2 ** 30).toFixed(1), node: process.version };
}

export async function pgContext(c) {
  const v = (await c.query('select version()')).rows[0].version;
  const st = (await c.query(`select name, setting, unit from pg_settings where name in ('shared_buffers','work_mem','maintenance_work_mem','effective_cache_size','max_wal_size','wal_buffers','synchronous_commit','fsync','max_parallel_workers_per_gather','gin_pending_list_limit','random_page_cost','timezone','max_connections','jit','autovacuum')`)).rows;
  return { version: v, settings: Object.fromEntries(st.map((r) => [r.name, r.setting + (r.unit ?? '')])), collation: (await c.query(`select datcollate from pg_database where datname = current_database()`)).rows[0].datcollate };
}

export async function otherActivity(c) {
  const r = await c.query(`select count(*) filter (where state = 'active') active, count(*) total from pg_stat_activity where pid <> pg_backend_pid() and backend_type = 'client backend'`);
  return { other_active_sessions: Number(r.rows[0].active), other_sessions: Number(r.rows[0].total) };
}

// ---- deterministic ids ------------------------------------------------------------------------------------------
export const ORGS = ['org-1', 'org-2', 'org-3'];
export const ORG_W = [0, 0.8, 0.95]; // lower bounds => org1 80 %, org2 15 %, org3 5 %
export const SQL_UUID = (expr) => `md5(${expr})::uuid`;
export const ids = {
  org: 'org-1', // queried tenant (the largest: 80 % of rows)
};
export async function tenantIds(c) {
  const r = await c.query(`select md5('org-1')::uuid org, md5('proj-1-1')::uuid proj, md5('env-1-1-1')::uuid env, md5('org-3')::uuid small_org, md5('proj-3-1')::uuid small_proj, md5('env-3-1-1')::uuid small_env`);
  const svc = (await c.query(`select array_agg(md5('svc-1-' || k)::uuid order by k) s from generate_series(1,20) k`)).rows[0].s;
  return { ...r.rows[0], svc };
}

// ---- partitioned scratch table shaped like the planned log_records -----------------------------------------------
export const ORG_CTX = `(SELECT nullif(current_setting('app.org_id', true), '')::uuid)`;
export const TABLE_COLS = `
  id uuid NOT NULL,
  organization_id uuid NOT NULL, project_id uuid NOT NULL, environment_id uuid NOT NULL, service_id uuid NOT NULL,
  event_id uuid NOT NULL,
  occurred_at timestamptz NOT NULL, received_at timestamptz NOT NULL,
  severity text NOT NULL CHECK (severity IN ('debug','info','warn','error','fatal')),
  message text NOT NULL,
  body jsonb,
  logger text,
  trace_id text, span_id text,
  attributes jsonb NOT NULL DEFAULT '{}'::jsonb`;
// the btree set proposed by the plan (B1.2) plus pk and the dedup index of the worker (ON CONFLICT target)
export const BTREE_DDL = (t) => [
  `ALTER TABLE ${t} ADD PRIMARY KEY (occurred_at, id)`,
  `CREATE UNIQUE INDEX ${t.split('.').pop()}_dedup ON ${t} (organization_id, project_id, event_id, occurred_at)`,
  `CREATE INDEX ${t.split('.').pop()}_env_time ON ${t} (organization_id, project_id, environment_id, occurred_at DESC, id DESC)`,
  `CREATE INDEX ${t.split('.').pop()}_svc_time ON ${t} (organization_id, project_id, service_id, occurred_at DESC, id DESC)`,
  `CREATE INDEX ${t.split('.').pop()}_trace ON ${t} (organization_id, trace_id) WHERE trace_id IS NOT NULL`,
];

export function dayBounds(d0, days) {
  // d0: Date at 00:00 UTC of the first day
  const out = [];
  for (let i = 0; i < days; i++) {
    const a = new Date(d0.getTime() + i * 86400000);
    const b = new Date(d0.getTime() + (i + 1) * 86400000);
    out.push([a.toISOString().slice(0, 10).replaceAll('-', ''), a.toISOString(), b.toISOString()]);
  }
  return out;
}
export async function createPartitions(c, table, d0, days, extraOpt = '') {
  for (const [ymd, a, b] of dayBounds(d0, days)) {
    const name = `${table.split('.').pop()}_p${ymd}`;
    await c.query(`CREATE TABLE ${S}.${name} PARTITION OF ${table} FOR VALUES FROM ('${a.replace('Z', '+00')}') TO ('${b.replace('Z', '+00')}') ${extraOpt}`);
  }
}

// ---- synthetic data generator (SQL) -------------------------------------------------------------------------------
// Rows are generated in chronological order inside [t0, t1): physical order correlates with time (like real ingestion);
// 6 consecutive rows share a trace id; 20 services per org with Zipf(1) skew; severities, templates described in the report.
export function genSelect(n, t0, t1, base) {
  return `
SELECT gen_random_uuid() AS id,
  md5('org-' || o.oi)::uuid AS organization_id,
  md5('proj-' || o.oi || '-' || pr.pi)::uuid AS project_id,
  md5('env-' || o.oi || '-' || pr.pi || '-' || ev.ei)::uuid AS environment_id,
  md5('svc-' || o.oi || '-' || sv.si)::uuid AS service_id,
  gen_random_uuid() AS event_id,
  ts.t AS occurred_at,
  ts.t + (r.r_lag * interval '5 seconds') AS received_at,
  sev.s AS severity,
  m.msg AS message,
  CASE WHEN r.r_body < 0.08 THEN jsonb_build_object('duration_ms', r.n1 % 900, 'cache', CASE WHEN r.n1 % 2 = 0 THEN 'hit' ELSE 'miss' END, 'user', 'u_' || substr(r.h2, 1, 10)) END AS body,
  (ARRAY['app.http','app.db','app.jobs','app.cache','app.auth'])[1 + (r.n1 % 5)] AS logger,
  CASE WHEN r.r_tr < 0.7 THEN 'trace_' || substr(md5((${base} + r.gg / 6)::text), 1, 16) END AS trace_id,
  CASE WHEN r.r_tr < 0.7 THEN substr(r.h2, 1, 16) END AS span_id,
  jsonb_build_object('http.status', (ARRAY[200,200,200,201,204,301,400,404,500])[1 + (r.n1 % 9)],
                     'customer_tier', CASE WHEN r.r_tier < 0.70 THEN 'free' WHEN r.r_tier < 0.95 THEN 'pro' ELSE 'enterprise' END,
                     'region', (ARRAY['us-east-1','eu-west-1','ap-south-1','us-west-2'])[1 + (r.n1 % 4)],
                     'build', substr(r.h2, 20, 7)) AS attributes
FROM generate_series(1, ${n}) g
CROSS JOIN LATERAL (SELECT g.g AS gg, random() r_org, random() r_proj, random() r_env, random() r_svc, random() r_sev, random() r_tpl,
                           random() r_body, random() r_tr, random() r_tier, random() r_lag, (random() * 1e9)::bigint n1,
                           md5(random()::text || g.g) h1, md5(random()::text || g.g) h2) r
CROSS JOIN LATERAL (SELECT width_bucket(r.r_org, ARRAY[0, 0.8, 0.95]::float8[]) oi) o
CROSS JOIN LATERAL (SELECT CASE WHEN o.oi = 1 AND r.r_proj >= 0.9 THEN 2 ELSE 1 END pi) pr
CROSS JOIN LATERAL (SELECT CASE WHEN r.r_env < 0.8 THEN 1 ELSE 2 END ei) ev
CROSS JOIN LATERAL (SELECT width_bucket(r.r_svc, (SELECT lb FROM ${S}.s4_zipf)) si) sv
CROSS JOIN LATERAL (SELECT (timestamptz '${t0}' + ((g.g + r.r_lag)::float8 / ${n}) * (timestamptz '${t1}' - timestamptz '${t0}')) t) ts
CROSS JOIN LATERAL (SELECT CASE WHEN r.r_sev < 0.15 THEN 'debug' WHEN r.r_sev < 0.77 THEN 'info' WHEN r.r_sev < 0.92 THEN 'warn' WHEN r.r_sev < 0.995 THEN 'error' ELSE 'fatal' END s) sev
CROSS JOIN LATERAL (SELECT (floor(r.r_tpl * 6))::int k) k6
CROSS JOIN LATERAL (SELECT CASE sev.s
  WHEN 'info' THEN CASE k6.k
    WHEN 0 THEN 'GET /api/v1/orders/' || (r.n1 % 1000000) || ' 200 ' || (r.n1 % 900) || 'ms'
    WHEN 1 THEN 'request completed method=GET path=/api/v1/orders status=200 duration_ms=' || (r.n1 % 900) || ' request_id=' || substr(r.h1, 1, 12)
    WHEN 2 THEN 'user u_' || substr(r.h1, 1, 10) || ' logged in from 10.' || (r.n1 % 255) || '.' || ((r.n1 / 255) % 255) || '.' || ((r.n1 / 65025) % 255)
    WHEN 3 THEN 'cache hit key=session:' || substr(r.h2, 1, 8) || ' ttl=' || (r.n1 % 3600)
    WHEN 4 THEN 'job processed id=' || substr(r.h1, 1, 12) || ' queue=default attempts=1 duration_ms=' || (r.n1 % 2000)
    ELSE 'health check ok' END
  WHEN 'debug' THEN CASE k6.k % 3
    WHEN 0 THEN 'sql executed rows=' || (r.n1 % 500) || ' elapsed_ms=' || (r.n1 % 50) || ' stmt=select id, status from orders where tenant_id = $1'
    WHEN 1 THEN 'feature flag evaluated flag=new_checkout user=u_' || substr(r.h1, 1, 10) || ' result=' || (r.n1 % 2 = 0)
    ELSE 'websocket frame received bytes=' || (r.n1 % 65536) || ' conn=' || substr(r.h2, 1, 8) END
  WHEN 'warn' THEN CASE k6.k % 4
    WHEN 0 THEN 'slow query detected duration_ms=' || (800 + r.n1 % 4000) || ' table=orders request_id=' || substr(r.h1, 1, 12)
    WHEN 1 THEN 'retrying request attempt=' || (1 + r.n1 % 3) || ' request_id=' || substr(r.h1, 1, 12) || ' reason=connection timeout'
    WHEN 2 THEN 'rate limit approaching tenant=' || substr(r.h2, 1, 6) || ' usage=' || (r.n1 % 100) || '%'
    ELSE 'deprecated API used endpoint=/v1/legacy caller=svc-' || (r.n1 % 20) END
  WHEN 'error' THEN CASE k6.k
    WHEN 0 THEN 'upstream request timeout after ' || (1000 + r.n1 % 30000) || 'ms host=payments.internal request_id=' || substr(r.h1, 1, 12)
    WHEN 1 THEN 'ECONNRESET while calling payments upstream request_id=' || substr(r.h1, 1, 12)
    WHEN 2 THEN 'Error: connect ETIMEDOUT 10.0.' || (r.n1 % 255) || '.' || ((r.n1 / 255) % 255) || E':5432\n    at TCPConnectWrap.afterConnect (node:net:1555:16)\n    at Pool._connect (/app/node_modules/pg-pool/index.js:45:11)\n    at Repository.findOrder (/app/dist/orders/repository.js:88:23)\n    at OrdersService.get (/app/dist/orders/service.js:41:17)\n    at async OrdersController.get (/app/dist/orders/controller.js:19:12)\n    at async Router.handle (/app/node_modules/express/lib/router/index.js:284:5)'
    WHEN 3 THEN E'TypeError: Cannot read properties of undefined (reading \\'id\\')\n    at mapOrder (/app/dist/orders/mapper.js:12:30)\n    at Array.map (<anonymous>)\n    at OrdersService.list (/app/dist/orders/service.js:77:22)\n    at async handler (/app/dist/http/handler.js:33:9)'
    WHEN 4 THEN 'payment failed order_id=ord_' || (r.n1 % 100000000) || ' code=card_declined customer=cus_' || substr(r.h1, 1, 14)
    ELSE 'unique constraint violation constraint=orders_pkey key=(id)=(' || substr(r.h1, 1, 8) || '-' || substr(r.h2, 1, 4) || ')' END
  ELSE CASE k6.k % 2
    WHEN 0 THEN 'out of memory: heap limit reached rss_mb=' || (1500 + r.n1 % 800) || ' pid=' || (r.n1 % 30000)
    ELSE 'unhandled rejection, shutting down pid=' || (r.n1 % 30000) END
  END msg) m`;
}
export const COLS = `id, organization_id, project_id, environment_id, service_id, event_id, occurred_at, received_at, severity, message, body, logger, trace_id, span_id, attributes`;

export async function sizes(c, table) {
  // total heap/index/toast sizes across all partitions of a partitioned parent
  const r = await c.query(
    `WITH pt AS (SELECT relid FROM pg_partition_tree($1::regclass) WHERE isleaf)
     SELECT (SELECT sum(pg_relation_size(relid)) FROM pt)::bigint AS heap,
            (SELECT sum(pg_indexes_size(relid)) FROM pt)::bigint AS indexes,
            (SELECT sum(pg_total_relation_size(relid)) FROM pt)::bigint AS total,
            (SELECT sum(reltuples) FROM pg_class WHERE oid IN (SELECT relid FROM pt))::bigint AS reltuples`,
    [table],
  );
  return Object.fromEntries(Object.entries(r.rows[0]).map(([k, v]) => [k, Number(v)]));
}
export async function indexSizes(c, table) {
  const r = await c.query(
    `SELECT coalesce(pi.relname, ci.relname) AS idx, sum(pg_relation_size(ci.oid))::bigint AS bytes
       FROM pg_partition_tree($1::regclass) pt JOIN pg_index i ON i.indrelid = pt.relid JOIN pg_class ci ON ci.oid = i.indexrelid
       LEFT JOIN pg_inherits ih ON ih.inhrelid = ci.oid LEFT JOIN pg_class pi ON pi.oid = ih.inhparent
      WHERE pt.isleaf GROUP BY 1 ORDER BY 1`, [table]);
  return Object.fromEntries(r.rows.map((x) => [x.idx, Number(x.bytes)]));
}
export const schemaBytes = async (c) => Number((await c.query(`SELECT coalesce(sum(pg_total_relation_size(c.oid)),0)::bigint b FROM pg_class c WHERE c.relnamespace = '${S}'::regnamespace AND c.relkind IN ('r','m')`)).rows[0].b);
export const mb = (b) => +(b / 2 ** 20).toFixed(1);
export const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);

// ---- message-index candidates -------------------------------------------------------------------------------------
export const CANDIDATES = {
  T0: { drop: [], create: [] },
  T1: { create: (t) => [`CREATE INDEX s4_msg_trgm ON ${t} USING gin (message gin_trgm_ops)`], idx: 's4_msg_trgm' },
  T2: { create: (t) => [`CREATE INDEX s4_msg_tsv ON ${t} USING gin (to_tsvector('simple', message))`], idx: 's4_msg_tsv' },
};
export async function dropMsgIndexes(c) {
  await c.query(`DROP INDEX IF EXISTS ${S}.s4_msg_trgm`);
  await c.query(`DROP INDEX IF EXISTS ${S}.s4_msg_tsv`);
}
export async function setCandidate(c, table, cand, timed = false) {
  await dropMsgIndexes(c);
  if (cand === 'T0') return null;
  await c.query(`SET maintenance_work_mem = '256MB'`);
  const t0 = now();
  for (const sql of CANDIDATES[cand].create(table)) await c.query(sql);
  const ms = now() - t0;
  return ms;
}
