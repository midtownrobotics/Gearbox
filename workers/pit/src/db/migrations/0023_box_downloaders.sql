-- Log downloaders are edge boxes running Pit's match log downloader (`pit:logs`,
-- docs/roadmap/pit-log-service.md): the laptop downloader, its keys and its pairing codes are
-- gone. A row is made the first time a box calls, one per team and box, and keeps what it last
-- said it was doing. Match logs keep the name of the downloader that uploaded them.

DROP TABLE log_downloader_codes;
DROP TABLE log_downloaders;

CREATE TABLE log_downloaders (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  team_id TEXT NOT NULL,
  box_id TEXT NOT NULL,
  name TEXT NOT NULL,
  last_seen_at INTEGER,
  status TEXT,
  status_at INTEGER
);
CREATE UNIQUE INDEX log_downloaders_box_idx ON log_downloaders (team_id, box_id);
