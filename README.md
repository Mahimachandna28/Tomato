# Tomato Live

A backend for food delivery dispatch and real-time order tracking. Customers place and pay for orders, restaurants prepare them, and a dispatch worker offers each READY order to the nearest eligible rider. Riders accept within 30 seconds and their GPS is streamed to the customer over Server-Sent Events with a live ETA. A support endpoint answers "where is my order?" with an LLM that can only use real backend data.

## Live deployment (Cloudflare Workers)

The live URLs run the **Cloudflare Workers** port in [`cloudflare/`](cloudflare/), not the Node/Express service described further down.

|                    | URL                                                       |
| ------------------ | --------------------------------------------------------- |
| Production         | https://tomato-live.mahimachandna28.workers.dev           |
| Staging            | https://tomato-live-staging.mahimachandna28.workers.dev   |
| API docs (OpenAPI) | `/docs` on either host (`/openapi.json` for the raw spec) |

**How production is built:**

- **Cloudflare Workers.** One Worker (Hono, TypeScript) serves the API, the SSE streams and the TOMATO web app from the same origin.
- **D1 (SQLite)** is the database: users, orders, payments, offers, assignments, events and the catalogue. Schema changes are numbered migrations in `cloudflare/migrations`.
- **Durable Objects.** A `DispatchCoordinator` provides keyed locks (one per order, one per rider). Offer accept, reject and expiry and order transitions are therefore serialised, and the exact 30-second offer expiry is a Durable Object alarm.
- **Cloudflare Queues** run asynchronous dispatch when an order becomes READY: retries with backoff, then a dead-letter queue. A one-minute cron sweeps expired offers, offline riders and READY orders still without a rider. If the queue refuses messages (for example its free-tier daily limit), the Durable Object dispatches directly under the same lock. Evaluator orders left READY for more than `EVAL_DISPATCH_EXPIRY_HOURS` (default 3) stop being re-dispatched automatically, so abandoned test runs cannot drain the D1 quota; real orders keep every retry.
- **Rate limiting** uses Workers rate-limit bindings; evaluator actor creation and order creation use exact counters in D1 (60 orders a minute per real customer), and evaluator customers have their own, higher order-creation limits. **Secrets** (JWT, webhook, Razorpay test keys, Google OAuth, AI key) are Worker secrets, never committed.

**Locations.** The Worker does not use Redis.

- Rider positions are stored in D1. Nearby riders and restaurants are found with an indexed **bounding-box query** (latitude/longitude ranges) followed by exact **Haversine** distances.
- **Redis GEO** is used only by the separate Node backend.

**Dispatch features:**

- **Batching:** a rider carrying one order can take a second one whose pickup is within 0.5 km and whose drop adds at most 3 km of detour.
- **Surge:** when demand per available rider reaches 1.5, ranking leans harder toward batching and less on rider load, so food keeps moving. Evaluator and real orders count separately.
- **Rate limiting:** exact D1 counters for order creation (60 a minute per real customer; 600 per evaluator customer and 1,200 per IP) and evaluator actors; Workers rate-limit bindings elsewhere. A 429 carries `Retry-After`.

**Tracking:**

- `GET /api/orders/:id/track` is a **Server-Sent Events** stream of status changes, live rider positions and recalculated ETAs. Event names: `snapshot`, `status`, `payment`, `dispatch`, `rider_assigned`, `location`, `eta`, `delivered`, `end` and `reconnect`.
- Each response is bounded to **25 seconds** and ends with `retry: 1000`. The browser reconnects immediately with **`Last-Event-ID`** and receives exactly the events it missed.
- Riders who stop reporting for 60 seconds are treated as offline.

**AI support.** `POST /api/support/ask` uses an LLM selected by `AI_PROVIDER`: Google Gemini (`gemini-3.5-flash-lite`, free API tier) on production and staging, with Anthropic and OpenAI-compatible providers also supported.

- The model may only answer from the backend's own tools: order status, rider location, timeline and delay classification, scoped to the caller's order.
- A grounding validator rejects unsupported statuses, identifiers, coordinates and money amounts.
- The model gets no personal data: no names, contact details, addresses, coordinates or internal IDs (the order and customer are fixed references), no free-text cancel reason, and the question with this order's personal values and contact/address patterns masked.
- Free-tier protection: a shared per-minute and per-day model-call budget, and a cooldown after any 429, so quota errors turn into instant deterministic answers.
- If the provider is not configured, slow or failing, a deterministic answer is built from the same data.

