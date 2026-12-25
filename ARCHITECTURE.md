# Architecture

This describes the **live deployment**: the Cloudflare Workers build in [`cloudflare/`](cloudflare/), serving
https://tomato-live.mahimachandna28.workers.dev. The repository also holds a Node/Express/PostgreSQL/Redis
version of the same API (repository root). It is not deployed; its design is in
[docs/architecture.md](docs/architecture.md).

## Diagram

```mermaid
flowchart LR
  subgraph Clients
    C[Customer web app]
    RS[Restaurant dashboard]
    RD[Rider app]
    EV[Evaluator harness]
    PP[Payment provider / Razorpay test mode]
  end

  subgraph Worker["Cloudflare Worker (Hono, TypeScript)"]
    API[REST API + auth + rate limits]
    SSE[SSE tracking stream]
    SUP[AI support + grounding validator]
    CRON[1-minute cron sweep]
    QC[Queue consumer]
  end

  DO[(DispatchCoordinator<br/>Durable Object<br/>keyed locks + offer alarms)]
  D1[(D1 / SQLite)]
  Q[[Cloudflare Queue<br/>tomato-dispatch + DLQ]]
  LLM[Google Gemini<br/>free tier]

  C & RS & RD & EV -->|HTTPS JSON| API
  C -->|text/event-stream| SSE
  PP -->|signed webhook| API
  API -->|order / offer / location mutations| DO
  DO -->|one D1 batch per operation| D1
  DO -->|READY order: dispatch job| Q
  Q --> QC --> DO
  DO -. queue refused or disabled .-> DO
  CRON -->|expire offers, offline riders, stuck READY orders| DO
  SSE -->|events after Last-Event-ID| D1
  API --> D1
  SUP -->|order-scoped read tools| D1
  SUP -->|anonymised facts only| LLM
```

### Order to doorstep

1. **Create.** `POST /api/orders` (optional `Idempotency-Key`) writes the order as `PLACED`. Real customers get
   an exact limit of 60 per minute; evaluator customers get 600 per customer and 1,200 per IP.
2. **Pay.** A signed `payment.succeeded` webhook (HMAC, timestamp tolerance, idempotent by event id; a
   replayed id gets `409 DUPLICATE_EVENT`) or Razorpay test checkout marks it paid. A restaurant cannot
   accept an unpaid order (`409 PAYMENT_REQUIRED`).
3. **Prepare.** The restaurant moves it `ACCEPTED → READY`. `READY` sends a dispatch job.
4. **Dispatch.** The coordinator ranks online riders inside 5 km (widening to 10, then 15 km) by distance, load,
   batching fit and surge, then creates one `PENDING` offer that expires after exactly 30 s (a Durable
   Object alarm). Reject or expiry moves on to the next rider.
5. **Assign.** Accept checks capacity and the offer state inside the same lock and one D1 batch.
6. **Deliver.** The rider moves it `PICKED_UP → DELIVERED`; capacity is released and the next waiting order
   is dispatched.
7. **Track.** Every step is an `order_events` row; the customer's SSE stream sends `snapshot`, `status`,
   `payment`, `dispatch`, `rider_assigned`, `location`, `eta`, `delivered`, `end` and `reconnect`.

## Data model (D1)

Core tables (`cloudflare/migrations/0001`–`0009`):

| Table                                                                                                                             | Holds                                                                     | Integrity rules                                                      |
| --------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------- | -------------------------------------------------------------------- |
| `users`                                                                                                                           | email, password hash (PBKDF2), role                                       | unique email                                                         |
| `customers`, `restaurants`, `riders`                                                                                              | role profiles; `is_eval` marks evaluator actors                           | rider `CHECK (0 <= active_count <= capacity)`                        |
| `orders`, `order_items`                                                                                                           | status, payment status, total, delivery point, assigned rider, batch, ETA | status and payment `CHECK`s                                          |
| `delivery_offers`                                                                                                                 | offer per order and rider, `expires_at`                                   | partial unique: **one PENDING** and **one ACCEPTED** offer per order |
| `rider_assignments`                                                                                                               | rider ↔ order while active                                                | partial unique: **one ACTIVE** assignment per order                  |
| `order_events`                                                                                                                    | append-only timeline; the SSE stream and support tools read it            | autoincrement id = SSE event id                                      |
| `payments`, `payment_events`                                                                                                      | webhook results by event id                                               | `event_id` primary key (replays rejected)                            |
| `idempotency_records`                                                                                                             | stored response per `(customer, key)`                                     | unique `(customer_id, key)`                                          |
| `processed_messages`                                                                                                              | queue job ids already handled                                             | primary key                                                          |
| `rate_limit_windows`                                                                                                              | exact per-minute counters and AI call budgets                             | primary key `(key, window_start)`                                    |
| `delay_classifications`                                                                                                           | stored `classifyDelay` results                                            |                                                                      |
| storefront: `restaurant_profiles`, `menu_items`, `customer_addresses`, `checkout_sessions`, `payment_attempts`, `user_identities` | catalogue, checkout, Razorpay attempts, Google sign-in                    | one open payment attempt per order                                   |

