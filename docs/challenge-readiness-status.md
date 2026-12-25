# Challenge readiness: requirement status (2026-12-24, superseded by docs/production-readiness-report.md)

Statuses:
- **VERIFIED** means there is a passing automated test and a recorded live run on the named environment.
- **PARTIAL** means it is verified with a stated gap.
- **NOT VERIFIED** gives the reason.

"Staging" is `tomato-live-staging` version `e06aa0d1` (commit `d09e1fb`). "Production" is version `51219859` (commit `648c9de`), which is **not yet updated**.

| # | Requirement | Staging | Production | Evidence / gap |
|---|---|---|---|---|
| 1 | API contracts, JWT auth, roles, ownership, error format | VERIFIED | VERIFIED (older build) | Worker suite 209/209; Node 193/193; live isolation suite |
| 2 | State machine, payment before ACCEPTED, idempotent order creation | VERIFIED | VERIFIED (older build) | simulator: 2 idempotent retries replayed, 0 mismatched; 300-order run earlier |
| 3 | Rider location store, 60 s offline | VERIFIED | VERIFIED (older build) | tests; live pings in simulator |
| 4 | Dispatch under concurrency (no double assignment, capacity, 30 s expiry) | VERIFIED | PARTIAL | staging: 300/300 earlier, plus 60/60 today with the queue unavailable (0 invariant violations). Production lacks the queue fallback, so dispatch stalls if the account's Queues limit is used up again |
| 5 | SSE tracking and ETA | VERIFIED | VERIFIED (older build) | tests; earlier live checks |
| 6 | Signed payment webhook; replay gives `409 DUPLICATE_EVENT` | VERIFIED | VERIFIED (older build) | webhook audit 53/53 on staging today |
| 7 | AI support (M7): real LLM, tools, grounding, ownership, fallback | VERIFIED | **NOT VERIFIED** | Staging, Gemini `gemini-3.5-flash-lite`: `mode: "ai"` for no rider, delayed, assigned, in transit, delivered, latest order and both injections; 403 / 404 before any model call; readable IST times. Production: `AI_PROVIDER=none`, so answers are deterministic fallback only (owner decision, checklist §2) |
| 8 | Evaluator actors: exact contract, realm isolation | VERIFIED | PARTIAL | production lacks migration 0005, so evaluator and real actors are not isolated there |
| 9 | Evaluator actor rate limit | VERIFIED | NOT VERIFIED | staging: exact 60/min per IP live (2 IPs × 85 calls gave 120 × 201 and 50 × 429); 100-call concurrent burst gives exactly 60 in tests. Production still has the approximate binding limiter (first 429 after 122 calls earlier) |
| 10 | Swagger `/docs`, `/openapi.json` | VERIFIED | PARTIAL | production is 5 operations behind staging (checkout sessions, geocode, search) |
| 11 | Frontend storefront | VERIFIED | PARTIAL | staging e2e 68/68 locally and UI suites earlier; production has the older `/checkout` bundle |
| 12 | Bonus: batching and surge, with surge isolated by realm | VERIFIED | NOT VERIFIED | regression tests; production lacks the realm columns |
| 13 | Load: 100 riders / 300 orders at 5 s pings | VERIFIED (earlier today) | NOT VERIFIED | staging: 300/300 in 135 s. Not rerun on `d09e1fb`, to save the shared daily free quotas; a 60-order run was done instead |
| 14 | Repository created after the challenge unlocked | NOT VERIFIED | — | repository created 2026-12-21 07:17:52 UTC; the challenge unlock date is not in the repository or the brief available here |

## Live staging checks run on 2026-12-24

| Suite | Result |
|---|---|
| Webhook security | 53/53 |
| Evaluator isolation | 20/22 |
| Simulator, 60 orders, queue unavailable | 60/60 delivered, 0 invariant violations |

The two evaluator-isolation failures:
- **R1** sends 75 calls and expects a 429. This container's outbound proxy spreads them over several source IPs, so no single IP reaches 60. Counting per IP in the database confirms the limit holds exactly.
- **E6** expects an evaluator order to be offered within 30 s. It was offered after 62 s because 10 leftover evaluator test orders, stuck during the queue outage, kept the nearby test riders' capacity full with offers nobody accepts. It passed on the previous staging version.

## Open risks

1. **Production is behind staging.** Rows 4, 7–12 depend on the release in `docs/production-deployment-checklist.md`.
2. **Cloudflare free-tier quotas are shared by staging and production.** Queues ran out today. Workers requests (100,000 a day) and D1 writes (100,000 a day) are the next limits to watch during load tests.
3. **Gemini free tier:**
   - rate limits are not confirmed from Google's documentation, which is blocked in this environment; no 429 was seen in about 45 live calls;
   - Google may use free-tier prompts for training;
   - 503 overload responses are retried once, then the answer falls back.
4. **The per-IP limit has a natural ceiling.** A client with many IPs gets 60 a minute per IP. The daily actor cap (`EVAL_DAILY_ACTOR_LIMIT`) remains the hard bound.
5. **Still open from earlier:** public rider and restaurant self-signup flag; opening hours are stored but not enforced.
6. **Staging test leftovers:** about 10 stuck evaluator orders keep re-offering to idle test riders. They only affect evaluator test traffic at that location. Cancelling them needs an admin action, which needs approval.
