# Tomato Live — evaluation readiness audit (Cloudflare deployment)

Audit date: 2026-12-22 (UTC). Every result below links to a test, script or
measurement that was actually run; nothing is inferred from the README.

| | URL |
|---|---|
| Frontend (production) | https://tomato-live.mahimachandna28.workers.dev |
| Backend API (production, same origin) | https://tomato-live.mahimachandna28.workers.dev/api |
| OpenAPI / Swagger | https://tomato-live.mahimachandna28.workers.dev/docs |
| Staging (load and concurrency tests only) | https://tomato-live-staging.mahimachandna28.workers.dev |

Staging is a separate Worker with its own D1 database, queues, Durable Object
namespace and rate-limit counters (`wrangler deploy --env staging`). No load
or concurrency test touched production data.

## Score

| Evaluation area | Maximum points | Result | Evidence |
|---|---:|---|---|
| API design and auth | 10 | PASS (10) | 60/60 Worker tests incl. expired/forged/wrong-issuer tokens; 50/50 read-only production checks |
| State machine and idempotency | 15 | PASS (15) | Worker tests; staging load: 16/16 idempotent retries returned the same order, 0 mismatches |
| Location store | 10 | PASS (10) | Worker tests; production: invalid coordinates 400, nearest-rider p50 98 ms; staging: 2,747 location writes p50 109 ms |
| Dispatch concurrency | 20 | PASS (20) | Staging load 100 riders / 300 orders: 0 double assignments, 0 capacity violations, 17/17 late accepts refused |
| Realtime tracking and ETA | 15 | PASS (15) | Worker tests; 10 concurrent SSE streams under load, every event in order across reconnects |
| Payment webhook | 10 | PASS (10) | 6 malicious webhooks refused on production; 34 duplicate events handled idempotently under load |
| AI support | 10 | PASS (10) | Samples below; grounding and fallback tests |
| Engineering | 10 | PASS (10) | 60 Worker + 188 Node tests, typecheck, lint, migrations, no leaked secrets; fixed build live on production and re-verified |
| **Total** | **100** | **100** | |
| Bonus | +30 | VERIFIED: rate limiting, batching, surge | Worker tests (and rate-limit bindings deployed on staging) |

Bonus points are claimed only for features demonstrated on the Cloudflare
code path (tests in `cloudflare/test`), not for the Node backend alone.

## Failures found and fixed during the audit

Each fix has a regression test and was re-run (Worker suite: 60/60, three
consecutive runs stable).

| # | Failure | Root cause | Files | Regression test / re-run |
|---|---|---|---|---|
| 1 | Under concurrent load, coordinator calls (status changes, accepts, payments) took **8–15 s** on real Cloudflare; a 300-order run could not finish | One global lock held across every D1 round trip (≈30–40 ms each, 4–9 per operation) capped the coordinator at ~4–6 operations/s | `cloudflare/src/dispatch/keyed-lock.ts` (new), `coordinator.ts`, `operations.ts` | `test/keyed-lock.test.ts` (ordering, disjoint keys concurrent, exclusive barrier, release on failure); staging: status p50 8,066 → 473 ms, accept 9,239 → 459 ms |
| 2 | READY → first offer p50 **13.8 s** in the local load test | Queue consumer handled one message at a time | `cloudflare/src/index.ts` | `test/audit.test.ts` (duplicate messages in a concurrent batch → one offer per order); local p50 13.8 → 0.64 s |
| 3 | A rider silent for > 60 s could still accept a pending offer if the per-minute sweep had not run yet | Accept checked capacity but not liveness | `cloudflare/src/dispatch/operations.ts` | `test/audit.test.ts` (409 RIDER_OFFLINE, offer cancelled, order re-offered to the next rider) |
| 4 | Rate limiting (bonus) existed only in the Node backend | Not ported | `cloudflare/src/http/rate-limit.ts` (new), `app.ts`, `wrangler.jsonc` | `test/audit.test.ts` (login 20/min per IP → 429 RATE_LIMITED + Retry-After; location 120/min per rider) |
| 5 | Batching and surge (bonus) had no tests on the Cloudflare code path | Tests only in the Node suite | `cloudflare/test/bonus.test.ts` (new) | 5 tests pass |
| 6 | Missing tests: expired / foreign-secret / wrong-issuer tokens, heartbeat, ETA change, ordered ids, nearest-first + stale exclusion | Gaps in the suite | `cloudflare/test/audit.test.ts`, `tracking.test.ts` | pass |

