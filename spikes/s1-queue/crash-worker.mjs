// Child process: pg-boss worker that hard-kills itself (SIGKILL) mid-job. Used by the crash-recovery test.
// env: CRASH_MODE = before_commit | after_commit ; QUEUE ; S1_PORT_BASE inherits from lib/config.mjs env
import { runtimeBoss, rolePool, drizzleFor } from './common.mjs';
import { processRequest } from './handlers.mjs';

const mode = process.env.CRASH_MODE;
const queue = process.env.QUEUE;
const p = rolePool('s1_worker', { max: 3 });
const db = drizzleFor(p);
const boss = runtimeBoss('s1_worker');
await boss.start();
await boss.work(queue, { pollingIntervalSeconds: 0.5 }, async (jobs) => {
  for (const j of jobs) {
    if (mode === 'before_commit') {
      await processRequest(db, j.data, { beforeCommit: async () => { process.kill(process.pid, 'SIGKILL'); await new Promise(() => {}); } });
    } else {
      await processRequest(db, j.data);
      process.kill(process.pid, 'SIGKILL'); // business tx committed, job NOT acknowledged
      await new Promise(() => {});
    }
  }
});
console.log('child-ready');
