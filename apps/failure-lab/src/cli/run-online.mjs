// CLI entrypoint for Milestone 2.3: Online Replay Runner & Baseline Measurements.
import fs from 'node:fs';
import path from 'node:path';
import { DEFAULT_WORKSPACE_ROOT, LAB_DB_DEFAULTS } from '../runner/db-provision.mjs';
import { SUPPORTED_SCENARIOS } from '../runner/config.mjs';
import { runOnlineScenario, startLabStack } from '../runner/online.mjs';

const args = process.argv.slice(2);
let scenarioId = 'elevated-500s';
let runAll = false;
let runNegatives = false;
let seed = 42;
let noise = 'L0';
let timeScale = 6;
let settleTimeoutMs = 90_000;
let receiptPath = path.join(DEFAULT_WORKSPACE_ROOT, 'apps', 'failure-lab', 'artifacts', 'provisioning-receipt.json');
let artifactsDir = path.join(DEFAULT_WORKSPACE_ROOT, 'apps', 'failure-lab', 'artifacts', 'online-runs');

for (let i = 0; i < args.length; i++) {
  if (args[i] === '--all') runAll = true;
  else if (args[i] === '--negatives') runNegatives = true;
  else if (args[i] === '--scenario' && args[i + 1]) { scenarioId = args[++i]; }
  else if (args[i] === '--seed' && args[i + 1]) { seed = Number(args[++i]); }
  else if (args[i] === '--noise' && args[i + 1]) { noise = args[++i]; }
  else if (args[i] === '--time-scale' && args[i + 1]) { timeScale = Number(args[++i]); }
  else if (args[i] === '--settle-timeout-ms' && args[i + 1]) { settleTimeoutMs = Number(args[++i]); }
  else if (args[i] === '--receipt' && args[i + 1]) { receiptPath = path.resolve(args[++i]); }
  else if (args[i] === '--artifacts' && args[i + 1]) { artifactsDir = path.resolve(args[++i]); }
}

if (!fs.existsSync(receiptPath)) {
  console.error(`Provisioning receipt not found: ${receiptPath}. Run provision-db.mjs first.`);
  process.exit(1);
}
const receipt = JSON.parse(fs.readFileSync(receiptPath, 'utf8'));
if (receipt.status !== 'READY' || !receipt.database) {
  console.error(`Provisioning receipt is not READY: ${JSON.stringify(receipt)}`);
  process.exit(1);
}

const NEGATIVE_SCENARIOS = [
  'baseline-quiet',
  'successful-deployment',
  'below-threshold-trickle',
  'delivery-chaos-only',
];
const targets = runAll ? SUPPORTED_SCENARIOS : runNegatives ? NEGATIVE_SCENARIOS : [scenarioId];
const stack = await startLabStack({
  dbName: receipt.database,
  host: LAB_DB_DEFAULTS.host,
  port: Number(process.env.POSTGRES_LAB_PORT ?? LAB_DB_DEFAULTS.port),
});

const summaries = [];
try {
  for (const target of targets) {
    console.log(`[online-runner] Starting scenario: ${target} (seed=${seed}, noise=${noise}, timeScale=${timeScale}x)`);
    const report = await runOnlineScenario({
      stack,
      scenarioId: target,
      seed,
      noise,
      timeScale,
      settleTimeoutMs,
      artifactsDir,
    });
    summaries.push(report.baseline_metrics);
    console.log(`[online-runner] ${target} => ${report.verdict} (${report.reason})`);
  }

  fs.mkdirSync(artifactsDir, { recursive: true });
  fs.writeFileSync(
    path.join(artifactsDir, 'baseline-summary.json'),
    JSON.stringify({ database: receipt.database, generated_at: new Date().toISOString(), runs: summaries }, null, 2) + '\n',
    'utf8'
  );
} finally {
  await stack.stop();
}

const failed = summaries.filter((s) => s.verdict !== 'PASS');
if (failed.length > 0) {
  console.error(`[online-runner] ${failed.length} scenario(s) did not PASS`);
  process.exit(1);
}
