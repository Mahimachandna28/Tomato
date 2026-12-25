import type { DispatchCoordinator } from './dispatch/coordinator';

/** A dispatch job on the Cloudflare Queue. `job_id` makes redelivery detectable. */
export interface DispatchJob {
  job_id: string;
  order_id: string;
  trigger: 'order_ready' | 'offer_rejected' | 'offer_expired' | 'capacity' | 'rider_offline' | 'retry' | 'recovery';
  attempt: number;
}

/** Worker bindings (wrangler.jsonc) and secrets (`wrangler secret put`). */
export interface Env {
  DB: D1Database;
  /** Workers Static Assets binding; when absent the Worker serves its embedded copy. */
  ASSETS?: Fetcher;
  COORDINATOR: DurableObjectNamespace<DispatchCoordinator>;
  DISPATCH_QUEUE: Queue<DispatchJob>;

  // Secrets
  JWT_SECRET?: string;
  PAYMENT_WEBHOOK_SECRET?: string;
  EVAL_API_KEY?: string;
  EVAL_DISPATCH_EXPIRY_HOURS?: string;
  AI_API_KEY?: string;
  AI_MAX_CALLS_PER_MINUTE?: string;
  DISPATCH_USE_QUEUE?: string;
  AI_MAX_CALLS_PER_DAY?: string;
  /** Google sign-in (optional; enabled when both values are set). */
  GOOGLE_CLIENT_ID?: string;
  GOOGLE_CLIENT_SECRET?: string;
  /** Razorpay TEST mode (optional; Checkout is enabled when the key id and secret are set). */
  RAZORPAY_KEY_ID?: string;
  RAZORPAY_KEY_SECRET?: string;
  RAZORPAY_WEBHOOK_SECRET?: string;

  // Plain vars (all optional; defaults below match the Node backend's src/config/env.ts)
  [key: string]: unknown;
}

const num = (v: unknown, def: number): number => {
  if (typeof v !== 'string' || v.trim() === '') return def;
  const n = Number(v);
  return Number.isFinite(n) ? n : def;
};
const bool = (v: unknown, def: boolean): boolean =>
  typeof v === 'string' && v !== '' ? ['true', '1', 'yes'].includes(v.toLowerCase()) : def;
const str = (v: unknown): string | undefined => (typeof v === 'string' && v !== '' ? v : undefined);

export function loadConfig(env: Env) {
  return {
    jwtSecret: str(env.JWT_SECRET),
    jwtIssuer: str(env.JWT_ISSUER) ?? 'tomato-live',
    jwtExpiresInSeconds: num(env.JWT_EXPIRES_IN_SECONDS, 3600),
    pbkdf2Iterations: Math.max(1000, num(env.PASSWORD_PBKDF2_ITERATIONS, 20_000)),

    webhookSecret: str(env.PAYMENT_WEBHOOK_SECRET),
    webhookToleranceSeconds: num(env.PAYMENT_WEBHOOK_TOLERANCE_SECONDS, 300),
    autoAcceptOnPayment: bool(env.AUTO_ACCEPT_ON_PAYMENT, false),

    evalMode: bool(env.EVAL_MODE, false),
    evalApiKey: str(env.EVAL_API_KEY),
    evalTokenTtlSeconds: num(env.EVAL_TOKEN_TTL_SECONDS, 12 * 3600),
    /** Max evaluator actors created per UTC day (protects the D1 write quota). */
    evalDailyActorLimit: Math.max(0, num(env.EVAL_DAILY_ACTOR_LIMIT, 10_000)),
    /**
     * Evaluator orders READY and unassigned for longer than this stop being re-dispatched
     * automatically (cron recovery, expiry and rejection retries). Real orders are never
     * affected. 0 turns the cutoff off.
     */
    evalDispatchExpiryHours: Math.max(0, num(env.EVAL_DISPATCH_EXPIRY_HOURS, 3)),

    /**
     * false: dispatch runs directly in the coordinator and never touches Cloudflare Queues.
     * Staging uses this so its test traffic does not spend the Queues daily operations the
     * account shares with production.
     */
    dispatchUseQueue: bool(env.DISPATCH_USE_QUEUE, true),

    offerTtlSeconds: num(env.OFFER_TTL_SECONDS, 30),
    dispatchRadiusKm: num(env.DISPATCH_RADIUS_KM, 5),
    dispatchMaxRadiusKm: num(env.DISPATCH_MAX_RADIUS_KM, 15),
    dispatchCandidateLimit: num(env.DISPATCH_CANDIDATE_LIMIT, 50),
    riderOfflineAfterSeconds: num(env.RIDER_OFFLINE_AFTER_SECONDS, 60),
    dispatchMaxQueueRetries: num(env.DISPATCH_MAX_QUEUE_RETRIES, 12),

    batchingEnabled: bool(env.BATCHING_ENABLED, true),
    batchMaxPickupKm: num(env.BATCH_MAX_PICKUP_DISTANCE_KM, 0.5),
    batchMaxDropKm: num(env.BATCH_MAX_DROP_DISTANCE_KM, 3),
    batchMaxDetourKm: num(env.BATCH_MAX_DETOUR_KM, 3),
    batchMaxWaitSeconds: num(env.BATCH_MAX_WAIT_SECONDS, 300),
    surgeEnabled: bool(env.SURGE_ENABLED, true),
    surgeRatioThreshold: num(env.SURGE_RATIO_THRESHOLD, 1.5),

    riderSpeedKmph: num(env.RIDER_SPEED_KMPH, 20),
    roadDistanceFactor: num(env.ROAD_DISTANCE_FACTOR, 1.3),
    defaultPrepMinutes: num(env.DEFAULT_PREP_MINUTES, 15),
    handoverMinutes: num(env.HANDOVER_MINUTES, 2),

    ssePollMs: num(env.SSE_POLL_MS, 2000),
    sseStreamSeconds: num(env.SSE_STREAM_SECONDS, 25),
    sseHeartbeatMs: num(env.SSE_HEARTBEAT_MS, 10_000),

    defaultItemPrice: num(env.DEFAULT_ITEM_PRICE, 250),
    deliverySlaMinutes: num(env.DELIVERY_SLA_MINUTES, 45),

    aiProvider: (str(env.AI_PROVIDER) ?? 'none') as 'none' | 'anthropic' | 'openai' | 'gemini',
    aiApiKey: str(env.AI_API_KEY),
    aiModel: str(env.AI_MODEL),
    aiBaseUrl: str(env.AI_BASE_URL),
    aiTimeoutMs: num(env.AI_TIMEOUT_MS, 15_000),
    /**
     * Model-call budget shared by all isolates (D1 counters). Kept below the Gemini free tier
     * so the provider's own 429 stays rare; past it, support answers deterministically.
     */
    aiMaxCallsPerMinute: Math.max(0, num(env.AI_MAX_CALLS_PER_MINUTE, 10)),
    aiMaxCallsPerDay: Math.max(0, num(env.AI_MAX_CALLS_PER_DAY, 400)),

    corsOrigins: str(env.CORS_ORIGINS) ?? '*',
  };
}

export type Config = ReturnType<typeof loadConfig>;
