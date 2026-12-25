# Production readiness report (2026-12-25)

**Summary: ready to release once the owner approves. Production has not been changed.**

|                                  | Value                                                                |
| -------------------------------- | -------------------------------------------------------------------- |
| Release candidate                | commit `19c6302`                                                     |
| Verified on staging              | `tomato-live-staging` version `3d8042f2-ccc9-4f5e-97b8-acc77cff3d59` |
| Production now                   | version `51219859` (commit `648c9de`, 2026-12-23), 17 commits behind |
| Migrations pending on production | `0005`–`0009`                                                        |

Each production step is in `docs/production-deployment-checklist.md` and needs the owner's approval.

Statuses:

- **VERIFIED** means a passing automated test plus a recorded live run.
- **PARTIAL** means verified, with a stated gap.
- **NOT VERIFIED** gives the reason.

## 1. Automated test results at `19c6302`

| Suite                                       | Result             |
| ------------------------------------------- | ------------------ |
| Worker (vitest, Workers runtime)            | 220/220 (20 files) |
| Node backend                                | 193/193 (35 files) |
| Lint, typecheck, Prettier (root and Worker) | clean              |

## 2. Live staging results

| Suite                                                                                         | Result                                            | When                                                                                        |
| --------------------------------------------------------------------------------------------- | ------------------------------------------------- | ------------------------------------------------------------------------------------------- |
| Evaluator isolation (27 checks, incl. exact rate limit R1a–R1d and evaluator dispatch E6/E6b) | 27/27, 4 runs                                     | 3 runs at 00:11–00:17 UTC on `e06aa0d1`; 1 run at 05:35 on `ebdfb1c2` (expiry code)         |
| Webhook security                                                                              | 53/53, 2 runs                                     | 00:17 and 05:37 UTC                                                                         |
| Evaluator dispatch expiry canary                                                              | **NOT VERIFIED yet**                              | evaluator order `74b660b2` READY since 05:36 UTC, 3 h cutoff at 08:36; checked at 09:00 UTC |
| D1 idle reads after index (0009)                                                              | staging: 35–180 rows/min, down from 14,000–28,000 | 05:41–05:49 UTC                                                                             |

## 3. Requirement status

| #   | Requirement                                                              | Staging                                | Production             | Evidence / gap                                                                                                                                                                                                       |
| --- | ------------------------------------------------------------------------ | -------------------------------------- | ---------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | API contracts, JWT auth, roles, ownership, error format                  | VERIFIED                               | VERIFIED (older build) | test suites; live isolation suite                                                                                                                                                                                    |
| 2   | State machine, payment before ACCEPTED, idempotent order creation        | VERIFIED                               | VERIFIED (older build) | tests; simulator runs                                                                                                                                                                                                |
| 3   | Rider location store, 60 s offline                                       | VERIFIED                               | VERIFIED (older build) | tests; live pings                                                                                                                                                                                                    |
| 4   | Dispatch under concurrency (no double assignment, capacity, 30 s expiry) | VERIFIED                               | **PARTIAL**            | staging: 300/300 earlier, 60/60 with the queue unavailable. **Production has no queue fallback, and the account's Queues limit ran out again today at 01:32 UTC**, so production dispatch is stalled until 00:00 UTC |
| 5   | SSE tracking and ETA                                                     | VERIFIED                               | VERIFIED (older build) | tests; earlier live checks                                                                                                                                                                                           |
| 6   | Signed webhook; replay gives `409 DUPLICATE_EVENT`                       | VERIFIED                               | VERIFIED (older build) | 53/53 today                                                                                                                                                                                                          |
| 7   | AI support (M7) with Gemini                                              | VERIFIED                               | NOT VERIFIED           | production runs `AI_PROVIDER=none` (owner decision pending)                                                                                                                                                          |
| 8   | Evaluator actors: exact contract, realm isolation                        | VERIFIED                               | PARTIAL                | production lacks migration `0005`, so evaluator and real actors share one realm there                                                                                                                                |
| 9   | Evaluator actor rate limit: exactly 60/min per IP                        | VERIFIED                               | NOT VERIFIED           | staging R1a–R1d pass from one pinned source IP; production has the older approximate limiter                                                                                                                         |
| 10  | Evaluator dispatch expiry (new)                                          | VERIFIED in tests; live canary pending | not deployed           | 10 tests: evaluator expiry, real-order continuity, cross-realm isolation; the tests fail when the cutoff is off                                                                                                      |
| 11  | Swagger `/docs`, `/openapi.json`                                         | VERIFIED                               | PARTIAL                | production is 5 operations behind                                                                                                                                                                                    |
| 12  | Frontend storefront                                                      | VERIFIED                               | PARTIAL                | production has the older `/checkout` bundle                                                                                                                                                                          |
| 13  | Bonus: batching and surge, realm-isolated                                | VERIFIED                               | NOT VERIFIED           | needs migration `0005`                                                                                                                                                                                               |
| 14  | Load: 100 riders / 300 orders                                            | VERIFIED (2026-12-24)                  | NOT VERIFIED           | not rerun, to protect the shared free quotas                                                                                                                                                                         |
| 15  | Repository created after challenge unlock                                | NOT VERIFIED                           | —                      | repository created 2026-12-21 07:17:52 UTC; unlock date unknown here                                                                                                                                                 |

