/** Environment for the test suite: a dedicated database and Redis logical DB. */
export const TEST_ENV: Record<string, string> = {
  NODE_ENV: 'test',
  DATABASE_URL:
    process.env.TEST_DATABASE_URL ?? 'postgresql://postgres:postgres@localhost:5432/tomato_test?schema=public',
  REDIS_URL: process.env.TEST_REDIS_URL ?? 'redis://localhost:6379/15',
  QUEUE_PREFIX: 'tomato-test',
  JWT_SECRET: 'test-secret-test-secret-test-secret-0123456789',
  PAYMENT_WEBHOOK_SECRET: 'whsec_aiopen_r2_test',
  EVAL_MODE: 'true',
  BCRYPT_ROUNDS: '4',
  AI_PROVIDER: 'none',
  RATE_LIMIT_ENABLED: 'false',
  MAINTENANCE_INTERVAL_MS: '1000',
  SSE_HEARTBEAT_MS: '400',
};
