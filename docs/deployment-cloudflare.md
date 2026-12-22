# Deploying Tomato Live on Cloudflare (free plan)

The whole application runs as **one Cloudflare Worker**, `tomato-live`. It serves the
web app and the API from the same origin, so no CORS configuration is needed. Nothing
sleeps: Workers start on each request, and background work runs on Durable Object
alarms, Queues and a Cron Trigger instead of an always-running process.

The source is in [`cloudflare/`](../cloudflare). It reuses the Node backend's pure
modules (state machine, Zod schemas, dispatch scoring, ETA, delay classifier, OpenAPI
spec, AI providers and the support grounding guard) and replaces only the parts that
cannot run on Workers.

## Architecture

```
Browser ──HTTPS──▶ Worker "tomato-live" (Hono)
                    │  static web app (Workers Static Assets, SPA fallback)
                    │  /api/*  /docs  /openapi.json  /health  /ready  /metrics
                    │
                    ├─▶ D1 "tomato-live"            all business state (SQLite)
                    ├─▶ Durable Object              DispatchCoordinator (one instance)
                    │     serializes every state change; offer-expiry alarm
                    ├─▶ Queue "tomato-dispatch"     dispatch jobs (+ DLQ)
                    └─  Cron  * * * * *              offline riders, stuck orders, cleanup
```

| Node backend | Cloudflare | Why |
| --- | --- | --- |
| Express | Hono on Workers | Express needs a long-running Node server |
| PostgreSQL + Prisma | D1 (SQLite) with plain SQL | Prisma's engine and TCP Postgres don't fit the free plan; D1 is free |
| `SELECT … FOR UPDATE` row locks | DispatchCoordinator DO lock + compare-and-set D1 batches + constraints | D1 has no row locks; one DO instance is a single-threaded serialization point |
| Redis GEO | bounding box + haversine on D1 | no Redis on Workers |
| BullMQ worker + transactional outbox | Queue `tomato-dispatch` + cron recovery | no always-on worker process |
| BullMQ delayed job for 30 s expiry | DO alarm at the earliest offer deadline | exact timing without polling |
| Redis rider heartbeat (60 s TTL) | `last_seen_at` checked at query time + cron sweep | same 60 s rule |
| Redis pub/sub for SSE | bounded SSE streams polling D1, `Last-Event-ID` replay | fits the Workers CPU and duration model |
| bcrypt | PBKDF2-SHA256 (WebCrypto) | bcrypt costs more than the free plan's 10 ms CPU per request |
| jsonwebtoken / Node crypto HMAC | WebCrypto HS256 / HMAC-SHA256 | same claims, same signatures |

### Race prevention

- **One coordinator.** Every write that can race goes through the single
  `DispatchCoordinator` instance: status changes, dispatch, accept, reject, payment
  events, maintenance and alarms. Its promise-chain lock runs them one at a time,
  even across `await`s.
- **Compare-and-set batches.** Each operation is one D1 batch, which D1 runs as a
  transaction. Each statement only applies if the previous one did (for example
  `UPDATE … WHERE status = 'PENDING' AND expires_at > now`, then follow-ups guarded
  by `WHERE EXISTS (…)`).
- **Constraints as the backstop.** If code is wrong, the database refuses the write:
  - partial unique indexes: one PENDING offer, one ACCEPTED offer and one ACTIVE
    assignment per order
  - `CHECK (active_count <= capacity)`
  - `CHECK` that an order cannot be ACCEPTED (or later) unless its payment SUCCEEDED
- **Duplicate queue messages** do no harm: dispatch re-reads state under the lock,
  finds the live offer or assignment, and does nothing. Handled job ids are also
  recorded in `processed_messages`.
- **Duplicate webhooks:** `payment_events.event_id` is the primary key, so a replay
  returns `409 DUPLICATE_EVENT`.
- **Idempotent order creation:** `UNIQUE (customer_id, key)`. A concurrent loser
  replays the winner's response.
- **Clock:** expiry and presence use the D1 clock (`unixepoch('subsec')`), not
  Worker clocks.

Tests in `cloudflare/test/dispatch.test.ts` prove these properties against real D1
and a real Durable Object: concurrent accepts, the capacity race, a second offer
after assignment, duplicate jobs, expiry and offline riders.

## Free-plan limits and cost

Target cost is **₹0**. Every service used is on the Workers Free plan. Limits as
published by Cloudflare (check the links, they change):

| Service | Free limit | Tomato Live usage |
| --- | --- | --- |
| Workers requests | 100,000 / day | every API call and asset request |
| Workers CPU | 10 ms / request | PBKDF2 (20k iterations) and JWT signing were chosen to fit |
| Durable Objects (SQLite backend) | 100,000 requests / day, 13,000 GB-s / day | one call per state change and alarm |
| D1 | 5 M rows read / day, 100 k rows written / day, 5 GB | all state |
| Queues | 10,000 operations / day | ~3 operations per dispatch job |
| Cron Triggers | included; 1-minute minimum interval | one, every minute (≈1,440 runs / day) |
| Static assets | free, unlimited requests | web app and Swagger UI |

