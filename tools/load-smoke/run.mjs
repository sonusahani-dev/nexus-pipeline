// Task 3.18 load smoke: a SHORT, BOUNDED run against real processes. Not a benchmark and not the Phase 7 load test: it proves that a burst of mixed telemetry through the
// real HTTP ingest API and the real worker loses nothing and produces no 5xx, and it records throughput / latency / drain time on THIS machine.
//   - 2,000 mixed events (55% exceptions, 25% logs, 15% metrics, 5% deployments) in 200 requests of 10, sent by 8 concurrent clients,
//   - real production-mode-free dev boot of `apps/api/dist/main.js` (API) and `apps/api/dist/worker.js` (worker), real PostgreSQL (docker compose, must be running),
//   - ISOLATION: everything happens in a THROWAWAY database `nexus_load_smoke_<hex>` created and dropped through the container superuser (same approach as the
//     migration tests); the development database is never read or written, so the stale tick backlog there neither distorts nor is consumed by this run,
//   - admission limits are RAISED for this run by environment variables (the defaults of 50 events/s per project would answer most of the burst with 429; the 429
//     contract itself is covered by ingest-safety.test.ts); clients still honor Retry-After and retry with the SAME Idempotency-Key,
//   - after the last response: waits for the inbox and every non-periodic job of the organization to drain, then compares database counts with accepted counts.
// Prerequisites: `pnpm db:up`, `pnpm build` (apps/api/dist, packages/*/dist). Usage: node tools/load-smoke/run.mjs [--events 2000] [--clients 8] [--out file.json]
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { dirname, join } from 'node:path';
import { createRequire } from 'node:module';
import { randomBytes, randomUUID } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { cpus, totalmem, platform, release } from 'node:os';
import { parseEnv } from 'node:util';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const args = process.argv.slice(2);
const arg = (name, dflt) => { const i = args.indexOf(`--${name}`); return i >= 0 ? args[i + 1] : dflt; };
const TOTAL = Number(arg('events', 2000));
const CLIENTS = Number(arg('clients', 8));
const BATCH = 10;
const PORT = Number(arg('port', 3111));
const API = `http://127.0.0.1:${PORT}`;
const DRAIN_TIMEOUT_MS = 120_000;
const require = createRequire(join(root, 'apps/api/package.json'));
const pg = require('pg');
const env0 = { ...parseEnv(readFileSync(join(root, '.env'), 'utf8')), ...process.env };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const children = [];

const dbName = `nexus_load_smoke_${randomBytes(5).toString('hex')}`;
const withDb = (url, db) => { const u = new URL(url); u.pathname = `/${db}`; return u.toString(); };
const superUrl = (db) => { const base = new URL(env0.DATABASE_URL_OWNER); return `postgres://postgres:${encodeURIComponent(env0.POSTGRES_PASSWORD)}@${base.hostname}:${env0.POSTGRES_PORT ?? base.port}/${db}`; };
const assertMine = (n) => { if (!/^nexus_load_smoke_[0-9a-f]{10}$/.test(n)) throw new Error(`refusing to touch database ${n}`); };

