-- Social sign-in: each OAuth state is single use, so a replayed callback is refused.
-- Rows live only until the state's 10-minute expiry and are pruned on each sign-in.
CREATE TABLE oauth_used_states (
  state      TEXT PRIMARY KEY,
  expires_at INTEGER NOT NULL
);
CREATE INDEX oauth_used_states_expiry_idx ON oauth_used_states (expires_at);
