// SPDX-License-Identifier: AGPL-3.0-only
import { type Program, programNames, teamLabel, teamNumberLabel } from "@g3/site-config";
import {
  Button,
  Card,
  Dialog,
  ErrorBanner,
  Page,
  PageLoading,
  PersonPicker,
  ProgramPicker,
  TextField,
} from "@g3/ui";
import { type ReactNode, useCallback, useState } from "react";
import { Link, useNavigate, useParams } from "react-router-dom";
import {
  type ConsoleExternalApp,
  type MemberCounts,
  type MemberList,
  type TeamDetail,
  chatName,
  formatDate,
  formatTime,
  send,
} from "./data";
import { ActionList } from "./log-page";
import { ReportCard } from "./reports-page";
import { StatusBadge } from "./shell";

// One team: its details and how many members it has, the reports against its number, what
// operators have done to it, and the tools for a number claimed wrongly (hand it over, suspend,
// delete; a wrong number is deleted and signed up again). The page opens only once the operator
// gives a reason, and its members' names and emails only once they open the member list with
// another; the team's admins see both. Handing it over needs the list.

export function TeamPage() {
  const { id = "" } = useParams();
  // Another team needs its own reason.
  return <Team key={id} id={id} />;
}

function Team({ id }: { id: string }) {
  const navigate = useNavigate();
  // The reason the operator opened the team with, sent again on each reload (logged once an hour).
  const [reason, setReason] = useState<string | null>(null);
  const [data, setData] = useState<TeamDetail | null>(null);
  const [error, setError] = useState<string | null>(null);
  const load = useCallback(
    (why: string) => send<TeamDetail>("POST", `/teams/${id}/details`, { reason: why }),
    [id],
  );
  const reload = async () => {
    if (!reason) return;
    try {
      setData(await load(reason));
      setError(null);
    } catch (e) {
      setError((e as Error).message);
    }
  };

  const back = (
    <Link to="/console" className="text-sm text-secondary-500 hover:text-primary-600">
      ← All teams
    </Link>
  );
  if (!reason) {
    return (
      <Page title="Team" actions={back}>
        <OpenDetails
          open={async (why) => {
            setData(await load(why));
            setReason(why);
          }}
        />
      </Page>
    );
  }
  if (error) {
    return (
      <Page title="Team" actions={back}>
        <ErrorBanner message={error} />
      </Page>
    );
  }
  if (!data) return <PageLoading />;
  const { team, members, reports, actions, externalApps } = data;

  return (
    <Page
      title={`${teamNumberLabel(team.id)} · ${team.name}`}
      description={
        <span className="flex flex-wrap items-center gap-2">
          <StatusBadge status={team.status} />
          {team.isSite && "The site's own team"}
        </span>
      }
      actions={back}
    >
      {team.move && (
        <ErrorBanner
          message={`Moving to ${teamLabel(team.move.to)} stopped partway after ${team.move.attempts} ${
            team.move.attempts === 1 ? "try" : "tries"
          }${team.move.lastError ? `: ${team.move.lastError}` : ""}. It's tried again every hour; Change program tries it now.`}
        />
      )}
      <Card title="Details">
        <dl className="grid gap-x-6 gap-y-2 text-sm sm:grid-cols-2">
          <Detail label="Program">
            {programNames[team.program]}
            {team.programChosenAt === null && !team.isSite && " (not confirmed by the team yet)"}
          </Detail>
          <Detail label="Members">{describeCounts(members)}</Detail>
          <Detail label="Chat">{chatName(team.chat)}</Detail>
          <Detail label="Country">{team.country}</Detail>
          <Detail label="Signed up">{formatTime(team.createdAt)}</Detail>
          <Detail label="Terms accepted">
            {formatTime(team.termsAcceptedAt)}
            {team.termsVersion && ` (version of ${team.termsVersion})`}
          </Detail>
        </dl>
      </Card>

      <Members
        teamId={team.id}
        canHandOver={team.status !== "pending"}
        hasOwner={team.hasOwner}
        onChange={reload}
      />

      {reports.length > 0 && (
        <Card title="Reports about this number">
          <div className="space-y-3">
            {reports.map((r) => (
              <ReportCard key={r.id} report={r} onChange={reload} />
            ))}
          </div>
        </Card>
      )}

      {externalApps.length > 0 && (
        <ExternalApps teamId={team.id} apps={externalApps} onChange={reload} />
      )}

      <div className="grid gap-4 lg:grid-cols-2">
        {!team.isSite && team.status !== "pending" && (
          <ActionForm
            title={team.status === "suspended" ? "Reactivate" : "Suspend"}
            description={
              team.status === "suspended"
                ? "Gives the team its addresses back."
                : "Takes the team's addresses away and keeps its data, while a report is looked into."
            }
            button={team.status === "suspended" ? "Reactivate" : "Suspend"}
            onSubmit={(reason) =>
              send("POST", `/teams/${team.id}/status`, {
                reason,
                status: team.status === "suspended" ? "active" : "suspended",
              }).then(reload)
            }
          />
        )}
        {!team.isSite && team.status !== "pending" && (
          <ChangeProgram
            current={team.program}
            onSubmit={async (reason, program) => {
              const done = await send<{ teamId: string }>("POST", `/teams/${team.id}/program`, {
                reason,
                program,
              });
              if (done.teamId !== team.id) navigate(`/console/teams/${done.teamId}`);
              else await reload();
            }}
          />
        )}
        {!team.isSite && (
          <Delete
            number={team.teamNumber}
            onSubmit={async (reason, confirmNumber) => {
              await send("DELETE", `/teams/${team.id}`, { reason, confirmNumber });
              navigate("/console", { replace: true });
            }}
          />
        )}
      </div>

      <Card title="Log">
        <ActionList actions={actions} showTeam={false} />
      </Card>
    </Page>
  );
}

