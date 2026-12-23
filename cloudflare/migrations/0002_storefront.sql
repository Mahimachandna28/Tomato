-- TOMATO storefront: restaurant profiles and menus, checkout pricing,
-- saved addresses and card-payment attempts (Razorpay, test mode).
-- Additive only: no existing table or column changes, so the evaluated
-- API (orders, dispatch, webhook, eval endpoints) is untouched.

-- Public storefront profile of a restaurant (demo data, see src/catalog).
CREATE TABLE restaurant_profiles (
  restaurant_id    TEXT PRIMARY KEY REFERENCES restaurants (id) ON DELETE CASCADE,
  slug             TEXT NOT NULL UNIQUE,
  cuisines         TEXT NOT NULL,              -- JSON array of display names
  categories       TEXT NOT NULL,              -- JSON array of category slugs
  rating           REAL NOT NULL DEFAULT 4.0 CHECK (rating BETWEEN 0 AND 5),
  rating_count     INTEGER NOT NULL DEFAULT 0,
  cost_for_two     INTEGER NOT NULL CHECK (cost_for_two > 0),
  delivery_fee     INTEGER NOT NULL DEFAULT 0 CHECK (delivery_fee >= 0),
  image            TEXT NOT NULL,              -- photo key (src/catalog/catalog.json "photos")
  offer            TEXT,
  veg_only         INTEGER NOT NULL DEFAULT 0 CHECK (veg_only IN (0, 1)),
  featured         INTEGER NOT NULL DEFAULT 0 CHECK (featured IN (0, 1)),
  sort             INTEGER NOT NULL DEFAULT 0,
  created_at       INTEGER NOT NULL,
  updated_at       INTEGER NOT NULL
);

CREATE TABLE menu_items (
  id             TEXT PRIMARY KEY,
  restaurant_id  TEXT NOT NULL REFERENCES restaurants (id) ON DELETE CASCADE,
  slug           TEXT NOT NULL,
  section        TEXT NOT NULL,                -- menu section shown on the restaurant page
  category       TEXT NOT NULL,                -- category slug used by search and filters
  name           TEXT NOT NULL,
  description    TEXT NOT NULL DEFAULT '',
  price          INTEGER NOT NULL CHECK (price > 0),
  is_veg         INTEGER NOT NULL CHECK (is_veg IN (0, 1)),
  image          TEXT NOT NULL,
  rating         REAL NOT NULL DEFAULT 4.0 CHECK (rating BETWEEN 0 AND 5),
  rating_count   INTEGER NOT NULL DEFAULT 0,
  bestseller     INTEGER NOT NULL DEFAULT 0 CHECK (bestseller IN (0, 1)),
  is_available   INTEGER NOT NULL DEFAULT 1 CHECK (is_available IN (0, 1)),
  customization  TEXT,                         -- template key (src/catalog/catalog.json "customizations")
  sort           INTEGER NOT NULL DEFAULT 0,
  created_at     INTEGER NOT NULL,
  updated_at     INTEGER NOT NULL,
  UNIQUE (restaurant_id, slug)
);
CREATE INDEX menu_items_restaurant_idx ON menu_items (restaurant_id, sort);
CREATE INDEX menu_items_category_idx ON menu_items (category);

CREATE TABLE customer_addresses (
  id          TEXT PRIMARY KEY,
  customer_id TEXT NOT NULL REFERENCES customers (id) ON DELETE CASCADE,
  label       TEXT NOT NULL,
  address     TEXT NOT NULL,
  lat         REAL NOT NULL CHECK (lat BETWEEN -90 AND 90),
  lng         REAL NOT NULL CHECK (lng BETWEEN -180 AND 180),
  is_default  INTEGER NOT NULL DEFAULT 0 CHECK (is_default IN (0, 1)),
  created_at  INTEGER NOT NULL,
  updated_at  INTEGER NOT NULL
);
CREATE INDEX customer_addresses_customer_idx ON customer_addresses (customer_id);

-- Server-computed price breakdown and contact details of a storefront order.
-- orders.total is the amount payable; order_items hold the priced lines.
CREATE TABLE order_checkouts (
  order_id      TEXT PRIMARY KEY REFERENCES orders (id) ON DELETE CASCADE,
  subtotal      INTEGER NOT NULL,
  delivery_fee  INTEGER NOT NULL,
  tax           INTEGER NOT NULL,
  discount      INTEGER NOT NULL,
  coupon        TEXT,
  lines         TEXT NOT NULL,                 -- JSON: menu item ids, options, prices
  contact_name  TEXT NOT NULL,
  contact_phone TEXT NOT NULL,
  address_label TEXT,
  created_at    INTEGER NOT NULL
);

-- Card payments through Razorpay. One CREATED attempt per order is reused;
-- a verified payment is applied through the same coordinator path as the
-- challenge webhook (payment_events dedupe + amount check).
CREATE TABLE payment_attempts (
  id                  TEXT PRIMARY KEY,
  order_id            TEXT NOT NULL REFERENCES orders (id) ON DELETE CASCADE,
  provider            TEXT NOT NULL DEFAULT 'razorpay',
  mode                TEXT NOT NULL CHECK (mode IN ('test', 'live')),
  provider_order_id   TEXT NOT NULL UNIQUE,
  provider_payment_id TEXT,
  amount              INTEGER NOT NULL,       -- rupees (orders.total)
  status              TEXT NOT NULL DEFAULT 'CREATED'
                      CHECK (status IN ('CREATED', 'SUCCEEDED', 'FAILED', 'CANCELLED')),
  error_code          TEXT,
  error_reason        TEXT,
  created_at          INTEGER NOT NULL,
  updated_at          INTEGER NOT NULL
);
CREATE INDEX payment_attempts_order_idx ON payment_attempts (order_id, created_at);
-- At most one open (CREATED) attempt per order: concurrent "Pay" clicks reuse it.
CREATE UNIQUE INDEX payment_attempts_one_open_idx ON payment_attempts (order_id) WHERE status = 'CREATED';
