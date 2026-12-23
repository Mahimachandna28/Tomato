# Razorpay in production: deployment plan

Status: **plan only. Nothing here has been done.** Production (`tomato-live`) still runs the
build from before payment-first and has no Razorpay secrets. Live payments stay off until
the owner approves each phase below separately.

## 0. Where things stand

| Item | Staging | Production |
| --- | --- | --- |
| Payment-first checkout (migration 0006) | after approval | not deployed |
| Migration 0005 | applied | **not applied** (0006 assumes 0005; apply in order) |
| Razorpay keys | TEST keys (`rzp_test_…`) as Worker secrets | none |
| Live keys | refused in code | refused in code |

`razorpayConfig()` (`cloudflare/src/payments/razorpay.ts`) refuses every `rzp_live_` key
and there is no override variable; a test asserts it. Live payments therefore need a code
change (Phase 3), reviewed and deployed on its own. Production can't take live money by
accident.

## Phase 1: payment-first on production with Razorpay still disabled

Goal: production gets the correct order lifecycle without taking any card payments.

1. Back up the production D1: `wrangler d1 export DB --remote --output prod-before-0005-0006.sql`
   (kept outside git), and note the Time Travel bookmark:
   `wrangler d1 time-travel info DB`.
2. Apply migrations in order: `wrangler d1 migrations apply DB --remote` (0005, then 0006).
   0006 only adds `checkout_sessions` and rebuilds `payment_attempts` (no table references it,
   so nothing cascades); `orders` and its child tables are untouched.
3. Deploy the Worker: `node scripts/build-web.mjs && wrangler deploy`.
4. Verify: `/ready`. Checkout creates `AWAITING_PAYMENT`. The page shows "Complete your payment".
   The Pay button says card payments are not configured. Restaurants don't see the checkout.
   `POST /api/orders` and the challenge webhook still work.
5. Leave the rejected audit event `evt_prodaudit_e25d659f-…` untouched.

## Phase 2: Razorpay TEST mode on production (optional rehearsal)

Same secrets as staging, but on production: `RAZORPAY_KEY_ID` (`rzp_test_…`),
`RAZORPAY_KEY_SECRET`, `RAZORPAY_WEBHOOK_SECRET`. The owner sets them in the Cloudflare dashboard
or with `wrangler secret put`; they are never pasted into chat or committed. Then add a test-mode
webhook in Razorpay pointing at production (see §Webhook), and run the staging test list
against production with test cards.

## Phase 3: live keys (needs separate written approval)

### Credentials (the owner creates them in the Razorpay dashboard, Live mode)

| Secret | Where | Notes |
| --- | --- | --- |
| `RAZORPAY_KEY_ID` | Worker secret | `rzp_live_…`; sent to the browser (public by design) |
| `RAZORPAY_KEY_SECRET` | Worker secret | never leaves the Worker; signs/verifies Checkout, calls the payments API |
| `RAZORPAY_WEBHOOK_SECRET` | Worker secret | a new random value (32+ chars) entered both in Razorpay and in the Worker |

Prerequisites on Razorpay's side: KYC/activation completed, website/business details approved,
settlement account verified. Payment capture should be **automatic**; the Worker also captures
`authorized` payments itself.

### Code change (separate PR, reviewed, own deploy)

- Replace the "test keys only" rule with an explicit mode. Example: `RAZORPAY_MODE=live` (a plain
  var in `wrangler.jsonc` under `env.production` only), plus a key id that matches the mode.
  A test key in live mode or a live key in test mode is refused. Staging stays test-only in code.
- `payment_attempts.mode` already records `test`/`live`; an open test attempt is never reused for live.
- The UI's "TEST MODE" line disappears automatically (`config.mode`).
- Update the unit test that asserts live keys are refused so it covers the new rule.

### Webhook

- URL: `https://tomato-live.mahimachandna28.workers.dev/api/payments/razorpay/webhook`
  (or the custom domain when one exists).
- Events: `payment.captured`, `order.paid`, `payment.failed`. Nothing else is needed.
- Secret: the `RAZORPAY_WEBHOOK_SECRET` above. The Worker verifies `X-Razorpay-Signature`
  (HMAC-SHA256 of the raw body) in constant time; unsigned/forged calls get 401.
- Razorpay retries failed deliveries, and duplicates are expected. Placement is exactly-once
  (orders primary key = checkout id, one D1 batch), so retries return `duplicate`.

### Security checks before switching on

- [ ] Secrets present only as Worker secrets (`wrangler secret list` shows names, no values); nothing in git, logs or `.dev.vars` of any shared machine.
- [ ] `GET /api/payments/razorpay/config` on production returns `mode: live` and the live key id, and nothing else.
- [ ] Forged webhook → 401; wrong amount → 422 and no order; a valid Checkout signature with a payment of another Razorpay order → 422.
- [ ] The challenge webhook (`/api/payments/webhook`, public secret) **cannot** pay storefront checkouts (covered by tests; re-check live).
- [ ] Rate limits active on the payment routes; no payment payloads or secrets appear in Worker logs (`wrangler tail`).
- [ ] A real ₹1 live payment end to end (a dedicated test restaurant/menu item priced ₹1), then a refund of it from the Razorpay dashboard.
- [ ] Refund handling decided: today, payment after cancel and double payment are **flagged** (`checkout_sessions.refund_required`, payment_events `IGNORED`). Refunds are manual from the Razorpay dashboard. Someone must own that queue before going live.

### Rollback

- **Stop taking payments immediately:** delete `RAZORPAY_KEY_SECRET` (`wrangler secret delete RAZORPAY_KEY_SECRET`).
  The config switches to `NOT_CONFIGURED` and Pay is hidden. Webhooks for payments already
  made still verify only if `RAZORPAY_WEBHOOK_SECRET` stays, so keep that secret until every
  in-flight payment is settled.
- **Code rollback:** `wrangler rollback` to the previous version (`wrangler deployments list`).
  Migrations 0005/0006 are additive and stay. Older Worker code ignores `checkout_sessions`,
  so unpaid checkouts made in between just expire. Any paid ones are already real orders.
- **Database:** don't restore the D1 backup unless data is corrupted, because a restore drops
  orders placed since. If needed, use `wrangler d1 time-travel restore DB --bookmark=<bookmark>`.
- After any rollback, reconcile: compare Razorpay "Captured" payments against
  `payments`/`checkout_sessions` and refund anything without an order.
