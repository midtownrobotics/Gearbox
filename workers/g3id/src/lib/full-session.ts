// SPDX-License-Identifier: AGPL-3.0-only
import type { Context } from "hono";
import { createMiddleware } from "hono/factory";
import type { AppEnv } from "../types";
import { sessionIdOf } from "./cookie";
import { isPinSession } from "./session";

// Anything that changes the account or hands out a way into it (linking a sign-in, a Slack link
// code) needs an ordinary session: never a kiosk's PIN session or a box's display
// (lib/display-sessions.ts), whose holder isn't the member. Such a flow often starts with a GET,
// so refusing writes from those sessions isn't enough.

/** The answer to a kiosk or a display trying one. */
export const LIMITED_SESSION = "This can't be done from a kiosk or a box's display.";

/** The signed-in member, and whether the session is a kiosk's or a display's; null signed out. */
export async function sessionHolder(
  c: Context<AppEnv>,
): Promise<{ userId: string; limited: boolean } | null> {
  const sessionId = await sessionIdOf(c);
  if (!sessionId) return null;
  const userId = await c.env.SESSIONS.get(`session:${sessionId}`);
  if (!userId) return null;
  return { userId, limited: await isPinSession(sessionId, c.env) };
}

/** An ordinary session only: 401 signed out, 403 from a kiosk or a display. Sets `userId`. */
export const requireFullSession = createMiddleware<AppEnv>(async (c, next) => {
  const holder = await sessionHolder(c);
  if (!holder) return c.json({ error: "Unauthorized." }, 401);
  if (holder.limited) return c.json({ error: LIMITED_SESSION }, 403);
  c.set("userId", holder.userId);
  await next();
});
