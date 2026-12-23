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
            // Test-only Razorpay credentials (no account behind them); the HTTP call to
            // api.razorpay.com is the one stub, in test/storefront.test.ts.
            RAZORPAY_KEY_ID: 'rzp_test_TomatoUnitTest',
            RAZORPAY_KEY_SECRET: 'unit-test-razorpay-key-secret',
            RAZORPAY_WEBHOOK_SECRET: 'unit-test-razorpay-webhook-secret',
            // Test-only social sign-in clients (no real app behind them); the providers'
            // token endpoints are stubbed in test/oauth.test.ts.
            GOOGLE_CLIENT_ID: 'google-test-client.apps.googleusercontent.com',
            GOOGLE_CLIENT_SECRET: 'google-test-secret',
            MICROSOFT_CLIENT_ID: '00000000-0000-4000-8000-00000000c1d0',
            MICROSOFT_CLIENT_SECRET: 'microsoft-test-secret',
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
