# API reference

Interactive documentation: **`/docs`** (Swagger UI); machine-readable spec: **`/openapi.json`**.

* Base URL: `http://localhost:3000`
* Auth: `Authorization: Bearer <JWT>` (SSE also accepts `?access_token=`).
* Bodies are JSON; amounts are integer currency units (INR); coordinates are decimal degrees.
* Every error: `{"success": false, "error": {"code": "…", "message": "…"}}` (sometimes with `details`).

## Roles

| Role | Can |
|---|---|
| `customer` | place/cancel own orders, view/track own orders, ask support about own orders |
| `restaurant` | accept, prepare (READY), hand over (PICKED_UP), cancel its own orders |
| `rider` | send own GPS, see/accept/reject own offers, PICKED_UP/DELIVERED assigned orders |
| `admin` | read everything, cancel until pickup, nearby riders, delay reports, support for any order |

## Endpoints

| Method & path | Who | Purpose |
|---|---|---|
| `POST /api/auth/register` | public | register customer/restaurant/rider → `{token, user}` |
| `POST /api/auth/login` | public | `{email, password}` → `{token, token_type, expires_in, user}` |
| `GET /api/auth/me` | any | current user |
| `POST /api/orders` | customer | create order (optional `Idempotency-Key`) |
| `GET /api/orders` | any | orders visible to caller (`?status=&limit=`) |
| `GET /api/orders/:id` | owner/restaurant/rider/admin | order JSON (`id`, `status`, `total`, …) |
| `POST /api/orders/:id/status` | per state machine | `{status, reason?}` |
| `GET /api/orders/:id/eta` | as above | ETA estimate |
| `GET /api/orders/:id/track` | owner customer / admin | **SSE** live tracking |
| `POST /api/payments/webhook` | provider (signed) | `payment.succeeded` |
| `POST /api/riders/:id/location` | rider self | GPS ping |
| `GET /api/riders/:id/offers` | rider self / admin | `{"offers":[{"offer_id","order_id",…}]}` |
| `POST /api/riders/:id/offers/:offerId/accept` | rider self | accept offer |
| `POST /api/riders/:id/offers/:offerId/reject` | rider self | reject offer |
| `GET /api/riders/:id` | rider self / admin | capacity, load, online, last fix |
| `GET /api/riders/nearby?lat=&lng=&radius_km=` | admin | online riders near a point |
| `POST /api/support/ask` | customer / admin | grounded support answer |
| `GET /api/support/delays` | admin | stored delay classifications |
| `GET /api/restaurants` | any | restaurant directory (`{"restaurants":[…]}`) |
| `POST /api/eval/actors` | eval (EVAL_MODE) | bulk test actors with JWTs |
| `POST /api/eval/payments/:orderId/succeed` | customer owner / admin (EVAL_MODE) | demo payment provider for the web app |
| `GET /health`, `/ready`, `/metrics` | public | liveness, readiness, Prometheus |
| `GET /`, `/assets/*` | public | web app (static) |

## Orders

### Create — `POST /api/orders`

```http
POST /api/orders
Authorization: Bearer <customer token>
Idempotency-Key: 6f1d2c1e-checkout-42
Content-Type: application/json

{"restaurant_id":"<uuid>","items":[{"name":"Thali","unit_price":250,"quantity":2}],"delivery":{"lat":28.62,"lng":77.21}}
```

`201` → the order JSON. Either `items` (priced) or `total` must be given; if both, they must agree. `delivery` defaults to the customer's saved location. Common aliases (`restaurantId`, `price`, `qty`, top-level `lat/lng`, …) are accepted.

Idempotency (scope: customer + key). The `Idempotency-Key` header is optional:

| Situation | Result |
|---|---|
| first request | `201`, order created |
| same key, same body (retry, or concurrent duplicate) | `201`, **same** order, header `Idempotent-Replayed: true` |
| same key, different body | `422 IDEMPOTENCY_KEY_REUSED` |
| no key (header absent or blank) | `201`, a new order every time (no de-duplication) |
| invalid key (over 255 characters or non-printable) | `400 IDEMPOTENCY_KEY_INVALID` |

### Order JSON

