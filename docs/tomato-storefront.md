# TOMATO storefront: web app, payments and dashboards

TOMATO is the customer-facing food delivery app on top of the Tomato Live backend. It has an original brand (tomato-red mark with a green leaf, tagline **Good food. Delivered fresh.**). The visual design, logo and copy are written for this project, and it uses no assets from other food-delivery products.

**Live:** https://tomato-live.mahimachandna28.workers.dev (staging: https://tomato-live-staging.mahimachandna28.workers.dev)

> **Demo data.** Restaurants, menus, ratings, offers and prices are samples, and they are labelled as such in the app (home page, footer, `GET /api/catalog` → `note`). Food photos come from Pexels, which is free to use under the [Pexels license](https://www.pexels.com/license/). Each photo id was checked by eye against its dish.

## What is in it

| Area | Pages | Backend |
|---|---|---|
| Storefront | `/` home (hero, location picker with popular areas in 20 cities, search, categories available nearby, offers, recommended, best-selling dishes, top-rated, popular cuisines, footer) · `/search` (restaurant and dish search, category / price / rating / pure-veg / open-now filters, sort by relevance, popularity, rating, delivery time and price, live suggestions, empty and loading states) | `GET /api/catalog?lat&lng` |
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
- **Seeding:** `POST /api/admin/catalog/seed` (admin) seeds the demo catalogue: 182 restaurants and 2,037 dishes in 20 Indian cities (the 12 original central-Delhi restaurants plus the India set; see [India demo catalogue](#india-demo-catalogue)). It is idempotent and never overwrites menu edits. `?city=<slug>` seeds one city.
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


## India demo catalogue

Customers anywhere in the 20 cities below see restaurants that actually deliver to their address. All brands are fictional and every listing is marked as demo data (`is_demo`, a "Demo listing · not a real business" label on the restaurant page, and the catalogue `note`).

| City | Restaurants | Dishes | Localities |
| --- | ---: | ---: | --- |
| Delhi NCR | 26 (12 original + 14) | 253 | Connaught Place, Karol Bagh, Saket, Dwarka, Rohini, Hauz Khas, Lajpat Nagar, Rajouri Garden, Cyber City (Gurugram), Sector 18 (Noida), plus the original central-Delhi addresses |
| Mumbai | 14 | 175 | Bandra West, Andheri West, Powai, Colaba, Dadar, Lower Parel, Juhu, Malad West |
| Bengaluru | 13 | 154 | Indiranagar, Koramangala, Whitefield, HSR Layout, Jayanagar, Malleshwaram, Electronic City |
| Hyderabad | 11 | 131 | Madhapur, Gachibowli, Banjara Hills, Jubilee Hills, Secunderabad, Kukatpally |
| Chennai | 11 | 120 | T. Nagar, Adyar, Anna Nagar, Velachery, Mylapore, Nungambakkam |
| Kolkata | 11 | 120 | Park Street, Salt Lake Sector V, Gariahat, New Town, Ballygunge, Behala |
| Pune | 9 | 87 | Koregaon Park, Baner, Hinjewadi, Kothrud, Viman Nagar, Shivajinagar |
| Jaipur, Lucknow, Ahmedabad | 8 each | 91 / 92 / 90 | 5 localities each |
| Chandigarh, Indore, Kochi | 7 each | 78 / 74 / 91 | 4–5 localities each |
| Bhopal, Patna, Bhubaneswar, Guwahati, Nagpur, Surat, Dehradun | 6 each | 60–76 | 4 localities each |

Locality coordinates were checked against OpenStreetMap (Nominatim). Each restaurant sits 80–600 m from its locality centre.

**How discovery works (server-side).** `GET /api/catalog?lat&lng` returns only restaurants that are active (`is_active`) and whose own `delivery_radius_km` covers the point (6 km in Mumbai and Bengaluru, 7 km in the other metros, 8 km elsewhere, 10 km for the 12 original restaurants). It sorts open restaurants first, then by distance, then by rating, and returns only those restaurants' dishes. When nothing delivers, the list is empty and `location.nearest_city` names the closest demo city; the app shows "No restaurants deliver to … yet" with buttons to change the location or browse that city. Restaurants from another city are never listed because they exist in the database. Popular areas, "Use my current location" and "Enter address manually" all send the point's real coordinates.

**Checkout uses the same rule.** `POST /api/checkout/orders` checks the delivery address's lat/lng against the same restaurant radius (`OUT_OF_DELIVERY_AREA`) and refuses inactive or closed restaurants (`RESTAURANT_CLOSED`). The checkout page warns and disables payment when the chosen address is outside the restaurant's area.

**Each restaurant** has a stable id and slug, name, city, state, locality, postcode, full address, coordinates, cuisines, description, cover photo, rating and review count, preparation time, delivery radius, opening hours and an active flag. **Each dish** (8–15 per restaurant) has a name, description, INR price, photo, category, veg/non-veg mark, availability and preparation time. Prices scale by city tier and vary by restaurant, so menus are not identical. About one dish in thirty is marked sold out, and one restaurant in each of the six largest cities is inactive, so those states appear in the demo. Opening hours are shown but not enforced; `is_open` (set by the partner or admin) controls ordering.

**Seeding is deterministic and idempotent.** The data is generated from `cloudflare/src/catalog/india/` (cities and localities, cuisine concepts with dish libraries, and a seeded generator). Ids are stable UUIDs derived from the slug, and every write is an upsert (users by email, restaurants by partner account, profiles by restaurant, dishes by restaurant + dish slug). Running the seed again creates nothing. It never changes customers, orders, payments, riders or evaluator data. Existing partner passwords and partner-owned fields (dish name, description, price, availability, bestseller; restaurant open/closed and prep time) are kept. New demo partner accounts use `<restaurant-slug>@partners.tomato.local` with the demo password.

**To add a city:** add it with its localities to `india/cities.ts`, give it a concept list in `CITY_PLAN` in `india/plan.ts`, then run `POST /api/admin/catalog/seed?city=<slug>`.

**Known limitation:** demo riders exist only in Delhi, so orders paid in other cities wait for a rider (dispatch finds none nearby).

## Search, delivery area, sign-in and offers (24 December 2026)

**Search.** `GET /api/search?q=&lat=&lng=&limit=` (documented in the storefront OpenAPI) returns dishes,
restaurants and categories for one delivery point. It needs `lat` and `lng`, and searches only restaurants that
deliver there. Matching is case-insensitive and accent-free. It covers partial words, small typos ("piza",
"biriyani", "panner") and dish, restaurant, cuisine, category and menu-section names. Each result carries a 112 px
`thumb_url`. Responses are cached for 30 seconds.

The storefront dropdown (`web/src/components/search.tsx`) behaves as follows:
- Input is debounced (200 ms) and repeated searches come from a small in-memory cache.
- It shows 56 px thumbnails and stays under the input.
- It closes on Escape or an outside click, and is keyboard-driven through `aria-activedescendant`.
- It has distinct states: loading, no results, error with retry, and "not serving this area".

The oversized image had a cause in the CSS: the generic `.photo { width: 100%; height: auto }` rule was declared
after the thumbnail rule with the same specificity, so a 48 px thumbnail stretched to the dropdown's width. The
hero's `overflow: hidden` then clipped it.

**Delivery area.** Each restaurant passes one shared rule (`cloudflare/src/catalog/serviceability.ts`, used by the
Worker and the web app): it must be active, open (the partner's open/closed switch), and within its delivery radius
of the point. That rule decides the home lists, categories, search, the restaurant page and checkout.

If no restaurant passes, the storefront says "Sorry! We’re not serving this area yet." with a change-address
button. It never shows another city instead.

Opening hours are shown but not enforced. Without a delivery point, `/api/catalog` still lists every active
restaurant, as before, for API clients.

Checkout:
- It uses the browsing point and only picks a saved address that is close to it.
- It re-checks the restaurant against the chosen address.
- If the restaurant doesn't deliver there, it explains why and offers to change the address or to find
  restaurants near it.

**Sign-in.** `/login` and `/signup` are one form for everybody (Google or email). The page no longer offers a role.
A public sign-up from the storefront creates a customer, and the role always comes from the server.

The API contract `POST /api/auth/register` is unchanged. It still accepts `restaurant` and `rider` (the evaluator
relies on this) and still refuses `admin`.

**Offers.** Each live coupon shows "Code: X" with a Copy button. Copying uses the Clipboard API, with a fallback
when it's unavailable. Copying never applies the code. Coupons can carry `active` and `valid_until`; expired ones
are hidden and refused at checkout. Restaurant offers only name existing codes.
