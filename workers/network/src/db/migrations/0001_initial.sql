-- Network's tables (docs/roadmap/edge.md, E.7). Network's data was in Edge's database; these are
-- its tables as they were there (Edge's migrations 0001-0009), and each team's rows are copied over
-- once (src/lib/import.ts). net_settings also keeps the state version the Network box last applied
-- (Edge kept it on the box), and network_audit is Network's own log.

CREATE TABLE net_blocklist_domains (
  blocklist_id INTEGER NOT NULL REFERENCES net_blocklists (id) ON DELETE CASCADE,
  domain TEXT NOT NULL, team_id TEXT NOT NULL DEFAULT '',
  PRIMARY KEY (blocklist_id, domain)
);

CREATE TABLE net_blocklists (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  action TEXT NOT NULL CHECK (action IN ('block', 'throttle')),
  rate_kbps INTEGER,
  enabled INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
, team_id TEXT NOT NULL DEFAULT '');

CREATE TABLE "net_clients" (
  team_id TEXT NOT NULL,
  mac TEXT NOT NULL,
  hostname TEXT,
  display_name TEXT,
  last_ip TEXT,
  is_infrastructure INTEGER NOT NULL DEFAULT 0,
  first_seen_at INTEGER NOT NULL,
  last_seen_at INTEGER NOT NULL,
  PRIMARY KEY (team_id, mac)
);

CREATE TABLE net_grants (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  mac TEXT NOT NULL,
  blocklist_id INTEGER REFERENCES net_blocklists (id) ON DELETE CASCADE,
  expires_at INTEGER NOT NULL,
  reason TEXT,
  created_by TEXT NOT NULL,
  created_by_name TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  revoked_at INTEGER
, team_id TEXT NOT NULL DEFAULT '');

CREATE TABLE "net_settings" (
  team_id TEXT PRIMARY KEY NOT NULL,
  -- 0: no cap set.
  cap_bytes INTEGER NOT NULL,
  cycle_start_day INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  enforce INTEGER NOT NULL DEFAULT 0,
  dns_hardening INTEGER NOT NULL DEFAULT 0,
  state_version INTEGER NOT NULL DEFAULT 1
, time_zone TEXT,
  applied_state_version INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE "net_site_usage" (
  team_id TEXT NOT NULL,
  mac TEXT NOT NULL,
  ts INTEGER NOT NULL,
  site TEXT NOT NULL,
  dl_bytes INTEGER NOT NULL,
  ul_bytes INTEGER NOT NULL,
  PRIMARY KEY (team_id, ts, mac, site)
);

CREATE TABLE "net_site_usage_daily" (
  team_id TEXT NOT NULL,
  mac TEXT NOT NULL,
  ts INTEGER NOT NULL,
  site TEXT NOT NULL,
  dl_bytes INTEGER NOT NULL,
  ul_bytes INTEGER NOT NULL,
  PRIMARY KEY (team_id, ts, mac, site)
);

CREATE TABLE "net_usage" (
  team_id TEXT NOT NULL,
  mac TEXT NOT NULL,
  ts INTEGER NOT NULL,
  dl_bytes INTEGER NOT NULL,
  ul_bytes INTEGER NOT NULL,
  PRIMARY KEY (team_id, ts, mac)
);

CREATE TABLE "net_usage_hourly" (
  team_id TEXT NOT NULL,
  mac TEXT NOT NULL,
  ts INTEGER NOT NULL,
  dl_bytes INTEGER NOT NULL,
  ul_bytes INTEGER NOT NULL,
  PRIMARY KEY (team_id, ts, mac)
);

CREATE INDEX idx_net_grants_expires ON net_grants (expires_at);

CREATE INDEX idx_net_site_usage_daily_mac_ts ON net_site_usage_daily (team_id, mac, ts);

CREATE INDEX idx_net_site_usage_daily_site_ts ON net_site_usage_daily (team_id, site, ts);

CREATE INDEX idx_net_site_usage_mac_ts ON net_site_usage (team_id, mac, ts);

CREATE INDEX idx_net_site_usage_site_ts ON net_site_usage (team_id, site, ts);

CREATE INDEX idx_net_usage_hourly_mac_ts ON net_usage_hourly (team_id, mac, ts);

CREATE INDEX idx_net_usage_mac_ts ON net_usage (team_id, mac, ts);

CREATE INDEX net_blocklists_team_idx ON net_blocklists (team_id);

CREATE INDEX net_grants_team_idx ON net_grants (team_id, expires_at);

CREATE TABLE network_audit (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  team_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  user_display_name TEXT NOT NULL,
  action TEXT NOT NULL,
  detail TEXT,
  created_at INTEGER NOT NULL
);
CREATE INDEX network_audit_team_idx ON network_audit (team_id, created_at);

-- How far each team's one-time copy from Edge's database has got.
CREATE TABLE network_imports (
  team_id TEXT PRIMARY KEY NOT NULL,
  table_index INTEGER NOT NULL DEFAULT 0,
  after_row INTEGER NOT NULL DEFAULT 0,
  started_at INTEGER NOT NULL,
  done_at INTEGER
);
