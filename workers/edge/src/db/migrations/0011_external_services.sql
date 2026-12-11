-- A team's external apps' own services on its boxes (docs/roadmap/connections.md, C.8). Which boxes
-- run one is in edge_service_boxes, by its id `external:<slug>:<name>`, like a built-in service.

-- Each app's service list as last read from its server (/.well-known/gearbox/services.json),
-- read again after a few minutes.
CREATE TABLE edge_external_lists (
  team_id TEXT NOT NULL,
  slug TEXT NOT NULL,
  -- JSON: the services, as read and checked.
  services TEXT NOT NULL DEFAULT '[]',
  -- Why the last read failed, if it did (the services above are from the read before).
  error TEXT,
  fetched_at INTEGER NOT NULL,
  PRIMARY KEY (team_id, slug)
);

-- The OS permissions a team's admin approved for a service, and the version that runs while a newer
-- one waits for a permission that isn't approved yet.
CREATE TABLE edge_external_approvals (
  team_id TEXT NOT NULL,
  service TEXT NOT NULL,
  -- JSON: the permissions approved.
  permissions TEXT NOT NULL DEFAULT '[]',
  -- JSON: the service as last approved (its version, bundle, hash), or null.
  approved_service TEXT,
  approved_by TEXT NOT NULL,
  approved_by_name TEXT NOT NULL,
  approved_at INTEGER NOT NULL,
  PRIMARY KEY (team_id, service)
);
