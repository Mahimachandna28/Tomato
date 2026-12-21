import client from 'prom-client';

/**
 * Prometheus metrics. Both the API (/metrics) and the worker
 * (WORKER_HEALTH_PORT/metrics) expose their own registry.
 */
export const registry = new client.Registry();
registry.setDefaultLabels({ service: 'tomato-live', process: process.env.TOMATO_PROCESS ?? 'api' });
client.collectDefaultMetrics({ register: registry });

export const metrics = {
  supportRequests: new client.Counter({
    name: 'tomato_support_requests_total',
    help: 'Support questions answered, by mode (ai | fallback)',
    labelNames: ['mode'],
    registers: [registry],
  }),
  webhookRejected: new client.Counter({
    name: 'tomato_payment_webhook_rejected_total',
    help: 'Payment webhooks rejected before processing (signature/timestamp)',
    labelNames: ['reason'],
    registers: [registry],
  }),
  webhookProcessed: new client.Counter({
    name: 'tomato_payment_webhook_outcomes_total',
    help: 'Verified payment webhook outcomes',
    labelNames: ['outcome'],
    registers: [registry],
  }),
  dispatchLatency: new client.Histogram({
    name: 'tomato_dispatch_ready_to_offer_seconds',
    help: 'Seconds from order READY to the first rider offer',
    buckets: [0.05, 0.1, 0.25, 0.5, 1, 2, 5, 10, 30, 60, 120],
    registers: [registry],
  }),
  assignmentLatency: new client.Histogram({
    name: 'tomato_dispatch_ready_to_assignment_seconds',
    help: 'Seconds from order READY to a committed rider assignment',
    buckets: [0.5, 1, 2, 5, 10, 20, 30, 60, 120, 300],
    registers: [registry],
  }),
  offersCreated: new client.Counter({
    name: 'tomato_offers_created_total',
    help: 'Delivery offers created',
    labelNames: ['batched'],
    registers: [registry],
  }),
  offerOutcomes: new client.Counter({
    name: 'tomato_offer_outcomes_total',
    help: 'Delivery offer outcomes (accepted, rejected, expired, accept_after_expiry, capacity_rejected)',
    labelNames: ['outcome'],
    registers: [registry],
  }),
  dispatchRuns: new client.Counter({
    name: 'tomato_dispatch_runs_total',
    help: 'Dispatch job executions by result',
    labelNames: ['result'],
    registers: [registry],
  }),
  queueFailures: new client.Counter({
    name: 'tomato_queue_job_failures_total',
    help: 'Queue job failures (including retries) by queue',
    labelNames: ['queue', 'final'],
    registers: [registry],
  }),
  deadLettered: new client.Counter({
    name: 'tomato_queue_dead_lettered_total',
    help: 'Jobs moved to the dead-letter queue after exhausting retries',
    labelNames: ['queue'],
    registers: [registry],
  }),
  outboxPublished: new client.Counter({
    name: 'tomato_outbox_published_total',
    help: 'Outbox rows relayed to the queue',
    registers: [registry],
  }),
  capacityUtilization: new client.Gauge({
    name: 'tomato_rider_capacity_utilization_ratio',
    help: 'Reserved slots / total capacity across online riders',
    registers: [registry],
  }),
  ridersOnline: new client.Gauge({
    name: 'tomato_riders_online',
    help: 'Riders with a location ping in the last 60 seconds',
    registers: [registry],
  }),
  ridersMarkedOffline: new client.Counter({
    name: 'tomato_riders_marked_offline_total',
    help: 'Riders moved offline after 60s without a ping',
    registers: [registry],
  }),
  locationPings: new client.Counter({
    name: 'tomato_rider_location_pings_total',
    help: 'Accepted rider location pings',
    registers: [registry],
  }),
  sseConnections: new client.Gauge({
    name: 'tomato_sse_connections',
    help: 'Open SSE tracking streams',
    registers: [registry],
  }),
  supportAnswers: new client.Counter({
    name: 'tomato_support_answers_total',
    help: 'AI support answers by source (llm, fallback)',
    labelNames: ['source', 'intent'],
    registers: [registry],
  }),
  rateLimited: new client.Counter({
    name: 'tomato_rate_limited_total',
    help: 'Requests rejected by the rate limiter',
    labelNames: ['policy'],
    registers: [registry],
  }),
};
