import { defineConfig } from 'vitest/config';

// Next compiles JSX with the automatic runtime (tsconfig "jsx: preserve"); mirror that for the test transform.
export default defineConfig({
  esbuild: { jsx: 'automatic' },
  test: { include: ['test/**/*.test.tsx', 'test/**/*.test.ts'], environment: 'node' },
});
