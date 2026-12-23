-- Social sign-in (Google, Microsoft). Additive: existing users are untouched.
--
-- One row per external account. (provider, subject) is the provider's stable
-- user id, so the same Google/Microsoft account always maps to one TOMATO user.
-- Accounts created through social sign-in are customers and have no password
-- (users.password_hash holds a marker that no password verifies against).
CREATE TABLE user_identities (
  id         TEXT PRIMARY KEY,
  user_id    TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  provider   TEXT NOT NULL CHECK (provider IN ('google', 'microsoft')),
  subject    TEXT NOT NULL,
  email      TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE (provider, subject)
);
CREATE INDEX user_identities_user_idx ON user_identities (user_id);