```json
{
  "id": "…", "status": "READY", "total": 500, "currency": "INR",
  "customer_id": "…", "restaurant_id": "…", "restaurant": {"id": "…", "name": "…", "lat": 28.61, "lng": 77.2},
  "payment_status": "SUCCEEDED", "dispatch_status": "OFFERED",
  "rider_id": null, "rider": null, "batch_id": null,
  "items": [{"name": "Thali", "unit_price": 250, "quantity": 2}],
  "delivery": {"lat": 28.62, "lng": 77.21, "address": null},
  "timestamps": {"created_at": "…", "paid_at": "…", "accepted_at": "…", "ready_at": "…",
                 "assigned_at": null, "picked_up_at": null, "delivered_at": null, "cancelled_at": null}
}
```

### Status — `POST /api/orders/:id/status`

```
PLACED ──(paid; restaurant)──▶ ACCEPTED ──(restaurant)──▶ READY ──(assigned rider / restaurant)──▶ PICKED_UP ──(rider)──▶ DELIVERED
   │                              │                        │                                        │
   └──────────────── CANCELLED ◀──┴────────────────────────┴────────────────────────────────────────┘ (admin only after READY)
```

| Transition | Allowed actor | Notes |
|---|---|---|
| → `ACCEPTED` | restaurant (own), admin | `409 PAYMENT_REQUIRED` until the webhook succeeded |
| → `READY` | restaurant, admin | writes `order.ready` to the outbox → dispatch |
| → `PICKED_UP` | assigned rider, restaurant, admin | `409 RIDER_NOT_ASSIGNED` without a rider |
| → `DELIVERED` | assigned rider, admin | releases capacity; live location stops |
| → `CANCELLED` | customer: from `PLACED`; restaurant: `PLACED`/`ACCEPTED`; admin: up to `PICKED_UP` | `409 CANCELLATION_NOT_ALLOWED` otherwise; cancels pending offers, releases capacity |

Skipping or moving backwards → `409 INVALID_STATUS_TRANSITION`. Re-sending the current status is a no-op `200`. Every change is appended to `order_events`.

## Payments — `POST /api/payments/webhook`

```http
POST /api/payments/webhook
X-Signature: t=1766300000,v1=5f2c…(hex)
Content-Type: application/json

{"id":"evt_123","type":"payment.succeeded","data":{"order_id":"<uuid>","amount":500}}
```

`v1 = hex(HMAC_SHA256(PAYMENT_WEBHOOK_SECRET, "<t>.<raw body>"))`, computed over the **exact raw bytes**. Example (bash):

```bash
BODY='{"id":"evt_123","type":"payment.succeeded","data":{"order_id":"ORDER_ID","amount":500}}'
T=$(date +%s); SIG=$(printf '%s' "$T.$BODY" | openssl dgst -sha256 -hmac "$PAYMENT_WEBHOOK_SECRET" -hex | sed 's/^.* //')
curl -sX POST localhost:3000/api/payments/webhook -H "X-Signature: t=$T,v1=$SIG" -H 'Content-Type: application/json' --data "$BODY"
```

| Case | Response |
|---|---|
| valid, first delivery | `200 {"received":true,"event_id","status":"processed","order_id","payment_status":"SUCCEEDED",…}` |
| same event id again (sequential or concurrent) | `409 DUPLICATE_EVENT` (state changed exactly once) |
| different event id, order already paid | `200 … "status":"ignored"` |
| missing/malformed/wrong signature, timestamp older than 300 s | `401` (`SIGNATURE_MISSING`, `SIGNATURE_MALFORMED`, `INVALID_SIGNATURE`, `TIMESTAMP_OUT_OF_TOLERANCE`) |
| unknown order / amount ≠ total | `404 ORDER_NOT_FOUND` / `422 AMOUNT_MISMATCH` |

## Riders and offers

