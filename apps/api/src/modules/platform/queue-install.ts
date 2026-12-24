import pg from 'pg';
import { PgBoss } from 'pg-boss';
import { ALL_JOB_QUEUES } from './job-queues.js';
import { INGEST_QUEUE_OPTIONS, QUEUES } from './queue.js';

/**
 * Owner-run deploy step (ADR-004 3.9): installs/migrates the pgboss schema, creates the queues with the validated options and
 * grants the runtime roles the privileges they need (verified in spike S-1). Idempotent. Runtime roles never get DDL.
 */
export async function installQueues(ownerUrl: string): Promise<void> {
  const boss = new PgBoss({ connectionString: ownerUrl, max: 2, application_name: 'nexus-queue-install', supervise: false, schedule: false });
  boss.on('error', () => undefined);
  await boss.start();
  try {
    await ensureQueue(boss, QUEUES.processIngestRequestDlq, {});
    await ensureQueue(boss, QUEUES.processIngestRequest, { ...INGEST_QUEUE_OPTIONS });
    for (const def of ALL_JOB_QUEUES) { // Phase 3 queues: dead-letter queue first, then the queue that points at it
      await ensureQueue(boss, def.dlq, {});
      await ensureQueue(boss, def.name, { ...def.options, deadLetter: def.dlq });
    }
  } finally {
    await boss.stop({ graceful: true, timeout: 10_000 });
  }
  const pool = new pg.Pool({ connectionString: ownerUrl, max: 1 });
  try {
    for (const stmt of [
      'GRANT USAGE ON SCHEMA pgboss TO nexus_app, nexus_worker',
      'GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA pgboss TO nexus_app, nexus_worker',
      'GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA pgboss TO nexus_app, nexus_worker',
      'GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA pgboss TO nexus_app, nexus_worker',
      'ALTER DEFAULT PRIVILEGES IN SCHEMA pgboss GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO nexus_app, nexus_worker',
    ]) await pool.query(stmt);
  } finally {
    await pool.end();
  }
}

async function ensureQueue(boss: PgBoss, name: string, options: Record<string, unknown>): Promise<void> {
  const existing = await boss.getQueue(name);
  if (!existing) await boss.createQueue(name, options);
  else if (Object.keys(options).length) await boss.updateQueue(name, options); // pg-boss asserts on an empty update
}
