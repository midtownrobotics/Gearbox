// SPDX-License-Identifier: AGPL-3.0-only
import { consoleUrlVia } from "@g3/site-config";
import { Hono } from "hono";
import { sessionIdOf, setSessionCookie } from "../../lib/cookie";
import { createHandoff, takeHandoff } from "../../lib/handoff";
import { sanitizeRedirect } from "../../lib/redirect";
import { isPinSession } from "../../lib/session";
import { requestTeamId, teamFrontend, teamUrl } from "../../lib/team";
import type { AppEnv } from "../../types";

// Handing a session to the address it's for (lib/handoff.ts): the session cookie is host-only, so
// a sign-in finished on another address (a provider's callback on id.<platform>, the platform's
// sign-up) is spent here on the team's own, and an operator signed in on their team's address
// takes the session to the console's.

/** The console's address (its dev gateway one in local dev). */
const consoleOf = (env: AppEnv["Bindings"]) => new URL(consoleUrlVia(env.LOCAL_GATEWAY_URL));

export const handoffRouter = new Hono<AppEnv>()
  // On the team's own address: sets the session's cookie here and goes on.
  .get("/handoff", async (c) => {
    const handoff = await takeHandoff(c.env, c.req.query("token") ?? "");
    const team = requestTeamId(c);
    if (!handoff || handoff.teamId !== team) return c.text("Invalid or expired link.", 400);
    setSessionCookie(c, handoff.sessionId);
    const redirect = sanitizeRedirect(c.req.query("redirect"), team);
    return c.redirect(redirect || `${teamUrl(c.env, team, "portal")}/`);
  })
  // On the console's address, through the platform (its /api/auth/handoff): sets the session's
  // cookie for the console and opens it. Nowhere else: a request on any other host is refused.
  .get("/handoff/console", async (c) => {
    const console = consoleOf(c.env);
    if (new URL(c.req.url).host !== console.host) return c.text("Not found.", 404);
    const handoff = await takeHandoff(c.env, c.req.query("token") ?? "");
    if (!handoff) return c.text("Invalid or expired link.", 400);
    setSessionCookie(c, handoff.sessionId);
    return c.redirect(`${console.origin}/console`);
  })
  // On the team's own address: the console's Sign in. Takes the member's session here to the
  // console, signing them in first if they aren't. Never a kiosk's.
  .get("/console", async (c) => {
    const team = requestTeamId(c);
    const here = `${teamFrontend(c.env, team)}/api/auth/console`;
    const sessionId = await sessionIdOf(c);
    if (!sessionId) {
      return c.redirect(`${teamFrontend(c.env, team)}/login?redirect=${encodeURIComponent(here)}`);
    }
    if (await isPinSession(sessionId, c.env)) {
      return c.text("The console can't be opened from a kiosk.", 403);
    }
    const token = await createHandoff(c.env, team, sessionId);
    return c.redirect(`${consoleOf(c.env).origin}/api/auth/handoff?token=${token}`);
  });
