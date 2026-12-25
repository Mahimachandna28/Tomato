# Production deployment checklist (Cloudflare)

Prepared 2026-12-24. **Nothing here has been run against production.** Every
production step needs the owner's explicit approval first.

## 1. What would be released

| Item                                     | Value                                                                                                                               |
| ---------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| Release commit                           | `19c6302` (the code verified on staging)                                                                                            |
| Staging version that passed verification | `3d8042f2-ccc9-4f5e-97b8-acc77cff3d59` (`tomato-live-staging`, tag `19c6302`)                                                       |
| Production now                           | version `51219859-0840-4cec-931e-1e1170e43b78`, commit `648c9de`, deployed 2026-12-23 15:41 UTC                                     |
| Commits between them                     | 17                                                                                                                                  |
| Pending production migrations            | `0005_eval_isolation`, `0006_payment_first_checkout`, `0007_india_catalog`, `0008_eval_rate_limit`, `0009_processed_messages_index` |

Build from the exact commit, not from `main`:

```bash
git worktree add /tmp/tomato-release 19c6302
cd /tmp/tomato-release/cloudflare && npm ci && node scripts/build-web.mjs
```

## 2. Decisions the owner must make first

1. **AI support on production.**
   - At `19c6302`, production config has `AI_PROVIDER: "none"`, so `/api/support/ask` answers with the deterministic fallback (`mode: "fallback"`, `fallback_reason: "provider_disabled"`).
   - AI mode would need a one-line config commit: `AI_PROVIDER: "gemini"`, `AI_MODEL: "gemini-3.5-flash-lite"` in the top-level `vars`. It also needs the production secret `AI_API_KEY`.
   - On Gemini's free tier, Google may use prompts to improve its products, and human reviewers may read them. Production holds real customers' order data, though names, addresses and contact details are never sent. A paid Gemini key avoids this.
2. **India demo catalogue seed** on production: optional and separate. It is not part of this release.
3. **Razorpay** stays disabled on production. No Razorpay secrets exist there, so checkout shows "Card payments are not configured". Live keys are out of scope (see `docs/razorpay-production-plan.md`, Phase 3).

## 3. Pre-flight (read-only, before the window)

- [ ] `npx vitest run` in `cloudflare/` at `19c6302`: 220/220 (last run 2026-12-25).
- [ ] Root `npm test` (193/193), lint, typecheck and format are clean.
- [ ] Production secrets present by name: `JWT_SECRET`, `PAYMENT_WEBHOOK_SECRET`, `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`. Add `AI_API_KEY` only if decision 1 is yes; the owner sets it in the dashboard, and nobody pastes or prints it.
- [ ] Google OAuth: the authorised redirect URI `https://tomato-live.mahimachandna28.workers.dev/api/auth/oauth/google/callback` is still in the Google Cloud console. The OAuth code is unchanged since `648c9de`.
- [ ] Cloudflare usage today is below free-tier limits: Workers requests, D1 writes and Queues operations. Queues ran out on 2026-12-24; dispatch now falls back to direct dispatch, but check anyway.
- [ ] Note the production row counts (2026-12-24): 57 orders, 14 open, 712 users (689 evaluator), 0 `payment_attempts`.
- [ ] The preserved audit event `evt_prodaudit_e25d659f-…` exists (REJECTED, `order_not_found`). It must be unchanged afterwards.

## 4. Restore point

```bash
cd cloudflare
npx wrangler d1 time-travel info DB            # record the bookmark printed here
npx wrangler d1 export DB --remote --output /secure/local/tomato-prod-$(date -u +%Y%m%dT%H%MZ).sql
```

- The export contains password hashes and personal data. Keep it local and **never commit it**.
- D1 Time Travel keeps 30 days of history, so the bookmark alone is enough to restore. The export is a second copy.

## 5. Deployment steps (each needs approval)

