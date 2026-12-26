// SPDX-License-Identifier: AGPL-3.0-only
import { teamKey } from "@g3/site-config";
import type { Context, MiddlewareHandler } from "hono";
import { createMiddleware } from "hono/factory";

// Sign-in for every worker except G3ID itself: ask G3ID (the G3ID service binding) who the
// request's session cookie belongs to. G3ID never reports admin or mentor for a kiosk PIN session,
// so role checks here are safe from kiosks without checking the session type again.
//
// The team is the address's: the gateway sets X-Team-Id after removing any a client sent (the site's
// team when there's none: an app's own port in dev, tests). A session counts only on its own team's
// addresses, so `teamId` is always the signed-in user's team. Who is signed in still comes from
// G3ID, never from the gateway's user headers alone, so a request that skipped the gateway can't
// claim to be anyone.

/** The header the gateway names the request's team in. */
export const TEAM_HEADER = "X-Team-Id";

/** The team the request is for: its address's (the gateway's X-Team-Id), else the site's team. */
export const requestTeamId = (c: { req: { header(name: string): string | undefined } }) =>
  c.req.header(TEAM_HEADER) || teamKey;

/** What G3ID's /auth/me says about the signed-in user. */
type G3IdMe = {
  id: string;
  teamId?: string;
  displayName: string;
  email: string;
  isAdmin?: boolean;
  isMentor?: boolean;
  sessionType?: "oauth" | "pin" | "display";
  displayApp?: string;
  kioskDeviceId?: number;
  kioskDeviceName?: string;
  identities?: { provider: string; providerId: string }[];
};

/** The signed-in user, as context variables (`c.get("userId")`, ...). */
export type G3AuthVariables = {
  /** The team the request is for, which is the signed-in user's team. */
  teamId: string;
  userId: string;
  userDisplayName: string;
  userEmail: string;
  /** G3ID admin. Never true on a kiosk PIN session. */
  userIsAdmin: boolean;
  /** G3ID mentor flag (admins aren't mentors unless also flagged). Never true on a PIN session. */
  userIsMentor: boolean;
  /**
   * "pin" when signed in with a PIN on a shop kiosk; "display" on a box's display showing one of
   * an app's screens (never admin or mentor, and only reads: these middlewares refuse anything but
   * GET).
   */
  sessionType: "oauth" | "pin" | "display";
  /** On a "display" session: the app whose screen it shows. */
  displayApp: string | null;
  kioskDeviceId: number | null;
  kioskDeviceName: string | null;
};

/** What a worker needs for these middlewares: the G3ID binding and the user variables. */
export type G3AuthEnv = {
  Bindings: { G3ID: Fetcher };
  Variables: G3AuthVariables;
};

async function loadUser(c: Context<G3AuthEnv>) {
  const res = await c.env.G3ID.fetch(
    new Request("http://g3id/api/auth/me?includeIdentities=false", {
      headers: { cookie: c.req.header("Cookie") ?? "" },
    }),
  );
  if (!res.ok) return null;
  const user = (await res.json()) as G3IdMe;
  // Another team's member is signed out here (the gateway drops their session too).
  const team = requestTeamId(c);
  if (user.teamId && user.teamId !== team) return null;
  c.set("teamId", team);
  c.set("userId", user.id);
  c.set("userDisplayName", user.displayName);
  c.set("userEmail", user.email);
  c.set("userIsAdmin", user.isAdmin === true);
  c.set("userIsMentor", user.isMentor === true);
  c.set("sessionType", user.sessionType ?? "oauth");
  c.set("displayApp", user.displayApp ?? null);
  c.set("kioskDeviceId", user.kioskDeviceId ?? null);
  c.set("kioskDeviceName", user.kioskDeviceName ?? null);
  return user;
}

const unauthorized = (c: Context) => c.json({ error: "Unauthorized." }, 401);

const READS = new Set(["GET", "HEAD", "OPTIONS"]);

/** The answer for a box's display trying to change something, or null: a display only reads. */
const displayRefusal = (c: Context<G3AuthEnv>) =>
  c.get("sessionType") === "display" && !READS.has(c.req.method)
    ? c.json({ error: "Not allowed from a display." }, 403)
    : null;

/** Any signed-in user (401 otherwise). */
export const requireAuth: MiddlewareHandler<G3AuthEnv> = createMiddleware<G3AuthEnv>(
  async (c, next) => {
    if (!(await loadUser(c))) return unauthorized(c);
    const refused = displayRefusal(c);
    if (refused) return refused;
    await next();
  },
);

/** G3ID admins only (403 otherwise). */
export const requireAdmin: MiddlewareHandler<G3AuthEnv> = createMiddleware<G3AuthEnv>(
  async (c, next) => {
    if (!(await loadUser(c))) return unauthorized(c);
    if (!c.get("userIsAdmin")) return c.json({ error: "Admin access required." }, 403);
    await next();
  },
);

/** Mentors or admins: who may act as a mentor in an app. Takes any worker's context. */
export const hasMentorAccess = (c: { get(key: "userIsMentor" | "userIsAdmin"): boolean }) =>
  c.get("userIsMentor") || c.get("userIsAdmin");

/** G3ID mentors and admins only (403 otherwise). */
export const requireMentor: MiddlewareHandler<G3AuthEnv> = createMiddleware<G3AuthEnv>(
  async (c, next) => {
    if (!(await loadUser(c))) return unauthorized(c);
    if (!hasMentorAccess(c)) return c.json({ error: "Mentor access required." }, 403);
    await next();
  },
);

/**
 * Not from a kiosk PIN session or a box's display (403 otherwise). Goes after requireAuth; for actions an app lets
 * its own (not G3ID) mentors take, which G3ID's role flags don't already keep from kiosks.
 */
export const requireOAuthSession: MiddlewareHandler<G3AuthEnv> = createMiddleware<G3AuthEnv>(
  async (c, next) => {
    if (c.get("sessionType") !== "oauth") {
      return c.json({ error: "Not allowed from a kiosk." }, 403);
    }
    await next();
  },
);
