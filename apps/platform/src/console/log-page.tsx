// SPDX-License-Identifier: AGPL-3.0-only
import { teamLabel } from "@g3/site-config";
import { Card, ErrorBanner, Page } from "@g3/ui";
import { Link } from "react-router-dom";
import { type Action, consoleApi, formatTime, read, useLoad } from "./data";

// Everything operators have done, and each time one opened a team or its member list, newest first.
// Kept 12 months (the privacy policy's operator access log).

export function LogPage() {
  const actions = useLoad(() => read<Action[]>(consoleApi.actions.$get({ query: {} })), []);
  return (
    <Page title="Log">
      {actions.error && <ErrorBanner message={actions.error} />}
      <Card>{actions.data && <ActionList actions={actions.data} showTeam />}</Card>
    </Page>
  );
}

const str = (value: unknown) => String(value ?? "");

/** What an action did, in a sentence. */
function describe(action: Action): string {
  const d = action.details;
  switch (action.action) {
    case "view_team":
      return "Opened the team's member list";
    case "view_team_details":
      return "Opened the team's details";
    case "delete_team":
      return `Deleted team ${str(d.teamNumber)} (${str(d.name)}) and ${str(d.deletedAccounts)} accounts`;
    // Renumbering was removed; kept so a past log row still reads.
    case "renumber_team":
      return `Changed team ${str(d.from)} to ${str(d.to)}`;
    case "transfer_owner":
      return `Handed the team over${d.previousKeptAdmin === false ? ", removing the previous owner's admin" : ""}`;
    case "sign_in_link":
      return "Made a sign-in link for one of the team's admins";
    case "suspend_team":
      return "Suspended the team";
    case "reactivate_team":
      return "Reactivated the team";
    case "resolve_report":
      return `Resolved a report about team ${str(d.teamNumber)}`;
    case "reopen_report":
      return `Reopened a report about team ${str(d.teamNumber)}`;
    case "add_operator":
      return `Added ${str(d.displayName || d.userId)} as an operator`;
    case "remove_operator":
      return `Removed operator ${str(d.userId)}`;
    case "create_notification":
      return `Created a ${str(d.type)} notification: ${str(d.summary)}`;
    case "delete_notification":
      return `Deleted a ${str(d.type)} notification: ${str(d.summary)}`;
    case "block_reporter":
      return `Blocked reporter ${str(d.reporterId)}`;
    case "unblock_reporter":
      return `Unblocked reporter ${str(d.reporterId)}`;
    case "change_program":
      return `Changed the team's program, moving it from ${str(d.from)} to ${str(d.to)}`;
    case "switch_off_external_app":
      return `Switched off the external app ${str(d.name)} (${str(d.slug)})`;
    case "switch_on_external_app":
      return `Switched the external app ${str(d.name)} (${str(d.slug)}) back on`;
    default:
      return action.action;
  }
}

export function ActionList({ actions, showTeam }: { actions: Action[]; showTeam: boolean }) {
  if (actions.length === 0) return <p className="text-sm text-secondary-500">Nothing yet.</p>;
  return (
    <ul className="divide-y divide-line text-sm">
      {actions.map((a) => (
        <li key={a.id} className="space-y-0.5 py-2">
          <div className="flex flex-wrap gap-x-3">
            <span className="text-secondary-900">{describe(a)}</span>
            {showTeam && a.teamId && a.action !== "delete_team" && (
              <Link to={`/console/teams/${a.teamId}`} className="text-primary-600 hover:underline">
                {teamLabel(a.teamId)}
              </Link>
            )}
          </div>
          <div className="text-secondary-500">
            {a.operatorName} · {formatTime(a.createdAt)}
            {a.reason && <> · “{a.reason}”</>}
          </div>
        </li>
      ))}
    </ul>
  );
}