Sources: [Workers pricing](https://developers.cloudflare.com/workers/platform/pricing/),
[Workers limits](https://developers.cloudflare.com/workers/platform/limits/),
[Durable Objects pricing](https://developers.cloudflare.com/durable-objects/platform/pricing/),
[D1 pricing](https://developers.cloudflare.com/d1/platform/pricing/),
[Queues pricing](https://developers.cloudflare.com/queues/platform/pricing/).

**What hits the limits first:**

- **SSE tracking.** Each open tracking stream reconnects about every 25 s, about
  144 requests per hour per viewer. One customer watching a 30-minute delivery uses
  about 75 requests and a few hundred D1 row reads.
- **Rider pings.** One rider pinging every 5 s for 8 hours makes 5,760 requests.
  That means about 15 riders working full shifts use most of the daily free quota.
  This is fine for a demo or an evaluation. Beyond that, the
  [Workers Paid plan](https://developers.cloudflare.com/workers/platform/pricing/)
  costs USD 5 per month and is the only paid dependency.
- **AI support** is off by default (`AI_PROVIDER=none`), and answers then come
  deterministically from D1. Setting an Anthropic or OpenAI key makes support calls
  billable by that provider; Cloudflare itself stays free.

When a limit is exceeded, Cloudflare returns errors (HTTP 429/1027) until the daily
reset at 00:00 UTC. Nothing is billed on the Free plan.

## Required configuration

| Name | Kind | Value |
| --- | --- | --- |
| `JWT_SECRET` | secret | random, at least 32 characters (`openssl rand -base64 48`) |
| `PAYMENT_WEBHOOK_SECRET` | secret | `whsec_aiopen_r2_test` (the challenge's webhook secret) |
| `EVAL_API_KEY` | secret, optional | if set, `/api/eval/*` requires `X-Eval-Key` |
| `AI_API_KEY` | secret, optional | Anthropic or OpenAI key; also set `AI_PROVIDER` / `AI_MODEL` |
| `EVAL_MODE` | var | `"true"` enables `/api/eval/actors` and the demo payment button |
| `OFFER_TTL_SECONDS` | var | `30` |
| `RIDER_OFFLINE_AFTER_SECONDS` | var | `60` |
| `PAYMENT_WEBHOOK_TOLERANCE_SECONDS` | var | `300` |
| `PASSWORD_PBKDF2_ITERATIONS` | var | `20000` |

Plain variables live in `cloudflare/wrangler.jsonc`. Secrets are set with
`wrangler secret put` and are never committed. `/ready` reports `secrets: fail`
when they are missing.

## Deploy

You need a Cloudflare account and an API token with these permissions:
**Workers Scripts: Edit**, **D1: Edit**, **Queues: Edit**, **Workers Tail: Read**
(for logs), and **Account Settings: Read**.

```bash
cd cloudflare
npm ci
export CLOUDFLARE_API_TOKEN=...       # or: npx wrangler login
```

```bash
npx wrangler d1 create tomato-live    # copy database_id into wrangler.jsonc
npx wrangler queues create tomato-dispatch
npx wrangler queues create tomato-dispatch-dlq
```

```bash
npx wrangler d1 migrations apply DB --remote
```

```bash
SEED_ADMIN_PASSWORD='<long random password>' node scripts/seed-sql.mjs > .seed.sql
npx wrangler d1 execute DB --remote --file .seed.sql
```

```bash
openssl rand -base64 48 | npx wrangler secret put JWT_SECRET
printf %s 'whsec_aiopen_r2_test' | npx wrangler secret put PAYMENT_WEBHOOK_SECRET
```

```bash
npm run deploy                        # builds ../web into public/ and deploys
```

The app is then served at `https://tomato-live.<your-subdomain>.workers.dev`. The
web app, `/api`, `/docs` and `/openapi.json` share that origin.

Demo logins after seeding: `customer1@tomato.local`, `restaurant1@tomato.local` and
`rider1@tomato.local` with password `Password123!`. The admin is
`admin@tomato.local` with the password you passed as `SEED_ADMIN_PASSWORD`.

## Local development and tests

The Worker imports shared modules from `../src` and Swagger UI from the root
`node_modules`, so install the root dependencies first (`npm ci` in the repository root).

```bash
cd cloudflare
npm ci
npm test                      # 38 tests inside workerd: real D1, DO, queue, alarms
npm run db:migrate:local
node scripts/seed-sql.mjs > .seed.sql && npx wrangler d1 execute DB --local --file .seed.sql
printf 'JWT_SECRET=%s\nPAYMENT_WEBHOOK_SECRET=whsec_aiopen_r2_test\n' "$(openssl rand -hex 32)" > .dev.vars
npm run dev                   # http://localhost:8787
```

## Logs

```bash
npx wrangler tail tomato-live --format pretty
```

Logs are structured JSON. They never include passwords, tokens or webhook secrets.
Workers Observability is enabled in `wrangler.jsonc`.
