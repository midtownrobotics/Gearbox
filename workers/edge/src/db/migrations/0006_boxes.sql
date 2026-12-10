-- A team pairs as many boxes as it likes (roadmap docs/roadmap/edge.md, step E.3). Each box has its
-- own id, name, key, link and status; a box is paired with a short code an admin makes in Edge.
-- Until services (E.5), the team's "main" box runs Edge's built-in features (network, printing,
-- part lookup, door sounds); a team's one box before this becomes its main box.
--
-- edge_status (one row per team) moves onto each box. The time zone network days are counted in
-- is the network's, so it moves to net_settings, where it stays if the main box is removed.
PRAGMA defer_foreign_keys = true;

CREATE TABLE edge_boxes_new (
  id TEXT PRIMARY KEY NOT NULL,
  team_id TEXT NOT NULL,
  name TEXT NOT NULL,
  -- 1: the box that runs Edge's built-in features (at most one per team).
  main INTEGER NOT NULL DEFAULT 0,
  -- SHA-256 of the box's key (hex). The key itself is only ever on the box.
  key_hash TEXT NOT NULL UNIQUE,
  -- Its last four characters, so admins can tell keys apart.
  key_hint TEXT NOT NULL,
  paired_by TEXT NOT NULL,
  paired_by_name TEXT NOT NULL,
  paired_at INTEGER NOT NULL,
  -- What the box last reported (its X-G3-Agent-* headers); null until it has connected.
  agent_version TEXT,
  agent_started_at INTEGER,
  last_seen_at INTEGER,
  applied_state_version INTEGER NOT NULL DEFAULT 0,
  public_ip TEXT,
  public_ip_since INTEGER,
  time_zone TEXT
);
INSERT INTO edge_boxes_new (id, team_id, name, main, key_hash, key_hint, paired_by,
                            paired_by_name, paired_at, agent_version, agent_started_at,
                            last_seen_at, applied_state_version, public_ip, public_ip_since,
                            time_zone)
SELECT lower(hex(randomblob(16))), b.team_id, 'Edge box', 1, b.key_hash, b.key_hint, b.created_by,
       b.created_by_name, b.created_at, s.agent_version, s.agent_started_at, s.last_seen_at,
       coalesce(s.applied_state_version, 0), s.public_ip, s.public_ip_since, s.time_zone
FROM edge_boxes b
LEFT JOIN edge_status s ON s.team_id = b.team_id;
DROP TABLE edge_boxes;
ALTER TABLE edge_boxes_new RENAME TO edge_boxes;
CREATE INDEX edge_boxes_team ON edge_boxes (team_id);
CREATE UNIQUE INDEX edge_boxes_one_main ON edge_boxes (team_id) WHERE main = 1;

ALTER TABLE net_settings ADD COLUMN time_zone TEXT;
UPDATE net_settings
SET time_zone = (SELECT s.time_zone FROM edge_status s WHERE s.team_id = net_settings.team_id);
-- A team with a box's time zone but no settings row yet keeps its zone.
INSERT INTO net_settings (team_id, cap_bytes, cycle_start_day, updated_at, time_zone)
SELECT s.team_id, 0, 1, unixepoch(), s.time_zone
FROM edge_status s
WHERE s.time_zone IS NOT NULL
  AND NOT EXISTS (SELECT 1 FROM net_settings n WHERE n.team_id = s.team_id);
DROP TABLE edge_status;

-- Pairing codes: made by an admin, used once by the box's `g3-edge-agent pair`, within 30 minutes.
CREATE TABLE edge_pairing_codes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  team_id TEXT NOT NULL,
  -- SHA-256 of the code as typed without its dash (hex).
  code_hash TEXT NOT NULL,
  -- Re-pairing this box (it gets a new key); null: a new box, filled in once that box is paired.
  box_id TEXT,
  name TEXT NOT NULL,
  created_by TEXT NOT NULL,
  created_by_name TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  used_at INTEGER
);
CREATE INDEX edge_pairing_codes_code ON edge_pairing_codes (team_id, code_hash);