* `POST /api/riders/:id/location` `{"lat","lng","heading?","speed?"}` → `{"rider_id","lat","lng","online":true,"recorded_at"}`. A rider with no ping for **60 s** is offline and receives no offers.
* `GET /api/riders/:id/offers` → `{"offers":[{"offer_id","order_id","status":"PENDING","expires_at","expires_in_ms","distance_km","total","batch_with_order_id","pickup":{…},"dropoff":{…}}]}` (only live offers).
* `POST …/offers/:offerId/accept` → `200 {"offer_id","order_id","status":"ACCEPTED","assignment_id","rider_id","batch_id","order":{…}}`. Errors: `404 OFFER_NOT_FOUND`, `410 OFFER_EXPIRED`, `409 OFFER_NOT_PENDING | ORDER_ALREADY_ASSIGNED | ORDER_NOT_READY | RIDER_AT_CAPACITY`. Accepting the same offer again returns `200`.
* `POST …/offers/:offerId/reject` `{"reason?"}` → order goes to the next rider.

## Tracking — `GET /api/orders/:id/track` (SSE)

```bash
curl -N -H "Authorization: Bearer $TOKEN" localhost:3000/api/orders/$ORDER/track
# browsers: new EventSource(`/api/orders/${id}/track?access_token=${token}`)
```

| Event | `id:` | Data |
|---|---|---|
| `snapshot` | latest event id | full order, ETA, last rider position (if active) |
| `status`, `payment`, `dispatch`, `rider_assigned`, `delivered` | order-event id | `{event_id, order_id, type, status, from_status, payload, at}` |
| `location` | — | `{order_id, rider_id, lat, lng, recorded_at}` — only while assigned and not delivered |
| `eta` | — | ETA object (on status changes, and when it moves by ≥ 15 s) |
| `end` | — | sent when the order is terminal, then the stream closes |
| `shutdown` | — | server is restarting; reconnect |
| `: ping` | — | heartbeat comment every `SSE_HEARTBEAT_MS` (15 s) |

Reconnect with `Last-Event-ID: <id>`: events after that id are replayed from `order_events` before live events resume (no gaps, no duplicates). If the order is already terminal and nothing newer exists, the server answers `204`. Disconnects unsubscribe and clear timers. Headers: `Content-Type: text/event-stream`, `Cache-Control: no-cache, no-transform`, `X-Accel-Buffering: no`.

### ETA

`GET /api/orders/:id/eta` → `{"eta_seconds","eta_at","remaining_km","stage","confidence","components":{…},"disclaimer"}`. Model: haversine distance × `ROAD_DISTANCE_FACTOR` (1.3) ÷ `RIDER_SPEED_KMPH` (20), plus remaining prep time, handover and (before assignment) an assignment wait and approach leg. Stale GPS (> 60 s) lowers confidence. It is an estimate: no traffic or routing data.

## Support

`POST /api/support/ask` `{"question": "Why is my order late?", "order_id": "<uuid>"}` (customers may omit `order_id` → latest order).

```json
{
  "order_id": "…",
  "answer": "Your order from Spice Route is ready at the restaurant. It is running behind: No rider has been assigned after 12.4 min. Estimated arrival in about 18 minutes (an estimate, not a guarantee).",
  "mode": "fallback", "provider": null, "model": null, "grounded": true,
  "fallback_reason": "provider_disabled",
  "tools_used": [{"name": "getCustomerOrder", "ok": true}, {"name": "classifyDelay", "ok": true}],
  "delay_classification": {"id": "…", "is_late": true, "primary_reason": "RIDER_ASSIGNMENT_DELAY", "minutes_late": 0, "reasons": […]}
}
```

