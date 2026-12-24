-- India-wide demo catalogue: where a restaurant is, how far it delivers, when it
-- is open and whether it is listed. Existing rows keep working with the defaults
-- (12 km radius, active, not demo) until the catalogue seed refreshes them.
-- Additive only: no existing column, row, order, payment or account changes.
ALTER TABLE restaurant_profiles ADD COLUMN city TEXT;
ALTER TABLE restaurant_profiles ADD COLUMN city_slug TEXT;
ALTER TABLE restaurant_profiles ADD COLUMN state TEXT;
ALTER TABLE restaurant_profiles ADD COLUMN locality TEXT;
ALTER TABLE restaurant_profiles ADD COLUMN postcode TEXT;
ALTER TABLE restaurant_profiles ADD COLUMN description TEXT;
ALTER TABLE restaurant_profiles ADD COLUMN delivery_radius_km REAL NOT NULL DEFAULT 12
  CHECK (delivery_radius_km > 0 AND delivery_radius_km <= 50);
ALTER TABLE restaurant_profiles ADD COLUMN opens_at TEXT;
ALTER TABLE restaurant_profiles ADD COLUMN closes_at TEXT;
ALTER TABLE restaurant_profiles ADD COLUMN is_active INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0, 1));
ALTER TABLE restaurant_profiles ADD COLUMN is_demo INTEGER NOT NULL DEFAULT 0 CHECK (is_demo IN (0, 1));
CREATE INDEX restaurant_profiles_city_idx ON restaurant_profiles (city_slug);

ALTER TABLE menu_items ADD COLUMN prep_minutes INTEGER CHECK (prep_minutes IS NULL OR prep_minutes > 0);
