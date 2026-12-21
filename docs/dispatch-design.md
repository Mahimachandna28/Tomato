# Dispatch design

Goal: every READY order gets exactly one rider, quickly, without ever exceeding a rider's capacity — under concurrent workers, duplicate jobs, crashes, and riders racing each other and the clock.

## Pipeline

```
READY (tx) ──writes──▶ outbox_events(order.ready)
                          │  after commit: kick relay   (+ worker poll every 250 ms)
                          ▼
              relay: SELECT … FOR UPDATE SKIP LOCKED
              queue.add(jobId = "outbox-<id>")  ← BullMQ dedupes by jobId
                          ▼
              dispatch worker: runDispatch(orderId)
                 1. order still READY, unassigned, no live offer?   (cheap pre-check)
                 2. candidates: Redis GEOSEARCH (5 → 10 → 15 km), online in last 60 s
                 3. verify in PostgreSQL: capacity, active_count, live pending offers
                 4. rank (distance, load, batching, surge)
                 5. tryCreateOffer for the best ≤5 candidates
                          ▼
              offer PENDING, expires_at = clock_timestamp() + 30 s
              expiry job scheduled (jobId "expire-<offerId>")
```

No dispatch work happens inside the HTTP request that marks an order READY: the request only commits the outbox row.

## Creating an offer (race-safe)

`tryCreateOffer` runs in one transaction:

1. `SELECT … FROM orders WHERE id = $1 FOR UPDATE` — one dispatcher per order at a time; re-check `READY` and unassigned.
2. Expire this order's overdue `PENDING` offers using `clock_timestamp()`.
3. If a live `PENDING` offer exists → return `offer_pending` (duplicate job / second worker becomes a no-op).
4. `SELECT … FROM riders WHERE id = $2 FOR UPDATE` and count the rider's live pending offers. If `active_count + pending >= capacity` → try the next candidate.
5. Insert the offer. The partial unique index `delivery_offers_one_pending_per_order` makes a second pending offer for the same order impossible even if every check above were wrong.

Pending offers count as tentative load, so a rider is never offered more orders than they could accept.

## Accepting an offer (race-safe)

`POST /api/riders/:id/offers/:offerId/accept`, one transaction, lock order `order → offer → rider`:

| Check | Outcome |
|---|---|
| offer not this rider's | `404 OFFER_NOT_FOUND` |
| already `ACCEPTED` by this rider | `200` (idempotent retry) |
| `expires_at <= clock_timestamp()` | offer marked `EXPIRED`, `410 OFFER_EXPIRED` (even if no expiry job has run) |
| offer `EXPIRED` (expiry job won the race) | `410 OFFER_EXPIRED` |
| offer otherwise not pending | `409 OFFER_NOT_PENDING` |
| order not READY / already has a rider | `409 ORDER_NOT_READY` / `ORDER_ALREADY_ASSIGNED` |
| `UPDATE riders SET active_count = active_count + 1 WHERE id = $1 AND active_count < capacity` affects 0 rows | `409 RIDER_AT_CAPACITY` |
| success | assignment `ACTIVE` (partial unique index: one ACTIVE per order), order `assigned_rider_id`, event `rider.assigned` |

Capacity is released with the mirror conditional update (`active_count > 0`) when the order is `DELIVERED` or `CANCELLED`. The CHECK `0 <= active_count <= capacity` is the last line of defence.

## Expiry, rejection, retry

* **Expiry job** (`expire-<offerId>`, delayed to the deadline): locks order → offer, and if still `PENDING` and overdue by the database clock marks it `EXPIRED` and enqueues the next dispatch. If the job fires early (clock skew) it re-delays itself.
* **Rejection** closes the offer and re-dispatches immediately.
* **Cooldown**: riders who were offered this order in the last 120 s are skipped, so the order moves on to the next-nearest rider.
* **No candidates**: the order is marked `NO_RIDER` and retried with **exponential backoff with jitter** (1 s → 15 s cap). A Redis `SET NX` guard keeps at most one scheduled retry per order.
* **Job failures** (DB/Redis blips) are retried by BullMQ: 5 attempts, exponential backoff from 500 ms. A job that exhausts its retries is copied to the **dead-letter queue** with payload and error, counted in metrics, and reported.

