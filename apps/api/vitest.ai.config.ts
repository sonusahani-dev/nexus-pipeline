import { defineConfig } from 'vitest/config';
import swc from 'unplugin-swc';
import { fileURLToPath } from 'node:url';

const src = (p: string) => fileURLToPath(new URL(p, import.meta.url));

export default defineConfig({
  plugins: [swc.vite({ module: { type: 'es6' }, jsc: { target: 'es2022', parser: { syntax: 'typescript', decorators: true }, transform: { legacyDecorator: true, decoratorMetadata: true } } })],
  resolve: {
    alias: {
      '@nexus/database': src('../../packages/database/src/index.ts'),
      '@nexus/shared': src('../../packages/shared/src/index.ts'),
      '@nexus-monitor/node': src('../../packages/sdk-node/src/index.ts'),
    },
  },
  test: {
    include: [
      'src/modules/ai/__tests__/*.spec.ts',
      'src/modules/integrations/__tests__/*.spec.ts',
      'src/modules/ingest/otlp/__tests__/*.spec.ts',
    ],
  },
});
