import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  resolve: {
    // tests always run against core sources, never a stale packages/core/dist
    alias: {
      '@envguardhq/core': fileURLToPath(new URL('./packages/core/src/index.ts', import.meta.url)),
      // ee/server builds on the server sources the same way
      '@envguardhq/server': fileURLToPath(new URL('./packages/server/src/lib.ts', import.meta.url)),
    },
  },
  test: {
    include: ['packages/*/test/**/*.test.ts', 'ee/*/test/**/*.test.ts', 'scripts/*.test.ts'],
  },
});
