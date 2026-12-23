# Deployment: Vercel + Render + Neon + Redis

```
 browser ──► Vercel (static web app, web/dist)
    │
    │  HTTPS: fetch + EventSource (SSE), CORS allowlist
    ▼
 Render web service  tomato-api     node dist/server.js   /ready health check
 Render worker       tomato-worker  node dist/worker.js   BullMQ dispatch, offer expiry, maintenance
    │                     │
    ├──── Neon PostgreSQL (direct connection, TLS)  ── orders, offers, assignments, outbox
    └──── Redis (Render Key Value, noeviction)      ── BullMQ queues + delayed jobs, GEO rider index, pub/sub, rate limits
```

The architecture is the one the tests and the load simulation run against. Nothing is moved into HTTP handlers:

- The API only writes the order and an outbox row in one transaction.
- The worker relays outbox rows to BullMQ, runs dispatch, expires offers after 30 s using the database clock, and re-dispatches.
- If the worker is down, orders wait in `READY` and are dispatched when it comes back (checked below).

## What each piece needs

| Piece | Requirement | Why |
|---|---|---|
| API (`tomato-api`) | Always-on web service (no sleep on idle); long-lived HTTP responses | SSE tracking keeps a connection open; a heartbeat comment is sent every 15 s (`SSE_HEARTBEAT_MS`) so proxies don't close idle streams |
| Worker (`tomato-worker`) | Always-running background process, separate from the API | BullMQ workers, delayed offer-expiry jobs, maintenance sweeps (offline riders, stuck orders) |
| Redis | Full Redis protocol with Lua (`EVAL`/`EVALSHA`), `BLMOVE`/`BZPOPMIN`, pub/sub, `GEOADD`/`GEOSEARCH`; `maxmemory-policy noeviction`; TLS (`rediss://`) or private network | BullMQ uses Lua scripts and blocking commands; evicting a job or lock key loses work silently. GEO holds rider positions. Pub/sub fans tracking events out to every API instance |
| PostgreSQL | PostgreSQL 14+ with TLS; session-level features inside transactions (`SELECT … FOR UPDATE SKIP LOCKED`, interactive transactions) | Race-safe assignment uses row locks + partial unique indexes |
| Frontend | Static hosting only | Plain ES modules; no server code |

### Hosting plan check

I could not read Render's, Neon's or Upstash's pricing and docs pages from the build environment: its network blocks those sites. Check these points on the providers' current pages before you pay for anything:

- **Render:** a background worker is not available on the free instance type; use the Starter (paid) type for `tomato-worker`. Free web services sleep after a period of no traffic, which drops SSE streams and delays the first request, so use Starter for `tomato-api` too. `render.yaml` sets `plan: starter` on both.
- **Render Key Value:** `render.yaml` creates it with `maxmemoryPolicy: noeviction` and `ipAllowList: []`, so only your Render services can reach it over the private network. Choose a plan with persistence if offers and queued jobs must survive a Redis restart. Without persistence, the worker's maintenance sweep re-creates dispatch work from PostgreSQL, but in-flight delayed jobs are lost until then.
- **Neon:** the free plan suspends compute when idle. The first query after a pause takes longer, and the worker's maintenance loop keeps the compute awake while the worker runs. Use the **direct** (non-pooled) connection string. Neon's pooled endpoint runs PgBouncer in transaction mode, which needs `pgbouncer=true` for Prisma, and the migration command needs a direct connection anyway.
- **Upstash (instead of Render Key Value):** BullMQ works only if eviction is off and the plan's command limits cover BullMQ's steady background traffic. Its workers poll and renew locks even when idle. Use the `rediss://` URL. I have not run Tomato Live against Upstash, so treat this as untested.

## Step 1: Database (Neon)

1. Create a Neon project in the region closest to your Render region (`render.yaml` uses Singapore).
2. Copy the **direct** connection string and make sure it ends with `?sslmode=require`.
3. From your computer, with that string as `DATABASE_URL`, seed the demo actors once. Migrations run automatically on every deploy, as Render's pre-deploy command:

```bash
DATABASE_URL='postgresql://…?sslmode=require' npx prisma migrate deploy
```

```bash
DATABASE_URL='postgresql://…?sslmode=require' SEED_ADMIN_PASSWORD='<a long random password>' npm run db:seed
```

