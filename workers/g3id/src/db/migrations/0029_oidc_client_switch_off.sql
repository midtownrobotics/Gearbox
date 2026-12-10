-- An external app a Gearbox operator switched off (docs/roadmap/connections.md, C.9): while
-- `switched_off_at` is set its client signs nobody in and its tokens don't work (they're deleted
-- when it's switched off). The platform sets it; members' grants are kept for when it's back on.
ALTER TABLE oidc_clients ADD COLUMN switched_off_at INTEGER;
