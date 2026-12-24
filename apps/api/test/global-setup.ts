// Prepares the local dev database for integration tests: migrations + queue install as nexus_owner, partitions as nexus_maint.
import { addDays, createPool, ensurePartitions, loadEnv, PARTITIONED_TABLES, requireEnv, runMigrations, utcDay } from '@nexus/database';
import { installQueues } from '../src/modules/platform/queue-install.js';

export default async function setup(): Promise<void> {
  loadEnv();
  const owner = createPool(requireEnv('DATABASE_URL_OWNER'), { max: 1 });
  const maint = createPool(requireEnv('DATABASE_URL_MAINT'), { max: 1 });
  try {
    await runMigrations(owner);
    for (const parent of PARTITIONED_TABLES) {
      const r = await ensurePartitions(maint, { parent, fromDay: addDays(utcDay(new Date()), -3), days: 8 });
      if (r.failed.length) throw new Error(`partition provisioning failed: ${JSON.stringify(r.failed)}`);
    }
    await installQueues(requireEnv('DATABASE_URL_OWNER'));
  } finally {
    await owner.end();
    await maint.end();
  }
}
