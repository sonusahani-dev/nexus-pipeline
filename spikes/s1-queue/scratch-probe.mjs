// Scratch probe: confirm real pg-boss v12 API shapes before writing the tests. Not a test.
import crypto from 'node:crypto';
import { setupDb, runtimeBoss, rolePool, drizzleFor, withTenant, bossDbFromTx } from './common.mjs';
import { sql } from 'drizzle-orm';

await setupDb();
console.log('setup ok');
const org = crypto.randomUUID();
const appPool = rolePool('s1_app');
const app = drizzleFor(appPool);
const producer = runtimeBoss('s1_app');
await producer.start();
console.log('producer started as s1_app (no DDL)');

const reqId = crypto.randomUUID();
const jobId = await withTenant(app, org, async (tx) => {
  await tx.execute(sql`insert into ingest_requests (id, organization_id, payload) values (${reqId}, ${org}, ${JSON.stringify({ a: 1 })}::jsonb)`);
  return producer.send('ingest', { requestId: reqId, organizationId: org }, { db: bossDbFromTx(tx) });
});
console.log('jobId', jobId);

const worker = runtimeBoss('s1_worker');
await worker.start();
const got = [];
await worker.work('ingest', { pollingIntervalSeconds: 0.5 }, async (jobs) => {
  for (const j of jobs) { got.push(j); console.log('job keys', Object.keys(j), 'data', j.data, 'retryCount?', j.retryCount); }
});
await new Promise((r) => setTimeout(r, 2500));
const j = await producer.getJobById('ingest', jobId);
console.log('final state', j?.state, Object.keys(j ?? {}));
await worker.stop({ graceful: true, wait: true });
await producer.stop({ graceful: true, wait: true });
await appPool.end();
