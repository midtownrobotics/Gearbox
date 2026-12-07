-- The platform API for a team's external apps (docs/roadmap/connections.md, C.6): app tokens, which
-- act as the app itself (no member), refresh tokens for member tokens, and the channel an app may
-- post in.

-- The channel the team's admin chose for the app's `chat:post`.
ALTER TABLE oidc_clients ADD COLUMN chat_channel TEXT;

-- Access tokens: a member's (user_id set) or the app's own (user_id null, from client credentials).
CREATE TABLE oidc_tokens_new (
  token_hash TEXT PRIMARY KEY,
  client_id TEXT NOT NULL REFERENCES oidc_clients(id) ON DELETE CASCADE,
  user_id TEXT REFERENCES core_users(id) ON DELETE CASCADE,
  team_id TEXT NOT NULL REFERENCES teams(id),
  scope TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);
INSERT INTO oidc_tokens_new SELECT token_hash, client_id, user_id, team_id, scope, expires_at, created_at FROM oidc_tokens;
DROP TABLE oidc_tokens;
ALTER TABLE oidc_tokens_new RENAME TO oidc_tokens;
CREATE INDEX oidc_tokens_expires ON oidc_tokens (expires_at);
CREATE INDEX oidc_tokens_user ON oidc_tokens (user_id);
CREATE INDEX oidc_tokens_client ON oidc_tokens (client_id);

-- Refresh tokens for member tokens: 30 days, used once (each use gives a new one).
CREATE TABLE oidc_refresh_tokens (
  token_hash TEXT PRIMARY KEY,
  client_id TEXT NOT NULL REFERENCES oidc_clients(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES core_users(id) ON DELETE CASCADE,
  team_id TEXT NOT NULL REFERENCES teams(id),
  scope TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX oidc_refresh_tokens_expires ON oidc_refresh_tokens (expires_at);
CREATE INDEX oidc_refresh_tokens_user ON oidc_refresh_tokens (user_id);