async function createDb() {
  assertMine(dbName);
  const admin = new pg.Client({ connectionString: superUrl('postgres') });
  await admin.connect();
  try {
    await admin.query(`CREATE DATABASE ${dbName} OWNER nexus_owner TEMPLATE template0 ENCODING 'UTF8'`);
    await admin.query(`ALTER DATABASE ${dbName} SET timezone TO 'UTC'`);
    await admin.query(`REVOKE ALL ON DATABASE ${dbName} FROM PUBLIC`);
    await admin.query(`GRANT CONNECT ON DATABASE ${dbName} TO nexus_owner, nexus_app, nexus_worker, nexus_maint`);
  } finally { await admin.end(); }
  const inside = new pg.Client({ connectionString: superUrl(dbName) });
  await inside.connect();
  try {
    await inside.query('GRANT USAGE ON SCHEMA public TO nexus_app, nexus_worker, nexus_maint, nexus_definer, nexus_partitioner');
    await inside.query('GRANT CREATE ON SCHEMA public TO nexus_definer, nexus_partitioner');
  } finally { await inside.end(); }
}
async function dropDb() {
  assertMine(dbName);
  const admin = new pg.Client({ connectionString: superUrl('postgres') });
  await admin.connect();
  try { await admin.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`); } finally { await admin.end(); }
}

const childEnv = {
  ...process.env,
  DATABASE_URL_OWNER: withDb(env0.DATABASE_URL_OWNER, dbName), DATABASE_URL_APP: withDb(env0.DATABASE_URL_APP, dbName),
  DATABASE_URL_WORKER: withDb(env0.DATABASE_URL_WORKER, dbName), DATABASE_URL_MAINT: withDb(env0.DATABASE_URL_MAINT, dbName),
  API_PORT: String(PORT), NODE_ENV: 'development',
  // raised admission limits (see header)
  NEXUS_INGEST_PROJECT_EPS: '100000', NEXUS_INGEST_PROJECT_BURST: '100000', NEXUS_INGEST_ORG_EPS: '100000', NEXUS_INGEST_ORG_BURST: '100000',
  NEXUS_INGEST_REQUESTS_PER_SECOND: '100000', NEXUS_INGEST_REQUEST_BURST: '100000', NEXUS_INGEST_IP_REQUESTS_PER_SECOND: '100000', NEXUS_INGEST_IP_BURST: '100000',
  NEXUS_INGEST_MAX_IN_FLIGHT: '256', NEXUS_INGEST_QUEUE_HIGH_WATER: '100000', NEXUS_INGEST_QUEUE_LOW_WATER: '50000',
};

function run(cmd, cmdArgs, opts = {}) {
  const r = spawnSync(cmd, cmdArgs, { cwd: root, env: childEnv, encoding: 'utf8', shell: process.platform === 'win32', timeout: 180_000, ...opts });
  if (r.status !== 0) throw new Error(`${cmd} ${cmdArgs.join(' ')} failed (${r.status}): ${(r.stdout ?? '') + (r.stderr ?? '')}`.slice(0, 2000));
  return r.stdout;
}
function start(name, script) {
  const p = spawn(process.execPath, [join(root, script)], { cwd: root, env: childEnv, stdio: ['ignore', 'pipe', 'pipe'] });
  p.output = '';
  p.stdout.on('data', (d) => { p.output += d; });
  p.stderr.on('data', (d) => { p.output += d; });
  children.push({ name, p });
  return p;
}
const stopAll = async () => { for (const { p } of children) { try { p.kill(); } catch { /* gone */ } } await sleep(500); };

// ---------------------------------------------------------------------------------------------------------------- events
const KIND_AT = (i) => { const m = i % 20; return m < 11 ? 'exception' : m < 16 ? 'log' : m < 19 ? 'metric' : 'deployment'; };
const SERVICES = ['api', 'worker', 'billing', 'search', 'auth'];
function makeEvent(i) {
  const kind = KIND_AT(i);
  const base = { schema_version: 1, event_id: randomUUID(), event_type: kind, occurred_at: new Date(Date.now() - 1000).toISOString(), service: { name: SERVICES[i % SERVICES.length], version: '1.0.0' }, release: 'v1.0.0', attributes: { i: String(i % 7) }, sdk: { name: 'load-smoke', version: '0' } };
  if (kind === 'exception') {
    const n = i % 25;
    return { ...base, severity: 'error', payload: { type: `LoadError${n}`, message: `load error ${n} happened`, handled: false, stacktrace: { frames: [{ function: `handler${n}`, filename: `src/handlers/h${n}.ts`, lineno: 10 + n, colno: 3, in_app: true }] } } };
  }
  if (kind === 'log') return { ...base, severity: 'info', payload: { message: `request ${i} completed`, logger: 'http' } };
  if (kind === 'metric') return { ...base, payload: { name: 'queue.depth', kind: 'gauge', value: i % 100, unit: 'items' } };
  return { ...base, payload: { release: `v1.0.${i}`, status: 'succeeded', commit_sha: 'abcdef1234567' } };
}
const percentile = (sorted, p) => sorted.length ? sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)] : 0;

// ---------------------------------------------------------------------------------------------------------------- main
const result = { startedAt: new Date().toISOString(), params: { events: TOTAL, clients: CLIENTS, batch: BATCH }, host: { cpus: cpus().length, cpuModel: cpus()[0]?.model, memGiB: Math.round(totalmem() / 2 ** 30), os: `${platform()} ${release()}`, node: process.version }, notes: [] };
let exitCode = 0;
try {
  const t0 = Date.now();
  await createDb();
  run('pnpm', ['--filter', '@nexus/database', 'migrate']);
  run(process.execPath, ['apps/api/dist/cli/queue-install.js'], { shell: false });
  const seeded = JSON.parse(run(process.execPath, ['apps/api/dist/cli/seed.js', 'loadsmoke', 'production'], { shell: false }));
  const org = seeded.organizationId; const key = seeded.apiKey;
  const owner = new pg.Pool({ connectionString: childEnv.DATABASE_URL_OWNER, max: 3 });
  const q = async (text, params = []) => { const c = await owner.connect(); try { await c.query('BEGIN'); await c.query(`SELECT set_config('app.org_id', $1, true)`, [org]); const r = await c.query(text, params); await c.query('COMMIT'); return r; } catch (e) { await c.query('ROLLBACK').catch(() => undefined); throw e; } finally { c.release(); } };
  // one new_error_group rule so the downstream chain (fast path, firing, incident engine, correlation) is loaded too
  await q(`INSERT INTO rules (id, organization_id, project_id, service_id, name, enabled, condition_type, params, severity, cooldown_seconds, actions, created_by)
           VALUES ($1,$2,$3,NULL,'load rule',true,'new_error_group','{}'::jsonb,'high',300,'{"open_incident":true}'::jsonb,$4)`, [randomUUID(), org, seeded.projectId, randomUUID()]);
  result.setupSeconds = (Date.now() - t0) / 1000;

  start('api', 'apps/api/dist/main.js');
  start('worker', 'apps/api/dist/worker.js');
  const readyAt = Date.now();
  for (;;) {
    try { const r = await fetch(`${API}/api/v1/health/ready`); if (r.status === 200) break; } catch { /* booting */ }
    if (Date.now() - readyAt > 60_000) throw new Error(`API did not become ready: ${children[0].p.output.slice(-1500)}`);
    await sleep(250);
  }
  await sleep(3000); // worker boot + first partition provisioning

  // build the requests
  const events = Array.from({ length: TOTAL }, (_, i) => makeEvent(i));
  const requests = [];
  for (let i = 0; i < TOTAL; i += BATCH) requests.push({ events: events.slice(i, i + BATCH), idem: `${randomUUID()}-smoke` });
  const sent = { exception: 0, log: 0, metric: 0, deployment: 0 };
  const accepted = { exception: 0, log: 0, metric: 0, deployment: 0 };
  const statuses = {}; const lat = []; let retries429 = 0; let rejectedEvents = 0; let failures = 0;
  let next = 0;
  const tLoad = Date.now();
  async function client() {
    for (;;) {
      const idx = next++; if (idx >= requests.length) return;
      const r = requests[idx];
      for (let attempt = 0; attempt < 8; attempt++) {
        const s = performance.now();
        let res; let json = null;
        try {
          res = await fetch(`${API}/api/v1/ingest/events`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${key}`, 'idempotency-key': r.idem }, body: JSON.stringify({ schema_version: 1, events: r.events }) });
          const text = await res.text(); try { json = JSON.parse(text); } catch { /* none */ }
        } catch (e) { statuses.network = (statuses.network ?? 0) + 1; await sleep(200); continue; }
        const ms = performance.now() - s;
        statuses[res.status] = (statuses[res.status] ?? 0) + 1;
        if (res.status === 429 || res.status === 503) { retries429++; await sleep(Math.min(5000, 1000 * Number(res.headers.get('retry-after') ?? 1))); continue; }
        lat.push(ms);
        if (res.status === 202) {
          const rej = new Set((json.rejected ?? []).map((x) => x.index));
          rejectedEvents += rej.size;
          r.events.forEach((e, k) => { sent[e.event_type]++; if (!rej.has(k)) accepted[e.event_type]++; });
        } else { failures++; }
        break;
      }
    }
  }
  await Promise.all(Array.from({ length: CLIENTS }, client));
  const loadSeconds = (Date.now() - tLoad) / 1000;
  const tDrain0 = Date.now();

  // drain: inbox processed and no non-periodic job of the organization left in a non-terminal state, two consecutive clean polls
  const TICKS = ['evaluate-rules', 'correlation-sweep', 'infer-service-dependencies', 'prune-service-dependencies'];
  let clean = 0; let backlog = -1;
  while (clean < 2) {
    const inbox = Number((await q('SELECT count(*)::int AS n FROM ingest_requests WHERE organization_id = $1 AND processed_at IS NULL', [org])).rows[0].n);
    const jobs = Number((await owner.query(`SELECT count(*)::int AS n FROM pgboss.job WHERE data->>'organizationId' = $1 AND state IN ('created','retry','active') AND name <> ALL($2)`, [org, TICKS])).rows[0].n);
    backlog = inbox + jobs;
    clean = backlog === 0 ? clean + 1 : 0;
    if (Date.now() - tDrain0 > DRAIN_TIMEOUT_MS) break;
    await sleep(300);
  }
  const drainSeconds = (Date.now() - tDrain0) / 1000;

  const n = async (table) => Number((await q(`SELECT count(*)::int AS n FROM ${table} WHERE organization_id = $1`, [org])).rows[0].n);
  const db = { exception: await n('error_events'), log: await n('log_records'), metric: await n('metric_points'), deployment: await n('deployments') };
  const groups = (await q('SELECT count(*)::int AS groups, coalesce(sum(occurrence_count),0)::int AS occurrences FROM error_groups WHERE organization_id = $1', [org])).rows[0];
  const inc = await n('incidents'); const firings = await n('rule_firings');
  const jobStates = (await owner.query(`SELECT name, state, count(*)::int AS n FROM pgboss.job WHERE data->>'organizationId' = $1 GROUP BY 1,2 ORDER BY 1,2`, [org])).rows;
  const dlq = Number((await owner.query(`SELECT count(*)::int AS n FROM pgboss.job WHERE name LIKE '%-dlq' AND data->>'organizationId' = $1`, [org])).rows[0].n);
  const failed = Number((await owner.query(`SELECT count(*)::int AS n FROM pgboss.job WHERE state = 'failed' AND data->>'organizationId' = $1`, [org])).rows[0].n);
  const sorted = [...lat].sort((a, b) => a - b);
  const total = (o) => Object.values(o).reduce((a, b) => a + b, 0);
  const fiveXX = Object.entries(statuses).filter(([s]) => /^5/.test(s)).reduce((a, [, c]) => a + c, 0);
  const apiLog5xx = (children[0].p.output.match(/\b5\d\d\b.*(error|Error)/g) ?? []).length;
  Object.assign(result, {
    loadSeconds, throughputEventsPerSecond: Math.round((total(accepted) / loadSeconds) * 10) / 10, throughputRequestsPerSecond: Math.round((lat.length / loadSeconds) * 10) / 10,
    latencyMs: { p50: Math.round(percentile(sorted, 50) * 10) / 10, p95: Math.round(percentile(sorted, 95) * 10) / 10, max: Math.round((sorted.at(-1) ?? 0) * 10) / 10, requests: lat.length },
    drainSeconds, backlogAfterDrain: backlog, totalSeconds: (Date.now() - t0) / 1000,
    statuses, retriedAfter429or503: retries429, fiveXX, apiLogLines5xx: apiLog5xx, rejectedEvents, sentByType: sent, acceptedByType: accepted, storedByType: db, errorGroups: groups, incidents: inc, ruleFirings: firings,
    jobsOfOrganization: jobStates, deadLettered: dlq, failedJobs: failed,
  });
  const lost = Object.keys(accepted).filter((k) => accepted[k] !== db[k]);
  result.lostEventTypes = lost;
  const checks = {
    'every request answered 202 (after honoring 429/503 retries)': failures === 0 && lat.length === requests.length,
    'no 5xx response': fiveXX === 0,
    'accepted == stored for every event type (zero lost, zero duplicated)': lost.length === 0,
    'error group occurrences == stored exceptions': groups.occurrences === db.exception,
    'queue drained within the timeout': backlog === 0,
    'nothing dead-lettered or failed': dlq === 0 && failed === 0,
  };
  result.checks = checks;
  if (!Object.values(checks).every(Boolean)) exitCode = 1;
  await owner.end();
} catch (e) {
  result.error = String(e?.stack ?? e);
  exitCode = 1;
} finally {
  await stopAll();
  try { await dropDb(); result.tempDatabaseDropped = true; } catch (e) { result.tempDatabaseDropped = false; result.dropError = String(e); }
}
const out = JSON.stringify(result, null, 2);
console.log(out);
if (arg('out')) writeFileSync(arg('out'), out);
process.exit(exitCode);