## Riders going offline

Pings write Redis `GEOADD tl:riders:geo` and `ZADD tl:riders:seen <redis-ms>` atomically (Lua). Dispatch only considers riders seen in the last 60 s, so a silent rider is excluded immediately, without waiting for a sweep. The maintenance sweep (every `MAINTENANCE_INTERVAL_MS`, 5 s by default) removes riders silent for more than 60 s from the GEO index, marks them `OFFLINE` in PostgreSQL, cancels their pending offers (`rider_offline`) and re-dispatches those orders. PostgreSQL is written only on offline→online transitions, not on every ping.

## Crash recovery

| Failure | Recovery |
|---|---|
| API crashes after commit, before enqueue | outbox row stays `PENDING`; the worker poller publishes it |
| Relay crashes after `queue.add`, before marking published | republish uses the same `jobId` → BullMQ ignores the duplicate |
| Worker crashes mid-job | BullMQ stalled-job detection re-delivers; `runDispatch` is idempotent |
| Expiry job lost (Redis flush) | maintenance `expireOverdueOffers` expires overdue offers by the database clock |
| READY order with no job and no offer | maintenance `recoverStuckOrders` re-enqueues it (15 s-bucketed job ids, skipped while a retry is scheduled) |

## Ranking

Scores are in km-equivalents (lower is better); ties break on lighter load, then rider id (deterministic). Ranking only affects *who* is asked — never correctness.

| Rider state | Score |
|---|---|
| idle | `distance_to_restaurant` |
| carrying 1 order, **batch-compatible** | `detour × 0.75 + distance × 0.1` (`× 0.25` during surge) |
| carrying orders, not batchable | `distance + 0.4 × active_count + 2` (`0.1 ×` during surge) |
| no free slot (`active + pending >= capacity`) | excluded |

### Batching (bonus)

A new order B may ride with the rider's single carried order A when **all** hold:

* A is `READY` (not yet picked up), not already batched, assigned less than `BATCH_MAX_WAIT_SECONDS` (300 s) ago;
* pickups within `BATCH_MAX_PICKUP_DISTANCE_KM` (0.5 km);
* drop-offs within `BATCH_MAX_DROP_DISTANCE_KM` (3 km);
* detour `= (A.pickup → B.pickup → best drop order) − (A.pickup → A.drop)` ≤ `BATCH_MAX_DETOUR_KM` (3 km);
* the rider has capacity (`capacity ≥ 2`; the normal capacity checks apply).

The offer stores `batch_with_order_id`. At acceptance the partner is re-validated under the same transaction (still READY, still ACTIVE for this rider, still unbatched); if it is, both orders and assignments get the same `batch_id`, otherwise the order is assigned normally. Batched orders are picked up and delivered as two normal orders, and capacity is counted per order.

### Surge-aware dispatch (bonus)

For each dispatch run: `demand` = READY, unassigned orders whose restaurant lies within the search radius; `supply` = nearby online riders with a free slot. `ratio = demand / max(1, supply)`. When `ratio ≥ SURGE_RATIO_THRESHOLD` (1.5): batch-compatible riders are strongly preferred (keeping idle riders free for other orders) and the load penalty shrinks. The ratio is stored on each offer (`surge_level`) and flagged in the `dispatch.offer_created` event.

## Measured behaviour

From the test suite and the simulation (local PostgreSQL 16, Redis 7):

* `tests/concurrency/load.test.ts` — 100 riders, 300 orders, 10 % of riders ignore offers (2 s TTL), every accept sent twice: all 300 delivered, ~100–150 offers expired and re-dispatched, 0 invariant violations checked on every tick (capacity, one active assignment, one pending offer, rider consistency).
* `npm run simulate` — 200 orders, 100 moving riders over real HTTP: 200/200 delivered, READY→assigned p50 0.64 s / p95 1.02 s, 0 violations (see [evaluation-matrix.md](evaluation-matrix.md)).
