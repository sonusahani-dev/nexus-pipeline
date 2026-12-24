// Scratch diagnostic: why does crash recovery not complete? Not a test.
import crypto from 'node:crypto';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { sql } from 'drizzle-orm';
import { PgBoss } from 'pg-boss';
import { pool } from '../lib/config.mjs';
import { setupDb, runtimeBoss, rolePool, drizzleFor, withTenant, bossDbFromTx, url, DB } from './common.mjs';
import { processRequest } from './handlers.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const mode = process.argv[2] ?? 'before_commit';
const survivorRole = process.argv[3] ?? 's1_worker';
await setupDb();
const appPool = rolePool('s1_app');
const app = drizzleFor(appPool);
const wp = rolePool('s1_worker');
const wdb = drizzleFor(wp);
const producer = runtimeBoss('s1_app');
await producer.start();
const org = crypto.randomUUID();
const requestId = crypto.randomUUID();
let jobId;
await withTenant(app, org, async (tx) => {
  await tx.execute(sql`insert into ingest_requests (id, organization_id, payload) values (${requestId}, ${org}, '{"n":3}'::jsonb)`);
  jobId = await producer.send('ingest_short_expiry', { requestId, organizationId: org }, { db: bossDbFromTx(tx) });
});
const child = spawn(process.execPath, [path.join(here, 'crash-worker.mjs')], { env: { ...process.env, CRASH_MODE: mode, QUEUE: 'ingest_short_expiry' }, stdio: 'inherit' });
const exit = await new Promise((r) => child.on('exit', (c, s) => r({ c, s })));
console.log('child exit', exit);
let j = await producer.getJobById('ingest_short_expiry', jobId);
console.log('after kill:', j.state, 'expireInSeconds', j.expireInSeconds, 'startedOn', j.startedOn);

const sv = runtimeBoss(survivorRole, { supervise: true, superviseIntervalSeconds: 1, maintenanceIntervalSeconds: 2, monitorIntervalSeconds: 1 });
sv.on('error', (e) => console.log('SURVIVOR ERROR:', e.message));
sv.on('warning', (w) => console.log('SURVIVOR WARNING:', JSON.stringify(w).slice(0, 200)));
await sv.start();
const log = [];
await sv.work('ingest_short_expiry', { pollingIntervalSeconds: 0.5 }, async (jobs) => { for (const x of jobs) { log.push(await processRequest(wdb, x.data)); console.log('survivor handled', log.at(-1)); } });
const t0 = Date.now();
for (let i = 0; i < 25; i++) {
  await new Promise((r) => setTimeout(r, 1000));
  j = await producer.getJobById('ingest_short_expiry', jobId);
  console.log(`t+${Math.round((Date.now() - t0) / 1000)}s state=${j.state} retryCount=${j.retryCount}`);
  if (j.state === 'completed') break;
}
const su = pool('superuser', DB, { max: 1 });
console.log('events rows', (await su.query(`select count(*)::int n from events where request_id = $1`, [requestId])).rows[0].n);
console.log('boss maintenance-ish state:', JSON.stringify((await su.query(`select name, state, count(*)::int from pgboss.job where name='ingest_short_expiry' group by 1,2`)).rows));
await su.end();
await sv.stop({ graceful: true, wait: true });
await producer.stop({ graceful: true, wait: true });
await appPool.end(); await wp.end();
