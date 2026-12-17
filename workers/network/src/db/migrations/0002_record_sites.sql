-- Whether the team records the sites each device uses (docs/roadmap/edge.md, E.8): per-student
-- browsing, so it's off until a team's admins switch it on. A team whose history copied from Edge
-- has sites gets it on (src/lib/import.ts), so nothing changes for it.
ALTER TABLE net_settings ADD COLUMN record_sites INTEGER NOT NULL DEFAULT 0;