Diagram, data model and trade-offs: [ARCHITECTURE.md](ARCHITECTURE.md). Deployment, migrations and rollback: [docs/deployment-cloudflare.md](docs/deployment-cloudflare.md).

## Feature status

Status of the live Cloudflare deployment on 25 December 2026. **Verified** means it was exercised on the production URL; tests means the Worker test suite (246 tests) or the Node suite (195 tests).

| Feature                                                              | Status                                                                        | Evidence                                                                      |
| -------------------------------------------------------------------- | ----------------------------------------------------------------------------- | ----------------------------------------------------------------------------- |
| Sign-up, login, JWT, roles, ownership (401/403)                      | ✅ Verified                                                                   | Production audit; tests                                                       |
| Google sign-in                                                       | ✅ Verified                                                                   | Signed in on production                                                       |
| Orders, state machine, cancellation rules                            | ✅ Verified                                                                   | Production: illegal transitions refused, unpaid accept `409 PAYMENT_REQUIRED` |
| Optional `Idempotency-Key` on order creation                         | ✅ Verified                                                                   | Production replay returns the same order with `Idempotent-Replayed: true`     |
| Signed payment webhook, replay `409 DUPLICATE_EVENT`                 | ✅ Signatures verified on production; replay verified on staging and in tests | Production replay needs the webhook secret, so it was not run there           |
| Dispatch: nearest rider, 30 s offers, capacity, no double assignment | ✅ Verified                                                                   | Production run: 3 orders, 2 riders, all delivered, invariants 0               |
| Queue fallback (direct dispatch when Queues refuses)                 | ✅ Verified                                                                   | Production logs after the free-tier Queues limit was reached                  |
| Batching and surge                                                   | ✅ Tests and staging                                                          | Not exercised under load on production                                        |
| Live tracking (SSE, `Last-Event-ID` replay)                          | ✅ Verified                                                                   | Production stream: all event types, replay of missed events                   |
| Rate limits (exact order-creation counters)                          | ✅ Staging and tests                                                          | Staging: request 61 gets 429; not probed on production (no real test account) |
| AI support (Gemini, grounded, privacy-safe, fallback)                | ✅ Verified                                                                   | Production smoke test 8/8; tests                                              |
| Evaluator hooks and isolation                                        | ✅ Verified                                                                   | Production; evaluator riders never serve real orders                          |
| Storefront, cart, checkout                                           | ✅ Verified                                                                   | Loads in a fresh browser; demo logins work                                    |
| Razorpay card/UPI (test mode only)                                   | ⚠️ Configured, not yet paid through on production                             | Test keys set; live keys are refused in code                                  |
| 100-rider / 300-order load test                                      | ⚠️ Staging only                                                               | Not run on production by choice (shared free-tier quota)                      |

## AI usage log

AI tools were used in two ways.