The coordinator was also renamed (`global-enam`, `locationHint: 'enam'`) so
it is created next to the D1 primary; a replaced instance ignores its
leftover alarm (`test/audit.test.ts`, "coordinator placement"). `/ready`
now reports one D1 round trip from the Worker and from the coordinator.

## 1. API design and authentication

Production (`cloudflare/scripts/audit-readonly.mjs`, 50/50 PASS):

| Request | Result |
|---|---|
| no token | 401 UNAUTHORIZED |
| `not.a.jwt` | 401 INVALID_TOKEN |
| `alg: none` token claiming admin | 401 INVALID_TOKEN |
| HS256 token signed with a guessed secret | 401 INVALID_TOKEN |
| real customer token with payload edited to `role: admin` | 401 INVALID_TOKEN |
| token without `Bearer` | 401 |
| wrong password | 401 INVALID_CREDENTIALS |
| customer → rider offers | 403 FORBIDDEN_ROLE |
| rider → POST /api/orders | 403 FORBIDDEN_ROLE |
| customer → admin nearby riders; restaurant → rider location; rider → support | 403 |
| rider1 → another rider's location | 403 FORBIDDEN_OWNERSHIP |
| customer2 → customer1's order / tracking | 403 FORBIDDEN_OWNERSHIP |
| malformed JSON | 400 INVALID_JSON |

Expired tokens (`exp` in the past, correct secret) → 401 TOKEN_EXPIRED:
`test/audit.test.ts` (needs the signing secret, so not run against production).
Error shape everywhere: `{"success":false,"error":{"code":"INVALID_TOKEN","message":"Invalid authentication token"}}`.
OpenAPI at `/docs` documents all 10 evaluator APIs (23 paths). Evaluator
actors: `POST /api/eval/actors` created 100 riders + 10 restaurants + 50
customers with JWTs in 369 ms on staging, and every load-test call used those tokens.

## 2. State machine and idempotency

`test/orders.test.ts`, `test/payments.test.ts`, `test/audit.test.ts`:
PLACED → ACCEPTED → READY → PICKED_UP → DELIVERED succeeds; skips and
reversals → 409 INVALID_STATUS_TRANSITION; same status repeated → 200 no-op;
same Idempotency-Key + same body → same order (`Idempotent-Replayed`), with a
different body → 422 IDEMPOTENCY_KEY_REUSED; cancellation after pickup →
409 CANCELLATION_NOT_ALLOWED; ACCEPTED before payment → 409; three
concurrent cancellations → all 200 and exactly one CANCELLED event.
Load (staging): 300 orders, 16 retries with the same key all returned the
same order; final state 300/300 DELIVERED, all `payment_status=SUCCEEDED`.

## 3. Location store

