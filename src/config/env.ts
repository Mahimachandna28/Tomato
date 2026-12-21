import 'dotenv/config';
import { z } from 'zod';

const bool = (def: boolean) =>
  z
    .enum(['true', 'false', '1', '0', 'yes', 'no'])
    .optional()
    .transform((v) => (v === undefined ? def : ['true', '1', 'yes'].includes(v)));

const num = (def: number) =>
  z
    .string()
    .optional()
    .transform((v, ctx) => {
      if (v === undefined || v === '') return def;
      const n = Number(v);
      if (!Number.isFinite(n)) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, message: `expected a number, got "${v}"` });
        return z.NEVER;
      }
      return n;
    });

const EnvSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: num(3000),
  WORKER_HEALTH_PORT: num(3001),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
  CORS_ORIGINS: z.string().default('*'),
  TRUST_PROXY: bool(false),

  DATABASE_URL: z.string().min(1, 'DATABASE_URL is required'),
  REDIS_URL: z.string().default('redis://localhost:6379'),
  QUEUE_PREFIX: z.string().default('tomato'),

  JWT_SECRET: z.string().min(32, 'JWT_SECRET must be at least 32 characters'),
  JWT_EXPIRES_IN: z.string().default('1h'),
  JWT_ISSUER: z.string().default('tomato-live'),
  BCRYPT_ROUNDS: num(10),

  PAYMENT_WEBHOOK_SECRET: z.string().min(1, 'PAYMENT_WEBHOOK_SECRET is required'),
  PAYMENT_WEBHOOK_TOLERANCE_SECONDS: num(300),
  /** When true a verified payment.succeeded event also moves PLACED -> ACCEPTED. Default: restaurant accepts. */
  AUTO_ACCEPT_ON_PAYMENT: bool(false),

  EVAL_MODE: bool(false),
  EVAL_API_KEY: z.string().optional(),
  EVAL_TOKEN_TTL: z.string().default('12h'),

  // Dispatch
  OFFER_TTL_SECONDS: num(30),
  DISPATCH_RADIUS_KM: num(5),
  DISPATCH_MAX_RADIUS_KM: num(15),
  DISPATCH_CANDIDATE_LIMIT: num(50),
  DISPATCH_RETRY_BASE_MS: num(1000),
  DISPATCH_RETRY_MAX_MS: num(15000),
  DISPATCH_WORKER_CONCURRENCY: num(16),
  RIDER_OFFLINE_AFTER_SECONDS: num(60),
  MAINTENANCE_INTERVAL_MS: num(5000),
  OUTBOX_POLL_INTERVAL_MS: num(250),

  // Batching + surge (bonus)
  BATCHING_ENABLED: bool(true),
  BATCH_MAX_PICKUP_DISTANCE_KM: num(0.5),
  BATCH_MAX_DROP_DISTANCE_KM: num(3),
  BATCH_MAX_DETOUR_KM: num(3),
  BATCH_MAX_WAIT_SECONDS: num(300),
  SURGE_ENABLED: bool(true),
  SURGE_RATIO_THRESHOLD: num(1.5),

  // ETA
  RIDER_SPEED_KMPH: num(20),
  ROAD_DISTANCE_FACTOR: num(1.3),
  DEFAULT_PREP_MINUTES: num(15),
  HANDOVER_MINUTES: num(2),

  // Tracking
  SSE_HEARTBEAT_MS: num(15000),

  // Orders
  DEFAULT_ITEM_PRICE: num(250),
  DELIVERY_SLA_MINUTES: num(45),

  // AI support
  AI_PROVIDER: z.enum(['none', 'anthropic', 'openai']).default('none'),
  AI_API_KEY: z.string().optional(),
  AI_MODEL: z.string().optional(),
  AI_BASE_URL: z.string().optional(),
  AI_TIMEOUT_MS: num(15000),

  // Rate limiting (bonus)
  RATE_LIMIT_ENABLED: bool(true),
  RATE_LIMIT_GENERAL_PER_MIN: num(1200),
  RATE_LIMIT_AUTH_PER_MIN: num(20),
  RATE_LIMIT_ORDER_CREATE_PER_MIN: num(60),
  RATE_LIMIT_LOCATION_PER_MIN: num(120),
  RATE_LIMIT_SUPPORT_PER_MIN: num(20),
  RATE_LIMIT_WEBHOOK_PER_MIN: num(6000),

  // Error monitoring hook (optional): errors are POSTed here as JSON.
  ERROR_WEBHOOK_URL: z.string().url().optional(),
});

export type Env = z.infer<typeof EnvSchema>;

function loadEnv(): Env {
  const parsed = EnvSchema.safeParse(process.env);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `  - ${i.path.join('.')}: ${i.message}`).join('\n');
    // Logger depends on env, so this is the one place we write to stderr directly.
    console.error(`Invalid environment configuration:\n${issues}`);
    process.exit(1);
  }
  const env = parsed.data;
  if (env.NODE_ENV === 'production' && env.EVAL_MODE && !process.env.ALLOW_EVAL_IN_PRODUCTION) {
    console.warn('EVAL_MODE=true with NODE_ENV=production: evaluation hooks are exposed. Disable for real production.');
  }
  return env;
}

export const env = loadEnv();
