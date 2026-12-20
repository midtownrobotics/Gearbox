// SPDX-License-Identifier: AGPL-3.0-only
import type { AppName } from "@g3/site-config";
import { and, eq } from "drizzle-orm";
import { Hono } from "hono";
import { createDb } from "../../db";
import { coreUsers } from "../../db/schema";
import { setSessionCookie } from "../../lib/cookie";
import { createDisplaySession } from "../../lib/display-sessions";
import { requestTeamId, teamUrl } from "../../lib/team";
import type { AppEnv } from "../../types";

// A box's display signing in (lib/display-sessions.ts): the agent opens this, on the team's own
// address, as the screen's address. Edge says whether the token is the display's and what it
// shows; ID makes the session, sets its cookie on this address and opens the screen.

type SignIn = { userId: string; app: AppName; path: string; reads?: unknown };

/** A year, like the session. */
const YEAR_S = 365 * 24 * 60 * 60;

export const displayAuthRouter = new Hono<AppEnv>().get("/display", async (c) => {
  const team = requestTeamId(c);
  const boxId = c.req.query("box") ?? "";
  const output = c.req.query("output") ?? "";
  const token = c.req.query("token") ?? "";
  const refused = () => c.text("This display can't sign in. Choose its screen again.", 403);
  if (!c.env.EDGE || !boxId || !output || !token) return refused();

  const res = await c.env.EDGE.fetch(
    new Request(`http://edge/api/internal/teams/${encodeURIComponent(team)}/displays/sign-in`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ boxId, output, token }),
    }),
  );
  if (!res.ok) return refused();
  const signIn = (await res.json()) as SignIn;

  // The admin who chose the screen, still an active admin of this team.
  const user = await createDb(c.env.DB)
    .select({ id: coreUsers.id })
    .from(coreUsers)
    .where(
      and(
        eq(coreUsers.id, signIn.userId),
        eq(coreUsers.teamId, team),
        eq(coreUsers.status, "active"),
        eq(coreUsers.isAdmin, 1),
      ),
    )
    .get();
  if (!user) return refused();

  const sessionId = await createDisplaySession(c.env, team, user.id, {
    app: signIn.app,
    reads: Array.isArray(signIn.reads)
      ? signIn.reads.filter((a): a is string => typeof a === "string")
      : [],
    boxId,
    output,
  });
  setSessionCookie(c, sessionId, YEAR_S);
  const path = signIn.path.startsWith("/") ? signIn.path : `/${signIn.path}`;
  return c.redirect(`${teamUrl(c.env, team, signIn.app)}${path}`);
});