- Pings: the evaluator and the load test ping every 5 s (`--ping_ms 5000`); the TOMATO rider app (`web/src/pages/rider.tsx`) sends one every 4 s. The location rate limit is 120 per minute **per rider**, so 5 s pings from many riders behind one IP are never throttled.
- Stored: lat/lng and a server (D1 clock) timestamp: `test/audit.test.ts` "location store" checks the coordinates to 6 decimals and `recorded_at` within 10 s.
- Nearest riders: sorted by distance, stale (> 60 s) riders excluded (same test; production check "results sorted by distance").
- Offline after 60 s: rider marked OFFLINE by the cron sweep (live smoke earlier: OFFLINE after 62 s); accept refused immediately once stale (fix 3).
- Invalid coordinates (production): lat 200, lng −181, string lat, missing lng → 400 VALIDATION_ERROR (`"lat: latitude must be between -90 and 90"`).
- Performance (client-observed through this environment's proxy, so includes ~50–60 ms network: the GET-order floor was p50 60 ms):
  - location write under load: 2,747 writes, p50 109 ms, p95 315 ms, p99 483 ms
  - nearest-rider query on production: p50 98 ms, p95 119 ms (20 calls)
  - offer poll under load: 12,869 reads, p50 90 ms

## 4. Dispatch under concurrency — load test

Command (staging):
`BASE_URL=https://tomato-live-staging.mahimachandna28.workers.dev npx tsx scripts/simulate.ts --orders 300 --riders 100 --restaurants 10 --customers 50 --capacity 2 --ping_ms 5000 --timeout 200`

The simulator adds ~5% client retries with the same Idempotency-Key, ~10%
duplicate payment webhooks, ~5% rider rejections, ~3% late accepts after the
30 s timeout, and ~10% offers accepted three times concurrently. Invariants
were then checked independently from D1 rows (`rider_assignments` interval
sweep per rider, offers, events).

| Metric | Result |
|---|---|
| Orders created / delivered | 300 / 300 in 179 s (100.5 deliveries/min) |
| Unassigned orders | 0 (non-terminal at end: 0) |
| Double assignments (orders with > 1 non-cancelled assignment) | **0** |
| Orders with > 1 ACCEPTED offer | **0** |
| Capacity violations (max concurrent per rider, capacity 2) | **0** (peak 2) |
| Accepted after expiry (D1 clock) | **0** |
| Late accepts after 30 s | 17 attempted, 17 → 410 OFFER_EXPIRED |
| Concurrent triple accepts of one offer | 31 bursts, 0 produced two assignments |
| Duplicate payment webhooks | 34 → 409 DUPLICATE_EVENT, no double effect |
| Offers | 378 created: 300 accepted, 28 expired, 14 rejected, 33 rider_at_capacity, 3 rider_offline; all re-offered |
| READY → first offer (server, async via queue) | p50 1.73 s, p95 6.28 s, p99 7.79 s |
| Re-dispatch after reject/expiry | p50 1.10 s, p95 3.73 s, p99 6.00 s |
| READY → assigned (server; includes rider decision time and 30 s timeouts) | p50 5.0 s, p95 36.4 s, p99 42.9 s |
| Worker requests / errors | 20,056 / 0; CPU p50 1.5 ms, p99 8.3 ms, max 34 ms |
| Invariant violations reported by the simulator | 0 |

Dispatch is asynchronous: READY commits the order and sends a queue message;
the queue consumer asks the coordinator to dispatch (no dispatch inside the
HTTP request). Duplicate queue messages are dropped by `processed_messages`
and, if they still race, by the one-PENDING-offer-per-order unique index
(`test/dispatch.test.ts`, `test/audit.test.ts`). Retries: "no rider" →
delayed retries 2, 4, 8, 16, 30 s, then the per-minute cron; failures →
`msg.retry`, then DLQ `tomato-dispatch-dlq`.

**Dispatch only in the queue consumer (23 December 2026).** A read-only audit
found three paths that called dispatch directly instead of queueing it: the
offer-expiry alarm, the per-minute cron, and `goOffline` (inside the
`POST /api/riders/:id/availability` request). All three now only expire or
cancel and send a queue job (`expireAndRequeue`, `maintain`, `goOffline` in
`cloudflare/src/dispatch/operations.ts`); `dispatchOrder` is reached only from
the queue consumer. The same audit found that the candidate query applied
`LIMIT 200` before ordering, so with more than 200 free riders in the search box
the nearest could be cut; it now filters excluded and fully booked riders and
orders by distance in SQL before the limit. Regression tests
(`cloudflare/test/queue-dispatch.test.ts`) fail on the old code and pass on the
new: with 205 riders the old query offered the order to a rider ~1.1 km away
instead of the one 55 m away.

Re-run on **staging** with the fixed build (version `6734c40e`), same command,
checked from the exported D1 rows of the run's 300 orders:

| Metric | Result |
|---|---|
| Orders created / delivered | 300 / 300 in 131 s (137 deliveries/min) |
| Double assignments / orders with > 1 ACCEPTED offer | **0 / 0** |
| Capacity violations | **0** (peak 2 per rider, capacity 2) |
| Accepted after expiry (D1 clock) | **0**; late accepts 6 attempted → 6 × 410 |
| Offer TTL (expires_at − created_at) | 30,000 ms for every offer |
| READY → first offer (via queue) | p50 1.41 s, p95 2.45 s, max 2.89 s |
| Re-dispatch after reject/expiry (via queue) | p50 1.16 s, p95 1.88 s, max 2.23 s |
| Duplicate webhooks / idempotent retries | 24 → 409, 11 → same order |
| Location writes | 2,057, p50 70 ms, p95 296 ms |

Then deployed to **production** (version `f9760b0a`, built from commit
`41532c7`): live smoke **71/71** (nearest rider offered via the queue in 3.9 s;
5 concurrent accepts → one assignment; accept after 31.3 s → 410 and the order
re-offered to the next rider; rider offline exactly 60 s after its last ping by
the D1 clock: last ping 08:05:41.09 UTC, OFFLINE at the 08:06:41 poll, ONLINE at
the poll 5 s earlier), read-only audit **52/52**, browser journey **45/45**,
0 Worker errors.
Local runs (miniflare) before and after fix 2: READY → first offer p50 13.8 s → 0.64 s, both with 0 violations.

## 5. Realtime tracking and ETA

- Tests (`test/tracking.test.ts`): owner receives status, location, ETA; ETA drops when the rider moves from ~4 km to ~0.1 km; `: heartbeat` comments; event ids strictly increasing; Last-Event-ID replay; other customers 403.
- Under load (`cloudflare/scripts/sse-under-load.mjs`, local Worker while the simulator delivered 150 orders with 0 violations): 10 concurrent customer streams, each reconnected once (25 s stream window) with Last-Event-ID, 3 heartbeats, statuses ACCEPTED → READY → PICKED_UP → DELIVERED in order, 8–9 location events, ETA changed, ids strictly increasing, 0 duplicates.
- Production: owner gets `200 text/event-stream`; another customer gets 403. Earlier live browser run: the customer's EventSource received snapshot, payment, status ×3, eta ×4, dispatch, rider_assigned, location, delivered, end.

## 6. Payment webhook (secret `whsec_aiopen_r2_test`)

Production (write-free refusals):

| Webhook | Result |
|---|---|
| no `X-Signature` | 401 SIGNATURE_MISSING |
| signed with the wrong secret | 401 INVALID_SIGNATURE |
| body modified after signing | 401 INVALID_SIGNATURE |
| correctly signed, timestamp 10 min old | 401 TIMESTAMP_OUT_OF_TOLERANCE |
| correctly signed, timestamp 10 min ahead | 401 TIMESTAMP_OUT_OF_TOLERANCE |
| `X-Signature: sha256=deadbeef` | 401 SIGNATURE_MALFORMED |

Policy: HMAC-SHA256 over `"<t>.<raw body>"`, ±300 s tolerance, constant-time
comparison, event id dedupe. Accepted events, duplicates (409 DUPLICATE_EVENT),
wrong amount (422 AMOUNT_MISMATCH; the order stays unpaid and cannot be accepted) and "no acceptance before
payment" are in `test/payments.test.ts` and were exercised 300×/34× in the load test.

## 7. AI support

Production uses `AI_PROVIDER=none`, so answers come from the deterministic,
tool-grounded fallback. Samples (captured live on production on 2026-12-23 after the deploy; identical on the local Worker):

```
POST /api/support/ask {"question":"Where is my order?","order_id":"ae787c1a-…"}
200 {"answer":"Your order from Eval Restaurant 1 is ready at the restaurant. Your rider is Eval Rider 1. The rider's last location was reported 0 seconds ago, about 0.84 km (straight line) from the restaurant.",
     "mode":"fallback","grounded":true,"fallback_reason":"provider_disabled",
     "tools_used":[{"name":"getCustomerOrder","ok":true},{"name":"getLatestRiderLocation","ok":true}]}

POST /api/support/ask {"question":"Why is my order late?","order_id":"ae787c1a-…"}
200 {"answer":"Your order from Eval Restaurant 1 is ready at the restaurant. Your rider is Eval Rider 1. The order is within its expected timeline. Estimated arrival in about 12 minutes (an estimate, not a guarantee).",
     "tools_used":[{"name":"getCustomerOrder"},{"name":"classifyDelay"}],
     "delay_classification":{"is_late":false,"minutes_late":0,"sla_minutes":45,"primary_reason":"NO_DELAY"}}

POST /api/support/ask {"question":"Where is my order?","order_id":"<random uuid>"}
404 {"success":false,"error":{"code":"ORDER_NOT_FOUND","message":"Order not found"}}

POST /api/support/ask (customer 2 asking about customer 1's order)
403 {"success":false,"error":{"code":"FORBIDDEN_OWNERSHIP","message":"You do not have access to this order"}}
```

Ground truth for that order at the time: `status: READY`, rider assigned (matches).
Never inventing facts: `test/support-eval.test.ts` feeds an AI answer that
claims a status the tools did not return and checks it is rejected
(`grounding_unsupported_status`) and replaced by the fallback; missing AI
credentials → `fallback_reason: provider_disabled`.

## 8. Engineering quality

| Check | Result |
|---|---|
| Worker tests (`cloudflare`: `npm test`) | 60/60, 9 files, stable over repeated runs |
| Node backend tests (`npm test`, Postgres + Redis) | 188/188, 34 files |
| Typecheck / lint (root + Worker) | clean |
| D1 migrations | applied on production and staging (`0001_init.sql`) |
| Builds | web app embedded build + `wrangler deploy` (production and staging) |
| Runtime errors under load | 0 errors in 20,056 staging requests |
| Secrets | none in tracked files or git history (JWT secrets random, never printed; admin password only outside the repo) |
| Health | `/health` 200; `/ready` checks D1, coordinator, secrets and reports D1 round-trip times |
| Logs | structured JSON (`dispatch job`, `payment webhook rejected` with reason, `maintenance`) |

## 9. Bonus

| Feature | Status | Evidence |
|---|---|---|
| Two compatible orders in one rider route (batching) | VERIFIED | `test/bonus.test.ts`: second order from a restaurant ~200 m away offered to the rider already carrying one (`batch_with_order_id`), both orders share `batch_id`, capacity 2 → 0 after delivery; no batching after pickup or beyond capacity |
| Surge-aware assignment | VERIFIED | `test/bonus.test.ts`: 4 READY orders / 1 free rider → `surge_level 4`, event `surge: true`; 1 order / 3 riders → 0.33, no surge flag |
| Rate limiting | VERIFIED | `test/audit.test.ts`; Workers Rate Limiting bindings accepted on the free plan (staging deploy) |

## 10. Frontend ↔ backend

Production: `/`, `/customer`, `/restaurant`, `/rider`, `/admin` and assets all 200;
`API_BASE = ''` (same origin); CORS preflight from the app origin allowed,
from `https://evil.example` refused. Earlier live browser run (four roles):
79 API requests, all 2xx, no console errors (see `deployment-cloudflare.md`).

## Production after the deploy (2026-12-23, 00:10 UTC)

Fixed build deployed to production (version `81068444-1f0d-4dca-b51b-ea04f43a39a6`,
rate-limit bindings active) after confirming the account's D1 rows written had
reset to 0.

| Check | Result |
|---|---|
| `/ready` | ok; D1 round trip 12–13 ms from the Worker, 23–37 ms from the coordinator |
| Live smoke (`cloudflare/scripts/smoke-live.mjs`) | **71/71 PASS**, incl. pay-before-accept 409, 5 concurrent accepts → one assignment, accept after 30 s → 410 (31.2 s), re-dispatch to the next rider, support grounding and 403 for another customer |
| Read-only audit (`cloudflare/scripts/audit-readonly.mjs`) | **50/50 PASS**; nearest-rider query p50 56 ms, p95 62 ms |
| Support samples (section 7) | captured live; match the order's state (READY, rider assigned) |
| Four-role browser flow (Playwright on the live site) | 83 API requests, all 2xx and same origin, no browser errors; customer EventSource: snapshot, payment, status ×3, eta ×4, dispatch, rider_assigned, location, delivered, end |

## Re-verification from a clean build (2026-12-23, ~00:40 UTC)

The 100/100 above depends on production running the fixed build, so the
whole chain was repeated from a clean checkout of `cd5e822`:

| Step | Result |
|---|---|
| Clean builds (`dist`, `public`, generated assets removed first) | root `npm run build`, typecheck, lint: clean; Worker web build + bundle: 3,799 KiB / 831 KiB gzip |
| Cloudflare tests | **60/60** (9 files) |
| Node tests (Postgres + Redis) | **188/188** (34 files) |
| Deploy | version `3c23c626-1e14-4bee-a8a3-f0fef477286d` (no Worker code change since `81068444`; only docs changed) |
| `/ready` | D1, coordinator, secrets ok; D1 round trip 8 ms (Worker), 19 ms (coordinator) |
| Live smoke | **71/71 PASS**: `/docs`, idempotency under 5 concurrent creates, webhook (missing, wrong secret, tampered, stale → 401; amount mismatch → 422; valid → 200), READY → offer via queue → Durable Object in 3.5 s, 5 concurrent accepts → one assignment, `POST /api/eval/actors` 201 in 172 ms |
| Read-only audit | **50/50 PASS** |
| Browser, four roles | 83 API requests, all 2xx and same origin, no browser errors; customer EventSource received status, eta, rider_assigned, location, delivered, end |
| Runtime errors since the deploy (Workers observability + analytics) | 0 error-level log events; Worker: 276 requests on `3c23c626`, 0 errors (CPU p50 1.8 ms); coordinator DO: 196 successful calls, 1 `clientDisconnected` (caller hung up), 0 code errors |
| Secrets | none in 13 served pages, assets and API responses (patterns: `whsec_`, `*_SECRET=`, `sk-ant-`, private keys, bearer tokens, the admin password); none in git history; only `.env.example` (placeholders plus the challenge's published test webhook secret) is tracked |

## Open items

- **D1 write budget during the audit.** The staging load runs brought the account to ~99k of the free plan's 100k rows written per day (shared by production and staging) on 2026-12-22, so the production deploy was held until the 00:00 UTC reset to keep it verifiable. Done, see "Production after the deploy" below.
- **Free-plan limits under evaluator load.** One 300-order evaluator run costs roughly 40k D1 rows written; the free plan allows 100k/day. Repeated full runs on one day need the Workers Paid plan (USD 5/month). CPU p99 8.3 ms is under the nominal 10 ms limit; the max was 34 ms (the free plan has tolerated these bursts with 0 errors).
- **Assigned rider goes offline before pickup:** the order stays assigned to that rider (same as the Node backend); it is not re-dispatched automatically. Pending offers to offline riders are cancelled and re-dispatched.
