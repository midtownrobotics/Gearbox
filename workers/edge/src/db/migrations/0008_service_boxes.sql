-- Which boxes run which service (docs/roadmap/edge.md, E.5). Apps list their services in their
-- manifests (`services`, @g3/auth), and a team's admins choose the boxes on the app's page; a box's
-- supervisor runs what it's given here (GET /agent/services), with these options. This replaces the
-- main box: each team's main box gets every built-in service, so nothing changes for it.
CREATE TABLE edge_service_boxes (
  team_id TEXT NOT NULL,
  -- `<app>:<name>`, as in the app's manifest.
  service TEXT NOT NULL,
  box_id TEXT NOT NULL,
  -- The service's options on this box (JSON, by option key); missing keys take the default.
  options TEXT NOT NULL DEFAULT '{}',
  assigned_by TEXT NOT NULL,
  assigned_by_name TEXT NOT NULL,
  assigned_at INTEGER NOT NULL,
  PRIMARY KEY (team_id, service, box_id)
);
CREATE INDEX edge_service_boxes_box ON edge_service_boxes (team_id, box_id);

INSERT INTO edge_service_boxes (team_id, service, box_id, assigned_by, assigned_by_name, assigned_at)
SELECT b.team_id, s.service, b.id, b.paired_by, b.paired_by_name, unixepoch()
FROM edge_boxes b
CROSS JOIN (
  SELECT 'edge:network' AS service UNION ALL SELECT 'edge:print' UNION ALL
  SELECT 'edge:lookup' UNION ALL SELECT 'edge:drive' UNION ALL SELECT 'edge:switch'
) s
WHERE b.main = 1;

DROP INDEX edge_boxes_one_main;
ALTER TABLE edge_boxes DROP COLUMN main;
