import { cloudflareTest, readD1Migrations } from '@cloudflare/vitest-pool-workers';
import { defineConfig } from 'vitest/config';

// Tests run inside workerd (the Workers runtime) against the real Worker,
// Durable Object, D1 (local SQLite), Queue consumer and alarms. Nothing is mocked.
export default defineConfig(async () => {
  const migrations = await readD1Migrations('./migrations');
  return {
    plugins: [
      cloudflareTest({
        wrangler: { configPath: './wrangler.jsonc' },
        miniflare: {
          bindings: {
            TEST_MIGRATIONS: migrations,
            JWT_SECRET: 'test-jwt-secret-that-is-long-enough-123456',
            PAYMENT_WEBHOOK_SECRET: 'whsec_aiopen_r2_test',
            EVAL_MODE: 'true',
            OFFER_TTL_SECONDS: '3',
            SSE_STREAM_SECONDS: '3',
            SSE_POLL_MS: '200',
            SSE_HEARTBEAT_MS: '1000',
            PASSWORD_PBKDF2_ITERATIONS: '20000',
          },
        },
      }),
    ],
    test: {
      setupFiles: ['./test/setup.ts'],
      testTimeout: 60_000,
      hookTimeout: 60_000,
    },
  };
});
