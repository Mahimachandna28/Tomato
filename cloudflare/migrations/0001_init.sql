-- Tomato Live on Cloudflare D1 (SQLite).
--
-- Same tables and invariants as the PostgreSQL schema (prisma/schema.prisma +
-- prisma/migrations/*/migration.sql), adapted to SQLite:
--   * ids are TEXT UUIDs, timestamps are INTEGER epoch milliseconds taken from
--     the database clock (unixepoch('subsec')), JSON is TEXT.
--   * enum columns are CHECK constraints.
--   * the partial unique indexes and CHECK constraints that made races safe in
--     PostgreSQL exist here too: they are the last line of defence behind the
--     dispatch coordinator (Durable Object), and a violation rolls back the
--     whole D1 batch (transaction) it belongs to.

PRAGMA foreign_keys = ON;

CREATE TABLE users (
  id            TEXT PRIMARY KEY,
  email         TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  role          TEXT NOT NULL CHECK (role IN ('customer', 'restaurant', 'rider', 'admin')),
  name          TEXT NOT NULL,
  created_at    INTEGER NOT NULL,
  updated_at    INTEGER NOT NULL
);
CREATE INDEX users_role_idx ON users (role);

CREATE TABLE customers (
  id          TEXT PRIMARY KEY,
  user_id     TEXT NOT NULL UNIQUE REFERENCES users (id) ON DELETE CASCADE,
  phone       TEXT,
  default_lat REAL,
  default_lng REAL,
  created_at  INTEGER NOT NULL,
  updated_at  INTEGER NOT NULL
);

CREATE TABLE restaurants (
  id           TEXT PRIMARY KEY,
  user_id      TEXT NOT NULL UNIQUE REFERENCES users (id) ON DELETE CASCADE,
  name         TEXT NOT NULL,
  address      TEXT,
  lat          REAL NOT NULL CHECK (lat BETWEEN -90 AND 90),
  lng          REAL NOT NULL CHECK (lng BETWEEN -180 AND 180),
  prep_minutes INTEGER NOT NULL DEFAULT 15 CHECK (prep_minutes > 0),
  is_open      INTEGER NOT NULL DEFAULT 1 CHECK (is_open IN (0, 1)),
  created_at   INTEGER NOT NULL,
  updated_at   INTEGER NOT NULL
);
CREATE INDEX restaurants_lat_lng_idx ON restaurants (lat, lng);

-- Live coordinates and last-seen replace the Redis GEO index: a rider is
-- online only while last_seen_at is within RIDER_OFFLINE_AFTER_SECONDS.
CREATE TABLE riders (
  id           TEXT PRIMARY KEY,
  user_id      TEXT NOT NULL UNIQUE REFERENCES users (id) ON DELETE CASCADE,
  name         TEXT NOT NULL,
  capacity     INTEGER NOT NULL DEFAULT 2 CHECK (capacity >= 1),
  active_count INTEGER NOT NULL DEFAULT 0,
  status       TEXT NOT NULL DEFAULT 'OFFLINE' CHECK (status IN ('OFFLINE', 'ONLINE')),
  last_seen_at INTEGER,
  last_lat     REAL,
  last_lng     REAL,
  heading      REAL,
  speed_kmph   REAL,
  created_at   INTEGER NOT NULL,
  updated_at   INTEGER NOT NULL,
  CONSTRAINT riders_active_count_within_capacity CHECK (active_count >= 0 AND active_count <= capacity)
);
CREATE INDEX riders_status_seen_idx ON riders (status, last_seen_at);
CREATE INDEX riders_lat_lng_idx ON riders (last_lat, last_lng);

CREATE TABLE orders (
  id                TEXT PRIMARY KEY,
  customer_id       TEXT NOT NULL REFERENCES customers (id),
  restaurant_id     TEXT NOT NULL REFERENCES restaurants (id),
  status            TEXT NOT NULL DEFAULT 'PLACED'
                    CHECK (status IN ('PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED')),
  total             INTEGER NOT NULL CHECK (total > 0),
  currency          TEXT NOT NULL DEFAULT 'INR',
  payment_status    TEXT NOT NULL DEFAULT 'PENDING' CHECK (payment_status IN ('PENDING', 'SUCCEEDED', 'FAILED')),
  dispatch_status   TEXT NOT NULL DEFAULT 'NOT_STARTED'
                    CHECK (dispatch_status IN ('NOT_STARTED', 'SEARCHING', 'OFFERED', 'NO_RIDER', 'ASSIGNED', 'CLOSED')),
  dispatch_attempts INTEGER NOT NULL DEFAULT 0,
  delivery_lat      REAL NOT NULL CHECK (delivery_lat BETWEEN -90 AND 90),
  delivery_lng      REAL NOT NULL CHECK (delivery_lng BETWEEN -180 AND 180),
  delivery_address  TEXT,
  notes             TEXT,
  assigned_rider_id TEXT REFERENCES riders (id),
  batch_id          TEXT,
  cancel_reason     TEXT,
  cancelled_by      TEXT,
  paid_at           INTEGER,
  accepted_at       INTEGER,
  ready_at          INTEGER,
  assigned_at       INTEGER,
  picked_up_at      INTEGER,
  delivered_at      INTEGER,
  cancelled_at      INTEGER,
  created_at        INTEGER NOT NULL,
  updated_at        INTEGER NOT NULL,
  -- An order can only be accepted by the restaurant after payment succeeded.
  CONSTRAINT orders_paid_before_accept CHECK (
    status IN ('PLACED', 'CANCELLED') OR payment_status = 'SUCCEEDED'
  ),
  -- PICKED_UP / DELIVERED always have a rider.
  CONSTRAINT orders_rider_when_moving CHECK (
    status NOT IN ('PICKED_UP', 'DELIVERED') OR assigned_rider_id IS NOT NULL
  )
);
CREATE INDEX orders_customer_created_idx ON orders (customer_id, created_at);
CREATE INDEX orders_restaurant_status_idx ON orders (restaurant_id, status);
CREATE INDEX orders_status_dispatch_idx ON orders (status, dispatch_status);
CREATE INDEX orders_rider_status_idx ON orders (assigned_rider_id, status);

CREATE TABLE order_items (
  id         TEXT PRIMARY KEY,
  order_id   TEXT NOT NULL REFERENCES orders (id) ON DELETE CASCADE,
  name       TEXT NOT NULL,
  unit_price INTEGER NOT NULL CHECK (unit_price >= 0),
  quantity   INTEGER NOT NULL CHECK (quantity >= 1),
  created_at INTEGER NOT NULL
);
CREATE INDEX order_items_order_idx ON order_items (order_id);

CREATE TABLE payments (
  id                TEXT PRIMARY KEY,
  order_id          TEXT NOT NULL UNIQUE REFERENCES orders (id) ON DELETE CASCADE,
  amount            INTEGER NOT NULL,
  currency          TEXT NOT NULL DEFAULT 'INR',
  status            TEXT NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING', 'SUCCEEDED', 'FAILED')),
  provider          TEXT NOT NULL DEFAULT 'mockpay',
  provider_event_id TEXT,
  succeeded_at      INTEGER,
  failed_at         INTEGER,
  created_at        INTEGER NOT NULL,
  updated_at        INTEGER NOT NULL
);

-- Every verified webhook delivery; the provider event id is the primary key,
-- so a replayed or concurrent duplicate can only be stored once.
CREATE TABLE payment_events (
  event_id            TEXT PRIMARY KEY,
  type                TEXT NOT NULL,
  order_id            TEXT REFERENCES orders (id),
  amount              INTEGER,
  status              TEXT NOT NULL CHECK (status IN ('PROCESSED', 'IGNORED', 'REJECTED')),
  status_reason       TEXT,
  signature_timestamp INTEGER NOT NULL,
  payload             TEXT NOT NULL,
  received_at         INTEGER NOT NULL
);
CREATE INDEX payment_events_order_idx ON payment_events (order_id);

CREATE TABLE delivery_offers (
  id                  TEXT PRIMARY KEY,
  order_id            TEXT NOT NULL REFERENCES orders (id) ON DELETE CASCADE,
  rider_id            TEXT NOT NULL REFERENCES riders (id) ON DELETE CASCADE,
  status              TEXT NOT NULL DEFAULT 'PENDING'
                      CHECK (status IN ('PENDING', 'ACCEPTED', 'REJECTED', 'EXPIRED', 'CANCELLED')),
  -- Set from the database clock + OFFER_TTL; the only expiry authority.
  expires_at          INTEGER NOT NULL,
  distance_km         REAL,
  score               REAL,
  attempt             INTEGER NOT NULL DEFAULT 1,
  batch_with_order_id TEXT,
  surge_level         REAL,
  responded_at        INTEGER,
  response_reason     TEXT,
  created_at          INTEGER NOT NULL,
  updated_at          INTEGER NOT NULL
);
CREATE INDEX delivery_offers_rider_status_idx ON delivery_offers (rider_id, status);
CREATE INDEX delivery_offers_order_status_idx ON delivery_offers (order_id, status);
CREATE INDEX delivery_offers_status_expires_idx ON delivery_offers (status, expires_at);
-- At most one PENDING offer per order at any time.
CREATE UNIQUE INDEX delivery_offers_one_pending_per_order ON delivery_offers (order_id) WHERE status = 'PENDING';
-- An ACCEPTED offer is unique per order: two riders can never both win.
CREATE UNIQUE INDEX delivery_offers_one_accepted_per_order ON delivery_offers (order_id) WHERE status = 'ACCEPTED';

CREATE TABLE rider_assignments (
  id          TEXT PRIMARY KEY,
  order_id    TEXT NOT NULL REFERENCES orders (id) ON DELETE CASCADE,
  rider_id    TEXT NOT NULL REFERENCES riders (id) ON DELETE CASCADE,
  offer_id    TEXT NOT NULL UNIQUE REFERENCES delivery_offers (id),
  status      TEXT NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE', 'COMPLETED', 'CANCELLED')),
  batch_id    TEXT,
  assigned_at INTEGER NOT NULL,
  released_at INTEGER,
  created_at  INTEGER NOT NULL,
  updated_at  INTEGER NOT NULL
);
CREATE INDEX rider_assignments_rider_status_idx ON rider_assignments (rider_id, status);
CREATE INDEX rider_assignments_order_idx ON rider_assignments (order_id);
-- Never assign one order to two riders.
CREATE UNIQUE INDEX rider_assignments_one_active_per_order ON rider_assignments (order_id) WHERE status = 'ACTIVE';

-- Append-only order history. The AUTOINCREMENT id doubles as the SSE event id
-- (Last-Event-ID replay is "id > n").
CREATE TABLE order_events (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  order_id    TEXT NOT NULL REFERENCES orders (id) ON DELETE CASCADE,
  type        TEXT NOT NULL,
  from_status TEXT,
  to_status   TEXT,
  actor_role  TEXT,
  actor_id    TEXT,
  payload     TEXT NOT NULL DEFAULT '{}',
  created_at  INTEGER NOT NULL
);
CREATE INDEX order_events_order_id_idx ON order_events (order_id, id);

-- Idempotency key scope is (customer_id, key).
CREATE TABLE idempotency_records (
  id            TEXT PRIMARY KEY,
  customer_id   TEXT NOT NULL REFERENCES customers (id) ON DELETE CASCADE,
  key           TEXT NOT NULL,
  request_hash  TEXT NOT NULL,
  order_id      TEXT NOT NULL UNIQUE REFERENCES orders (id) ON DELETE CASCADE,
  response_code INTEGER NOT NULL,
  created_at    INTEGER NOT NULL,
  UNIQUE (customer_id, key)
);

CREATE TABLE delay_classifications (
  id             TEXT PRIMARY KEY,
  order_id       TEXT NOT NULL REFERENCES orders (id) ON DELETE CASCADE,
  is_late        INTEGER NOT NULL,
  primary_reason TEXT NOT NULL,
  minutes_late   INTEGER NOT NULL DEFAULT 0,
  reasons        TEXT NOT NULL,
  created_at     INTEGER NOT NULL
);
CREATE INDEX delay_classifications_reason_idx ON delay_classifications (primary_reason, created_at);
CREATE INDEX delay_classifications_order_idx ON delay_classifications (order_id, created_at);

-- Queue messages already handled (dispatch jobs carry a dedupe id). A
-- duplicate delivery inserts nothing and is acknowledged without work.
CREATE TABLE processed_messages (
  id         TEXT PRIMARY KEY,
  created_at INTEGER NOT NULL
);
