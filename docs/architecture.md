# Architecture

Tomato Live is a **modular monolith** with two process types built from one codebase and one Docker image:

| Process | Entry point | Responsibilities |
|---|---|---|
| **API** | `src/server.ts` | HTTP API, auth/RBAC, validation, order state machine, payment webhook, GPS ingestion, offer accept/reject, SSE tracking, support assistant, Swagger UI |
| **Worker** | `src/worker.ts` | Outbox relay, dispatch (BullMQ), offer expiry, maintenance sweeps (offline riders, stale offers, stuck orders), gauges |

Both are stateless and can be scaled horizontally. All shared state lives in PostgreSQL (authoritative business state) and Redis (live location, queues, pub/sub, rate limits).

```
                ┌───────────── clients ─────────────┐
                │ customers · restaurants · riders  │
                │ payment provider · admin · eval   │
                └───────┬─────────────────┬─────────┘
                   HTTPS│ JSON            │ SSE (text/event-stream)
                ┌───────▼─────────────────▼─────────┐
                │            API process (n)         │
                │ express · zod · jwt · rate limit   │
                │ orders · payments · riders · offers│
                │ tracking gateway · support (LLM)   │
                └──┬───────────┬───────────────┬─────┘
     row locks,    │           │ GEOADD/ZADD   │ SUBSCRIBE tl:track:<order>
     outbox rows   │           │ PUBLISH       │
           ┌───────▼──────┐ ┌──▼───────────────▼──┐
           │ PostgreSQL   │ │ Redis                │
           │ orders, offers│ │ GEO + last-seen ZSET │
           │ assignments, │ │ BullMQ queues        │
           │ events, outbox│ │ pub/sub, rate limits │
           └───────▲──────┘ └──▲───────────────────┘
                   │           │ jobs
                ┌──┴───────────┴─────────────────────┐
                │           Worker process (n)        │
                │ outbox relay → dispatch → offers    │
                │ expiry · maintenance · dead letters │
                └─────────────────────────────────────┘
```

## Source layout

```
src/
  app.ts, server.ts, worker.ts      composition roots
  config/                           env (zod-validated), pino logger
  common/                           errors, event bus, metrics, geo, validators, shutdown
  database/                         prisma client + transaction retry, redis clients
  middleware/                       auth (JWT/RBAC), validation, rate limit, request id, http logs
  modules/
    auth/ users/                    registration, login, tokens
    orders/                         state machine, idempotency, events + outbox, presenter
    payments/                       signature verification, webhook processing
    riders/                         Redis location store, capacity helpers
    dispatch/                       candidate selection, scoring, offers, expiry, recovery
    tracking/                       ETA engine, SSE controller, Redis fan-out
    support/                        tools, delay classifier, AI providers, grounding guard
    eval/                           evaluation actor hook
    health/                         /health /ready /metrics
  gateways/sse.gateway.ts           per-instance SSE connection registry
  queues/                           BullMQ queues, outbox relay
  workers/                          dispatch, expiry, maintenance workers, dead-letter handling
  docs/openapi.ts                   OpenAPI 3 spec (served at /docs)
```

## Request flow: from order to doorstep

1. **Place order** — `POST /api/orders` with `Idempotency-Key`. In one transaction: order + items + payment(PENDING) + idempotency record + `order.placed` event. A concurrent duplicate hits the unique `(customer_id, key)` index and replays the winner's order.
2. **Pay** — the provider calls `POST /api/payments/webhook`. The raw body is HMAC-verified before parsing. Under the order row lock the event id is inserted with `ON CONFLICT DO NOTHING`; the first delivery flips payment to `SUCCEEDED`, later ones are `409 DUPLICATE_EVENT`.
3. **Accept / prepare** — the restaurant moves the order `ACCEPTED` (only once paid; also enforced by a CHECK constraint) and then `READY`. The `READY` transaction writes an `order.ready` **outbox row**.
4. **Dispatch** — after commit the API kicks the outbox relay; the worker poller is the safety net. The relay claims rows with `FOR UPDATE SKIP LOCKED` and enqueues a BullMQ job with `jobId = outbox-<id>` (deduplicated). The dispatch worker finds the nearest eligible rider (Redis GEO → PostgreSQL verification) and creates a **30 s offer** (see [dispatch-design.md](dispatch-design.md)).
5. **Accept offer** — `POST /api/riders/:id/offers/:offerId/accept` runs one transaction that locks order → offer → rider, checks the deadline with the database clock, reserves capacity with a conditional update, and inserts the assignment (unique ACTIVE per order).
6. **Track** — the customer holds `GET /api/orders/:id/track` (SSE). Rider pings go to Redis and are published on `tl:track:<orderId>` to every API instance; order events are persisted first and published after commit, with their database id as the SSE `id:`.
7. **Deliver** — the rider marks `PICKED_UP` then `DELIVERED`; capacity is released in the same transaction, the order leaves the rider's active set, and location streaming stops.

