-- Sessions of a box's displays (docs/roadmap/edge.md E.12; src/lib/display-sessions.ts): one row per
-- session, so ending a display's sessions finds every one (a list in KV could lose one to two
-- sign-ins at once). A display acts as itself, not as a member: the session's KV entry names the
-- display, and its row in core_sessions the admin who chose its screen (so deleting that admin's
-- account ends it too).
CREATE TABLE display_sessions (
  session_id TEXT PRIMARY KEY,
  team_id TEXT NOT NULL REFERENCES teams(id),
  box_id TEXT NOT NULL,
  output TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX display_sessions_display ON display_sessions (team_id, box_id, output, created_at);
