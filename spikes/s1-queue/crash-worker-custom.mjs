// Child: custom-poller worker that hard-kills itself mid-job. env CRASH_MODE=before_commit|after_commit, QUEUE
import { rolePool, drizzleFor } from './common.mjs';
import { processRequest } from './handlers.mjs';
import { startWorker } from './custom-inbox.mjs';

const mode = process.env.CRASH_MODE;
const p = rolePool('s1_worker', { max: 4 });
const db = drizzleFor(p);
startWorker({
  db, queue: process.env.QUEUE, pollMs: 300, batch: 1, leaseSeconds: 5,
  handler: async (job) => {
    const data = { requestId: job.request_id, organizationId: job.organization_id };
    if (mode === 'before_commit') {
      await processRequest(db, data, { beforeCommit: async () => { process.kill(process.pid, 'SIGKILL'); await new Promise(() => {}); } });
    } else {
      await processRequest(db, data);
      process.kill(process.pid, 'SIGKILL');
      await new Promise(() => {});
    }
  },
});
console.log('child-ready');
