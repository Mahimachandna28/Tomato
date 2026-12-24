-- Strict per-IP fixed-window counters for POST /api/eval/actors. The Workers
-- Rate Limiting binding counts per Cloudflare location and is eventually
-- consistent, so a burst could exceed its limit; D1 has a single writer, so an
-- upsert ... RETURNING here is an exact, atomic count. Additive only.
CREATE TABLE rate_limit_windows (
  key          TEXT    NOT NULL,
  window_start INTEGER NOT NULL,
  count        INTEGER NOT NULL CHECK (count >= 0),
  PRIMARY KEY (key, window_start)
) WITHOUT ROWID;

CREATE INDEX idx_rate_limit_windows_start ON rate_limit_windows (window_start);
