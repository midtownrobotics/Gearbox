-- Operators can switch off a team's external app (docs/roadmap/connections.md, C.9): one that's
-- reported or abusive. While `switched_off_at` is set, the gateway answers its address with a page
-- saying Gearbox switched it off, its sign-in client in G3ID stops working and its box services drop
-- off the team's boxes. Only an operator switches it back on. The reason is the operator's, shown
-- to the team's admins.
ALTER TABLE external_apps ADD COLUMN switched_off_at INTEGER;
ALTER TABLE external_apps ADD COLUMN switched_off_reason TEXT;

-- Logged as `switch_off_external_app` and `switch_on_external_app`. The allowed actions are a
-- CHECK in the table's definition, so the table is rebuilt; nothing points at it.
CREATE TABLE operator_actions_new (
  id TEXT PRIMARY KEY NOT NULL,
  operator_user_id TEXT NOT NULL,
  action TEXT NOT NULL CHECK (action IN ('view_team', 'view_team_details', 'delete_team',
    'renumber_team', 'transfer_owner', 'suspend_team', 'reactivate_team', 'resolve_report',
    'reopen_report', 'add_operator', 'remove_operator', 'create_notification',
    'delete_notification', 'block_reporter', 'unblock_reporter', 'change_program',
    'switch_off_external_app', 'switch_on_external_app')),
  team_id TEXT,
  reason TEXT,
  details TEXT NOT NULL DEFAULT '{}',
  created_at INTEGER NOT NULL
);
INSERT INTO operator_actions_new (id, operator_user_id, action, team_id, reason, details, created_at)
SELECT id, operator_user_id, action, team_id, reason, details, created_at FROM operator_actions;
DROP TABLE operator_actions;
ALTER TABLE operator_actions_new RENAME TO operator_actions;
CREATE INDEX operator_actions_team_id_idx ON operator_actions(team_id);
CREATE INDEX operator_actions_created_at_idx ON operator_actions(created_at);
