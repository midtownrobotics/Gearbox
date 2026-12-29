// SPDX-License-Identifier: AGPL-3.0-only
import { requireAdmin, requireAuth } from "@g3/auth";
import {
  type AppName,
  demoTeamId,
  isProgram,
  programNames,
  site,
  teamAppUrlVia,
} from "@g3/site-config";
import { and, desc, eq, inArray, isNull, lte } from "drizzle-orm";
import { Hono } from "hono";
import {
  type TEAM_ACTIONS,
  notifications,
  operatorActions,
  teamApps,
  teamAuditLog,
  teams,
} from "./db/schema";
import { openableExternalApps } from "./external-apps";
import { accounts, db, now, tellAdmins } from "./lib";
import { canMove, idInProgram, runMove, startMove, unfinishedMove } from "./moves";
import {
  changedParts,
  deliverToChat,
  dmCandidates,
  notificationSettings,
  parseNotification,
  parseSettings,
  saveSettings,
  teamWritten,
  visibleNotifications,
} from "./notifications";
import { ALWAYS_ON, MANIFESTS, callHook, fetchExport, inLibrary, isAppName } from "./registry";
import { seasonRoutes } from "./seasons";
import { storageRoutes } from "./storage";
import type { AppEnv } from "./types";

// A team's apps (roadmap 4.2 to 4.4), for the team's own pages: the gateway sends
// <number>.<platform>/api/~platform/team/... here with the team (X-Team-Id). Members read which
// apps are on (the team's home lists them); the team's admins switch them on and off on the home's
// /admin pages and read the team's log.
//
// Switching an app on runs its seed hook (starter content; safe to run again). Switching it off
// hides it at once (the gateway checks with GET /teams/:id, remembered for a minute) and keeps its
// data for GRACE_S, so switching it on again brings everything back. After that the daily cron
// (clearSwitchedOff) has the app delete the team's data. Before switching one off an admin can
// download its data (its export hook), and every admin is told on the team's chat when one goes
// on or off.
//
// Members also read the platform's notifications here, admins choose where each type goes, and
// admins write notifications for their own team, which go by the same settings
// (src/notifications.ts).

/**
 * What an operator did with the team that its admins see (the privacy policy's operator access
 * log), in two lists: `team`, opening its details (no member's name or email) and changing who
 * owns it or whether it's suspended; `members`, opening its member list. Reports about its number
 * aren't access to its data, and stay with the operators.
 */
const TEAM_VISIBLE_OPERATOR_ACTIONS = {
  team: [
    "view_team_details",
    "transfer_owner",
    "suspend_team",
    "reactivate_team",
    "renumber_team",
    "change_program",
    "switch_off_external_app",
    "switch_on_external_app",
    "sign_in_link",
  ],
  members: ["view_team"],
} as const;

/** How long a switched-off app's data is kept (the privacy policy's 90 days). */
export const GRACE_S = 90 * 24 * 60 * 60;

type Db = ReturnType<typeof db>;

/** The apps a team has on: the always-on ones, then those it switched on. */
export async function enabledApps(database: Db, teamId: string): Promise<AppName[]> {
  const rows = await database
    .select({ app: teamApps.app })
    .from(teamApps)
    .where(and(eq(teamApps.teamId, teamId), eq(teamApps.enabled, true)))
    .all();
  const on = rows
    .map((r) => r.app)
    .filter(isAppName)
    .filter((app) => inLibrary(MANIFESTS[app], teamId));
  return [...ALWAYS_ON, ...on];
}

export async function logTeam(
  database: Db,
  entry: {
    teamId: string;
    userId: string | null;
    action: (typeof TEAM_ACTIONS)[number];
    /** An app's slug, or "id" for the team's own settings in G3ID. */
    app: string;
    details?: Record<string, unknown>;
  },
) {
  await database.insert(teamAuditLog).values({
    id: crypto.randomUUID(),
    teamId: entry.teamId,
    userId: entry.userId,
    action: entry.action,
    app: entry.app,
    details: JSON.stringify(entry.details ?? {}),
    createdAt: now(),
  });
}

const longDay = (seconds: number) =>
  new Date(seconds * 1000).toLocaleDateString("en-US", {
    month: "long",
    day: "numeric",
    year: "numeric",
    timeZone: "UTC",
  });

