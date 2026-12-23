-- Payment-first storefront checkout.
--
-- A storefront checkout no longer creates an `orders` row. It creates a
-- pending-payment record here; the real order (status PLACED, payment
-- SUCCEEDED) is inserted only when the payment has been verified on the
-- server (Razorpay Checkout signature + payment lookup, or a signed Razorpay
-- webhook). Restaurants, dispatch and the order state machine only ever read
-- `orders`, so an unpaid checkout can never be accepted, dispatched or
-- delivered. The challenge API (POST /api/orders, the signed payment webhook,
-- evaluator hooks) and its order status values are unchanged.
--
-- The record id becomes the order id when it is placed, so links, the
-- Razorpay receipt and payment attempts keep one identifier throughout.

CREATE TABLE checkout_sessions (
  id                  TEXT PRIMARY KEY,           -- = orders.id once placed
  customer_id         TEXT NOT NULL REFERENCES customers (id),
  restaurant_id       TEXT NOT NULL REFERENCES restaurants (id),
  status              TEXT NOT NULL DEFAULT 'AWAITING_PAYMENT'
                      CHECK (status IN ('AWAITING_PAYMENT', 'PLACED', 'CANCELLED')),
  payment_status      TEXT NOT NULL DEFAULT 'PENDING'
                      CHECK (payment_status IN ('PENDING', 'FAILED', 'SUCCEEDED')),
  total               INTEGER NOT NULL CHECK (total > 0),   -- rupees payable
  currency            TEXT NOT NULL DEFAULT 'INR',
  items               TEXT NOT NULL,              -- JSON [{name, unit_price, quantity}] (becomes order_items)
  delivery_lat        REAL NOT NULL CHECK (delivery_lat BETWEEN -90 AND 90),
  delivery_lng        REAL NOT NULL CHECK (delivery_lng BETWEEN -180 AND 180),
  delivery_address    TEXT,
  notes               TEXT,
  subtotal            INTEGER NOT NULL,
  delivery_fee        INTEGER NOT NULL,
  tax                 INTEGER NOT NULL,
  discount            INTEGER NOT NULL,
  coupon              TEXT,
  lines               TEXT NOT NULL,              -- JSON quote lines (becomes order_checkouts.lines)
  contact_name        TEXT NOT NULL,
  contact_phone       TEXT NOT NULL,
  address_label       TEXT,
  idempotency_key     TEXT NOT NULL,
  request_hash        TEXT NOT NULL,
  provider_payment_id TEXT,                       -- the payment that placed it
  refund_required     INTEGER NOT NULL DEFAULT 0, -- money received that did not place an order
  cancel_reason       TEXT,
  created_at          INTEGER NOT NULL,
  updated_at          INTEGER NOT NULL,
  paid_at             INTEGER,
  cancelled_at        INTEGER,
  -- A placed record always has a confirmed payment; an awaiting one never does.
  CONSTRAINT checkout_placed_is_paid CHECK (status <> 'PLACED' OR payment_status = 'SUCCEEDED'),
  CONSTRAINT checkout_awaiting_is_unpaid CHECK (status <> 'AWAITING_PAYMENT' OR payment_status <> 'SUCCEEDED')
);
CREATE UNIQUE INDEX checkout_sessions_idem_idx ON checkout_sessions (customer_id, idempotency_key);
CREATE INDEX checkout_sessions_customer_idx ON checkout_sessions (customer_id, status, created_at);

-- payment_attempts.order_id now names a checkout session (or, for orders created
-- before this migration, an order), so it can no longer reference orders(id).
-- Nothing references payment_attempts, so rebuilding it cannot cascade anywhere.
CREATE TABLE payment_attempts_v2 (
  id                  TEXT PRIMARY KEY,
  order_id            TEXT NOT NULL,              -- checkout_sessions.id (= orders.id once placed)
  provider            TEXT NOT NULL DEFAULT 'razorpay',
  mode                TEXT NOT NULL CHECK (mode IN ('test', 'live')),
  provider_order_id   TEXT NOT NULL UNIQUE,
  provider_payment_id TEXT,
  amount              INTEGER NOT NULL,           -- rupees
  status              TEXT NOT NULL DEFAULT 'CREATED'
                      CHECK (status IN ('CREATED', 'SUCCEEDED', 'FAILED', 'CANCELLED')),
  error_code          TEXT,
  error_reason        TEXT,
  created_at          INTEGER NOT NULL,
  updated_at          INTEGER NOT NULL
);
INSERT INTO payment_attempts_v2
  (id, order_id, provider, mode, provider_order_id, provider_payment_id, amount, status, error_code, error_reason, created_at, updated_at)
  SELECT id, order_id, provider, mode, provider_order_id, provider_payment_id, amount, status, error_code, error_reason, created_at, updated_at
    FROM payment_attempts;
DROP TABLE payment_attempts;
ALTER TABLE payment_attempts_v2 RENAME TO payment_attempts;
CREATE INDEX payment_attempts_order_idx ON payment_attempts (order_id, created_at);
-- At most one open (CREATED) attempt per checkout: concurrent "Pay" clicks reuse it.
CREATE UNIQUE INDEX payment_attempts_one_open_idx ON payment_attempts (order_id) WHERE status = 'CREATED';