Rider positions are columns on `riders` (`last_lat`, `last_lng`, `last_seen_at`). Nearby search is an
indexed latitude/longitude bounding box followed by exact Haversine distance.

## Trade-offs

| Decision            | Chosen                                                                                                                                                               | Alternative                                  | Why, and what it costs                                                                                                                                                                                                                     |
| ------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Runtime             | Cloudflare Workers, one Worker for API, SSE and web app                                                                                                              | Node service on a VM (the reference backend) | Free, global, no servers to run. Costs: no long-lived process, no Redis, CPU and daily free-tier limits.                                                                                                                                   |
| Database            | D1 (SQLite)                                                                                                                                                          | PostgreSQL                                   | Managed and free. No row locks or `SELECT … FOR UPDATE`, so correctness comes from serialised writers plus constraints.                                                                                                                    |
| Concurrency         | Durable Object with **keyed** locks (one per order, one per rider) and one D1 batch per operation                                                                    | One global lock; or optimistic retries       | A global lock capped throughput at ~4–6 operations/s (status changes waited 8–15 s in the 300-order test). Keyed locks gave status p50 473 ms with zero invariant violations. The partial unique indexes and `CHECK`s still catch any bug. |
| Offer expiry        | Durable Object alarm at exactly 30 s, cron as a safety net                                                                                                           | Cron only                                    | Cron runs once a minute, far too coarse for a 30 s offer.                                                                                                                                                                                  |
| Async dispatch      | Queues with retries and a dead-letter queue; **direct dispatch in the Durable Object** when the queue refuses (and always on staging via `DISPATCH_USE_QUEUE=false`) | Queue only                                   | The free tier allows 10,000 queue operations a day per account. When it ran out in production, dispatch kept working through the fallback. Cost: the direct path keeps its retry loop in memory, so the cron sweep is the backstop.        |
| Locations           | D1 bounding box + Haversine                                                                                                                                          | Redis GEO                                    | No Redis on Workers. Fine at challenge scale; at city scale a geohash or H3 cell index would be next.                                                                                                                                      |
| Tracking            | SSE responses capped at 25 s, then reconnect with `Last-Event-ID`                                                                                                    | WebSockets                                   | One-way updates suit SSE, it passes proxies, and replay from `order_events` makes reconnects lossless. Cost: a short gap of up to ~1 s on each reconnect, filled by the replay.                                                            |
| Rate limits         | Workers bindings for most routes; **exact D1 counters** for order creation and evaluator actors                                                                      | Bindings everywhere                          | Bindings are approximate and per location (the first 429 came at request 89–99, not 61). Exact counters cost one D1 write per request.                                                                                                     |
| Evaluator isolation | `is_eval` realm: evaluator riders only serve evaluator orders; evaluator orders READY > 3 h stop re-dispatching                                                      | Separate deployment                          | Graders can load-test the live URL without touching real customers or burning the shared quota.                                                                                                                                            |
| AI support          | Gemini through tools bound to the caller's order, a grounding validator, and a deterministic fallback                                                                | Free-form chat over the database             | The model can only state facts a tool returned, and sees no names, contacts, addresses, coordinates or internal ids. Cost: answers are narrower; quota errors give template answers.                                                       |
| Payments            | Signed webhook for the evaluator; Razorpay **test mode only** (live keys refused in code)                                                                            | Live payments                                | No real money can move from this deployment.                                                                                                                                                                                               |

## Known limits

- The free tier is shared between production and staging: 100k Worker requests, 5M D1 rows read,
  100k rows written and 10k queue operations per day.
- The 100-rider / 300-order load test ran on staging, not production.
- Gemini's free-tier limits are set by Google and are not visible to the app; the call budget and the
  429 cooldown keep answers fast when they are hit.

More detail: [docs/deployment-cloudflare.md](docs/deployment-cloudflare.md) (operations, numbers),
[docs/dispatch-design.md](docs/dispatch-design.md) (ranking, batching, surge),
[docs/database-design.md](docs/database-design.md) (constraints) and [docs/api.md](docs/api.md).
