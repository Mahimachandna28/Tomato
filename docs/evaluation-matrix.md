# Evaluation matrix

Status values: **PASS** (backed by an automated test or a recorded run named under *Evidence*), **FAIL**, **NOT VERIFIED** (not exercised; the reason is given).

All integration and concurrency tests run against **real PostgreSQL 16 and Redis 7** (database `tomato_test`, Redis logical DB 15). Nothing is faked except the LLM itself in the support tool-loop tests, where a scripted provider stands in for the model; the tools it calls are the real backend tools. Run everything with `npm test` (subsets: `npm run test:unit`, `test:integration`, `test:concurrency`).

Latest full run: `npm test` → **34 test files, 188 tests, all passed**; `npm run typecheck`, `npm run lint`, `npm run format:check` and `npm run build` all exited 0.

Test names below are quoted exactly as they appear in the files (`file › test name`).

## Required API contracts

| Requirement | Status | Evidence |
|---|---|---|
| `POST /api/orders` with `Idempotency-Key` | PASS | `integration/idempotency.test.ts` › requires the Idempotency-Key header; › returns the original order for a repeated key instead of creating a new one; › rejects reuse of a key with a different payload; › scopes keys per customer |
| `POST /api/orders/:id/status` | PASS | `integration/orders.test.ts` › rejects illegal transitions and records legal ones in history; › applies cancellation rules; › requires a successful payment before ACCEPTED |
| `GET /api/orders/:id` returns `id`, `status`, `total` | PASS | `integration/orders.test.ts` › creates an order whose JSON includes id, status and total |
| `GET /api/orders/:id/track` (SSE) | PASS | `integration/tracking-sse.test.ts` (5 tests, see *SSE* below) |
| `POST /api/riders/:id/location` | PASS | `integration/rider-location.test.ts` › stores the ping in Redis GEO and marks the rider online; › rejects invalid coordinates; › prevents spoofing another rider and non-rider pings |
| `POST /api/riders/:id/offers/:offerId/accept` | PASS | `integration/offers.test.ts` › accepting assigns the rider, reserves capacity and completes on delivery; › rejects acceptance by another rider and of a non-pending offer |
| `GET /api/riders/:id/offers` → `{"offers":[{"offer_id","order_id"}]}` | PASS | `integration/offers.test.ts` › GET /api/riders/:id/offers returns {offers:[{offer_id, order_id}]} for that rider only |
| `POST /api/eval/actors`: exact response shape, real DB actors, usable JWTs, riders online near `near` | PASS | `integration/eval-actors.test.ts` › creates real actors with usable tokens and online riders near the point; › defaults rider_capacity and omitted counts; › creates a large batch quickly in one round trip |
| `POST /api/eval/actors`: input validation | PASS | `integration/eval-actors.test.ts` › rejects invalid input %j (9 parameterised cases: missing/out-of-range `near`, negative, fractional and oversized counts, `rider_capacity` 0, no actors, unknown fields; all `400 VALIDATION_ERROR`) |
| `POST /api/eval/actors` only when `EVAL_MODE=true` | PASS | `integration/eval-actors.test.ts` › is not exposed when EVAL_MODE is off; › requires X-Eval-Key when EVAL_API_KEY is configured |
| `POST /api/payments/webhook` with `X-Signature: t=…,v1=hex(HMAC-SHA256(secret, "<t>.<raw body>"))`, secret `PAYMENT_WEBHOOK_SECRET` | PASS | `unit/webhook-signature.test.ts` (5 tests incl. › is sensitive to the exact raw bytes (no re-serialization)); `integration/payment-webhook.test.ts` › processes a correctly signed payment.succeeded event and unlocks acceptance; › rejects forged, malformed, missing and stale signatures without side effects; › rejects incorrect amounts and unknown orders; › validates the event body after the signature |
| `POST /api/support/ask` with tools `getCustomerOrder`, `getLatestRiderLocation`, `getOrderTimeline`, `classifyDelay` | PASS | `integration/support.test.ts` › runs the model tool loop against real backend tools; › tools refuse orders outside the request scope |
| Support: deterministic fallback | PASS | `integration/support.test.ts` › answers deterministically from real order data when AI is disabled; › falls back when the provider errors or refuses |
| Support: never fabricates data | PASS | `integration/support.test.ts` › falls back when the model states facts no tool returned; › rejects another customer’s order and does not leak it; `unit/delay-classifier.test.ts` › accepts answers that only use tool facts; › rejects statuses, ids and coordinates no tool returned |
| Support: delay classifications are stored | PASS | `integration/support.test.ts` › classifies and stores a delay for lateness questions; › lets admins query any order and list stored delay classifications; `unit/delay-classifier.test.ts` (9 classification tests) |
| Swagger at `/docs` | PASS | `integration/openapi.test.ts` › serves the spec as JSON and Swagger UI at /docs; › documents every mounted route and nothing else; › documents the evaluation contracts; › every mounted route answers (no route is documented but missing). Also rendered in headless Chromium: 22 operations, no console errors |