const OPEN_TO = { everyone: "Everyone", mentors: "Mentors and admins", admins: "Admins" };

/**
 * The team's external apps (apps it runs on its own server), each with Switch off for one that's
 * reported or abusive, and Switch on again.
 */
function ExternalApps({
  teamId,
  apps,
  onChange,
}: {
  teamId: string;
  apps: ConsoleExternalApp[];
  onChange: () => Promise<void>;
}) {
  return (
    <Card title={`External apps (${apps.length})`}>
      <ul className="space-y-4">
        {apps.map((app) => (
          <li key={app.slug} className="space-y-2">
            <div className="min-w-0">
              <p className="font-semibold text-secondary-900">
                {app.name}
                {app.switchedOff && <span className="ml-2 text-sm text-red-700">Switched off</span>}
              </p>
              {app.summary && <p className="text-sm text-secondary-600">{app.summary}</p>}
            </div>
            <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1 text-xs">
              <dt className="text-secondary-500">Address</dt>
              <dd className="truncate text-secondary-800" title={app.url}>
                {app.url}
              </dd>
              <dt className="text-secondary-500">Server</dt>
              <dd className="truncate text-secondary-800" title={app.serverUrl}>
                {app.serverUrl}
              </dd>
              <dt className="text-secondary-500">Open to</dt>
              <dd className="text-secondary-800">{OPEN_TO[app.openTo]}</dd>
              <dt className="text-secondary-500">Added</dt>
              <dd className="text-secondary-800">{formatTime(app.createdAt)}</dd>
              {app.switchedOff && (
                <>
                  <dt className="text-secondary-500">Switched off</dt>
                  <dd className="text-secondary-800">
                    {formatTime(app.switchedOff.at)}: {app.switchedOff.reason}
                  </dd>
                </>
              )}
            </dl>
            <SwitchApp teamId={teamId} app={app} onChange={onChange} />
          </li>
        ))}
      </ul>
    </Card>
  );
}

/** Switch off (or on) one external app, with the operator's reason. */
function SwitchApp({
  teamId,
  app,
  onChange,
}: {
  teamId: string;
  app: ConsoleExternalApp;
  onChange: () => Promise<void>;
}) {
  const [open, setOpen] = useState(false);
  const off = !app.switchedOff;
  return (
    <>
      <Button size="sm" variant={off ? "danger" : "secondary"} onClick={() => setOpen(true)}>
        {off ? "Switch off" : "Switch on"}
      </Button>
      {open && (
        <Dialog
          onClose={() => setOpen(false)}
          title={`${off ? "Switch off" : "Switch on"} ${app.name}`}
        >
          <ActionForm
            title={off ? "Switch off" : "Switch on"}
            description={
              off
                ? "Its address shows a page saying Gearbox switched it off, its sign-in and tokens stop working, and its box services drop off the team's boxes, within a minute. The team's admins are told on chat, with your reason."
                : "Gives the app its address, sign-in and box services back. The team's admins are told on chat."
            }
            button={off ? "Switch off" : "Switch on"}
            danger={off}
            onSubmit={async (reason) => {
              await send("POST", `/teams/${teamId}/external-apps/${app.slug}/switch`, {
                reason,
                off,
              });
              setOpen(false);
              await onChange();
            }}
          />
        </Dialog>
      )}
    </>
  );
}

