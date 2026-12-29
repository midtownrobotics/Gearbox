// SPDX-License-Identifier: AGPL-3.0-only
import { Hono } from "hono";
import { setSessionCookie } from "../../lib/cookie";
import { createSession } from "../../lib/session";
import { peekSignInLink, takeSignInLink } from "../../lib/sign-in-links";
import { requestTeamId, teamUrl } from "../../lib/team";
import type { AppEnv } from "../../types";

// ID's /sign-in-link page (lib/sign-in-links.ts): `check` says whose a link is, without spending
// it; the member's press of Sign in spends it and signs them in here, on the team's own address.

const tokenOf = async (c: { req: { json: () => Promise<unknown> } }) => {
  const body = (await c.req.json().catch(() => null)) as { token?: unknown } | null;
  return typeof body?.token === "string" ? body.token : "";
};

const SPENT = "This sign-in link has expired or was already used. Ask for a new one.";

export const signInLinkRouter = new Hono<AppEnv>()
  .post("/sign-in-link/check", async (c) => {
    const found = await peekSignInLink(c.env, requestTeamId(c), await tokenOf(c));
    if (!found) return c.json({ error: SPENT }, 404);
    return c.json({ displayName: found.displayName });
  })
  .post("/sign-in-link", async (c) => {
    const team = requestTeamId(c);
    const found = await takeSignInLink(c.env, team, await tokenOf(c));
    if (!found) return c.json({ error: SPENT }, 404);
    setSessionCookie(c, await createSession(found.userId, c.env));
    // Their Account page, where they link a way to sign in for next time.
    return c.json({ to: `${teamUrl(c.env, team, "portal")}/account` });
  });