/** The library as the team's admins see it: every app the team may have, and its state. */
async function library(env: AppEnv["Bindings"], teamId: string) {
  const database = db(env);
  const rows = await database.select().from(teamApps).where(eq(teamApps.teamId, teamId)).all();
  const byApp = new Map(rows.map((r) => [r.app, r]));
  const names = await accounts(
    env,
    rows.map((r) => r.changedBy),
  ).catch(() => new Map<string, { displayName: string }>());
  return Object.values(MANIFESTS)
    .filter((app) => inLibrary(app, teamId))
    .map((app) => {
      const row = byApp.get(app.slug);
      return {
        slug: app.slug,
        name: app.name,
        summary: app.summary,
        integrations: app.integrations,
        version: app.version,
        /** Not finished yet: the notice to show with it ("Network is in beta."). */
        preview: app.preview ?? null,
        enabled: row?.enabled ?? false,
        changedAt: row?.changedAt ?? null,
        changedBy: row?.changedBy ? (names.get(row.changedBy)?.displayName ?? null) : null,
        /** Switched off: when its data is deleted (null if the app keeps it). */
        deleteAfter: row && !row.enabled ? row.deleteAfter : null,
        /** Switched off and its data already deleted. */
        dataDeleted: row ? !row.enabled && row.dataDeletedAt !== null : false,
        keepsDataWhenOff: !app.hooks.delete,
        /** Its data can be downloaded (its export hook). */
        exportable: app.hooks.export,
        /** Switched on the Integrations page, not Manage Apps (Edge). */
        onIntegrations: app.switchedOn === "integrations",
      };
    });
}

/** Whether a team whose owner accepted `accepted` must accept the current terms (section 21). */
export const termsOutdated = (accepted: string | null) =>
  accepted === null || accepted < site.legal.termsRequired;

