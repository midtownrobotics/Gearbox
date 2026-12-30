// SPDX-License-Identifier: AGPL-3.0-only
import { requireAuth } from "@g3/auth";
import {
  CONSOLE_HOSTS,
  DEV_DOMAIN,
  type Program,
  demoTeamId,
  isProgram,
  teamIdFor,
  teamKey,
  teamNumberLabel,
  teamNumberOf,
} from "@g3/site-config";
import { and, count, desc, eq, inArray, isNotNull, isNull, like, lt, ne, sql } from "drizzle-orm";
import { type Context, Hono } from "hono";
import { createMiddleware } from "hono/factory";
import { cloudflareOverview } from "./cloudflare";
import {
  type OPERATOR_ACTIONS,
  notifications,
  numberReports,
  operatorActions,
  operators,
  problemReports,
  reporters,
  teamApps,
  teams,
} from "./db/schema";
import { externalAppsOf, switchExternalApp } from "./external-apps";
import { accounts, db, g3id, now, tellAdmins } from "./lib";
import { canMove, idInProgram, runMove, startMove, unfinishedMove } from "./moves";
import { deliverToChat, parseNotification } from "./notifications";
import { DELETABLE, MANIFESTS, STORING, callHook, fetchStorage } from "./registry";
import { tellBlocked } from "./reports";
import type { AppEnv } from "./types";
import { recentVisits } from "./visits";

// The platform operators' console (roadmap 2.8), at /console on the platform worker; its page is
// apps/platform's /console, opened at admin.<domain> (CONSOLE_HOSTS). Operators are G3ID accounts
// flagged in this worker's `operators` table, never by a team role. They:
// - delete a team: its registry row here, and in G3ID every account, session, kiosk and its chat;
// - hand a team to another of its members, who becomes an admin;
// - suspend a team (the gateway stops answering its addresses) and reactivate it;
// - follow up reports that a number was falsely registered (POST /reports);
// - add and remove other operators;
// - block a reporter by the reporter ID on a problem report's GitHub issue (src/reports.ts),
//   never learning who it is (the team's admins are told who and why), and unblock them;
// - write notifications for every team (informational or critical), each until it expires; each
//   team's settings say where they go (src/notifications.ts);
// - see how Gearbox is used: teams, members and how many teams have each app on (counts only,
//   leaving out the public demo);
// - see the Cloudflare account's usage against its plan, an estimated bill, traffic, security
//   events and deploys (src/cloudflare.ts).
// Every action is logged in `operator_actions` with the operator's reason, and so is each look at a
// team (the privacy policy's operator access log, kept 12 months), in two kinds the team's admins
// see apart: its details (`view_team_details`: no member's name or email, only counts), and its
// member list (`view_team`), each opened on its own with a reason. The site's own team
// (site.ts) can't be deleted or suspended. A team's program and number are its id ("frc1648",
// "ftc12345") everywhere: changing its program moves it to its other id in every app
// (src/moves.ts), but its number never changes: a team that claimed the wrong number is deleted
// and signs up again.
//
// Deleting a team deletes its data in every app that keeps it first (each manifest's delete hook,
// src/registry.ts), then in G3ID.

/** Deletes the team's data in every app that keeps it. Gives back the apps that couldn't. */
async function deleteAppData(env: AppEnv["Bindings"], teamId: string) {
  const results = await Promise.all(
    DELETABLE.map(async (app) =>
      (await callHook(env, app.slug, "delete", teamId)) ? null : app.name,
    ),
  );
  return results.filter((name): name is string => name !== null);
}

/** Which chat a team uses, never its workspace's or server's name. */
const chatOf = (team: { slackWorkspaceName: string | null; discordGuildName: string | null }) =>
  team.discordGuildName ? "discord" : team.slackWorkspaceName ? "slack" : null;

/** How many accounts a team has: counts only, from G3ID. */
type MemberCounts = { active: number; admins: number; mentors: number; pending: number };

const NO_MEMBERS: MemberCounts = { active: 0, admins: 0, mentors: 0, pending: 0 };

/** These teams' member counts, by team id (none for a team without any); null when G3ID didn't answer. */
async function memberCounts(
  env: AppEnv["Bindings"],
  teamIds: string[],
): Promise<Record<string, MemberCounts> | null> {
  if (teamIds.length === 0) return {};
  const query = new URLSearchParams({ teams: teamIds.join(",") });
  const res = await g3id(env, `/member-counts?${query}`).catch(() => null);
  if (!res?.ok) {
    console.error("[console] member counts", res?.status);
    return null;
  }
  return (await res.json()) as Record<string, MemberCounts>;
}

type Member = {
  id: string;
  displayName: string;
  email: string;
  status: string;
  isAdmin: boolean;
  isMentor: boolean;
  lastLoginAt: number | null;
};

/** In dev (the dev gateway is set), not in production or tests. */
const isDev = (env: AppEnv["Bindings"]) => !!env.LOCAL_GATEWAY_URL;