**Building the project.** Claude Code (Anthropic's coding assistant) was used as a pair programmer throughout. I set the requirements and rules (exact API contracts, no secrets in the repository, staging before production, no live payments), reviewed the changes and approved every production deployment. Every change had to pass the test suites, lint, type checks and formatting before it was committed, and production changes were verified on staging first.

| Day    | What AI helped with                                                                                               | How it was checked                                                  |
| ------ | ----------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------- |
| 21 Dec | Node backend: schema, auth, orders, webhook, dispatch, SSE, AI support, batching, surge, rate limits, tests, docs | Integration and concurrency tests against real PostgreSQL and Redis |
| 22 Dec | Web app; port to Cloudflare Workers, D1, Durable Objects and Queues; keyed locks                                  | Worker tests; 300-order load test on staging; live smoke test       |
| 23 Dec | TOMATO storefront, Google sign-in, evaluator isolation, payment-first checkout                                    | Tests, browser screenshots, staging checks                          |
| 24 Dec | India catalogue, search, Gemini support, Queues fallback                                                          | Tests; live Gemini checks on staging                                |
| 25 Dec | Stale evaluator orders, exact rate limits, privacy-safe Gemini with quota handling                                | Tests; staging checks; production checks with evaluator-only orders |

**Inside the product.** `POST /api/support/ask` calls Google Gemini at runtime, under these controls:

- it may only use the order-scoped tools;
- a validator rejects any status, id, coordinate or amount no tool returned;
- the model sees no personal data;
- quota errors or failures fall back to deterministic answers.

## Node backend (in this repository, not the live deployment)

The original Node service is kept and fully tested. It runs locally or with Docker Compose.

**Stack:** Node.js 22 · TypeScript · Express · PostgreSQL 16 + Prisma · Redis 7 (GEO, BullMQ, rate limiting) · JWT + bcrypt · Zod · SSE · Pino · Prometheus metrics · OpenAPI/Swagger · Vitest + Supertest · Docker Compose.

## Contents

- [Live deployment (Cloudflare Workers)](#live-deployment-cloudflare-workers)
- [Feature status](#feature-status)
- [AI usage log](#ai-usage-log)
- [ARCHITECTURE.md](ARCHITECTURE.md): diagram, data model, trade-offs
- [Architecture at a glance](#architecture-at-a-glance)
- [Quick start (Docker Compose)](#quick-start-docker-compose)
- [Local development](#local-development)
- [Web app](#web-app)
- [Deployment](#deployment)
- [Configuration](#configuration)
- [Tests](#tests)
- [Simulation](#simulation)
- [API overview](#api-overview)
- [Project layout](#project-layout)
- [Documentation](#documentation)

## Architecture at a glance

```
             HTTP / SSE                                 BullMQ (Redis)
 clients ───────────────►  API process  ── outbox ──►  worker process
 (customer, restaurant,    src/server.ts   (Postgres)   src/worker.ts
  rider, admin, eval,        │   ▲                       │  dispatch · offer expiry
  payment provider)          │   │ Redis pub/sub         │  maintenance sweeps
                             ▼   │ (tracking events)     │  dead-letter queue
                      PostgreSQL ◄──────────────────────┘
                      Redis GEO (rider locations, 60 s liveness)
```

- **Modular monolith** with two processes: the API and the worker. They share code and the database.
- **Orders** follow `PLACED → ACCEPTED → READY → PICKED_UP → DELIVERED`, with role-specific cancellation rules. A restaurant can only accept an order after its payment has succeeded. Every transition is written to `order_events`.
- **Dispatch** starts with a **transactional outbox**: the READY transition and its outbox row commit together, and a relay publishes the row to BullMQ with a deterministic job id.
  - Workers pick the nearest eligible online rider from Redis GEO. Ranking is batching- and surge-aware.
  - Each offer expires after 30 s, measured by the **database clock**. Expired or rejected offers move on to the next rider.
  - Failures retry with exponential backoff. Jobs that exhaust their retries go to a **dead-letter queue**.
  - Maintenance sweeps recover after a crash.
- **Correctness under concurrency** comes from the database, not from timing:
  - row locks in a fixed order (order → offer → rider);
  - conditional capacity updates;
  - partial unique indexes (one PENDING offer and one ACTIVE assignment per order);
  - CHECK constraints (capacity bounds, no acceptance without payment);
  - idempotency records.
- **Tracking:** after-commit events are fanned out to SSE clients with event ids, heartbeats and `Last-Event-ID` replay. Location updates stop once an order is delivered.

Details are in [docs/architecture.md](docs/architecture.md) and [docs/dispatch-design.md](docs/dispatch-design.md).

## Quick start (Docker Compose)

```bash
cp .env.example .env
```

```bash
docker compose up --build
```

This starts `postgres`, `redis`, a one-shot `migrate` job (`prisma migrate deploy`), `api` on port 3000 and `worker` (health and metrics on 3001).

- Web app: http://localhost:3000/ — API: http://localhost:3000/api — Swagger UI: http://localhost:3000/docs — OpenAPI JSON: http://localhost:3000/openapi.json
- Health: `GET /health` (liveness), `GET /ready` (PostgreSQL + Redis), `GET /metrics` (Prometheus)

> The Compose file validates with `docker compose config`, but the image build was not run in the environment where this project was developed (no Docker daemon). See [docs/evaluation-matrix.md](docs/evaluation-matrix.md).

## Local development

Requirements: Node.js ≥ 20.11 (22 recommended), PostgreSQL 16 and Redis 7.

```bash
npm ci
```

```bash
cp .env.example .env
```

```bash
npm run db:migrate
```

```bash
npm run db:seed
```

Start the API and the worker in two terminals. `EVAL_MODE=true` turns on the demo payment button in the web app:

```bash
EVAL_MODE=true npm run dev
```

```bash
npm run dev:worker
```

The seed creates demo accounts. Their emails follow `<role><n>@tomato.local` (for example `customer1@tomato.local`, `rider1@tomato.local`, `restaurant1@tomato.local`, `admin@tomato.local`) and the password is `Password123!`. These are local demo credentials only.

Production build:

```bash
npm run build
```

```bash
npm start
```

```bash
npm run start:worker
```

Both processes shut down gracefully on SIGTERM/SIGINT. The API sends `event: shutdown` with `{"reconnect":true}` to SSE clients, stops accepting connections, then closes its queues, Redis and PostgreSQL. The worker drains in-flight jobs before it exits.

## Web app

**TOMATO** (_Good food. Delivered fresh._) is the food delivery app on top of this backend: storefront, restaurant pages with customisable dishes, cart, server-verified checkout, Razorpay test-mode payments, live order tracking, and dashboards for customers, riders, restaurant partners and admins. It is Preact + TypeScript in `web/src`, bundled by esbuild (`node web/build-app.mjs`; the Cloudflare build and the Node test setup run it automatically).

Live: **https://tomato-live.mahimachandna28.workers.dev**. Demo logins use the password `Password123!`: `customer1@tomato.local`, `restaurant1@tomato.local` … `restaurant12@tomato.local`, and `rider1@tomato.local`.

| Role       | Pages                                                                                                                                                        |
| ---------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Customer   | `/`, `/search`, `/restaurant/:slug`, `/cart`, `/checkout`, `/orders`, `/orders/:id` (live map, ETA, timeline, payment, cancel, reorder, support), `/account` |
| Rider      | `/rider`: online/offline, offers, active deliveries, location sharing, history                                                                               |
| Restaurant | `/partner`: incoming orders, accept/reject, mark ready, menu management, insights                                                                            |
| Admin      | `/admin`: revenue, orders, payments, customers, riders, restaurants, delivery stats                                                                          |

The storefront (catalogue, checkout, Razorpay, partner and admin endpoints) is served by the **Cloudflare** backend. The Node/Express backend serves the same bundle and keeps its original API. Restaurants, menus and prices are labelled demo data. Pages, pricing rules, payment flow, Razorpay setup and test results are in **[docs/tomato-storefront.md](docs/tomato-storefront.md)**.

## Deployment

**Cloudflare (free plan, recommended).** Live at **https://tomato-live.mahimachandna28.workers.dev** (web app, `/api`, `/docs`). The whole app runs as one Worker: the web app and Swagger UI embedded in the bundle, the API on Hono, state in D1, a Durable Object that serializes dispatch, Queues for dispatch jobs, DO alarms for the 30 s offer expiry, and a per-minute Cron Trigger for offline riders. Nothing sleeps and the target cost is ₹0. Code, tests and Wrangler config are in [`cloudflare/`](cloudflare); architecture, free-tier limits and steps are in [docs/deployment-cloudflare.md](docs/deployment-cloudflare.md); the evaluation-readiness audit (load test, security tests, score) is in [docs/evaluation-report-cloudflare.md](docs/evaluation-report-cloudflare.md).

```bash
cd cloudflare && npm ci && npm test && npm run deploy
```

**Vercel + Render (Node backend).** The frontend goes on Vercel and the backend on Render: the API and the dispatch worker run as two separate, always-running services. PostgreSQL is on Neon and Redis is a Render Key Value store with `noeviction`. `render.yaml` (Render Blueprint) and `web/vercel.json` hold the configuration. Steps, secrets, the hosting-plan requirements and the pre-deployment test record are in [docs/deployment.md](docs/deployment.md).

To build the web app for a separate host:

```bash
TOMATO_API_URL=https://<your-api>.onrender.com node web/build.mjs   # → web/dist
```

## Configuration

Every variable is listed and commented in [.env.example](.env.example). The important ones:

| Variable                            | Default                | Purpose                                                                                                                       |
| ----------------------------------- | ---------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| `DATABASE_URL`, `REDIS_URL`         | local                  | PostgreSQL and Redis connections                                                                                              |
| `JWT_SECRET`                        | —                      | HS256 signing key (≥ 32 chars; required)                                                                                      |
| `PAYMENT_WEBHOOK_SECRET`            | `whsec_aiopen_r2_test` | HMAC secret for `X-Signature` on `/api/payments/webhook`                                                                      |
| `EVAL_MODE`                         | `false`                | Enables `POST /api/eval/actors`; returns 404 when off                                                                         |
| `EVAL_API_KEY`                      | empty                  | Optional extra guard for eval routes (`X-Eval-Key`). Leave empty where the challenge evaluator runs: it sends no key          |
| `OFFER_TTL_SECONDS`                 | `30`                   | Offer lifetime (database clock)                                                                                               |
| `RIDER_OFFLINE_AFTER_SECONDS`       | `60`                   | Riders without a ping for this long are offline                                                                               |
| `BATCHING_ENABLED`, `SURGE_ENABLED` | `true`                 | Bonus dispatch features                                                                                                       |
| `RATE_LIMIT_ENABLED`                | `true`                 | Redis sliding-window rate limits                                                                                              |
| `AI_PROVIDER`                       | `none`                 | `none`, `anthropic` or `openai` (any OpenAI-compatible endpoint via `AI_BASE_URL`); the Cloudflare Worker also takes `gemini` |
| `AI_API_KEY`, `AI_MODEL`            | empty                  | Provider credentials and model (Anthropic default: `claude-opus-5-5`)                                                         |

When `AI_PROVIDER=none`, or the provider fails, refuses, or states a fact that no tool returned, `/api/support/ask` answers from a deterministic template built only from database data.

Secrets are never logged: Pino redacts authorization and signature headers, passwords and tokens.

## Tests

Integration and concurrency tests use a **real PostgreSQL and Redis**, not mocks:

- database `tomato_test`, which global setup migrates with `prisma migrate deploy`;
- Redis logical DB `15`.

The helpers refuse to truncate any database not named `*_test` and any Redis DB other than 15. Override the connections with `TEST_DATABASE_URL` and `TEST_REDIS_URL`.

```bash
npm test
```

```bash
npm run test:unit
```

```bash
npm run test:integration
```

```bash
npm run test:concurrency
```

Static checks:

```bash
npm run typecheck && npm run lint && npm run format:check && npm run build
```

The suite covers:

- every required endpoint contract;
- the full order lifecycle;
- webhook signatures;
- SSE (heartbeats, replay, cleanup, no location after delivery);
- the dead-letter queue and graceful shutdown;
- the 12 required concurrency scenarios: 100 riders × 300 orders, accept races, multi-offer acceptance, duplicate dispatch workers, worker crash and restart, accepts just before and just after expiry, duplicate and simultaneous webhooks, riders going offline after 60 s, exhausted capacity, and simultaneous creates with the same idempotency key.

The mapping from requirement to test is in [docs/evaluation-matrix.md](docs/evaluation-matrix.md).

## Simulation

`scripts/simulate.ts` drives a **running** API and worker over real HTTP. It creates actors through `POST /api/eval/actors`, then simulates 200 orders and 100 moving riders:

- idempotent retries;
- signed and duplicated payment webhooks;
- restaurant acceptance;
- GPS pings;
- offer polling, acceptance and rejection;
- pickup and delivery.

It prints a JSON summary: throughput, assignment latency percentiles, offers, duplicates and invariant checks. It exits non-zero on any violation.

```bash
EVAL_MODE=true npm start
```

```bash
npm run start:worker
```

```bash
npm run simulate -- --orders 200 --riders 100
```

Flags: `--restaurants`, `--customers`, `--capacity`, `--timeout`. Environment: `BASE_URL`, `PAYMENT_WEBHOOK_SECRET`, `EVAL_API_KEY`.

## API overview

All endpoints are under `/api`. Every error has the same shape:

```json
{ "success": false, "error": { "code": "OFFER_EXPIRED", "message": "Offer has expired" } }
```

| Endpoint                                                 | Who                                                   | Notes                                                                                                    |
| -------------------------------------------------------- | ----------------------------------------------------- | -------------------------------------------------------------------------------------------------------- |
| `POST /api/auth/register`, `POST /api/auth/login`        | public                                                | JWT access tokens                                                                                        |
| `POST /api/orders`                                       | customer                                              | optional `Idempotency-Key` (idempotent when sent)                                                        |
| `GET /api/orders/:id`                                    | owner customer, its restaurant, assigned rider, admin | includes `id`, `status`, `total`                                                                         |
| `POST /api/orders/:id/status`                            | restaurant / rider / customer / admin                 | state machine + role rules                                                                               |
| `GET /api/orders/:id/track`                              | owner customer / admin                                | SSE; supports `Last-Event-ID`                                                                            |
| `POST /api/riders/:id/location`                          | the rider                                             | D1 bounding box (Cloudflare) / Redis GEO (Node); offline after 60 s                                      |
| `GET /api/riders/:id/offers`                             | the rider                                             | `{"offers":[{"offer_id","order_id"}]}`                                                                   |
| `POST /api/riders/:id/offers/:offerId/accept` / `reject` | the rider                                             | row-locked, capacity-checked                                                                             |
| `POST /api/payments/webhook`                             | payment provider                                      | `X-Signature: t=…,v1=…`, idempotent by event id                                                          |
| `POST /api/support/ask`                                  | customer / admin                                      | grounded AI with backend tools                                                                           |
| `GET /api/support/delays`                                | admin                                                 | stored delay classifications                                                                             |
| `GET /api/restaurants`                                   | any signed-in user                                    | restaurant directory                                                                                     |
| `POST /api/eval/actors`                                  | eval harness                                          | only when `EVAL_MODE=true`                                                                               |
| `POST /api/eval/payments/:orderId/succeed`               | customer (own order) / admin                          | demo payment; only when `EVAL_MODE=true`. On Cloudflare: evaluator customers' own orders and admins only |

Full reference: [docs/api.md](docs/api.md), and the interactive version at `/docs`.

## Project layout

```
src/
  server.ts, worker.ts      process entry points (graceful shutdown)
  app.ts, routes.ts         Express app and route mounting
  config/                   env validation (Zod), logger
  database/                 Prisma client + transaction retry, Redis clients
  common/                   errors, validators, after-commit event bus,
                            metrics, shutdown, geo helpers
  middleware/               auth/RBAC, validation, rate limiting, errors
  modules/                  auth, users, customers, restaurants, orders,
                            payments, riders, dispatch, tracking, support,
                            eval, health
  queues/, workers/         BullMQ queues, outbox relay, workers, DLQ
  gateways/                 SSE gateway
  docs/openapi.ts           OpenAPI 3 specification
prisma/                     schema, migrations (CHECKs, partial indexes), seed
web/                        browser app (index.html + ES modules in assets/), build.mjs + vercel.json
render.yaml                 Render Blueprint: API, worker, Redis
scripts/simulate.ts         HTTP load simulation
tests/                      unit · integration · concurrency
cloudflare/                 Cloudflare Worker port (Hono, D1, Durable Object, Queue, Cron) and its workerd tests
docs/                       design documents and evaluation matrix
```

## Documentation

- [ARCHITECTURE.md](ARCHITECTURE.md): the live Cloudflare build: diagram, data model, trade-offs
- [docs/architecture.md](docs/architecture.md): processes, modules, data flow, failure handling
- [docs/dispatch-design.md](docs/dispatch-design.md): outbox, candidate selection, offers, expiry, batching and surge, recovery
- [docs/database-design.md](docs/database-design.md): schema, constraints, locking and indexes
- [docs/api.md](docs/api.md): endpoint reference, error codes, SSE events, webhook signing
- [docs/tomato-storefront.md](docs/tomato-storefront.md): the TOMATO web app, checkout pricing, Razorpay (test mode) setup, dashboards and test results
- [docs/deployment-cloudflare.md](docs/deployment-cloudflare.md): Cloudflare Workers + D1 + Durable Objects + Queues deployment, race prevention, free-tier limits
- [docs/deployment.md](docs/deployment.md): Vercel + Render + Neon + Redis deployment and its verification
- [docs/evaluation-matrix.md](docs/evaluation-matrix.md): each requirement and its test evidence (PASS / FAIL / NOT VERIFIED)