## Core behaviour

| Requirement | Status | Evidence |
|---|---|---|
| JWT + bcrypt authentication | PASS | `integration/auth.test.ts` › registers each self-service role and returns a usable JWT; › logs in with bcrypt-verified credentials; › rejects missing, malformed, forged and expired tokens; `unit/token.test.ts` (3 tests) |
| Four roles, RBAC | PASS | `integration/auth.test.ts` › rejects admin self-registration and invalid input with VALIDATION_ERROR; `integration/orders.test.ts` › only customers can place orders; validation errors use the standard format; `unit/order-state-machine.test.ts` › enforces actor roles on forward transitions; `integration/support.test.ts` › validates input and role |
| Ownership checks | PASS | `integration/orders.test.ts` › prevents cross-customer and cross-restaurant access; `integration/rider-location.test.ts` › prevents spoofing another rider and non-rider pings; › exposes rider profile to self and admin only; `integration/tracking-sse.test.ts` › rejects other customers and unauthenticated clients; accepts ?access_token for EventSource; `integration/offers.test.ts` › rejects acceptance by another rider and of a non-pending offer |
| Error format `{"success":false,"error":{"code","message"}}` | PASS | `integration/health.test.ts` › unknown routes use the standard error format; › malformed JSON uses the standard error format; `integration/orders.test.ts` › only customers can place orders; validation errors use the standard format; `integration/rate-limit.test.ts` › limits login attempts per IP with a 429 in the standard error format |
| State machine PLACED→ACCEPTED→READY→PICKED_UP→DELIVERED | PASS | `unit/order-state-machine.test.ts` › allows exactly the documented forward path and cancellations; › terminal states have no exits; › rejects skipping and moving backwards |
| Cancellation rules | PASS | `unit/order-state-machine.test.ts` › applies the cancellation rules per role; `integration/orders.test.ts` › applies cancellation rules; `integration/offers.test.ts` › cancelling an assigned order releases the rider capacity |
| Payment must succeed before ACCEPTED | PASS | `integration/orders.test.ts` › requires a successful payment before ACCEPTED; `integration/database-constraints.test.ts` › rejects ACCEPTED orders without a successful payment |
| Order event history | PASS | `integration/orders.test.ts` › rejects illegal transitions and records legal ones in history; `concurrency/load.test.ts` asserts every order’s history is exactly `PLACED>ACCEPTED>READY>PICKED_UP>DELIVERED` |
| Idempotent order creation | PASS | `integration/idempotency.test.ts` (4 tests); `integration/database-constraints.test.ts` › idempotency keys are unique per customer; `concurrency/idempotency-race.test.ts` |
| Redis GEO location store | PASS | `integration/rider-location.test.ts` › stores the ping in Redis GEO and marks the rider online; › finds the nearest online riders with GEOSEARCH; › does not write PostgreSQL on every ping |
| 60 s offline detection | PASS | `integration/rider-location.test.ts` › riders without a ping for 60 seconds are offline and excluded; `integration/offer-expiry.test.ts` › cancels pending offers of riders who go offline and re-dispatches |
| Transactional outbox → BullMQ | PASS | `integration/dispatch.test.ts` › READY persists an outbox row and never dispatches inside the HTTP request; › end to end: the worker relays the outbox and creates an offer within seconds |
| Nearest eligible rider | PASS | `integration/dispatch.test.ts` › offers the order to the nearest eligible online rider; `unit/dispatch-scoring.test.ts` › ranks idle riders by distance and skips full riders |
| 30 s offers | PASS | `integration/dispatch.test.ts` › offers the order to the nearest eligible online rider (asserts the database-computed 30 s deadline); `integration/offer-expiry.test.ts` › schedules a 30s expiry job when an offer is created; › end to end: the worker expires the offer and re-offers to the next rider |
| Rejection → next rider | PASS | `integration/offers.test.ts` › a rejected order is offered to the next eligible rider |
| Retry with exponential backoff | PASS | `integration/dispatch.test.ts` › reports no candidates and schedules a retry when no rider is available; › end to end: retries until a rider comes online; `integration/operations.test.ts` › retries a failing job with backoff, then moves it to the dead-letter queue with its payload and error |
| Deduplication | PASS | `integration/dispatch.test.ts` › is idempotent: a second run does not create a second offer; `concurrency/dispatch-workers.test.ts` (2 tests) |
| Dead-letter queue | PASS | `integration/operations.test.ts` › retries a failing job with backoff, then moves it to the dead-letter queue with its payload and error |
| Crash recovery | PASS | `concurrency/worker-recovery.test.ts` › outbox row survives a crash before publication and is dispatched after restart; › READY orders with no job at all are recovered by the maintenance sweep |
| Stale offer cleanup | PASS | `concurrency/worker-recovery.test.ts` › an offer whose expiry job was lost is expired by the stale-offer sweep after restart; `integration/offer-expiry.test.ts` › expiry by the database clock moves the order to the next rider |
| Row locks + conditional capacity updates | PASS | `concurrency/acceptance-race.test.ts` (4 tests); `integration/database-constraints.test.ts` › rejects active_count above capacity; › rejects negative active_count |
| Unique active assignment | PASS | `integration/database-constraints.test.ts` › allows only one ACTIVE assignment per order; › allows only one PENDING offer per order |
| Database-time expiry | PASS | `concurrency/expiry-boundary.test.ts` › an offer accepted 1ms after its deadline is refused (database clock decides); `integration/offer-expiry.test.ts` › acceptance after the deadline is rejected even though no expiry job has run |
| SSE heartbeats + event ids | PASS | `integration/tracking-sse.test.ts` › sends correct headers and an initial snapshot with an event id |
| SSE `Last-Event-ID` replay | PASS | `integration/tracking-sse.test.ts` › replays missed events after Last-Event-ID and returns 204 once finished |
| SSE disconnect cleanup | PASS | `integration/tracking-sse.test.ts` › cleans up subscriptions when the client disconnects |
| ETA engine | PASS | `unit/eta.test.ts` (7 tests); `integration/tracking-sse.test.ts` › streams assignment, rider GPS, ETA updates and delivery, then stops location |
| No location after delivery | PASS | `integration/tracking-sse.test.ts` › streams assignment, rider GPS, ETA updates and delivery, then stops location; `integration/support.test.ts` › reports live rider location only while the order is active |

