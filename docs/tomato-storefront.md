# TOMATO storefront: web app, payments and dashboards

TOMATO is the customer-facing food delivery app on top of the Tomato Live backend. It has an original brand (tomato-red mark with a green leaf, tagline **Good food. Delivered fresh.**). The visual design, logo and copy are written for this project, and it uses no assets from other food-delivery products.

**Live:** https://tomato-live.mahimachandna28.workers.dev (staging: https://tomato-live-staging.mahimachandna28.workers.dev)

> **Demo data.** Restaurants, menus, ratings, offers and prices are samples, and they are labelled as such in the app (home page, footer, `GET /api/catalog` → `note`). Food photos come from Pexels, which is free to use under the [Pexels license](https://www.pexels.com/license/). Each photo id was checked by eye against its dish.

## What is in it

| Area | Pages | Backend |
|---|---|---|
| Storefront | `/` home (hero, location picker, search, 13 categories, offers, recommended, best-selling dishes, top-rated, popular cuisines, footer) · `/search` (restaurant and dish search, category / price / rating / pure-veg / open-now filters, sort by relevance, popularity, rating, delivery time and price, live suggestions, empty and loading states) | `GET /api/catalog?lat&lng` |
| Restaurant | `/restaurant/:slug` (cover, logo, rating, delivery time and fee, cost for two, cuisines, offer, open/closed, menu sections, in-menu search, veg-only toggle, veg/non-veg marks, Bestseller tags) · `/restaurant/:slug/item/:item` (dish sheet: large photo, description, rating, ₹ price, customisation groups with required/optional/max rules, quantity) | `GET /api/catalog/restaurants/:slug` |
| Cart and checkout | `/cart` (quantities, remove, coupons, bill estimate) · `/checkout` (saved or new address with area or GPS, contact and phone validation, notes, **server-verified bill**: item total, delivery fee, coupon, GST 5%, total) | `POST /api/checkout/quote`, `POST /api/checkout/orders` |
| Payment | order page payment panel: Razorpay Checkout (test mode). The simulated test payment is shown to admins only, and the API accepts it only for evaluator test orders and admins | `/api/payments/razorpay/*`, `/api/eval/payments/:id/succeed` |
| Customer | `/orders` (history, active/past filter) · `/orders/:id` (live map, rider, ETA, status timeline, bill, delivery details, cancel while PLACED, reorder, AI support; unpaid checkouts show "Complete your payment" and appear under "Awaiting payment") · `/account` (profile, saved addresses) | `GET /api/orders`, SSE `/api/orders/:id/track`, `/api/orders/:id/details`, `/api/me/*`, `/api/support/ask` |
| Rider | `/rider` (online/offline, device GPS or simulated GPS, offers with countdown, accept/reject, active deliveries with restaurant and customer details and call link, picked up / delivered, history, map, stats) | `/api/riders/:id`, `/offers`, `/location`, `/availability`, `POST /api/orders/:id/status` |
| Restaurant partner | `/partner` (open/closed, prep time, live board New → Preparing → Ready → Out for delivery, accept/reject with reason, mark ready, hand over, history, menu management: stock toggle, edit name/description/price/bestseller, add dish, insights) | `/api/partner/*`, `POST /api/orders/:id/status` |
| Admin | `/admin` (revenue, orders, AOV, riders online, delivery time and on-time rate, users; orders by status; payments and Razorpay attempts; live orders; tabs for orders with cancel, payments, customers, riders, restaurants with open/close) | `/api/admin/*`, `GET /api/orders` |

Role pages are guarded: signed-out visitors are sent to `/login?next=…`, and a signed-in user of another role sees a "not for your account" page. The API enforces the same rules on every request.

## How it is built

- **Code:** Preact + TypeScript (`web/src`), bundled by esbuild (`web/build-app.mjs`) into `web/assets/app.js` and `app.css`. The bundle is generated and gitignored. `web/assets/config.js` stays a separate runtime file holding the API origin.
- **Structure:** `lib/` (API client and session, router, stores, cart, catalogue, location, payments, formatting), `components/` (header, search with suggestions, location picker, cards, dish sheet, map, UI primitives), `pages/`.
- **Pricing is server-side.** The cart shows an estimate, labelled as one. Checkout asks `POST /api/checkout/quote` for the real bill. `POST /api/checkout/orders` prices the cart again from the database, rejects unknown, unavailable or mis-configured items, checks the coupon and the delivery radius, and returns `409 PRICE_CHANGED` with the new quote if `expected_total` differs. The order total is never taken from the browser.
- **No duplicate orders:** the checkout reuses one `Idempotency-Key` per cart and total, so a double-click or a retry after a network error returns the same order. This is tested in the browser: a double-click produced exactly one order.
- **No duplicate payments:**
  - One open Razorpay order per TOMATO order, enforced by a unique index.
  - Verification is idempotent per payment id.
  - Payment goes through the same `applyPayment` path as the challenge webhook, which deduplicates by event id and checks the amount.
  - A second pay attempt on a paid order returns `ALREADY_PAID`.
- **Live tracking:** `EventSource` on the existing SSE endpoint, with snapshot, status, location and ETA events. It reconnects automatically and falls back to polling while disconnected.
- **Images:** Pexels CDN at the exact rendered size, with 2× `srcset`, lazy loading, fixed aspect ratios and a branded fallback tile when a photo fails, so the page never shows a broken image.
- **Accessibility:**
  - Skip link and labelled controls.
  - Keyboard-navigable suggestions, and dialogs with focus trap and Escape to close.
  - `aria-live` for quantities, ETA and toasts.
  - Visible focus rings and reduced-motion support.
- **Responsive:** mobile first, checked at 375 and 390 px wide (no horizontal overflow) and at 1366 px.
- **Content-Security-Policy (Cloudflare):** `script-src 'self' https://checkout.razorpay.com`, `frame-src` limited to the Razorpay hosts, `img-src 'self' data: https://images.pexels.com`, `connect-src 'self'` plus the Razorpay API, and `frame-ancestors 'none'`. Inline styles are allowed because Razorpay Checkout styles its own frame. Scripts stay strict. API responses keep `default-src 'none'` and `no-referrer`.

## Razorpay (test mode)

The flow is server-driven. The browser only ever sees the public key id.

**Payment-first.** `POST /api/checkout/orders` creates a checkout with status `AWAITING_PAYMENT` (table `checkout_sessions`), not an order. Restaurants, riders, dispatch and the order state machine read only `orders`, so an unpaid checkout is invisible to them. The order (same id, `PLACED`, payment `SUCCEEDED`) is created once, in one D1 batch, only after the payment is verified on the server.

1. The order page shows "Complete your payment" with an "Awaiting payment" badge. There is no timeline or tracking yet (`GET /api/checkout/sessions/:id`).
2. `POST /api/payments/razorpay/order` creates (or reuses) a Razorpay order for the exact server total, in paise, with the TOMATO id as receipt.
3. Razorpay Checkout opens (`checkout.razorpay.com/v1/checkout.js`).
4. On success, `POST /api/payments/razorpay/verify` checks `HMAC_SHA256(order_id|payment_id, key_secret)`. It then fetches the payment from Razorpay and checks that it belongs to this Razorpay order, is for the exact amount in INR, and is captured (an `authorized` payment is captured). Only then is the order placed. If Razorpay can't be reached, nothing is placed (`confirmation: "pending"`), and the page waits for the webhook.
5. If the customer closes the modal, or Checkout reports a failure, `POST /api/payments/razorpay/failure` records it. The checkout stays payable, and the page offers "Retry payment".
6. `POST /api/payments/razorpay/webhook` (signature `X-Razorpay-Signature`) handles `payment.captured` and `order.paid` (places the order if it isn't placed yet, else `duplicate`) and `payment.failed`.
7. `POST /api/checkout/sessions/:id/cancel` abandons an unpaid checkout. A payment that still arrives afterwards (or a second payment) never creates an order. It is flagged `refund_required`.

Orders created by the challenge `POST /api/orders` keep their contract (`PLACED` + payment `PENDING`, paid by the signed challenge webhook). The public challenge webhook secret can't pay a storefront checkout.

**The challenge webhook `POST /api/payments/webhook` and its `X-Signature` format are unchanged.**

**Test mode only.** Only `rzp_test_…` key ids are accepted. A `rzp_live_` key is always refused (`LIVE_KEYS_REFUSED`), and there is no setting that enables live payments.

### Turning it on

Add three **secrets** to the Worker in the Cloudflare dashboard: **Workers & Pages → tomato-live → Settings → Variables and Secrets → Add → Type: Secret**. Use the values from the Razorpay Dashboard in **Test Mode** (Account & Settings → API Keys, and Webhooks):

| Secret | Value |
|---|---|
| `RAZORPAY_KEY_ID` | `rzp_test_…` |
| `RAZORPAY_KEY_SECRET` | the test key secret |
| `RAZORPAY_WEBHOOK_SECRET` | the secret you set on a webhook pointing at `https://tomato-live.mahimachandna28.workers.dev/api/payments/razorpay/webhook` (events: payment.captured, payment.failed, order.paid) |

Or, from `cloudflare/`, run `npx wrangler secret put RAZORPAY_KEY_ID` (and the same for the other two). Don't put the values in `wrangler.jsonc`, in code or in chat. `GET /api/payments/razorpay/config` then reports `"enabled": true, "mode": "test"`, and the order page shows **Pay with Razorpay**. Until then it says card and UPI payments are not configured, and in evaluation mode it offers the simulated test payment.

## Backend additions (Cloudflare Worker only)

The additions are listed below. Existing endpoints, response formats, the order state machine, dispatch, queues, SSE, ETA, AI support and the evaluator endpoints are unchanged. The Node/Express backend keeps its API; the storefront needs the Cloudflare deployment.

- **Migration `0002_storefront.sql`** is additive. It creates:
  - `restaurant_profiles`
  - `menu_items`
  - `customer_addresses`
  - `order_checkouts` (the bill breakdown per order)
  - `payment_attempts`
- **Seeding:** `POST /api/admin/catalog/seed` (admin) seeds 12 restaurants and 84 dishes. It is idempotent and never overwrites menu edits.
- **Orders:** checkout orders are created by the same `ordersService.create` (same transaction, idempotency and events). `total` is the server-computed amount payable. The delivery fee and GST are also stored as order lines so restaurants and riders see them. The full breakdown (subtotal, fee, GST, coupon discount) is in `order_checkouts` and served by `GET /api/orders/:id/details`.
- **Rider availability:** `POST /api/riders/:id/availability {online:false}` releases a rider's pending offers and queues those orders for dispatch (the queue consumer offers them to the next rider, never the request itself).
- **Endpoints:** all of them are in `/docs` (OpenAPI, 49 paths). A test checks that every storefront route is documented.

## Test results (23 December 2026)

Production Worker version `f9760b0a` (staging `6734c40e`), after the queue-only dispatch fix; the suites below were re-run on it with the same results (Worker tests now 84/84).

| Suite | Result |
|---|---|
| Cloudflare Worker tests (`cd cloudflare && npm test`) | **84 / 84** passed. Includes the storefront tests: catalogue, pricing, coupons, option rules, 5 concurrent checkouts → 1 order, refusals, Razorpay create/reuse/verify/duplicate/failure/webhook/live-key refusal, partner menu, addresses, rider offline, admin, OpenAPI coverage, page headers |
| Node tests (`npm test`) | **188 / 188** passed |
| Typecheck (root, web, Worker) · ESLint · Prettier | clean |
| Browser journey, local `wrangler dev` | **45 / 45** |
| Browser journey, staging | **45 / 45** |
| Browser journey, **production** | **45 / 45**: home and images (no broken images), search, filters and suggestions, menu and customisation, cart and coupon, login, server-verified checkout, double-click → one order, order total = server quote, simulated test payment, restaurant accept and ready, rider offer, accept, pickup and delivery, live rider pin, ETA and status on the customer page, reorder, history, admin tabs, mobile layout, role guard, no page errors, no 5xx |
| Production smoke (`scripts/smoke-live.mjs`) | **71 / 71** |
| Production read-only audit (`scripts/audit-readonly.mjs`) | **52 / 52** |
| Worker errors in Cloudflare analytics during verification | **0** (1,299 requests) |

**Not verified:**

- **Razorpay Checkout with real test keys.** No test keys are configured yet, and this session's network cannot reach `checkout.razorpay.com` or `api.razorpay.com`. The server side (order creation, signature verification, duplicates, failure, webhook) is covered by unit tests with a stubbed Razorpay API. Verify it in a browser after adding the secrets:
  1. Pay with a Razorpay test card or `success@razorpay` UPI.
  2. Then try `failure@razorpay`.
  3. Then close the modal.
- **Refunds** for paid orders that are cancelled are not automated. The app says so and admin can see the payment.
