import { loadEnv, requireEnv } from '@nexus/database';
import { installQueues } from '../modules/platform/queue-install.js';

loadEnv();
await installQueues(requireEnv('DATABASE_URL_OWNER'));
console.log('pg-boss schema installed, queues ensured, runtime grants applied');