export const teamRouter = new Hono<AppEnv>()
  .route("/storage", storageRoutes)
  .route("/seasons", seasonRoutes)
  // The terms the team's owner accepted, and whether the home page should ask them to accept the
  // current ones (a material change since). Only the owner is asked, never on a kiosk.
  .get("/terms", requireAuth, async (c) => {
    const team = await db(c.env)
      .select({ owner: teams.ownerUserId, version: teams.termsVersion })
      .from(teams)
      .where(eq(teams.id, c.get("teamId")))
      .get();
    const isOwner = c.get("sessionType") === "oauth" && team?.owner === c.get("userId");
    return c.json({
      version: site.legal.termsVersion,
      accepted: team?.version ?? null,
      isOwner,
      mustAccept: isOwner && termsOutdated(team?.version ?? null),
    });
  })
  // The owner accepts the current terms (the version they were shown, so a change in between
  // isn't accepted unseen).
  .post("/terms/accept", requireAuth, async (c) => {
    const body = await c.req.json<{ version?: unknown }>().catch(() => ({ version: undefined }));
    const teamId = c.get("teamId");
    const team = await db(c.env)
      .select({ owner: teams.ownerUserId })
      .from(teams)
      .where(eq(teams.id, teamId))
      .get();
    if (c.get("sessionType") !== "oauth" || team?.owner !== c.get("userId")) {
      return c.json({ error: "Only the team's owner can accept the terms." }, 403);
    }
    if (body.version !== site.legal.termsVersion) {
      return c.json({ error: "The terms have changed. Reload the page to read them." }, 409);
    }
    await db(c.env)
      .update(teams)
      .set({ termsVersion: site.legal.termsVersion, termsAcceptedAt: now(), updatedAt: now() })
      .where(eq(teams.id, teamId));
    return c.json({ version: site.legal.termsVersion });
  })
  // Whether the team is in FRC or FTC, and whether it has said so: every team from before FTC
  // teams could sign up is asked once, by the first admin to open one of its pages.
  .get("/program", requireAuth, async (c) => {
    const teamId = c.get("teamId");
    const team = await db(c.env)
      .select({ program: teams.program, chosenAt: teams.programChosenAt })
      .from(teams)
      .where(eq(teams.id, teamId))
      .get();
    if (!team) return c.json({ error: "No such team." }, 404);
    return c.json({
      teamId,
      program: team.program,
      chosen: team.chosenAt !== null || !canMove(teamId),
      moving: (await unfinishedMove(c.env, teamId)) !== undefined,
      home: `${teamAppUrlVia(c.env.LOCAL_GATEWAY_URL || undefined, teamId, "portal")}/`,
    });
  })
  // An admin says which program the team is in, once. FRC keeps its id; an FRC-numbered team
  // that's in FTC moves to its "ftc" id (src/moves.ts), and the answer says where its home is now
  // (`moving` while the move hasn't finished: it's tried again until it does).
  .put("/program", requireAdmin, async (c) => {
    const teamId = c.get("teamId");
    if (teamId === demoTeamId) return c.json({ error: "The demo is an FRC team." }, 403);
    const body = (await c.req.json().catch(() => null)) as { program?: unknown } | null;
    const program = body?.program;
    if (!isProgram(program)) return c.json({ error: "Choose FRC or FTC." }, 400);
    const database = db(c.env);
    const team = await database
      .select({ program: teams.program, chosenAt: teams.programChosenAt })
      .from(teams)
      .where(eq(teams.id, teamId))
      .get();
    if (!team) return c.json({ error: "No such team." }, 404);
    if (team.chosenAt !== null || !canMove(teamId)) {
      return c.json(
        { error: "Your team's program is already set. Ask Gearbox to change it." },
        409,
      );
    }
    const log = () =>
      logTeam(database, {
        teamId: to ?? teamId,
        userId: c.get("userId"),
        action: "settings_changed",
        app: "id",
        details: { what: `Program: ${programNames[program]}`, changed: ["Program"] },
      });
    let to: string | null = null;
    if (program === team.program) {
      await database
        .update(teams)
        .set({ programChosenAt: now(), updatedAt: now() })
        .where(eq(teams.id, teamId));
      await log();
      return c.json({ teamId, moving: false, home: null });
    }
    to = idInProgram(teamId, program);
    if (!to) return c.json({ error: "This team's id can't change." }, 400);
    const refused = await startMove(c.env, teamId, to, c.get("userId"));
    if (refused) return c.json({ error: refused }, 409);
    const done = await runMove(c.env, teamId);
    if (done) await log();
    return c.json({
      teamId: to,
      moving: !done,
      home: `${teamAppUrlVia(c.env.LOCAL_GATEWAY_URL || undefined, to, "portal")}/`,
    });
  })
  // The team's apps that are on, for its home page.
  .get("/apps", requireAuth, async (c) => {
    const on = await enabledApps(db(c.env), c.get("teamId"));
    return c.json({
      apps: on.map((slug) => ({
        slug,
        name: MANIFESTS[slug].name,
        summary: MANIFESTS[slug].summary,
      })),
      // The team's own apps this member can open (docs/roadmap/connections.md): never on a kiosk.
      external:
        c.get("sessionType") !== "oauth"
          ? []
          : await openableExternalApps(c.env, c.get("teamId"), {
              isAdmin: c.get("userIsAdmin"),
              isMentor: c.get("userIsMentor"),
            }),
      isAdmin: c.get("userIsAdmin"),
    });
  })
  // The platform's notifications this member sees on the home page (the team's settings say who
  // sees each type).
  .get("/notifications", requireAuth, async (c) =>
    c.json(
      await visibleNotifications(
        c.env,
        c.get("teamId"),
        c.get("userIsAdmin") && c.get("sessionType") === "oauth",
      ),
    ),
  )
  // Notifications the team's admins wrote, expired ones too.
  .get("/notifications/written", requireAdmin, async (c) =>
    c.json(await teamWritten(c.env, c.get("teamId"))),
  )
  // A notification for the team's own members, sent where the team's settings send its type.
  .post("/notifications", requireAdmin, async (c) => {
    const parsed = parseNotification(await c.req.json().catch(() => null));
    if (typeof parsed === "string") return c.json({ error: parsed }, 400);
    const teamId = c.get("teamId");
    const id = crypto.randomUUID();
    await db(c.env)
      .insert(notifications)
      .values({ id, teamId, ...parsed, createdBy: c.get("userId"), createdAt: now() });
    c.executionCtx.waitUntil(
      deliverToChat(c.env, parsed, { id: teamId, from: c.get("userDisplayName") }),
    );
    return c.json({ id }, 201);
  })
  // Takes one of the team's own off the home page (what was sent on chat stays there).
  .delete("/notifications/:id", requireAdmin, async (c) => {
    const removed = await db(c.env)
      .delete(notifications)
      .where(
        and(eq(notifications.id, c.req.param("id")), eq(notifications.teamId, c.get("teamId"))),
      )
      .returning({ id: notifications.id });
    if (removed.length === 0) return c.json({ error: "No such notification." }, 404);
    return c.json({ ok: true });
  })
  .use("/notification-settings", requireAdmin)
  // Where the team wants each type: the home page, chat channels, and members to DM (the team's
  // active members to choose from).
  .get("/notification-settings", async (c) => {
    const teamId = c.get("teamId");
    const [settings, members] = await Promise.all([
      notificationSettings(c.env, teamId),
      dmCandidates(c.env, teamId),
    ]);
    if (!members) return c.json({ error: "Couldn't load your team's members." }, 502);
    return c.json({ settings, members });
  })
  .put("/notification-settings", async (c) => {
    const teamId = c.get("teamId");
    const members = await dmCandidates(c.env, teamId);
    if (!members) return c.json({ error: "Couldn't load your team's members." }, 502);
    const parsed = parseSettings(
      await c.req.json().catch(() => null),
      new Set(members.map((m) => m.id)),
    );
    if (typeof parsed === "string") return c.json({ error: parsed }, 400);
    const before = await notificationSettings(c.env, teamId);
    await saveSettings(c.env, teamId, c.get("userId"), parsed);
    const changed = changedParts(before, parsed);
    if (changed.length) {
      await logTeam(db(c.env), {
        teamId,
        userId: c.get("userId"),
        action: "settings_changed",
        app: "portal",
        details: { what: "Notifications", changed },
      });
    }
    return c.json({ settings: parsed });
  })
  .use("/library", requireAdmin)
  .use("/library/*", requireAdmin)
  .use("/log", requireAdmin)
  .use("/operator-access", requireAdmin)
  .get("/library", async (c) => c.json(await library(c.env, c.get("teamId"))))
  .put("/library/:slug", async (c) => {
    const teamId = c.get("teamId");
    const slug = c.req.param("slug");
    const { enabled } = await c.req.json<{ enabled?: unknown }>();
    if (typeof enabled !== "boolean") return c.json({ error: "Say on or off." }, 400);
    if (!isAppName(slug) || !inLibrary(MANIFESTS[slug], teamId)) {
      return c.json({ error: "No such app." }, 404);
    }
    const app = MANIFESTS[slug];
    const database = db(c.env);
    // The team is in the registry (the gateway only answers active teams), but a test or a
    // direct call might not be.
    const team = await database.select({ id: teams.id }).from(teams).where(eq(teams.id, teamId));
    if (team.length === 0) return c.json({ error: "No such team." }, 404);

    const before = await database
      .select()
      .from(teamApps)
      .where(and(eq(teamApps.teamId, teamId), eq(teamApps.app, slug)))
      .get();
    if (before && !before.enabled && before.dataDeletedAt !== null && before.deleteAfter !== null) {
      // The daily cron is deleting its data right now (clearSwitchedOff).
      return c.json({ error: `${app.name}'s data is being deleted. Try again in a minute.` }, 409);
    }
    if ((before?.enabled ?? false) === enabled) {
      return c.json({ apps: await library(c.env, teamId), seeded: true });
    }

    const values = enabled
      ? { enabled, deleteAfter: null, dataDeletedAt: null }
      : {
          enabled,
          // An app without a delete hook keeps the team's data.
          deleteAfter: app.hooks.delete ? now() + GRACE_S : null,
          dataDeletedAt: null,
        };
    await database
      .insert(teamApps)
      .values({ teamId, app: slug, changedAt: now(), changedBy: c.get("userId"), ...values })
      .onConflictDoUpdate({
        target: [teamApps.teamId, teamApps.app],
        set: { changedAt: now(), changedBy: c.get("userId"), ...values },
      });
    // Switched on again within the grace period: nothing was deleted, so it's all still there.
    const restored = enabled && before !== undefined && before.dataDeletedAt === null;
    const seeded = enabled ? await callHook(c.env, slug, "seed", teamId) : true;
    await logTeam(database, {
      teamId,
      userId: c.get("userId"),
      action: enabled ? "app_enabled" : "app_disabled",
      app: slug,
      details: enabled ? { restored, seeded } : { deleteAfter: values.deleteAfter },
    });
    const apps = `${teamAppUrlVia(c.env.LOCAL_GATEWAY_URL, teamId, "portal")}/admin/apps`;
    const who = c.get("userDisplayName");
    await tellAdmins(
      c.env,
      teamId,
      enabled
        ? `${who} switched **${app.name}** on for your team.${restored ? " Everything it had is back." : ""} ${apps}`
        : `${who} switched **${app.name}** off for your team. Nobody can open it now.${
            values.deleteAfter
              ? ` Its data is kept until ${longDay(values.deleteAfter)}, then deleted; switch it on again before then to keep it.`
              : " Its data is kept."
          } ${apps}`,
    );
    return c.json({ apps: await library(c.env, teamId), seeded });
  })
  // An app's data for the team, as a file to download (offered before switching it off). Logged.
  .get("/library/:slug/export", async (c) => {
    const teamId = c.get("teamId");
    const slug = c.req.param("slug");
    if (!isAppName(slug) || !inLibrary(MANIFESTS[slug], teamId)) {
      return c.json({ error: "No such app." }, 404);
    }
    if (!MANIFESTS[slug].hooks.export) {
      return c.json({ error: `${MANIFESTS[slug].name} has no data to download.` }, 404);
    }
    const res = await fetchExport(c.env, slug, teamId);
    if (!res)
      return c.json({ error: `Couldn't get ${MANIFESTS[slug].name}'s data. Try again.` }, 502);
    await logTeam(db(c.env), {
      teamId,
      userId: c.get("userId"),
      action: "app_exported",
      app: slug,
    });
    const day = new Date().toISOString().slice(0, 10);
    const name = `${teamId.replace(/^frc/, "")}-${slug}-${day}.json`;
    return new Response(res.body, {
      headers: {
        "Content-Type": "application/json",
        "Content-Disposition": `attachment; filename="${name}"`,
      },
    });
  })
  // The team's log, newest first.
  .get("/log", async (c) => {
    const rows = await db(c.env)
      .select()
      .from(teamAuditLog)
      .where(eq(teamAuditLog.teamId, c.get("teamId")))
      .orderBy(desc(teamAuditLog.createdAt))
      .limit(200)
      .all();
    const names = await accounts(
      c.env,
      rows.map((r) => r.userId),
    ).catch(() => new Map<string, { displayName: string }>());
    return c.json(
      rows.map((r) => ({
        id: r.id,
        action: r.action,
        app: r.app,
        appName: r.app && isAppName(r.app) ? MANIFESTS[r.app].name : r.app,
        userName: r.userId ? (names.get(r.userId)?.displayName ?? null) : null,
        details: JSON.parse(r.details) as Record<string, unknown>,
        createdAt: r.createdAt,
      })),
    );
  })
  // Every time a Gearbox operator opened the team's details or changed it (?kind=team, the
  // default), or opened its member list (?kind=members), with their reason: never which operator
  // (they're volunteers), only that one did.
  .get("/operator-access", async (c) => {
    const kind = c.req.query("kind") === "members" ? "members" : "team";
    const rows = await db(c.env)
      .select()
      .from(operatorActions)
      .where(
        and(
          eq(operatorActions.teamId, c.get("teamId")),
          inArray(operatorActions.action, [...TEAM_VISIBLE_OPERATOR_ACTIONS[kind]]),
        ),
      )
      .orderBy(desc(operatorActions.createdAt))
      .limit(200)
      .all();
    // A handover names the members it was between, a sign-in link whom it was for (the team's own
    // people, not the operator).
    const handovers = rows.map(
      (r) => JSON.parse(r.details) as { from?: string; to?: string; name?: string },
    );
    const names = await accounts(
      c.env,
      handovers.flatMap((d) => [d.from ?? null, d.to ?? null]),
    ).catch(() => new Map<string, { displayName: string }>());
    const nameOf = (id?: string) => (id ? (names.get(id)?.displayName ?? null) : null);
    return c.json(
      rows.map((r, i) => ({
        id: r.id,
        action: r.action,
        reason: r.reason,
        from: nameOf(handovers[i].from),
        to: nameOf(handovers[i].to),
        // A switched-off external app's name.
        app: handovers[i].name ?? null,
        createdAt: r.createdAt,
      })),
    );
  });