## 4. What changed since the last report

1. **Evaluator dispatch expiry** (commit `1d94e79`):
   - Evaluator orders READY and unassigned for more than `EVAL_DISPATCH_EXPIRY_HOURS` (default 3; `0` turns it off) stop being re-dispatched.
   - That covers the cron recovery sweep and the retries after an offer expires, is rejected or a rider goes offline.
   - The order row is not changed. A live offer can still be accepted. The evaluator can still cancel.
   - Real orders keep every retry.
2. **Index for the per-minute cleanup** (migration `0009`, commit `19c6302`):
   - The cron's `DELETE FROM processed_messages …` scanned the whole table every minute. That was about 95% of idle D1 reads.
   - Staging went from about 6.9M reads a day to about 0.15M.
3. **Stale staging test data:** 101 evaluator test orders were cancelled through the admin API. 24 real-realm staging orders were left unchanged.

## 5. Shared free-tier quotas (one Cloudflare account)

| Resource (daily, free)  | Today (to about 05:50 UTC) | Projection                                                | Main consumer                                              |
| ----------------------- | -------------------------- | --------------------------------------------------------- | ---------------------------------------------------------- |
| D1 rows read (5M)       | about 2.9M                 | production alone: 3.1–6.2M/day from the unindexed cleanup | production cron (2,200–4,300 rows/min)                     |
| D1 rows written (100k)  | about 15k                  | fine                                                      | —                                                          |
| Queues operations (10k) | **exhausted at 01:32 UTC** | production alone: about 13k/day                           | production cron re-queuing 3 evaluator orders every minute |

**Production is the main quota consumer now.** Production has:

- 13 evaluator orders READY, the oldest since 2026-12-22 and the newest readied today at 05:30 UTC (someone is using production's evaluator endpoint);
- 2 real customer orders PLACED.

The release fixes both drains:

- migration `0009` removes the table scan;
- migration `0005` plus the expiry stops re-queuing stale evaluator orders;
- the queue fallback keeps dispatch working if Queues runs out again.

The D1 read drain is fixed on both databases (see section 8). The Queues drain remains until the release.

## 6. Owner decisions needed

1. **Approve the production release** of `19c6302`, following the checklist: restore point, migrations `0005`–`0009`, deploy, verify.
   - A smaller, lower-risk first step: apply only migration `0009` (one `CREATE INDEX`, no data change) now, to stop the read drain today.
2. **AI on production:** keep `none`, or Gemini (free tier: Google may use prompts) / a paid key.
3. **Staging test order `847159a6`** (real realm, READY since 2026-12-24 15:18, created by a test run) keeps retrying, which is correct for a real order. Cancel it via the admin API, or leave it.
4. **Separate staging account** (moves quotas apart). Not done; it needs approval.

## 7. Known limits

- Offers are not reservations; capacity is enforced at accept (`RIDER_AT_CAPACITY`).
- The per-IP limit is per IP; `EVAL_DAILY_ACTOR_LIMIT` is the hard bound.
- Gemini free-tier rate limits are not confirmed from Google's documentation.
- Public rider and restaurant self-signup flag; opening hours stored but not enforced.

## 8. Production change on 2026-12-25 (approved by the owner)

Only migration `0009`'s statement was run on production, at 07:02 UTC:
`CREATE INDEX IF NOT EXISTS idx_processed_messages_created_at ON processed_messages (created_at)`.

- Restore point taken first: Time Travel bookmark `0000000b-00001107-0000514c-11e3bde9b40e36018796995ee686c9ef`.
- No rows changed: `processed_messages` held 2,169 rows before and after. The preserved audit event is still REJECTED, `order_not_found`. `/health` returns 200.
- The cleanup now uses the index (`SEARCH … USING INDEX idx_processed_messages_created_at`). Production reads fell from about 2,180 rows a minute to 12–19 (about 3.1M a day down to about 25k).
- It was run with `d1 execute`, not `migrations apply`, so the pending `0005`–`0008` were not applied. `d1_migrations` still ends at `0004`. When the full release runs `migrations apply`, `0009` runs again and does nothing (`IF NOT EXISTS`).
- Production code is unchanged (version `51219859`). Queues stays exhausted until 00:00 UTC, so production dispatch remains stalled until then or until the release.
