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
            // The suite creates many evaluator actors; the daily cap itself is tested in
            // test/eval-security.test.ts against this configured limit.
            EVAL_DAILY_ACTOR_LIMIT: '1000000',
            // The AI call budget is tested with small limits set in test/support-ai.test.ts.
            AI_MAX_CALLS_PER_MINUTE: '1000000',
            AI_MAX_CALLS_PER_DAY: '1000000',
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
            // Test-only Google sign-in client (no real app behind it); Google's token
            // and key endpoints are stubbed in test/oauth.test.ts.
            GOOGLE_CLIENT_ID: 'google-test-client.apps.googleusercontent.com',
            GOOGLE_CLIENT_SECRET: 'google-test-secret',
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
