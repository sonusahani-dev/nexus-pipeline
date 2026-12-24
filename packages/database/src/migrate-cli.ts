import { loadEnv, requireEnv } from './env.js';
import { createPool } from './tenant.js';
import { runMigrations } from './migrate.js';

loadEnv();
const pool = createPool(requireEnv('DATABASE_URL_OWNER'), { max: 1, applicationName: 'nexus-migrate' });
try {
  const r = await runMigrations(pool);
  console.log(`migrations applied: [${r.applied.join(', ')}] already applied: [${r.skipped.join(', ')}]`);
} finally {
  await pool.end();
}