* Tools: `getCustomerOrder(orderId, customerId)`, `getLatestRiderLocation(orderId, customerId)`, `getOrderTimeline(orderId, customerId)`, `classifyDelay(orderId)`. They read PostgreSQL/Redis and are bound to the authenticated customer and the requested order; any other id returns `ORDER_NOT_FOUND`.
* `mode: "ai"` — the model's answer passed the grounding check (only ids, statuses and coordinates that appear in tool results).
* `mode: "fallback"`: there is no provider, the provider failed, or the grounding check failed. The answer is then composed deterministically from tool output, and `fallback_reason` says which case applied:
  * `provider_disabled`: no provider is configured.
  * Provider failures:
    * `provider_timeout`: a single request, or the whole conversation, ran over time. The Cloudflare Worker limits the whole conversation to twice `AI_TIMEOUT_MS`.
    * `provider_rate_limited`: the provider answered HTTP 429 (free-tier quota). This starts a cooldown (below).
    * `provider_unavailable`: HTTP 5xx, or the provider could not be reached.
    * `provider_rejected`: any other 4xx, for example a bad key or an unknown model.
    * `provider_invalid_response`: the response could not be used.
    * `provider_refusal` and `provider_truncated`: the model refused, or its answer was cut off.
    * `tool_call_limit` and `turn_limit`: the model made too many tool calls or conversation turns.
  * Free-tier protection (Cloudflare Worker; the provider is not called):
    * `ai_quota_cooldown`: a recent 429 is still cooling down.
    * `ai_budget_exhausted`: the model-call budget for this minute or provider day is used up.
  * Grounding failures, `grounding_<rule>`: `no_successful_tool_call`, `empty_answer`, `answer_too_long`, `unknown_identifier`, `unsupported_status`, `unsupported_coordinate` or `unsupported_amount`. The Node service reports `provider_error` for all provider failures.
* `classifyDelay` results are stored in `delay_classifications`; admins can list them at `GET /api/support/delays`.

Configuration:
- `AI_PROVIDER=gemini` (Cloudflare Worker only): Google Gemini through its OpenAI-compatible endpoint `https://generativelanguage.googleapis.com/v1beta/openai`. Set `AI_MODEL` (default `gemini-3.5-flash-lite`), with the key in the Worker secret `AI_API_KEY`.
- `AI_PROVIDER=anthropic`: the official SDK. `AI_MODEL` defaults to `claude-opus-5-5`. The key comes from `AI_API_KEY` or `ANTHROPIC_API_KEY`.
- `AI_PROVIDER=openai`: set `AI_API_KEY` and `AI_MODEL`. `AI_BASE_URL` is optional, for compatible endpoints.

What the model receives (Cloudflare Worker), designed for a free API tier where prompts may be reviewed by the provider:
- the system rules;
- fixed references instead of ids: `current-order` and `current-customer` (the tools map them back on the server; any other id is refused);
- the question, at most 500 characters, after masking: this order's customer name, email, phone and delivery address and the rider's name, then anything that looks like an email, link, phone or long number, UUID, "my name is …", an address phrase or a house/flat/street pattern;
- trimmed tool results: status, payment and dispatch status, items, totals, timestamps (with local times) and the ETA, the restaurant name, rider distance/age/direction, the timeline and the delay classification. Every `id`/`*_id` field is removed and any UUID is masked. Only **whether** a rider is assigned and a cancel reason was recorded.

It never receives coordinates, internal IDs, the customer's name, contact details or delivery address, or the rider's name. The masking of free text is pattern-based: a third party's name typed into the question cannot always be recognised.

Free-tier quota protection (Cloudflare Worker; counters in D1, shared by all isolates):
- `AI_MAX_CALLS_PER_MINUTE` (default 10) and `AI_MAX_CALLS_PER_DAY` (default 400, per Pacific day, when Gemini's free quota resets). Each model call is counted before it is made; a call over the budget is not made and the answer falls back (`ai_budget_exhausted`).
- A 429 is never retried. It starts a cooldown from the provider's hint (`Retry-After`, or Google's `RetryInfo.retryDelay`), 60 s without one, and 1 hour for a per-day quota. Until then, answers come from the deterministic engine at once (`ai_quota_cooldown`).
- One 503 is retried once; all other failures fall back immediately. The grounding check also rejects money amounts that are not in the order (`grounding_unsupported_amount`).

## Evaluation hook — `POST /api/eval/actors`

Only when `EVAL_MODE=true` (otherwise `404 ROUTE_NOT_FOUND`); if `EVAL_API_KEY` is set, send `X-Eval-Key`.

```json
// request
{"riders": 100, "restaurants": 10, "customers": 50, "near": {"lat": 28.6139, "lng": 77.209}, "rider_capacity": 2}
// 201 response
{"riders": [{"id": "…", "token": "…", "capacity": 2}], "restaurants": [{"id": "…", "token": "…"}], "customers": [{"id": "…", "token": "…"}]}
```

