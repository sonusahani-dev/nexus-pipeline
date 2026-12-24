import { defineConfig } from 'vitest/config';

// Integration tests run against the local Docker PostgreSQL (pnpm db:up) as NON-owner roles.
// globalSetup applies migrations (nexus_owner) and provisions partitions (nexus_maint).
export default defineConfig({
  test: {
    include: ['test/**/*.test.ts'],
    globalSetup: ['test/global-setup.ts'],
    testTimeout: 30_000,
    hookTimeout: 60_000,
    fileParallelism: false,
  },
});
