# Database design

PostgreSQL 16, managed with Prisma (schema `prisma/schema.prisma`, migration `prisma/migrations/20261221000000_init`). Columns are `snake_case`; ids are UUIDs except the two append-only logs (`order_events`, `outbox_events`), which use `BIGSERIAL` so ids are ordered (used as SSE event ids and relay order).

The generated DDL is extended by hand with the constraints Prisma cannot express (CHECKs, partial unique indexes, partial indexes). `prisma migrate diff --exit-code` confirms the schema and migration are in sync.

## Entities

```
users 1─1 customers ──< orders >── restaurants 1─1 users
users 1─1 riders ──< delivery_offers >── orders
riders ──< rider_assignments >── orders           (offer_id unique)
orders 1─1 payments, orders ──< payment_events     (event id = provider id)
orders ──< order_items, order_events, delay_classifications
customers ──< idempotency_records (1─1 order)
outbox_events (aggregate_type, aggregate_id)
```

| Table | Purpose | Key columns |
|---|---|---|
| `users` | login identity | `email` unique, `password_hash` (bcrypt), `role` |
| `customers` / `restaurants` / `riders` | role profiles (actor ids in JWTs) | restaurant `lat,lng,prep_minutes,is_open`; rider `capacity, active_count, status, last_seen_at, last_lat/lng` |
| `orders` | the aggregate | `status`, `total`, `payment_status`, `dispatch_status`, `dispatch_attempts`, delivery point, `assigned_rider_id`, `batch_id`, per-stage timestamps |
| `order_items` | priced lines | `unit_price`, `quantity` |
| `payments` | one per order | `status`, `amount`, `succeeded_at` |
| `payment_events` | webhook deliveries | `id` = provider event id (**PK** → exactly-once), `status` PROCESSED/IGNORED/REJECTED, payload, signature timestamp |
| `delivery_offers` | 30 s offers | `status`, `expires_at` (database clock), `distance_km`, `score`, `attempt`, `batch_with_order_id`, `surge_level`, `response_reason` |
| `rider_assignments` | accepted offers | `status` ACTIVE/COMPLETED/CANCELLED, `offer_id` unique, `batch_id` |
| `order_events` | full order history | `BIGSERIAL id`, `type`, `from_status`, `to_status`, actor, payload |
| `idempotency_records` | order creation keys | unique `(customer_id, key)`, `request_hash`, `order_id` unique |
| `outbox_events` | transactional outbox | `status` PENDING/PUBLISHED/FAILED, `attempts`, `available_at`, `last_error` |
| `delay_classifications` | support delay analysis | `is_late`, `primary_reason`, `minutes_late`, `reasons` JSON |

## Invariants enforced by the database

| Invariant | Constraint |
|---|---|
| A rider never carries more than capacity | `riders_active_count_within_capacity CHECK (active_count <= capacity)`, `riders_active_count_non_negative`, `riders_capacity_positive` |
| At most one pending offer per order | `delivery_offers_one_pending_per_order` — `UNIQUE (order_id) WHERE status = 'PENDING'` |
| At most one active rider per order | `rider_assignments_one_active_per_order` — `UNIQUE (order_id) WHERE status = 'ACTIVE'` |
| One assignment per offer | `rider_assignments.offer_id` unique |
| No acceptance before payment | `CHECK (status IN ('PLACED','CANCELLED') OR payment_status = 'SUCCEEDED')` |
| No pickup/delivery without a rider | `CHECK (status NOT IN ('PICKED_UP','DELIVERED') OR assigned_rider_id IS NOT NULL)` |
| Each provider event applied once | `payment_events.id` primary key |
| One order per idempotency key | `UNIQUE (customer_id, key)`; `order_id` unique |
| Sane values | positive totals/amounts/quantities, non-negative prices, lat/lng ranges |

These are tested directly in `tests/integration/database-constraints.test.ts` by attempting the violating writes.

## Concurrency techniques

* **Row locks with a fixed order** — `SELECT … FOR UPDATE` on `orders`, then `delivery_offers`, then `riders`. Dispatch, acceptance, expiry, cancellation and delivery all follow it.
* **Conditional updates for capacity** — `UPDATE riders SET active_count = active_count + 1 WHERE id = $1 AND active_count < capacity RETURNING …`; zero rows means full. Release is the mirror with `active_count > 0`.
* **Database time for deadlines** — `expires_at = clock_timestamp() + make_interval(secs => ttl)` and every "is it expired?" check compares to `clock_timestamp()` inside the same transaction. No application clock is involved.
* **`ON CONFLICT DO NOTHING`** for webhook event ids, taken after locking the order row so duplicate deliveries serialise.
* **`FOR UPDATE SKIP LOCKED`** in the outbox relay so several relays never publish the same row concurrently and never block each other.
* **Retryable transactions** — `withTransaction` retries `40001` (serialization) and `40P01` (deadlock) with jittered backoff.
* **Unique violations as control flow** — the idempotency insert and the ACTIVE-assignment index turn "lost a race" into a deterministic outcome (replay the winner / `ORDER_ALREADY_ASSIGNED`).

## Indexes for hot paths

| Query | Index |
|---|---|
| READY orders still waiting for a rider (recovery, surge demand) | `orders_ready_unassigned_idx (ready_at) WHERE status='READY' AND assigned_rider_id IS NULL` |
| pending outbox rows | `outbox_events_pending_idx (available_at, id) WHERE status='PENDING'` |
| order history / SSE replay | `order_events (order_id, id)` |
| rider's live offers, offer expiry sweeps | `delivery_offers (rider_id, status)`, `(status, expires_at)` |
| lists by customer / restaurant / rider | `orders (customer_id, created_at)`, `(restaurant_id, status)`, `(assigned_rider_id, status)` |
| delay reporting | `delay_classifications (primary_reason, created_at)`, `(order_id, created_at)` |

## What lives in Redis instead

| Key | Type | Content |
|---|---|---|
| `tl:riders:geo` | GEO | rider positions for `GEOSEARCH` |
| `tl:riders:seen` | ZSET | last ping (Redis `TIME` ms) — online = seen within 60 s |
| `tl:rider:<id>:loc` | hash | last fix (lat, lng, ts, heading, speed) |
| `tl:rider:<id>:orders` | set | active orders receiving live location |
| `tl:track:<orderId>` | pub/sub channel | committed events, locations and ETAs for SSE gateways |
| `tl:order:<id>:eta` | string | last published ETA (change detection) |
| `tl:dispatch:retry:<id>`, `tl:dispatch:norider:<id>` | string | retry de-duplication and backoff counter |
| `tl:rl:<policy>:<key>:<window>` | string | rate-limit counters |
| `<QUEUE_PREFIX>:*` | BullMQ | dispatch, offer-expiry, maintenance, dead-letter queues |

High-frequency GPS pings never write PostgreSQL; only offline↔online transitions update `riders.status`, `last_seen_at` and the last position.