1. Apply the migrations, in order, as listed by `wrangler d1 migrations list DB --remote`:
   ```bash
   npx wrangler d1 migrations apply DB --remote
   ```
   - `0005`: adds `is_eval` columns, marks evaluator accounts (`eval-%@eval.tomato.local`) and adds the `eval_usage` table.
   - `0006`: adds `checkout_sessions` and rebuilds `payment_attempts` by copy, drop and rename (0 rows on production).
   - `0007`: adds catalogue columns (additive).
   - `0008`: adds the `rate_limit_windows` table (additive).
   - `0009`: adds an index on `processed_messages(created_at)` (additive; stops the per-minute full-table scan). **The index already exists on production** (created 2026-12-25 07:02 UTC with `d1 execute`); the migration is `IF NOT EXISTS`, so applying it again only records it.
   - Old code keeps serving during the migration. If a statement fails, D1 rolls that migration back and later ones do not run. Stop and restore if anything looks wrong.
2. Deploy the exact build:
   ```bash
   npx wrangler deploy --tag 19c6302
   ```
   Record the new version ID.
3. Wait about 60 s for the deploy to propagate.

## 6. Post-deploy verification (read-mostly)

| Check                       | Expected                                                                                                                                                                          |
| --------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /health`               | 200, `runtime: cloudflare-workers`                                                                                                                                                |
| `/openapi.json` operations  | 61, identical to staging; adds `GET /api/checkout/sessions`, `GET /api/checkout/sessions/{id}`, `POST /api/checkout/sessions/{id}/cancel`, `POST /api/geocode`, `GET /api/search` |
| `/docs`                     | 200, Swagger UI renders                                                                                                                                                           |
| `/checkout`                 | the new bundle (1143 bytes on staging vs 923 on production now)                                                                                                                   |
| Evaluator flow              | `POST /api/eval/actors`, then order with `Idempotency-Key`, signed webhook, READY, offer to the evaluator rider, accept, delivered                                                |
| Webhook replay              | second delivery of the same event ID gives `409 DUPLICATE_EVENT` (unchanged)                                                                                                      |
| Realm isolation             | an evaluator rider never sees a real order; a real customer never sees evaluator restaurants                                                                                      |
| Eval actor rate limit       | 429 `RATE_LIMITED` with `Retry-After: 60` after 60 calls per minute from one IP                                                                                                   |
| Support                     | 200 for the owner; 403 `FORBIDDEN_OWNERSHIP` for another customer; 404 for an unknown order; `mode` as decided in §2                                                              |
| Google sign-in              | owner signs in once on production                                                                                                                                                 |
| Payments                    | checkout shows card payments not configured; no Razorpay keys on production                                                                                                       |
| Audit event                 | `evt_prodaudit_e25d659f-…` unchanged                                                                                                                                              |
| Worker logs (Observability) | no new `error` level events in 10 min                                                                                                                                             |

## 7. Rollback

- **Code only** (no schema problem): `npx wrangler rollback 51219859-0840-4cec-931e-1e1170e43b78`.
  - Old code with the new schema has not been tested.
  - The migrations are additive except 0006, which rebuilds `payment_attempts`. That table holds 0 rows on production.
  - Restore the database too unless there is a reason not to.
- **Code and data:** roll back the code, then:
  ```bash
  npx wrangler d1 time-travel restore DB --bookmark=<bookmark from §4>
  ```
  This discards every write after the bookmark: orders, sign-ups, webhooks. Keep the window short and announce it.
- **Last resort:** re-import the §4 export into a fresh D1 database and rebind it.

## 8. Cost

- **Cloudflare:** the free plan stays. This release adds about 1 D1 write per evaluator actor call and none elsewhere.
- **Queues:** daily free operations were used up on 2026-12-24 by load testing. Dispatch no longer depends on them, but heavy load tests should not run on the day of the release.
- **Gemini:** $0 on the free tier, within its rate limits. Over the limit, support answers in fallback mode.
- **Razorpay:** none, payments stay disabled.