## The 12 concurrency scenarios

| # | Scenario | Status | Evidence |
|---|---|---|---|
| 1 | 100 riders, 300 orders | PASS | `concurrency/load.test.ts` › delivers every order with no double assignment and no capacity violation. Real API + real BullMQ workers; 30 s offers shortened to 2 s so that expiry is exercised; every 10th rider ignores offers; every accept is sent twice; invariants checked on every tick. Latest run: 300/300 delivered in 12.1 s, 66 offers expired and re-dispatched, 79 offers deliberately ignored, 22 late accepts refused with `OFFER_EXPIRED` |
| 2 | Two riders accept the same order | PASS | `concurrency/acceptance-race.test.ts` › two riders accepting the same order: exactly one assignment (even if two offers existed) |
| 3 | One rider accepting multiple offers | PASS | `concurrency/acceptance-race.test.ts` › one rider accepting 6 offers simultaneously never exceeds capacity 2; › the same offer accepted 15 times in parallel yields one assignment |
| 4 | Two workers on the same dispatch job | PASS | `concurrency/dispatch-workers.test.ts` › 20 concurrent executions of the same dispatch job create exactly one offer; › two independent BullMQ workers consuming duplicate jobs produce one offer per order |
| 5 | Worker crash / restart | PASS | `concurrency/worker-recovery.test.ts` (3 tests) |
| 6 | Accept just before expiry | PASS | `integration/offer-expiry.test.ts` › acceptance just before the deadline succeeds; `concurrency/expiry-boundary.test.ts` › accept and expire racing on the same offer: exactly one terminal outcome |
| 7 | Accept just after expiry | PASS | `concurrency/expiry-boundary.test.ts` › an offer accepted 1ms after its deadline is refused (database clock decides); `integration/offer-expiry.test.ts` › acceptance after the deadline is rejected even though no expiry job has run |
| 8 | Duplicate webhook | PASS | `concurrency/webhook-race.test.ts` › duplicate delivery of the same event is applied exactly once; `integration/payment-webhook.test.ts` › rejects replayed event ids; › treats a second distinct success event for a paid order as an idempotent no-op |
| 9 | Simultaneous webhooks | PASS | `concurrency/webhook-race.test.ts` › 30 simultaneous deliveries of one event: one 200, the rest 409, one state change; › parallel distinct events for the same order still produce one payment transition |
| 10 | Rider offline after 60 s | PASS | `integration/rider-location.test.ts` › riders without a ping for 60 seconds are offline and excluded; `integration/offer-expiry.test.ts` › cancels pending offers of riders who go offline and re-dispatches |
| 11 | Rider capacity exhausted | PASS | `concurrency/acceptance-race.test.ts` › rider with exhausted capacity receives no offers and cannot accept one; `integration/batching-surge.test.ts` › never batches beyond rider capacity |
| 12 | Two simultaneous creations with the same idempotency key | PASS | `concurrency/idempotency-race.test.ts` › creates exactly one order for 25 parallel identical requests |

