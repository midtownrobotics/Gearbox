-- ID as an OpenID Connect provider for a team's external apps (docs/roadmap/connections.md, C.4).
-- Each external app is a client of its team's; members sign in to it through ID, once they've
-- agreed to what it gets. Codes and tokens are kept only as their SHA-256.

-- An external app's client: made when the team registers the app on the platform (its slug is the
-- app's address part there). Its redirect addresses are any on the app's own Gearbox address, so
-- they aren't stored, and they follow the team when it moves.
CREATE TABLE oidc_clients (
  id TEXT PRIMARY KEY,
  team_id TEXT NOT NULL REFERENCES teams(id),
  slug TEXT NOT NULL,
  name TEXT NOT NULL,
  -- Who may sign in to it.
  open_to TEXT NOT NULL CHECK (open_to IN ('everyone', 'mentors', 'admins')),
  -- The Gearbox scopes the team's admin chose for it (JSON array), beyond openid, profile, email.
  scopes TEXT NOT NULL DEFAULT '[]',
  secret_hash TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE (team_id, slug)
);

-- What a member agreed an app may have (the consent page), so they're asked once.
CREATE TABLE oidc_grants (
  client_id TEXT NOT NULL REFERENCES oidc_clients(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES core_users(id) ON DELETE CASCADE,
  -- Space-separated, as asked for.
  scope TEXT NOT NULL,
  granted_at INTEGER NOT NULL,
  PRIMARY KEY (client_id, user_id)
);
CREATE INDEX oidc_grants_user ON oidc_grants (user_id);

-- Authorization codes: one use, one minute.
CREATE TABLE oidc_codes (
  code_hash TEXT PRIMARY KEY,
  client_id TEXT NOT NULL REFERENCES oidc_clients(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES core_users(id) ON DELETE CASCADE,
  redirect_uri TEXT NOT NULL,
  code_challenge TEXT NOT NULL,
  nonce TEXT,
  scope TEXT NOT NULL,
  auth_time INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE INDEX oidc_codes_expires ON oidc_codes (expires_at);

-- Access tokens for userinfo (and, later, the platform API: C.6): an hour each.
CREATE TABLE oidc_tokens (
  token_hash TEXT PRIMARY KEY,
  client_id TEXT NOT NULL REFERENCES oidc_clients(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES core_users(id) ON DELETE CASCADE,
  team_id TEXT NOT NULL REFERENCES teams(id),
  scope TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX oidc_tokens_expires ON oidc_tokens (expires_at);
CREATE INDEX oidc_tokens_user ON oidc_tokens (user_id);