Actors are real rows created in one transaction; tokens are normal JWTs (TTL `EVAL_TOKEN_TTL`). Riders are put online in Redis GEO within ~1.5 km of `near`, restaurants within ~1 km, customers (default delivery points) within ~3 km. Limits: riders ≤ 1000, restaurants ≤ 500, customers ≤ 1000, capacity 1–10; at least one actor.

## Demo payments — `POST /api/eval/payments/:orderId/succeed`

Only when `EVAL_MODE=true` (otherwise `404 ROUTE_NOT_FOUND`). The customer who owns the order (or an admin) calls it with no body. The server acts as the payment provider: it builds `{"id":"evt_demo_<uuid>","type":"payment.succeeded","data":{"order_id","amount":<order total>}}`, signs it with `PAYMENT_WEBHOOK_SECRET`, verifies the signature and passes it to the same handler as `POST /api/payments/webhook`. The event is recorded in `payment_events` like any other.

```json
{"event_id": "evt_demo_…", "status": "processed", "payment_status": "SUCCEEDED", "order_status": "PLACED"}
```

Calling it again for a paid order returns `{"status": "ignored", …}`. Errors: `401`, `403 FORBIDDEN_OWNERSHIP`, `404 ORDER_NOT_FOUND`.

## Rate limits

Redis sliding window per minute (headers `RateLimit-Limit`, `RateLimit-Remaining`, `RateLimit-Reset`; `429 RATE_LIMITED` with `Retry-After`):

| Policy | Key | Default |
|---|---|---|
| general `/api/*` | IP | 1200 |
| login/register | IP | 20 |
| order creation | customer | 60 |
| order creation, evaluator customers (Worker only) | customer / IP | 600 / 1200 |
| GPS pings | rider | 120 |
| support | user | 20 |
| payment webhook | IP | 6000 |

Disable with `RATE_LIMIT_ENABLED=false`.

Cloudflare Worker: the same policies use Workers rate-limit bindings (fixed 60 s windows), except `POST /api/eval/actors` and `POST /api/orders`, which use atomic D1 counters and are exact. `POST /api/eval/actors` allows exactly 60 calls per minute per IP. `POST /api/orders` allows exactly 60 a minute per real customer (the 61st gets 429 `order_create`); evaluator customers (created by `POST /api/eval/actors`) have separate counters, 600 a minute per customer and 1,200 a minute per IP, so load tests are not cut off at 60. The 429 body (`RATE_LIMITED`, `details.policy`, `details.limit`) and `Retry-After: 60` are the same.

## Error codes

| HTTP | Codes |
|---|---|
| 400 | `VALIDATION_ERROR`, `INVALID_JSON`, `IDEMPOTENCY_KEY_REQUIRED` |
| 401 | `UNAUTHORIZED`, `INVALID_TOKEN`, `TOKEN_EXPIRED`, `INVALID_CREDENTIALS`, `SIGNATURE_*`, `INVALID_SIGNATURE`, `TIMESTAMP_OUT_OF_TOLERANCE`, `EVAL_KEY_INVALID` |
| 403 | `FORBIDDEN`, `FORBIDDEN_OWNERSHIP` |
| 404 | `ROUTE_NOT_FOUND`, `ORDER_NOT_FOUND`, `RESTAURANT_NOT_FOUND`, `RIDER_NOT_FOUND`, `OFFER_NOT_FOUND` |
| 409 | `INVALID_STATUS_TRANSITION`, `PAYMENT_REQUIRED`, `CANCELLATION_NOT_ALLOWED`, `RIDER_NOT_ASSIGNED`, `DUPLICATE_EVENT`, `EMAIL_TAKEN`, `OFFER_NOT_PENDING`, `ORDER_ALREADY_ASSIGNED`, `ORDER_NOT_READY`, `RIDER_AT_CAPACITY` |
| 410 | `OFFER_EXPIRED` |
| 422 | `IDEMPOTENCY_KEY_REUSED`, `AMOUNT_MISMATCH` |
| 429 | `RATE_LIMITED` |
| 500/503 | `INTERNAL_ERROR`, `SERVICE_UNAVAILABLE` |
