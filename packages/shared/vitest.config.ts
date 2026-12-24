import { defineConfig } from 'vitest/config';
import { fileURLToPath } from 'node:url';

export default defineConfig({
  resolve: {
    alias: {
      // corpus tests need the SDK parser AND the server fingerprint (ADR-001, U-11): resolve the SDK from source
      '@nexus-monitor/node': fileURLToPath(new URL('../sdk-node/src/index.ts', import.meta.url)),
    },
  },
  test: { include: ['test/**/*.test.ts'] },
});
