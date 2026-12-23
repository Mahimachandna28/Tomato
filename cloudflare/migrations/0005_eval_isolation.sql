-- Evaluator actors (POST /api/eval/actors) live in their own realm: they never
-- meet real customers, restaurants or riders. Dispatch only pairs riders and
-- restaurants of the same realm, and customers only order from their realm.
ALTER TABLE riders ADD COLUMN is_eval INTEGER NOT NULL DEFAULT 0 CHECK (is_eval IN (0, 1));
ALTER TABLE restaurants ADD COLUMN is_eval INTEGER NOT NULL DEFAULT 0 CHECK (is_eval IN (0, 1));
ALTER TABLE customers ADD COLUMN is_eval INTEGER NOT NULL DEFAULT 0 CHECK (is_eval IN (0, 1));

-- Backfill: every actor ever created by the eval hook has an eval email.
UPDATE riders SET is_eval = 1
 WHERE user_id IN (SELECT id FROM users WHERE email LIKE 'eval-%@eval.tomato.local');
UPDATE restaurants SET is_eval = 1
 WHERE user_id IN (SELECT id FROM users WHERE email LIKE 'eval-%@eval.tomato.local');
UPDATE customers SET is_eval = 1
 WHERE user_id IN (SELECT id FROM users WHERE email LIKE 'eval-%@eval.tomato.local');

CREATE INDEX riders_realm_status_idx ON riders (is_eval, status);

-- Daily cap on evaluator actor creation (UTC day -> actors created).
CREATE TABLE eval_usage (
  day    TEXT PRIMARY KEY,
  actors INTEGER NOT NULL CHECK (actors >= 0)
);