## Bonus features

| Requirement | Status | Evidence |
|---|---|---|
| Batching (two orders) | PASS | `integration/batching-surge.test.ts` › offers a compatible second order to the rider already at a nearby restaurant and batches on accept; › accepting a batch offer after the partner order moved on assigns without batching; › never batches beyond rider capacity; `unit/dispatch-scoring.test.ts` (batch compatibility and ranking tests) |
| Surge-aware dispatch | PASS | `integration/batching-surge.test.ts` › records surge level when READY demand outstrips nearby free riders; › does not flag surge when supply covers demand; `unit/dispatch-scoring.test.ts` › surge shifts the choice toward batching |
| Redis rate limiting | PASS | `integration/rate-limit.test.ts` (7 tests, incl. › is atomic under concurrency: exactly `limit` of 50 parallel requests pass) |

## Simulation, operations, delivery

| Requirement | Status | Evidence |
|---|---|---|
| `scripts/simulate.ts`: 200 orders, 100 riders, real API, summary | PASS | Recorded run of `npm run simulate` against `node dist/server.js` + `node dist/worker.js` on local PostgreSQL/Redis: 200/200 delivered in 64.7 s; READY→assigned p50 0.64 s, p95 1.02 s, max 1.51 s; 21 duplicate webhooks all `409`; 12 idempotent retries all returned the original order; 0 invariant violations; `RESULT: PASS`. Database checked afterwards: 200 COMPLETED assignments, no rider with active load, no order with two assignments |
| Metrics | PASS | `integration/operations.test.ts` › exposes Prometheus metrics including domain counters; the DLQ test also checks the failure and dead-letter counters |
| Structured logs (Pino; no secrets) | PASS | `integration/operations.test.ts` › SIGTERM on the API process notifies SSE clients, drains and exits 0 (reads the JSON log lines). Redaction of the `authorization`, `x-signature` and `cookie` headers and of `password`, `passwordHash`, `token` and `secret` fields is configured in `src/config/logger.ts`; there is no dedicated redaction test |
| Graceful shutdown | PASS | `integration/operations.test.ts` › SIGTERM on the API process notifies SSE clients, drains and exits 0. The worker’s SIGTERM path was checked manually from a production install (`graceful shutdown started/complete`, exit 0) |
| `.env.example`; no secrets, env files, `node_modules` or build output committed | PASS | `.gitignore`; `git ls-files` contains only `.env.example` |
| Production runtime layout | PASS | Manual check on a clean copy of the repository: `npm ci`, `npm run build`, `npm ci --omit=dev`, `npx prisma migrate deploy` on an empty database, then `node dist/server.js` + `node dist/worker.js`: `/ready` ok, worker `/health` ok, `/docs` 200, `POST /api/eval/actors` 201, both processes exited 0 on SIGTERM |
| Deployment topology (separate API + worker, TLS Postgres, TLS-only Redis, cross-origin frontend) | PASS | Recorded run described in `docs/deployment.md` › Verified before deployment: compiled `dist` in production mode; browser flow across origins with 0 console errors; `simulate.ts` 300/300 delivered, 0 invariant violations; offers expired 30.02–30.11 s after creation and were re-dispatched; no double assignment; no rider above capacity. Automated: `integration/cross-origin.test.ts` (4 tests), `unit/web-build.test.ts` (3 tests) |
| Dispatch never runs in the HTTP path | PASS | Same recorded run: with the worker stopped, 60 orders stayed `READY` and 0 offers were created; after the worker started, 60/60 were delivered |
| Live cloud deployment (Vercel, Render, Neon) | NOT VERIFIED | Not deployed yet: Render and Neon accounts are needed, and their pricing and docs pages could not be read from the build environment (network blocked). `render.yaml` has not been validated by Render |
| Dockerfile + docker-compose (api, worker, postgres, redis) | NOT VERIFIED | `docker compose config` validates, but no Docker daemon was available, so `docker build` and `docker compose up` were never run |
| Live LLM provider (Anthropic / OpenAI-compatible) | NOT VERIFIED | No API key was available. The tool loop, grounding guard and fallbacks are tested with a scripted provider (`integration/support.test.ts`); the Anthropic adapter type-checks against the official SDK but no request was sent to a real model |
| Optional frontend (customer, restaurant, rider and admin web app at `/`) | PASS | `integration/web-app.test.ts` › serves the single-page app at / with a strict self-only CSP; › serves every module the app imports, and nothing outside web/assets; › GET /api/restaurants lists restaurants for signed-in users only; › demo payment signs and applies a real payment.succeeded event for the order owner; › demo payment enforces ownership and roles; › demo payment does not exist when EVAL_MODE is off. Plus a recorded headless-Chromium run against the real API and worker, with four separate sessions: customer orders and pays → restaurant accepts and marks ready → rider gets the offer and accepts → customer's map follows the rider's live GPS → pickup → delivery → support answer. Zero console errors. This browser run is a manual script, not part of `npm test` |
