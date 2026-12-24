import fs from 'node:fs';
import path from 'node:path';

/** Loads the repo-root `.env` (development convenience; real deployments inject environment variables). */
export function loadEnv(): void {
  let dir = process.cwd();
  for (let i = 0; i < 6; i++) {
    const file = path.join(dir, '.env');
    if (fs.existsSync(file) && fs.existsSync(path.join(dir, 'pnpm-workspace.yaml'))) {
      process.loadEnvFile(file); // never overrides variables already set in the environment
      return;
    }
    const parent = path.dirname(dir);
    if (parent === dir) return;
    dir = parent;
  }
}

export function requireEnv(name: string): string {
  const v = process.env[name];
  if (!v) throw new Error(`Missing required environment variable ${name}`);
  return v;
}
