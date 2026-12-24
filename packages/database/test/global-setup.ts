// Prepares the database the tests point at: migrations as nexus_owner, partitions for EVERY partitioned table as nexus_maint.
// Independent of the api package's setup (a fresh database must pass this package's tests on the first run).
import { createPool, loadEnv, requireEnv, runMigrations } from '../src/index.js';
import { provisionTestPartitions } from './partition-setup.js';

export default async function setup(): Promise<void> {
  loadEnv();
  const owner = createPool(requireEnv('DATABASE_URL_OWNER'), { max: 1 });
  const maint = createPool(requireEnv('DATABASE_URL_MAINT'), { max: 1 });
  try {
    await runMigrations(owner);
    await provisionTestPartitions(maint);
  } finally {
    await owner.end();
    await maint.end();
  }
}
