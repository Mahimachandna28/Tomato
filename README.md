# Tomato Live

A backend for food delivery dispatch and real-time order tracking. Customers place and pay for orders, restaurants prepare them, and a dispatch worker offers each READY order to the nearest eligible rider. Riders accept within 30 seconds and their GPS is streamed to the customer over Server-Sent Events with a live ETA. A support endpoint answers "where is my order?" with an LLM that can only use real backend data.

**Stack:** Node.js 22 · TypeScript · Express · PostgreSQL 16 + Prisma · Redis 7 (GEO, BullMQ, rate limiting) · JWT + bcrypt · Zod · SSE · Pino · Prometheus metrics · OpenAPI/Swagger · Vitest + Supertest · Docker Compose.

## Contents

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

The API also serves a browser app at **http://localhost:3000/**. It is plain ES modules in `web/`, with no build step and nothing loaded from other sites. One page covers all four roles; sign in with a one-click demo account (after `npm run db:seed`):

| Role | Screen | What you can do |
|---|---|---|
| Customer | `#/` | browse restaurants, search dishes, fill a cart, place an order (with an `Idempotency-Key`), pay, then track it live: map, rider GPS, ETA, timeline, event feed, and the support chat |
| Restaurant | `#/kitchen` | order board: accept paid orders, mark them ready, watch dispatch find a rider |
| Rider | `#/rider` | go online (the page sends simulated GPS every 5 s and drives toward the pickup or drop-off), get offers with a 30 s countdown, accept or decline, confirm pickup and delivery |
| Admin | `#/admin` | live counts, recent orders (click to track), online riders on a map, stored delay classifications, health |

To try the whole flow, open three browser windows (or one normal and two private ones): a rider who goes online, a customer who orders from **Spice Route** and pays, and **Spice Route**'s kitchen (`restaurant1@tomato.local`), which accepts the order and marks it ready.

Notes:

- **Payments in the web app** use `POST /api/eval/payments/:orderId/succeed`, which only exists when `EVAL_MODE=true`. The server builds a `payment.succeeded` event, signs it with `PAYMENT_WEBHOOK_SECRET` and runs it through the same verification and handler as the real webhook. Start the API with `EVAL_MODE=true` (for Compose: `EVAL_MODE=true docker compose up`). With it off, pay by sending a signed webhook.
- Menus are a fixed demo catalogue chosen per restaurant in the browser (`web/assets/menu.js`), because the API stores items on each order rather than in a menu table.
- Live tracking uses `EventSource` on `/api/orders/:id/track?access_token=…`, so it reconnects and replays missed events by itself.
- The page is served with a strict CSP (`script-src 'self'`, `connect-src 'self'`, no inline scripts or styles), and all API data is inserted as text, never as HTML.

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

| Variable | Default | Purpose |
|---|---|---|
| `DATABASE_URL`, `REDIS_URL` | local | PostgreSQL and Redis connections |
| `JWT_SECRET` | — | HS256 signing key (≥ 32 chars; required) |
| `PAYMENT_WEBHOOK_SECRET` | `whsec_aiopen_r2_test` | HMAC secret for `X-Signature` on `/api/payments/webhook` |
| `EVAL_MODE` | `false` | Enables `POST /api/eval/actors`; returns 404 when off |
| `EVAL_API_KEY` | empty | Optional extra guard for eval routes (`X-Eval-Key`) |
| `OFFER_TTL_SECONDS` | `30` | Offer lifetime (database clock) |
| `RIDER_OFFLINE_AFTER_SECONDS` | `60` | Riders without a ping for this long are offline |
| `BATCHING_ENABLED`, `SURGE_ENABLED` | `true` | Bonus dispatch features |
| `RATE_LIMIT_ENABLED` | `true` | Redis sliding-window rate limits |
| `AI_PROVIDER` | `none` | `none`, `anthropic` or `openai` (any OpenAI-compatible endpoint via `AI_BASE_URL`) |
| `AI_API_KEY`, `AI_MODEL` | empty | Provider credentials and model (Anthropic default: `claude-opus-5-5`) |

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

| Endpoint | Who | Notes |
|---|---|---|
| `POST /api/auth/register`, `POST /api/auth/login` | public | JWT access tokens |
| `POST /api/orders` | customer | requires `Idempotency-Key` |
| `GET /api/orders/:id` | owner customer, its restaurant, assigned rider, admin | includes `id`, `status`, `total` |
| `POST /api/orders/:id/status` | restaurant / rider / customer / admin | state machine + role rules |
| `GET /api/orders/:id/track` | owner customer / admin | SSE; supports `Last-Event-ID` |
| `POST /api/riders/:id/location` | the rider | Redis GEO; offline after 60 s |
| `GET /api/riders/:id/offers` | the rider | `{"offers":[{"offer_id","order_id"}]}` |
| `POST /api/riders/:id/offers/:offerId/accept` / `reject` | the rider | row-locked, capacity-checked |
| `POST /api/payments/webhook` | payment provider | `X-Signature: t=…,v1=…`, idempotent by event id |
| `POST /api/support/ask` | customer / admin | grounded AI with backend tools |
| `GET /api/support/delays` | admin | stored delay classifications |
| `GET /api/restaurants` | any signed-in user | restaurant directory |
| `POST /api/eval/actors` | eval harness | only when `EVAL_MODE=true` |
| `POST /api/eval/payments/:orderId/succeed` | customer (own order) / admin | demo payment; only when `EVAL_MODE=true` |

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

- [docs/architecture.md](docs/architecture.md): processes, modules, data flow, failure handling
- [docs/dispatch-design.md](docs/dispatch-design.md): outbox, candidate selection, offers, expiry, batching and surge, recovery
- [docs/database-design.md](docs/database-design.md): schema, constraints, locking and indexes
- [docs/api.md](docs/api.md): endpoint reference, error codes, SSE events, webhook signing
- [docs/deployment-cloudflare.md](docs/deployment-cloudflare.md): Cloudflare Workers + D1 + Durable Objects + Queues deployment, race prevention, free-tier limits
- [docs/deployment.md](docs/deployment.md): Vercel + Render + Neon + Redis deployment and its verification
- [docs/evaluation-matrix.md](docs/evaluation-matrix.md): each requirement and its test evidence (PASS / FAIL / NOT VERIFIED)
