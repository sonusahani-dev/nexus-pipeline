import { createPool, loadEnv, makeDb, requireEnv } from '@nexus/database';
import { seedTenant } from '../modules/catalog/seed.js';
import type { EnvironmentName } from '../modules/catalog/api-key.js';

loadEnv();
const name = process.argv[2] ?? 'demo';
const environment = (process.argv[3] ?? 'production') as EnvironmentName;
const pool = createPool(requireEnv('DATABASE_URL_OWNER'), { max: 1, applicationName: 'nexus-seed' });
try {
  const t = await seedTenant(makeDb(pool), { name, environment });
  console.log(JSON.stringify({ ...t, note: 'The API key is shown once; only its hash is stored. Seeded tenant has NO members: create a user and add it as owner to sign in to the dashboard. Read API: GET /api/v1/orgs/' + t.organizationId + '/errors (session required)' }, null, 2));
} finally {
  await pool.end();
}