## Consistency model

* **PostgreSQL is the source of truth** for orders, payments, offers, assignments and capacity. Every correctness rule is enforced by a transaction *and* backed by a constraint (CHECKs, partial unique indexes) so a bug in application code fails loudly instead of corrupting state.
* **Redis is an index and transport**: GEO positions, last-seen timestamps, queues, pub/sub, rate-limit counters. Losing Redis loses live positions and in-flight jobs, but never business state: the outbox and the maintenance sweep rebuild queue state from PostgreSQL.
* **After-commit events**: modules emit to an in-process event bus only after a transaction commits (`publishAfterCommit`), so SSE clients and the outbox kick never see uncommitted state.
* **Lock ordering** is always `order → offer → rider`, in dispatch, acceptance, expiry, cancellation and delivery, which rules out lock-order deadlocks between these paths; `withTransaction` still retries serialization failures and deadlocks (40001/40P01) with backoff.
* **One clock per decision**: offer expiry uses PostgreSQL `clock_timestamp()`; online/offline uses Redis `TIME`. API and worker clocks are never compared.

## Security

* JWT (HS256, issuer-checked, short-lived) with roles `customer`, `restaurant`, `rider`, `admin` and an actor id claim; RBAC per route plus ownership checks in services (customers see their orders, restaurants theirs, riders only orders offered/assigned to them).
* bcrypt password hashing; uniform-time login for unknown emails; admins cannot self-register.
* Webhook: constant-time HMAC comparison over the raw bytes, 5-minute timestamp tolerance, exactly-once event ids.
* Zod validation on every input; consistent error envelope `{"success":false,"error":{"code","message"}}`.
* Helmet headers, configurable CORS, request ids, Redis rate limiting, pino redaction of authorization headers, passwords and secrets.
* `EVAL_MODE` hooks are 404 unless enabled, optionally protected by `X-Eval-Key`.

## Observability

* Structured JSON logs (pino) with request ids; secrets redacted.
* Prometheus metrics at `/metrics` (API) and on the worker health port: webhook outcomes, dispatch latency (READY→offer, READY→assignment), offer outcomes, queue failures and dead letters, outbox publications, riders online, capacity utilisation, SSE connections, support answers by mode, rate-limit rejections.
* `/health` (liveness) and `/ready` (PostgreSQL + Redis) for orchestrators; the worker exposes its own `/health`.
* `ERROR_WEBHOOK_URL` forwards unexpected 5xx errors and dead-lettered jobs to an external error tracker.

## Graceful shutdown

On `SIGTERM`/`SIGINT` the API stops accepting connections, sends a `shutdown` event (`{"reconnect":true}`) to SSE clients and closes the streams, then closes queues, Redis and Prisma. The worker stops the outbox poller and lets BullMQ workers finish their current jobs before closing. A 25 s hard timeout guarantees exit; Compose gives 30 s (`stop_grace_period`). Anything interrupted is recovered: jobs are re-delivered by BullMQ (stalled-job detection), outbox rows stay `PENDING` until published, and the maintenance sweep re-dispatches READY orders that have no live offer.

## Support assistant

`POST /api/support/ask` runs a tool loop with an LLM (`AI_PROVIDER=anthropic` through the official SDK, default model `claude-opus-5-5`, or an OpenAI-compatible endpoint). The model can only call four backend tools, all scoped to the caller and the requested order. The final text passes a grounding check (no unknown ids, statuses or coordinates); otherwise, or with no provider, a deterministic answer is built from the same tool outputs. See [api.md](api.md#support).