function describeCounts(counts: MemberCounts | null): string {
  if (!counts) return "—";
  const roles = [
    counts.admins && `${counts.admins} admin${counts.admins === 1 ? "" : "s"}`,
    counts.mentors && `${counts.mentors} mentor${counts.mentors === 1 ? "" : "s"}`,
  ].filter(Boolean);
  return [
    `${counts.active} active${roles.length ? ` (${roles.join(", ")})` : ""}`,
    counts.pending > 0 && `${counts.pending} waiting for approval`,
  ]
    .filter(Boolean)
    .join(", ");
}

/**
 * The team's member list: closed until the operator asks for it with a reason (the team's admins
 * see that it was opened, when and why), then the members and the hand-over tool.
 */
function Members({
  teamId,
  canHandOver,
  hasOwner,
  onChange,
}: {
  teamId: string;
  canHandOver: boolean;
  hasOwner: boolean;
  onChange: () => void;
}) {
  const [list, setList] = useState<MemberList | null>(null);

  if (!list) {
    return (
      <ReasonGate
        title="Members"
        hint="Names and emails are hidden. Open the member list only when you need it, for example to hand the team over. The team's admins will see that it was opened, when, and your reason."
        button="Open member list"
        question="Open the member list?"
        warning="This shows the names and emails of the team's members. The team's admins will see on their Operator Access page that a Gearbox operator opened it, when, and the reason you give. Each time you open it is logged."
        open={async (reason) => {
          setList(await send<MemberList>("POST", `/teams/${teamId}/members`, { reason }));
          onChange();
        }}
      />
    );
  }

  const { members, ownerUserId, founderUserId } = list;
  return (
    <>
      <Card title={`Members (${members.length})`}>
        <div className="relative overflow-x-auto">
          <table className="w-full text-left text-sm">
            <tbody>
              {members.map((m) => (
                <tr key={m.id} className="border-t border-line first:border-0">
                  <td className="py-2 pr-4 text-secondary-900">
                    {m.displayName}
                    {m.id === ownerUserId && (
                      <span className="ml-2 text-xs font-semibold text-primary-600">owner</span>
                    )}
                    {m.id === founderUserId && (
                      <span className="ml-2 text-xs text-secondary-500">founder</span>
                    )}
                  </td>
                  <td className="py-2 pr-4 text-secondary-600">{m.email}</td>
                  <td className="py-2 pr-4 text-secondary-600">
                    {[
                      m.isAdmin && "admin",
                      m.isMentor && "mentor",
                      m.status !== "active" && m.status,
                    ]
                      .filter(Boolean)
                      .join(", ")}
                  </td>
                  <td className="py-2 pr-4 text-secondary-500">
                    Last in {formatDate(m.lastLoginAt)}
                  </td>
                  <td className="py-2 text-right">
                    {m.status === "active" && (m.isAdmin || m.id === ownerUserId) && (
                      <SignInLink
                        teamId={teamId}
                        userId={m.id}
                        name={m.displayName}
                        onDone={onChange}
                      />
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          {members.length === 0 && <p className="text-sm text-secondary-500">No accounts yet.</p>}
        </div>
      </Card>
      {canHandOver && (
        <TransferOwner
          list={list}
          hasOwner={hasOwner}
          send={(body) => send("POST", `/teams/${teamId}/owner`, body)}
          onDone={(userId) => {
            setList({ ...list, ownerUserId: userId });
            onChange();
          }}
        />
      )}
    </>
  );
}

/**
 * A one-time sign-in link for one of the team's admins or its owner who can't sign in any other
 * way (their chat is gone or was switched), with the operator's reason. They're told on chat, and
 * the team's admins see it on Operator Access.
 */
function SignInLink({
  teamId,
  userId,
  name,
  onDone,
}: {
  teamId: string;
  userId: string;
  name: string;
  onDone: () => void;
}) {
  const [open, setOpen] = useState(false);
  const [url, setUrl] = useState<string | null>(null);
  const close = () => {
    setOpen(false);
    setUrl(null);
  };
  return (
    <>
      <Button size="sm" variant="secondary" onClick={() => setOpen(true)}>
        Sign-in link
      </Button>
      {open && (
        <Dialog onClose={close} title={`Sign-in link for ${name}`}>
          {url ? (
            <div className="space-y-3 text-sm">
              <p className="text-secondary-600">
                Works once, within an hour. Send it only to {name}, the way they asked for help.
              </p>
              <p className="break-all rounded border border-line bg-inset p-2 font-mono text-xs text-secondary-900">
                {url}
              </p>
              <Button size="sm" onClick={() => void navigator.clipboard.writeText(url)}>
                Copy link
              </Button>
            </div>
          ) : (
            <ActionForm
              title="Make a sign-in link"
              description={`Anyone with the link can sign in as ${name} once, within an hour. They're told on chat, with your reason, and the team's admins see it on their Operator Access page.`}
              button="Make link"
              onSubmit={async (reason) => {
                const made = await send<{ url: string }>("POST", `/teams/${teamId}/sign-in-link`, {
                  reason,
                  userId,
                });
                setUrl(made.url);
                onDone();
              }}
            />
          )}
        </Dialog>
      )}
    </>
  );
}

/** The team's details, closed until the operator opens them with a reason. */
function OpenDetails({ open }: { open: (reason: string) => Promise<void> }) {
  return (
    <ReasonGate
      title="Details"
      hint="Open a team only when you need to, for example to follow up a report or hand it over. The team's admins will see that it was opened, when, and your reason."
      button="Open team"
      question="Open this team?"
      warning="This shows the team's details: its number, name, country, status and chat (Slack or Discord), when it signed up and accepted the terms, how many members it has, reports about its number and what operators have done to it. No member's name or email. The team's admins will see on their Operator Access page that a Gearbox operator opened it, when, and the reason you give."
      open={open}
    />
  );
}

/**
 * A card that opens something only with the operator's reason: what's hidden, and a button whose
 * dialog says what the team's admins will see.
 */
function ReasonGate({
  title,
  hint,
  button,
  question,
  warning,
  open,
}: {
  title: string;
  hint: string;
  button: string;
  question: string;
  warning: string;
  open: (reason: string) => Promise<void>;
}) {
  const [asking, setAsking] = useState(false);
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  return (
    <Card title={title}>
      <div className="space-y-3">
        <p className="text-sm text-secondary-600">{hint}</p>
        <Button variant="secondary" onClick={() => setAsking(true)}>
          {button}
        </Button>
      </div>
      {asking && (
        <Dialog title={question} onClose={() => setAsking(false)}>
          <form
            className="space-y-3"
            onSubmit={async (e) => {
              e.preventDefault();
              setBusy(true);
              setError(null);
              try {
                await open(reason.trim());
                setAsking(false);
                setReason("");
              } catch (err) {
                setError((err as Error).message);
              } finally {
                setBusy(false);
              }
            }}
          >
            <p className="text-sm text-secondary-700">{warning}</p>
            <TextField
              multiline
              kind="reason"
              required
              rows={2}
              maxLength={500}
              value={reason}
              onChange={(e) => setReason(e.target.value)}
              placeholder="Why? (kept in the log, and shown to the team's admins)"
              aria-label="Reason"
            />
            {error && <ErrorBanner message={error} />}
            <div className="flex justify-end gap-2">
              <Button variant="secondary" onClick={() => setAsking(false)}>
                Cancel
              </Button>
              <Button type="submit" disabled={busy}>
                {button}
              </Button>
            </div>
          </form>
        </Dialog>
      )}
    </Card>
  );
}

function Detail({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div>
      <dt className="text-secondary-500">{label}</dt>
      <dd className="text-secondary-900">{children}</dd>
    </div>
  );
}

/**
 * A tool: its fields, the operator's reason (required, kept in the log) and its button. Shows the
 * error if it fails.
 */
/** FRC or FTC: changing it moves the team to its id in the other program, in every app. */
function ChangeProgram({
  current,
  onSubmit,
}: {
  current: Program;
  onSubmit: (reason: string, program: Program) => Promise<unknown>;
}) {
  const [program, setProgram] = useState<Program>(current);
  return (
    <ActionForm
      title="Change program"
      description="Moves the team and all its data to its addresses in the other program. Its old addresses keep working until another team signs up with them. Kiosks have to be set up again."
      button="Change program"
      onSubmit={(reason) => onSubmit(reason, program)}
    >
      <ProgramPicker label="Program" value={program} onChange={setProgram} />
    </ActionForm>
  );
}

function ActionForm({
  title,
  description,
  button,
  danger = false,
  children,
  onSubmit,
}: {
  title: string;
  description: string;
  button: string;
  danger?: boolean;
  children?: ReactNode;
  onSubmit: (reason: string) => Promise<unknown>;
}) {
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  return (
    <Card title={title}>
      <form
        className="space-y-3"
        onSubmit={async (e) => {
          e.preventDefault();
          setBusy(true);
          setError(null);
          try {
            await onSubmit(reason.trim());
            setReason("");
          } catch (err) {
            setError((err as Error).message);
          } finally {
            setBusy(false);
          }
        }}
      >
        <p className="text-sm text-secondary-600">{description}</p>
        {children}
        <TextField
          multiline
          kind="reason"
          required
          rows={2}
          maxLength={500}
          value={reason}
          onChange={(e) => setReason(e.target.value)}
          placeholder="Why? (kept in the log, and shown to the team's admins)"
          aria-label="Reason"
        />
        {error && <ErrorBanner message={error} />}
        <Button type="submit" disabled={busy} variant={danger ? "danger" : "primary"}>
          {button}
        </Button>
      </form>
    </Card>
  );
}

function TransferOwner({
  list,
  hasOwner,
  send,
  onDone,
}: {
  list: MemberList;
  hasOwner: boolean;
  send: (body: { reason: string; userId: string; keepPreviousAdmin: boolean }) => Promise<unknown>;
  onDone: (userId: string) => void;
}) {
  const owner = list.members.find((m) => m.id === list.ownerUserId);
  const others = list.members.filter((m) => m.id !== list.ownerUserId);
  const [userId, setUserId] = useState("");
  const [keepPreviousAdmin, setKeepPreviousAdmin] = useState(true);
  if (others.length === 0) return null;
  return (
    <ActionForm
      title="Hand over"
      description="Makes another member the team's owner and an admin."
      button="Hand over"
      onSubmit={async (reason) => {
        if (!userId) throw new Error("Choose the new owner.");
        await send({ reason, userId, keepPreviousAdmin });
        onDone(userId);
        setUserId("");
      }}
    >
      <PersonPicker
        value={userId}
        people={others.map((m) => ({ id: m.id, displayName: m.displayName, note: m.email }))}
        label="New owner"
        placeholder="Choose a member…"
        onPick={setUserId}
      />
      {hasOwner && owner && (
        <label className="flex items-center gap-2 text-sm text-secondary-700">
          <input
            type="checkbox"
            checked={keepPreviousAdmin}
            onChange={(e) => setKeepPreviousAdmin(e.target.checked)}
          />
          Keep {owner.displayName} an admin
        </label>
      )}
    </ActionForm>
  );
}

function Delete({
  number,
  onSubmit,
}: {
  number: number;
  onSubmit: (reason: string, confirmNumber: number) => Promise<void>;
}) {
  const [confirm, setConfirm] = useState("");
  return (
    <ActionForm
      title="Delete the team"
      description="Deletes the team for good: every account on it, their sign-ins, its kiosks and its Slack or Discord connection. The number is free again. This can't be undone."
      button="Delete for good"
      danger
      onSubmit={(reason) => onSubmit(reason, Number(confirm))}
    >
      <TextField
        kind="label"
        required
        inputMode="numeric"
        value={confirm}
        onChange={(e) => setConfirm(e.target.value)}
        placeholder={`Type ${number} to confirm`}
        aria-label="Team number, to confirm"
      />
    </ActionForm>
  );
}
