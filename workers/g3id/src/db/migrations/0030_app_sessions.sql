-- External apps sign members in through the gateway, no longer OpenID Connect
-- (docs/roadmap/connections.md, "Sign-in through the gateway", 9 December 2026). A member opening
-- an app's address is sent to ID on their team's address, agrees once, and comes back with a session
-- for that app alone, which the gateway turns into who they are and a short-lived token on every
-- request. Codes, sessions and tokens are kept only as their SHA-256.
--
-- 0027 to 0029 were never released: their clients and members' yeses are copied into the new
-- tables; their codes, access and refresh tokens are dropped.

-- An external app's client: made when the team registers the app on the platform (its slug is the
-- app's address part there).
CREATE TABLE app_clients (
  id TEXT PRIMARY KEY,
  team_id TEXT NOT NULL REFERENCES teams(id),
  slug TEXT NOT NULL,
  name TEXT NOT NULL,
  -- Who may open it.
  open_to TEXT NOT NULL CHECK (open_to IN ('everyone', 'mentors', 'admins')),
  -- The Gearbox scopes the team's admin chose for it (JSON array).
  scopes TEXT NOT NULL DEFAULT '[]',
  -- The channel its `chat:post` posts in.
  chat_channel TEXT,
  -- For the app's own token (client credentials).
  secret_hash TEXT NOT NULL,
  -- Switched off by a Gearbox operator (C.9): it signs nobody in and its tokens don't work.
  switched_off_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE (team_id, slug)
);
INSERT INTO app_clients
  SELECT id, team_id, slug, name, open_to, scopes, chat_channel, secret_hash, switched_off_at,
    created_at, updated_at
  FROM oidc_clients;

-- What a member agreed an app may have, so they're asked once (again when it's given more).
CREATE TABLE app_grants (
  client_id TEXT NOT NULL REFERENCES app_clients(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES core_users(id) ON DELETE CASCADE,
  -- Space-separated Gearbox scopes.
  scope TEXT NOT NULL,
  granted_at INTEGER NOT NULL,
  PRIMARY KEY (client_id, user_id)
);
INSERT INTO app_grants
  SELECT client_id, user_id,
    trim(replace(replace(replace(' ' || scope || ' ', ' openid ', ' '), ' profile ', ' '), ' email ', ' ')),
    granted_at
  FROM oidc_grants;
CREATE INDEX app_grants_user ON app_grants (user_id);

-- The code ID sends back to the app's address after the member agrees: one use, one minute.
CREATE TABLE app_sign_in_codes (
  code_hash TEXT PRIMARY KEY,
  client_id TEXT NOT NULL REFERENCES app_clients(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES core_users(id) ON DELETE CASCADE,
  expires_at INTEGER NOT NULL
);
CREATE INDEX app_sign_in_codes_expires ON app_sign_in_codes (expires_at);

-- A member's session on one app's address (the gateway's host-only cookie): 30 days.
CREATE TABLE app_sessions (
  session_hash TEXT PRIMARY KEY,
  client_id TEXT NOT NULL REFERENCES app_clients(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES core_users(id) ON DELETE CASCADE,
  team_id TEXT NOT NULL REFERENCES teams(id),
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE INDEX app_sessions_expires ON app_sessions (expires_at);
CREATE INDEX app_sessions_user ON app_sessions (user_id);
CREATE INDEX app_sessions_client ON app_sessions (client_id);

-- Tokens for the platform API: a member's (user_id set: the gateway hands one to the app with each
-- request, a few minutes each) or the app's own (user_id null, client credentials: an hour).
CREATE TABLE app_tokens (
  token_hash TEXT PRIMARY KEY,
  client_id TEXT NOT NULL REFERENCES app_clients(id) ON DELETE CASCADE,
  user_id TEXT REFERENCES core_users(id) ON DELETE CASCADE,
  team_id TEXT NOT NULL REFERENCES teams(id),
  scope TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX app_tokens_expires ON app_tokens (expires_at);
CREATE INDEX app_tokens_user ON app_tokens (user_id);
CREATE INDEX app_tokens_client ON app_tokens (client_id);

DROP TABLE oidc_refresh_tokens;
DROP TABLE oidc_tokens;
DROP TABLE oidc_codes;
DROP TABLE oidc_grants;
DROP TABLE oidc_clients;
