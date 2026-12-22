import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    environment: 'node',
    // cloudflare/ has its own suite that runs inside workerd (cd cloudflare && npm test).
    include: ['tests/**/*.test.ts'],
    exclude: ['**/node_modules/**', 'cloudflare/**'],
    globalSetup: ['tests/helpers/global-setup.ts'],
    setupFiles: ['tests/helpers/env.ts'],
    // Integration and concurrency tests share one real PostgreSQL + Redis,
    // so test files run sequentially.
    fileParallelism: false,
    testTimeout: 60_000,
    hookTimeout: 120_000,
  },
});
