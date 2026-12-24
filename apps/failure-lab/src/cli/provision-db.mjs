// CLI entrypoint for Milestone 2.2: Isolated Database Provisioning.
import path from 'node:path';
import {
  loadRepoEnv,
  provisionIsolatedDatabase,
  DEFAULT_WORKSPACE_ROOT,
} from '../runner/db-provision.mjs';

loadRepoEnv(DEFAULT_WORKSPACE_ROOT);

const args = process.argv.slice(2);
let receiptPath = path.join(DEFAULT_WORKSPACE_ROOT, 'apps', 'failure-lab', 'artifacts', 'provisioning-receipt.json');

for (let i = 0; i < args.length; i++) {
  if (args[i] === '--receipt' && args[i + 1]) {
    receiptPath = path.resolve(args[i + 1]);
    i++;
  }
}

try {
  const receipt = await provisionIsolatedDatabase({ receiptPath });
  console.log(JSON.stringify(receipt, null, 2));
} catch (err) {
  console.error(`[failure-lab:provision-db] FAILED: ${err.message}`);
  console.error(`Failure receipt (if written): ${receiptPath}`);
  process.exit(1);
}