With `SEED_ADMIN_PASSWORD` set, `admin@tomato.local` gets that password instead of the public demo password. The customer, restaurant and rider demo logins keep `Password123!`.

## Step 2: Backend (Render Blueprint)

1. In Render: **New → Blueprint**, select this repository. Render reads `render.yaml` and proposes `tomato-api`, `tomato-worker` and `tomato-redis`.
2. Fill in the values marked as secrets:
   - `DATABASE_URL`: the Neon direct connection string.
   - `PAYMENT_WEBHOOK_SECRET`: the payment provider's signing secret (`whsec_aiopen_r2_test` for the evaluation harness).
   - `CORS_ORIGINS`: your Vercel URL, e.g. `https://tomato-live.vercel.app`. Use exact origins, comma-separated, with no trailing slash. Leave it blank until Step 3 gives you the URL, then set it and redeploy.
3. `JWT_SECRET` is generated by Render and shared by both services through the `tomato-shared` env group. Never commit it.
4. Deploy. Check `https://<api>.onrender.com/ready` → `{"status":"ok","checks":{"redis":"ok","postgres":"ok"}}`. The worker's log shows `Tomato Live worker started`.

Evaluation hooks (`/api/eval/*`, including the demo payment the web app uses) need `EVAL_MODE=true`, which `render.yaml` sets. To turn them off for a real production launch, set `EVAL_MODE=false`. The web app's "Pay" button then stops working, and real payments arrive through the signed webhook instead.

## Step 3: Frontend (Vercel)

1. In Vercel: **Add New → Project**, import this repository, and set **Root Directory** to `web`. `web/vercel.json` sets the build: it installs the root dependencies (`npm ci --prefix ..`, for esbuild and Preact), runs `node build.mjs`, and outputs `dist`, with no framework.
2. Add the environment variable `TOMATO_API_URL` = `https://<api>.onrender.com` (origin only, `https://`).
3. Deploy, then put the Vercel URL into `CORS_ORIGINS` on Render (Step 2).

`web/build.mjs` writes the API origin into `assets/config.js` and adds a Content-Security-Policy whose `connect-src` allows only this site and that API origin. The build fails on a missing, non-HTTPS or non-origin URL. The admin one-click demo button is hidden unless `TOMATO_SHOW_ADMIN_DEMO=true`.

## Verified before deployment

This was a local run of the deployment topology, not of the cloud services themselves:

- Compiled `dist`, `NODE_ENV=production`.
- API and worker as **separate processes**.
- PostgreSQL over TLS (`sslmode=require`, `pg_stat_ssl` = true).
- Redis **TLS-only** (`rediss://`, password, own CA, plaintext refused) with `noeviction`.
- Frontend built by `web/build.mjs` and served from a **different origin** than the API.

| Check | Result |
|---|---|
| Health | `/ready` → redis ok, postgres ok; worker `/health` → dispatch, offer-expiry, maintenance |
| Browser, cross-origin | Headless Chromium, four sign-ins: order → pay → kitchen accepts → ready → rider offer → accept → pickup → deliver → support answer → admin console. 0 console errors; 171 API calls to the API origin; SSE tracking connected cross-origin; one offer toast |
| Load: concurrent dispatch, offer expiry, webhooks, idempotency | `scripts/simulate.ts` with 300 orders and 100 riders: 300/300 delivered, 0 invariant violations, 24/24 duplicate webhooks rejected, 18 idempotent retries returned the original order. In the database: 39 offers expired between 30.02 s and 30.11 s after creation; 17 of those orders were then delivered by another rider; no order had two assignments; no rider exceeded capacity 2 |
| Worker stopped, then restarted | 60 orders placed with no worker: 60 stayed `READY` and 0 offers were created, so the API never dispatches inside a request. Worker started: 46 offers within 8 s; 60/60 delivered, 0 invariant violations |
| Graceful shutdown | Worker SIGTERM → `graceful shutdown started` / `complete` |

Rate limiting stayed on for the browser run. For the load run it was off (`RATE_LIMIT_ENABLED=false`), because all 300 simulated users come from one IP. With it on, the per-IP limit returned `429` to most requests, which is the limiter working as designed.

Automated coverage of the same points: `tests/integration/cross-origin.test.ts` covers the preflight with `Idempotency-Key`, orders across origins, SSE across origins and a blocked origin. `tests/unit/web-build.test.ts` covers the static build and its CSP. The existing suites cover dispatch, expiry, webhooks and tracking.
