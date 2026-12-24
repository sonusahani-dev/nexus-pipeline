// Reads the dev database URL (owner role, local docker PostgreSQL) from .env, falling back to the documented .env.example value.
// The value is only held in memory and handed to pg: it is never printed or written to a fixture.
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { REPO_ROOT } from './deps.mjs';

export function devDatabaseUrl() {
  for (const file of ['.env', '.env.example']) {
    try {
      const m = /^DATABASE_URL_OWNER=(.+)$/m.exec(readFileSync(path.join(REPO_ROOT, file), 'utf8'));
      if (m) return m[1].trim();
    } catch { /* try the next file */ }
  }
  throw new Error('DATABASE_URL_OWNER not found in .env or .env.example');
}