/**
 * The daily cron: each app switched off for longer than its grace period has the team's data
 * deleted by the app (its delete hook). Marked first, so a run that overlaps another doesn't ask
 * twice; an app that fails is unmarked and tried again the next day.
 */
export async function clearSwitchedOff(env: AppEnv["Bindings"]) {
  const database = db(env);
  const due = await database
    .update(teamApps)
    .set({ dataDeletedAt: now() })
    .where(
      and(
        eq(teamApps.enabled, false),
        lte(teamApps.deleteAfter, now()),
        isNull(teamApps.dataDeletedAt),
      ),
    )
    .returning();
  for (const row of due) {
    if (!isAppName(row.app)) continue;
    const ok = await callHook(env, row.app, "delete", row.teamId);
    if (!ok) {
      await database
        .update(teamApps)
        .set({ dataDeletedAt: null })
        .where(and(eq(teamApps.teamId, row.teamId), eq(teamApps.app, row.app)));
      continue;
    }
    await database
      .update(teamApps)
      .set({ deleteAfter: null })
      .where(
        and(
          eq(teamApps.teamId, row.teamId),
          eq(teamApps.app, row.app),
          eq(teamApps.enabled, false),
        ),
      );
    await logTeam(database, {
      teamId: row.teamId,
      userId: null,
      action: "app_data_deleted",
      app: row.app,
    });
  }
}
