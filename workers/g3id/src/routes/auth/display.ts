// SPDX-License-Identifier: AGPL-3.0-only
import type { AppName } from "@g3/site-config";
import { and, eq } from "drizzle-orm";
import { Hono } from "hono";
import { createDb } from "../../db";
import { coreUsers } from "../../db/schema";
import { sessionIdOf, setSessionCookie } from "../../lib/cookie";
import {
  DISPLAY_TTL,
  createDisplaySession,
  displayAdmin,
  displayMetaOf,
  displaySignedOut,
  markDisplay,
  markedDisplay,
  signDisplayOut,
} from "../../lib/display-sessions";
import { requestTeamId, teamFrontend, teamUrl } from "../../lib/team";
import type { AppEnv } from "../../types";

// A box's display signing in (lib/display-sessions.ts): the agent opens this, on the team's own
// address, as the screen's address, with a one-time code (Edge's, 15 minutes). A display that's
// still signed in (its browser started again) goes straight to its screen, so a used code does no
// harm; otherwise Edge says whether the code is the display's and unused, and uses it up, and ID
// makes the session, sets its cookie on this address and opens the screen. When it can't, the
// display goes to ID's /display page, which says why in words people near it (and the admin who
// comes to look) can act on, and Edge gives its box a new code when it has no session left.

type SignIn = { userId: string; app: AppName; path: string; reads?: unknown; name?: unknown };

/** Why a display isn't showing its screen (ID's /display page). */
export type DisplayProblem = "address" | "app_off" | "admin" | "ended";

export const displayAuthRouter = new Hono<AppEnv>()
  .get("/display", async (c) => {
    const team = requestTeamId(c);
    const boxId = c.req.query("box") ?? "";
    const output = c.req.query("output") ?? "";
    const code = c.req.query("code") ?? "";
    const problem = (reason: DisplayProblem, app?: string) =>
      c.redirect(
        `${teamFrontend(c.env, team)}/display?${new URLSearchParams({ reason, ...(app ? { app } : {}) })}`,
      );
    // Still signed in as this display: its screen, with no code needed.
    const current = await displayMetaOf(c.env, await sessionIdOf(c));
    if (current?.teamId === team && current.boxId === boxId && current.output === output) {
      if ((await displayAdmin(c.env, current.adminId))?.stillAdmin) {
        return c.redirect(`${teamUrl(c.env, team, current.app as AppName)}${current.path}`);
      }
    }
    if (!c.env.EDGE || !boxId || !output || !code) return problem("address");

    const res = await c.env.EDGE.fetch(
      new Request(`http://edge/api/internal/teams/${encodeURIComponent(team)}/displays/sign-in`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ boxId, output, code }),
      }),
    );
    if (!res.ok) {
      const why = (await res.json().catch(() => ({}))) as { reason?: string; app?: string };
      return why.reason === "app_off"
        ? problem("app_off", typeof why.app === "string" ? why.app.slice(0, 60) : undefined)
        : problem("address");
    }
    const signIn = (await res.json()) as SignIn;
    // The code checked out: this browser is that display, so a later sign-out can say why.
    markDisplay(c, boxId, output);

    // The admin who chose the screen, still an active admin of this team.
    const user = await createDb(c.env.DB)
      .select({
        id: coreUsers.id,
        displayName: coreUsers.displayName,
        status: coreUsers.status,
        isAdmin: coreUsers.isAdmin,
      })
      .from(coreUsers)
      .where(and(eq(coreUsers.id, signIn.userId), eq(coreUsers.teamId, team)))
      .get();
    if (user?.status !== "active" || user.isAdmin !== 1) {
      await signDisplayOut(c.env, team, boxId, output, {
        reason: "admin",
        adminName: user?.displayName ?? null,
      });
      return problem("admin");
    }

    const path = signIn.path.startsWith("/") ? signIn.path : `/${signIn.path}`;
    const sessionId = await createDisplaySession(c.env, {
      teamId: team,
      adminId: user.id,
      name: typeof signIn.name === "string" ? signIn.name.slice(0, 120) : "A box's display",
      app: signIn.app,
      path,
      reads: Array.isArray(signIn.reads)
        ? signIn.reads.filter((a): a is string => typeof a === "string")
        : [],
      boxId,
      output,
    });
    setSessionCookie(c, sessionId, DISPLAY_TTL);
    return c.redirect(`${teamUrl(c.env, team, signIn.app)}${path}`);
  })
  // ID's sign-in and /display pages: whether this browser is a box's display (its cookie), and if
  // it was signed out for a reason, which, with the admin's name. Nothing for anyone else.
  .get("/display/state", async (c) => {
    const display = markedDisplay(c);
    const signedOut = display
      ? await displaySignedOut(c.env, requestTeamId(c), display.boxId, display.output)
      : null;
    const state: { display: boolean; reason: DisplayProblem | null; adminName: string | null } = {
      display: display !== null,
      reason: display ? (signedOut ? "admin" : "ended") : null,
      adminName: signedOut?.adminName ?? null,
    };
    return c.json(state);
  });