/** A page of the console: its own address, or a local dev server (and in dev, the dev gateway's). */
function fromConsole(env: AppEnv["Bindings"], origin: string | undefined): boolean {
  if (!origin) return false;
  if (/^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin)) return true;
  if (isDev(env) && origin.match(/^http:\/\/admin\.([^/:]+)(:\d+)?$/)?.[1] === DEV_DOMAIN) {
    return true;
  }
  return CONSOLE_HOSTS.some((host) => origin === `https://${host}`);
}

/**
 * Whether the signed-in user is an operator: listed in `operators`, never on a kiosk. In dev, any
 * team admin is one too, so the console can be tried without adding a row by hand.
 */
async function isOperator(c: Context<AppEnv>): Promise<boolean> {
  if (c.get("sessionType") !== "oauth") return false;
  if (isDev(c.env) && c.get("userIsAdmin")) return true;
  const operator = await db(c.env)
    .select({ userId: operators.userId })
    .from(operators)
    .where(eq(operators.userId, c.get("userId")))
    .get();
  return !!operator;
}

/**
 * Operators only. Changes must come from the console's own pages: every team's pages share the
 * session cookie's domain, so another page there could otherwise send one with an operator's
 * cookie.
 */
const requireOperator = createMiddleware<AppEnv>(async (c, next) => {
  if (c.req.method !== "GET" && !fromConsole(c.env, c.req.header("Origin"))) {
    return c.json({ error: "Changes are only made from the console." }, 403);
  }
  if (c.get("sessionType") !== "oauth") return c.json({ error: "Not allowed from a kiosk." }, 403);
  if (!(await isOperator(c))) return c.json({ error: "Platform operators only." }, 403);
  await next();
});

type Action = (typeof OPERATOR_ACTIONS)[number];

/** How long the log is kept (the privacy policy's "Operator access log"). */
const LOG_KEPT_S = 365 * 24 * 60 * 60;

/**
 * A team's details (no member's name or email) opened again by the same operator with the same
 * reason within this long isn't logged again. Its member list is logged every time.
 */
const VIEW_LOGGED_EVERY_S = 60 * 60;

/** Logs an action, and drops rows older than the log is kept. */
async function log(
  env: AppEnv["Bindings"],
  operatorUserId: string,
  action: Action,
  entry: { teamId?: string | null; reason?: string | null; details?: Record<string, unknown> },
) {
  await db(env).batch([
    db(env)
      .insert(operatorActions)
      .values({
        id: crypto.randomUUID(),
        operatorUserId,
        action,
        teamId: entry.teamId ?? null,
        reason: entry.reason ?? null,
        details: JSON.stringify(entry.details ?? {}),
        createdAt: now(),
      }),
    db(env)
      .delete(operatorActions)
      .where(lt(operatorActions.createdAt, now() - LOG_KEPT_S)),
  ]);
}

/** The operator's reason, required for anything done to a team. */
function reasonOf(body: { reason?: unknown }): string | null {
  const reason = typeof body.reason === "string" ? body.reason.trim() : "";
  return reason && reason.length <= 500 ? reason : null;
}

const NO_REASON = "Say why (up to 500 characters). It's kept in the log.";

function teamById(env: AppEnv["Bindings"], id: string) {
  return db(env).select().from(teams).where(eq(teams.id, id)).get();
}

/**
 * DMs every operator on their own team's chat, Slack or Discord (through G3ID, from each team's
 * bot). Never throws: an operator whose team has no chat, or hasn't linked theirs, isn't told.
 */
export async function tellOperators(env: AppEnv["Bindings"], text: string) {
  try {
    const list = await db(env).select({ userId: operators.userId }).from(operators).all();
    const byId = await accounts(
      env,
      list.map((o) => o.userId),
    );
    const byTeam = new Map<string, string[]>();
    for (const account of byId.values()) {
      byTeam.set(account.teamId, [...(byTeam.get(account.teamId) ?? []), account.id]);
    }
    await Promise.all(
      [...byTeam].map(async ([teamId, userIds]) => {
        const res = await g3id(env, `/teams/${encodeURIComponent(teamId)}/chat/dm-members`, {
          method: "POST",
          body: { userIds, text },
        });
        if (!res.ok && res.status !== 404) {
          console.error("[operators] DM failed", teamId, res.status, await res.text());
        }
      }),
    );
  } catch (err) {
    console.error("[operators] DM failed", err);
  }
}

/** G3ID's error message, if it sent one. */
async function errorOf(res: Response, fallback: string): Promise<string> {
  const body = (await res.json().catch(() => ({}))) as { error?: string };
  return body.error ?? fallback;
}

