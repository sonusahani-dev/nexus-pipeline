// Usage: node src/cli/generate.mjs <out-dir> [--scenario <id>] [--seeds 0,1,2] [--noise L0,L1,L2]
// Writes dataset v1 directories (never overwrites differing content). Prints one line per dataset with the signals hash.
import path from 'node:path';
import { loadScenarios, writeDataset } from '../dataset.mjs';

const args = process.argv.slice(2);
const out = args[0];
if (!out || out.startsWith('--')) { console.error('usage: generate <out-dir> [--scenario id] [--seeds 0,1] [--noise L0,L1,L2]'); process.exit(2); }
const opt = (n, d) => { const i = args.indexOf(`--${n}`); return i >= 0 ? args[i + 1] : d; };
const seeds = opt('seeds', '0').split(',').map((s) => Number(s));
const noises = opt('noise', 'L0').split(',');
const only = opt('scenario', null);
for (const { spec, specSha256 } of loadScenarios()) {
  if (only && spec.id !== only) continue;
  for (const seed of seeds) for (const noise of noises) {
    const { dir, scenarioJson } = writeDataset(path.resolve(out), spec, specSha256, { seed, noise });
    console.log(`${spec.id} seed=${seed} noise=${noise} signals=${scenarioJson.signals.count} sha256=${scenarioJson.signals.sha256.slice(0, 16)} -> ${dir}`);
  }
}
