-- A team's external apps (docs/roadmap/connections.md, C.2): apps a team runs on its own server,
-- which members open at <slug>-external-<team>.<platform> and the gateway forwards to
-- `server_url`. Registered by the team's admins (Portal, C.5); the gateway reads them over the
-- service binding (GET /internal/teams/:id/external-apps). Moved with the team, deleted with it.
CREATE TABLE external_apps (
  team_id TEXT NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
  -- Its part of the address (`stats` in stats-external-1648), unique within the team.
  slug TEXT NOT NULL,
  name TEXT NOT NULL,
  summary TEXT NOT NULL DEFAULT '',
  -- The https address the gateway forwards to (never an IP address, a local name or a platform host).
  server_url TEXT NOT NULL,
  -- Who can open it.
  open_to TEXT NOT NULL CHECK (open_to IN ('everyone', 'mentors', 'admins')),
  -- What it may use through the platform API: a JSON array of scopes (src/external-apps.ts).
  scopes TEXT NOT NULL DEFAULT '[]',
  -- The channel it may post to, with the `chat:post` scope.
  chat_channel TEXT,
  -- What the gateway sends it as X-Gearbox-Gateway, so it can tell a request came through the
  -- gateway. Encrypted with the platform's SECRETS_KEY: the gateway needs the secret itself.
  gateway_secret TEXT NOT NULL,
  created_by TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (team_id, slug)
);