export const consoleRouter = new Hono<AppEnv>()
  // Who's signed in, and whether they're an operator: the console's sign-in check. Comes before
  // the operators-only middleware below, which it never reaches (it answers without next()).
  .get("/me", requireAuth, async (c) => {
    return c.json({
      user: {
        id: c.get("userId"),
        displayName: c.get("userDisplayName"),
        email: c.get("userEmail"),
      },
      isOperator: await isOperator(c),
    });
  })
  .use("*", requireAuth, requireOperator)
  .get("/teams", async (c) => {
    const status = c.req.query("status");
    const q = (c.req.query("q") ?? "").trim();
    const filters = [];
    if (status === "pending" || status === "active" || status === "suspended") {
      filters.push(eq(teams.status, status));
    }
    if (q) {
      // "1648" (either program), "ftc12345" or "frc1648", or part of a name.
      const program = q.toLowerCase().match(/^(frc|ftc)\s*(\d+)$/);
      filters.push(
        program
          ? and(eq(teams.program, program[1] as Program), eq(teams.teamNumber, Number(program[2])))
          : /^\d+$/.test(q)
            ? eq(teams.teamNumber, Number(q))
            : like(teams.name, `%${q}%`),
      );
    }
    const [list, reports] = await Promise.all([
      db(c.env)
        .select({
          id: teams.id,
          program: teams.program,
          teamNumber: teams.teamNumber,
          programChosenAt: teams.programChosenAt,
          name: teams.name,
          country: teams.country,
          status: teams.status,
          slackWorkspaceName: teams.slackWorkspaceName,
          discordGuildName: teams.discordGuildName,
          createdAt: teams.createdAt,
        })
        .from(teams)
        .where(and(...filters))
        .orderBy(teams.teamNumber, teams.program)
        .limit(500)
        .all(),
      db(c.env)
        .select({
          program: numberReports.program,
          teamNumber: numberReports.teamNumber,
          open: count(),
        })
        .from(numberReports)
        .where(eq(numberReports.status, "open"))
        .groupBy(numberReports.program, numberReports.teamNumber)
        .all(),
    ]);
    const counts = await memberCounts(
      c.env,
      list.map((t) => t.id),
    );
    const open = new Map(reports.map((r) => [teamIdFor(r.program, r.teamNumber), r.open]));
    return c.json(
      list.map(({ slackWorkspaceName, discordGuildName, ...t }) => ({
        ...t,
        chat: chatOf({ slackWorkspaceName, discordGuildName }),
        openReports: open.get(t.id) ?? 0,
        // Active members; null when G3ID couldn't say.
        members: counts ? (counts[t.id]?.active ?? 0) : null,
        isSite: t.id === teamKey,
      })),
    );
  })
  // How much each team keeps in R2, from every app that stores files (each lists its whole
  // bucket, so the Teams page asks only on a button). Sizes and file counts only, by team id;
  // `failed` names the apps that didn't answer.
  .get("/storage", async (c) => {
    const results = await Promise.all(
      STORING.map(async (app) => ({ app, storage: await fetchStorage(c.env, app.slug) })),
    );
    const teams: Record<string, { bytes: number; objects: number; apps: Record<string, number> }> =
      {};
    for (const { app, storage } of results) {
      for (const [teamId, used] of Object.entries(storage?.teams ?? {})) {
        teams[teamId] ??= { bytes: 0, objects: 0, apps: {} };
        const team = teams[teamId];
        team.bytes += used.bytes;
        team.objects += used.objects;
        team.apps[app.name] = (team.apps[app.name] ?? 0) + used.bytes;
      }
    }
    return c.json({
      teams,
      failed: results.filter((r) => !r.storage).map((r) => r.app.name),
    });
  })
  // A team's details, without its members' names or emails (only how many there are): opened only
  // with the operator's reason, an access the log records (`view_team_details`), which the team's
  // admins see. The page reloads it with the same reason after each change, so the same reason
  // from the same operator is logged at most once an hour.
  .post("/teams/:id/details", async (c) => {
    const reason = reasonOf(await c.req.json<{ reason?: unknown }>().catch(() => ({})));
    if (!reason) return c.json({ error: NO_REASON }, 400);
    const team = await teamById(c.env, c.req.param("id"));
    if (!team) return c.json({ error: "No such team." }, 404);
    const [counts, reports, actions, apps] = await Promise.all([
      memberCounts(c.env, [team.id]),
      db(c.env)
        .select()
        .from(numberReports)
        .where(
          and(
            eq(numberReports.program, team.program),
            eq(numberReports.teamNumber, team.teamNumber),
          ),
        )
        .orderBy(desc(numberReports.createdAt))
        .all(),
      db(c.env)
        .select()
        .from(operatorActions)
        .where(eq(operatorActions.teamId, team.id))
        .orderBy(desc(operatorActions.createdAt))
        .all(),
      externalAppsOf(c.env, team.id),
    ]);
    const seen = actions.some(
      (a) =>
        a.action === "view_team_details" &&
        a.operatorUserId === c.get("userId") &&
        a.reason === reason &&
        a.createdAt > now() - VIEW_LOGGED_EVERY_S,
    );
    if (!seen) await log(c.env, c.get("userId"), "view_team_details", { teamId: team.id, reason });
    // Operators' names only: they're the console's own people.
    const names = await accounts(
      c.env,
      actions.map((a) => a.operatorUserId),
    );
    const move = await unfinishedMove(c.env, team.id);
    return c.json({
      team: {
        id: team.id,
        program: team.program,
        programChosenAt: team.programChosenAt,
        // A move to another id that stopped partway (tried again every hour), and why.
        move: move ? { to: move.toId, attempts: move.attempts, lastError: move.lastError } : null,
        teamNumber: team.teamNumber,
        name: team.name,
        country: team.country,
        status: team.status,
        chat: chatOf(team),
        hasOwner: !!team.ownerUserId,
        termsAcceptedAt: team.termsAcceptedAt,
        termsVersion: team.termsVersion,
        createdAt: team.createdAt,
        updatedAt: team.updatedAt,
        isSite: team.id === teamKey,
      },
      members: counts ? (counts[team.id] ?? NO_MEMBERS) : null,
      // Its external apps (C.9): where they are and where they forward to, never a secret.
      externalApps: apps.map((app) => ({
        slug: app.slug,
        name: app.name,
        summary: app.summary,
        url: app.url,
        serverUrl: app.serverUrl,
        openTo: app.openTo,
        createdAt: app.createdAt,
        switchedOff: app.switchedOff,
      })),
      reports,
      actions: actions.map((a) => ({
        ...a,
        details: JSON.parse(a.details) as Record<string, unknown>,
        operatorName: names.get(a.operatorUserId)?.displayName ?? a.operatorUserId,
      })),
    });
  })
  // A team's member list (names, emails, roles), with who owns and founded it: opened only with
  // the operator's reason, and logged each time (`view_team`), which the team's admins see.
  .post("/teams/:id/members", async (c) => {
    const reason = reasonOf(await c.req.json<{ reason?: unknown }>().catch(() => ({})));
    if (!reason) return c.json({ error: NO_REASON }, 400);
    const team = await teamById(c.env, c.req.param("id"));
    if (!team) return c.json({ error: "No such team." }, 404);
    const res = await g3id(c.env, `/teams/${team.id}/members`);
    if (!res.ok) return c.json({ error: "Couldn't load the members. Try again." }, 502);
    const members = (await res.json()) as Member[];
    await log(c.env, c.get("userId"), "view_team", { teamId: team.id, reason });
    return c.json({
      members,
      ownerUserId: team.ownerUserId,
      founderUserId: team.founderUserId,
    });
  })
  // Deleting a team: everything G3ID has for it, then its registry row, which frees its number.
  // The operator types the team's number to confirm.
  .delete("/teams/:id", async (c) => {
    const body = await c.req.json<{ reason?: unknown; confirmNumber?: unknown }>();
    const reason = reasonOf(body);
    if (!reason) return c.json({ error: NO_REASON }, 400);
    const team = await teamById(c.env, c.req.param("id"));
    if (!team) return c.json({ error: "No such team." }, 404);
    if (team.id === teamKey) return c.json({ error: "The site's own team can't be deleted." }, 409);
    if (Number(body.confirmNumber) !== team.teamNumber) {
      return c.json({ error: `Type ${team.teamNumber} to confirm.` }, 400);
    }

    // Each app's data first: if one can't, nothing else goes, and deleting again finishes the job
    // (an app with nothing left of the team answers OK).
    const failed = await deleteAppData(c.env, team.id);
    if (failed.length > 0) {
      return c.json(
        {
          error: `Couldn't delete the team's data in ${failed.join(", ")}. Its accounts are untouched; try again.`,
        },
        502,
      );
    }

    const res = await g3id(c.env, `/teams/${team.id}`, { method: "DELETE" });
    if (!res.ok) return c.json({ error: await errorOf(res, "G3ID couldn't delete it.") }, 502);
    const { deletedUserIds } = (await res.json()) as { deletedUserIds: string[] };

    await db(c.env).delete(teams).where(eq(teams.id, team.id));
    // Its members' reports (their GitHub issues are public, and stay).
    await db(c.env).delete(problemReports).where(eq(problemReports.teamId, team.id));
    await db(c.env).delete(reporters).where(eq(reporters.teamId, team.id));
    // An operator whose account went with the team isn't one any more.
    if (deletedUserIds.length) {
      await db(c.env).delete(operators).where(inArray(operators.userId, deletedUserIds));
    }
    await log(c.env, c.get("userId"), "delete_team", {
      teamId: team.id,
      reason,
      details: {
        teamNumber: team.teamNumber,
        name: team.name,
        status: team.status,
        chat: chatOf(team),
        deletedAccounts: deletedUserIds.length,
        apps: DELETABLE.map((app) => app.name),
      },
    });
    return c.json({ ok: true });
  })
  // Handing the team to another of its members, who becomes an admin. The previous owner stays
  // an admin unless the operator says otherwise.
  .post("/teams/:id/owner", async (c) => {
    const body = await c.req.json<{
      reason?: unknown;
      userId?: unknown;
      keepPreviousAdmin?: unknown;
    }>();
    const reason = reasonOf(body);
    if (!reason) return c.json({ error: NO_REASON }, 400);
    if (typeof body.userId !== "string") return c.json({ error: "Choose the new owner." }, 400);
    const team = await teamById(c.env, c.req.param("id"));
    if (!team) return c.json({ error: "No such team." }, 404);
    if (team.status === "pending") {
      return c.json({ error: "This team hasn't finished signing up." }, 409);
    }
    if (body.userId === team.ownerUserId) return c.json({ error: "They own it already." }, 400);

    const previous = team.ownerUserId;
    const res = await g3id(c.env, `/teams/${team.id}/owner`, {
      method: "POST",
      body: {
        userId: body.userId,
        demoteUserId: body.keepPreviousAdmin === false ? previous : null,
      },
    });
    if (!res.ok) return c.json({ error: await errorOf(res, "G3ID couldn't do that.") }, 400);

    await db(c.env)
      .update(teams)
      .set({ ownerUserId: body.userId, updatedAt: now() })
      .where(eq(teams.id, team.id));
    await log(c.env, c.get("userId"), "transfer_owner", {
      teamId: team.id,
      reason,
      details: {
        from: previous,
        to: body.userId,
        previousKeptAdmin: body.keepPreviousAdmin !== false,
      },
    });
    return c.json({ ok: true });
  })
  // A one-time sign-in link for one of the team's admins or its owner, who can't sign in any other
  // way (their chat is gone or was switched): G3ID makes it and DMs them the reason. The team's
  // admins see it on Operator Access.
  .post("/teams/:id/sign-in-link", async (c) => {
    const body = await c.req.json<{ reason?: unknown; userId?: unknown }>().catch(() => ({}));
    const reason = reasonOf(body);
    if (!reason) return c.json({ error: NO_REASON }, 400);
    const userId = (body as { userId?: unknown }).userId;
    if (typeof userId !== "string") return c.json({ error: "Choose who it's for." }, 400);
    const team = await teamById(c.env, c.req.param("id"));
    if (!team) return c.json({ error: "No such team." }, 404);
    if (team.status !== "active") return c.json({ error: "This team isn't active." }, 409);
    const res = await g3id(c.env, `/teams/${team.id}/sign-in-links`, {
      method: "POST",
      body: { userId, ownerUserId: team.ownerUserId, reason },
    });
    if (!res.ok) return c.json({ error: await errorOf(res, "G3ID couldn't make it.") }, 400);
    await log(c.env, c.get("userId"), "sign_in_link", {
      teamId: team.id,
      reason,
      details: { to: userId },
    });
    return c.json(await res.json());
  })
  // Changing a team's program (FRC or FTC) moves it to its id in that program, in every app
  // (src/moves.ts). Also how an operator tries a stopped move again at once.
  .post("/teams/:id/program", async (c) => {
    const body = await c.req.json<{ reason?: unknown; program?: unknown }>();
    const reason = reasonOf(body);
    if (!reason) return c.json({ error: NO_REASON }, 400);
    if (!isProgram(body.program)) return c.json({ error: "Choose FRC or FTC." }, 400);
    const team = await teamById(c.env, c.req.param("id"));
    if (!team) return c.json({ error: "No such team." }, 404);
    if (!canMove(team.id)) return c.json({ error: "This team's program can't change." }, 409);
    if (team.status === "pending") {
      return c.json({ error: "This team hasn't finished signing up." }, 409);
    }
    const unfinished = await unfinishedMove(c.env, team.id);
    if (body.program === team.program && !unfinished) {
      await db(c.env)
        .update(teams)
        .set({ programChosenAt: team.programChosenAt ?? now(), updatedAt: now() })
        .where(eq(teams.id, team.id));
      return c.json({ teamId: team.id, moving: false });
    }
    const to = unfinished?.toId ?? idInProgram(team.id, body.program);
    if (!to) return c.json({ error: "This team's id can't change." }, 400);
    if (!unfinished) {
      const refused = await startMove(c.env, team.id, to, null);
      if (refused) return c.json({ error: refused }, 409);
      await log(c.env, c.get("userId"), "change_program", {
        teamId: team.id,
        reason,
        details: { from: team.id, to },
      });
    }
    const done = await runMove(c.env, team.id);
    return c.json({ teamId: to, moving: !done });
  })
  // Switching off one of the team's external apps (C.9), for one that's reported or abusive: the
  // gateway answers its address with a page saying so, its sign-in and tokens stop working and its
  // box services drop off the team's boxes. The team's admins are told why. `{ off: false }`
  // switches it back on.
  .post("/teams/:id/external-apps/:slug/switch", async (c) => {
    const body = await c.req.json<{ reason?: unknown; off?: unknown }>().catch(() => ({}));
    const reason = reasonOf(body);
    if (!reason) return c.json({ error: NO_REASON }, 400);
    if (typeof (body as { off?: unknown }).off !== "boolean") {
      return c.json({ error: "Choose off or on." }, 400);
    }
    const off = (body as { off: boolean }).off;
    const team = await teamById(c.env, c.req.param("id"));
    if (!team) return c.json({ error: "No such team." }, 404);
    const slug = c.req.param("slug");
    const before = (await externalAppsOf(c.env, team.id)).find((a) => a.slug === slug);
    if (!before) return c.json({ error: "No such app." }, 404);
    if (Boolean(before.switchedOff) === off) {
      return c.json({ error: `It's already switched ${off ? "off" : "on"}.` }, 409);
    }
    const app = await switchExternalApp(c.env, team.id, slug, off, reason);
    if (!app) return c.json({ error: "No such app." }, 404);
    if ("error" in app) return c.json({ error: app.error }, 502);
    await log(c.env, c.get("userId"), off ? "switch_off_external_app" : "switch_on_external_app", {
      teamId: team.id,
      reason,
      details: { slug, name: app.name },
    });
    await tellAdmins(
      c.env,
      team.id,
      off
        ? `Gearbox switched off your team's external app **${app.name}**: ${reason}\nIts address, sign-in and box services stop working within a minute. Reply to the Gearbox team if you think this is a mistake.`
        : `Gearbox switched your team's external app **${app.name}** back on.`,
    );
    return c.json({ ok: true });
  })
  // Suspending a team takes its addresses away (the gateway only answers active teams) and keeps
  // its data, while a report is looked into.
  .post("/teams/:id/status", async (c) => {
    const body = await c.req.json<{ reason?: unknown; status?: unknown }>();
    const reason = reasonOf(body);
    if (!reason) return c.json({ error: NO_REASON }, 400);
    if (body.status !== "active" && body.status !== "suspended") {
      return c.json({ error: "Choose active or suspended." }, 400);
    }
    const team = await teamById(c.env, c.req.param("id"));
    if (!team) return c.json({ error: "No such team." }, 404);
    if (team.id === teamKey)
      return c.json({ error: "The site's own team can't be suspended." }, 409);
    const from = body.status === "suspended" ? "active" : "suspended";
    if (team.status !== from) return c.json({ error: `The team is ${team.status}.` }, 409);

    await db(c.env)
      .update(teams)
      .set({ status: body.status, updatedAt: now() })
      .where(and(eq(teams.id, team.id), eq(teams.status, from)));
    await log(
      c.env,
      c.get("userId"),
      body.status === "suspended" ? "suspend_team" : "reactivate_team",
      { teamId: team.id, reason },
    );
    return c.json({ ok: true });
  })
  // How Gearbox is used, as counts only: teams by status, members (from G3ID) and how many active
  // teams have each app on. The public demo's team is left out.
  // The Cloudflare account (src/cloudflare.ts). A read, but refused from any page other than the
  // console's: a cross-origin fetch always says where it's from, and only the console may read it.
  .get("/cloudflare", async (c) => {
    const origin = c.req.header("Origin");
    if (origin && !fromConsole(c.env, origin)) {
      return c.json({ error: "Only from the console." }, 403);
    }
    c.header("Cache-Control", "no-store");
    return c.json(await cloudflareOverview(c.env));
  })
  .get("/stats", async (c) => {
    const monthAgo = now() - 30 * 86_400;
    const [teamRows, appRows, membersRes] = await Promise.all([
      db(c.env)
        .select({
          status: teams.status,
          teams: count(),
          newThisMonth: sql<number>`coalesce(sum(${teams.createdAt} >= ${monthAgo}), 0)`,
        })
        .from(teams)
        .where(ne(teams.id, demoTeamId))
        .groupBy(teams.status)
        .all(),
      db(c.env)
        .select({ app: teamApps.app, teams: count() })
        .from(teamApps)
        .innerJoin(teams, eq(teams.id, teamApps.teamId))
        .where(
          and(eq(teamApps.enabled, true), eq(teams.status, "active"), ne(teams.id, demoTeamId)),
        )
        .groupBy(teamApps.app)
        .all(),
      g3id(c.env, "/stats"),
    ]);
    if (!membersRes.ok) return c.json({ error: "Couldn't count members." }, 502);
    const byStatus = (status: string) => teamRows.find((r) => r.status === status)?.teams ?? 0;
    const on = new Map(appRows.map((r) => [r.app, r.teams]));
    return c.json({
      teams: {
        active: byStatus("active"),
        pending: byStatus("pending"),
        suspended: byStatus("suspended"),
        newThisMonth: teamRows.reduce((sum, r) => sum + r.newThisMonth, 0),
      },
      members: (await membersRes.json()) as {
        active: number;
        pending: number;
        mentors: number;
        online: number;
        activeWeek: number;
        activeMonth: number;
        joinedMonth: number;
      },
      apps: Object.values(MANIFESTS)
        .filter((app) => !app.alwaysOn)
        .map((app) => ({ slug: app.slug, name: app.name, teams: on.get(app.slug) ?? 0 })),
    });
  })
  // Visits to the landing page per day, the last `days` (30 by default, at most 366).
  .get("/visits", async (c) => {
    const days = Math.min(366, Math.max(1, Number(c.req.query("days")) || 30));
    return c.json({ days, visits: await recentVisits(c.env, days) });
  })
  // Reports that a number was falsely registered, newest first, with the team holding it.
  .get("/reports", async (c) => {
    const status = c.req.query("status");
    const reports = await db(c.env)
      .select({
        id: numberReports.id,
        program: numberReports.program,
        teamNumber: numberReports.teamNumber,
        email: numberReports.email,
        name: numberReports.name,
        message: numberReports.message,
        status: numberReports.status,
        createdAt: numberReports.createdAt,
        resolvedAt: numberReports.resolvedAt,
        teamId: teams.id,
        teamName: teams.name,
        teamStatus: teams.status,
      })
      .from(numberReports)
      .leftJoin(
        teams,
        and(
          eq(teams.program, numberReports.program),
          eq(teams.teamNumber, numberReports.teamNumber),
        ),
      )
      .where(
        status === "open" || status === "resolved" ? eq(numberReports.status, status) : undefined,
      )
      .orderBy(desc(numberReports.createdAt))
      .limit(500)
      .all();
    return c.json(reports);
  })
  .post("/reports/:id", async (c) => {
    const { status } = await c.req.json<{ status?: unknown }>();
    if (status !== "open" && status !== "resolved") {
      return c.json({ error: "Choose open or resolved." }, 400);
    }
    const report = await db(c.env)
      .select()
      .from(numberReports)
      .where(eq(numberReports.id, c.req.param("id")))
      .get();
    if (!report) return c.json({ error: "No such report." }, 404);
    if (report.status === status) return c.json({ ok: true });
    await db(c.env)
      .update(numberReports)
      .set(
        status === "resolved"
          ? { status, resolvedAt: now(), resolvedBy: c.get("userId") }
          : { status, resolvedAt: null, resolvedBy: null },
      )
      .where(eq(numberReports.id, report.id));
    const team = await db(c.env)
      .select({ id: teams.id })
      .from(teams)
      .where(and(eq(teams.program, report.program), eq(teams.teamNumber, report.teamNumber)))
      .get();
    await log(c.env, c.get("userId"), status === "resolved" ? "resolve_report" : "reopen_report", {
      teamId: team?.id ?? null,
      details: { reportId: report.id, teamNumber: report.teamNumber },
    });
    return c.json({ ok: true });
  })
  // Blocked reporters, newest first: their reporter IDs and team numbers (both on their public
  // issues), never who they are.
  .get("/reporters", async (c) => {
    const list = await db(c.env)
      .select({
        id: reporters.id,
        teamId: reporters.teamId,
        blockedAt: reporters.blockedAt,
        blockedBy: reporters.blockedBy,
        blockReason: reporters.blockReason,
      })
      .from(reporters)
      .where(isNotNull(reporters.blockedAt))
      .orderBy(desc(reporters.blockedAt))
      .limit(500)
      .all();
    const names = await accounts(
      c.env,
      list.map((r) => r.blockedBy).filter((id): id is string => !!id),
    );
    return c.json(
      list.map(({ blockedBy, teamId, ...r }) => ({
        ...r,
        teamNumber: teamNumberOf(teamId),
        teamLabel: teamNumberLabel(teamId),
        blockedByName: (blockedBy && names.get(blockedBy)?.displayName) ?? blockedBy,
      })),
    );
  })
  // Blocking a reporter (by the ID on their issues: { blocked: true, reason }) or unblocking them.
  .post("/reporters/:id", async (c) => {
    const body = await c.req.json<{ reason?: unknown; blocked?: unknown }>();
    if (typeof body.blocked !== "boolean") return c.json({ error: "Say block or unblock." }, 400);
    // Blocking needs a reason; unblocking may have one.
    const reason = reasonOf(body);
    if (body.blocked && !reason) return c.json({ error: NO_REASON }, 400);
    const id = c.req.param("id").trim().toLowerCase();
    const reporter = await db(c.env)
      .select({
        id: reporters.id,
        teamId: reporters.teamId,
        userId: reporters.userId,
        blockedAt: reporters.blockedAt,
      })
      .from(reporters)
      .where(eq(reporters.id, id))
      .get();
    if (!reporter) return c.json({ error: "No reporter has that ID." }, 404);
    if ((reporter.blockedAt !== null) === body.blocked) {
      return c.json({ error: body.blocked ? "Already blocked." : "Not blocked." }, 409);
    }
    await db(c.env)
      .update(reporters)
      .set(
        body.blocked
          ? { blockedAt: now(), blockedBy: c.get("userId"), blockReason: reason }
          : { blockedAt: null, blockedBy: null, blockReason: null },
      )
      .where(eq(reporters.id, reporter.id));
    // No team: the log says only the reporter ID. The team's admins are told on their chat instead,
    // with who it is and why; the operator never is.
    await log(c.env, c.get("userId"), body.blocked ? "block_reporter" : "unblock_reporter", {
      reason,
      details: { reporterId: reporter.id },
    });
    await tellBlocked(c.env, reporter, body.blocked, reason);
    return c.json({ ok: true });
  })
  .get("/operators", async (c) => {
    const list = await db(c.env).select().from(operators).orderBy(operators.createdAt).all();
    const names = await accounts(
      c.env,
      list.map((o) => o.userId),
    );
    return c.json(
      list.map((o) => {
        const account = names.get(o.userId);
        return {
          userId: o.userId,
          displayName: account?.displayName ?? null,
          email: account?.email ?? null,
          teamId: account?.teamId ?? null,
          createdAt: o.createdAt,
          isYou: o.userId === c.get("userId"),
        };
      }),
    );
  })
  // Adding an operator by their G3ID account id (the console shows each person theirs).
  .post("/operators", async (c) => {
    const { userId } = await c.req.json<{ userId?: unknown }>();
    if (typeof userId !== "string" || !userId.trim()) {
      return c.json({ error: "Enter their account id." }, 400);
    }
    const account = (await accounts(c.env, [userId.trim()])).get(userId.trim());
    if (!account) return c.json({ error: "No account has that id." }, 404);
    await db(c.env)
      .insert(operators)
      .values({ userId: account.id, addedBy: c.get("userId"), createdAt: now() })
      .onConflictDoNothing();
    await log(c.env, c.get("userId"), "add_operator", {
      details: { userId: account.id, displayName: account.displayName, teamId: account.teamId },
    });
    return c.json({ ok: true }, 201);
  })
  .delete("/operators/:userId", async (c) => {
    const userId = c.req.param("userId");
    if (userId === c.get("userId")) {
      return c.json({ error: "Another operator has to remove you." }, 409);
    }
    const removed = await db(c.env)
      .delete(operators)
      .where(eq(operators.userId, userId))
      .returning({ userId: operators.userId });
    if (removed.length === 0) return c.json({ error: "Not an operator." }, 404);
    await log(c.env, c.get("userId"), "remove_operator", { details: { userId } });
    return c.json({ ok: true });
  })
  // Notifications for every team, newest first (never a team's own, which are its business).
  .get("/notifications", async (c) => {
    const list = await db(c.env)
      .select()
      .from(notifications)
      .where(isNull(notifications.teamId))
      .orderBy(desc(notifications.createdAt))
      .limit(300)
      .all();
    const names = await accounts(
      c.env,
      list.map((n) => n.createdBy),
    );
    return c.json(
      list.map((n) => ({
        ...n,
        createdByName: names.get(n.createdBy)?.displayName ?? n.createdBy,
      })),
    );
  })
  .post("/notifications", async (c) => {
    const parsed = parseNotification(await c.req.json().catch(() => null));
    if (typeof parsed === "string") return c.json({ error: parsed }, 400);
    const { type, summary, body, expiresAt } = parsed;
    const id = crypto.randomUUID();
    await db(c.env)
      .insert(notifications)
      .values({
        id,
        type,
        summary,
        body,
        expiresAt,
        createdBy: c.get("userId"),
        createdAt: now(),
      });
    await log(c.env, c.get("userId"), "create_notification", {
      details: { notificationId: id, type, summary, expiresAt },
    });
    // Each team's chat, to its chosen channels and people, after answering.
    c.executionCtx.waitUntil(deliverToChat(c.env, { type, summary, body }));
    return c.json({ id }, 201);
  })
  .delete("/notifications/:id", async (c) => {
    const removed = await db(c.env)
      .delete(notifications)
      .where(and(eq(notifications.id, c.req.param("id")), isNull(notifications.teamId)))
      .returning({
        id: notifications.id,
        type: notifications.type,
        summary: notifications.summary,
      });
    if (removed.length === 0) return c.json({ error: "No such notification." }, 404);
    const [n] = removed;
    await log(c.env, c.get("userId"), "delete_notification", {
      details: { notificationId: n.id, type: n.type, summary: n.summary },
    });
    return c.json({ ok: true });
  })
  // The log, newest first.
  .get("/actions", async (c) => {
    const teamId = c.req.query("teamId");
    const actions = await db(c.env)
      .select()
      .from(operatorActions)
      .where(teamId ? eq(operatorActions.teamId, teamId) : undefined)
      .orderBy(desc(operatorActions.createdAt))
      .limit(300)
      .all();
    const names = await accounts(
      c.env,
      actions.map((a) => a.operatorUserId),
    );
    return c.json(
      actions.map((a) => ({
        ...a,
        details: JSON.parse(a.details) as Record<string, unknown>,
        operatorName: names.get(a.operatorUserId)?.displayName ?? a.operatorUserId,
      })),
    );
  });
