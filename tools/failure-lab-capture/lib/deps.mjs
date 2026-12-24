// Resolves dependencies already present in the workspace (no new dependency): pg from apps/api, the built SDK from packages/sdk-node.
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { existsSync } from 'node:fs';

export const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const requireFromApi = createRequire(path.join(REPO_ROOT, 'apps', 'api', 'package.json'));
export const pg = requireFromApi('pg');

const sdkEntry = path.join(REPO_ROOT, 'packages', 'sdk-node', 'dist', 'index.js');
if (!existsSync(sdkEntry)) throw new Error('packages/sdk-node is not built: run "pnpm --filter @nexus-monitor/node build" first');
export const sdk = await import(pathToFileURL(sdkEntry).href);
