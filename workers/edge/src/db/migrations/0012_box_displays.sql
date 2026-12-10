-- What each display of a box shows (docs/roadmap/edge.md, E.12), chosen on the box's page in
-- Portal. A display without a row shows nothing of Gearbox's: the box's own console.
CREATE TABLE edge_box_displays (
  team_id TEXT NOT NULL,
  box_id TEXT NOT NULL,
  -- The output's name, as the box reports it (HDMI-A-1).
  output TEXT NOT NULL,
  -- `edge:status` (the box's status), `edge:url` (a web address) or an app's `<app>:<name>`.
  screen TEXT NOT NULL,
  -- The address, for `edge:url`.
  url TEXT,
  -- 0, 90, 180 or 270 degrees clockwise.
  rotation INTEGER NOT NULL DEFAULT 0,
  -- The touchscreen that works this display (its name, as the box reports it), or null.
  touchscreen TEXT,
  assigned_by TEXT NOT NULL,
  assigned_by_name TEXT NOT NULL,
  assigned_at INTEGER NOT NULL,
  PRIMARY KEY (team_id, box_id, output)
);
