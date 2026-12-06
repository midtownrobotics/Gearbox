// SPDX-License-Identifier: AGPL-3.0-only
import {
  ACCEPT_OLD_SESSION_COOKIE,
  DEV_DOMAIN,
  PLAIN_SESSION_COOKIE,
  SESSION_COOKIE,
  sessionCookieName,
  sessionIdsIn,
} from "@g3/site-config";
import type { Context } from "hono";
import { deleteCookie, setCookie } from "hono/cookie";
import type { AppEnv } from "../types";

// The session cookie (`@g3/site-config`'s session-cookie.ts; docs/roadmap/connections.md C.1b):
// host-only, on the address the request came in on, which is the team's own (1648.<platform>),
// or the console's after a handoff. __Host-g3_session over https, a plain g3_session over http
// (local dev). Never for the whole domain any more: every other host on it (an external app's)
// would get it, and could set one.

const WEEK_S = 60 * 60 * 24 * 7;

const isHttps = (url: string) => new URL(url).protocol === "https:";

/** Whether a plain g3_session counts: local dev, or the switch-over from the domain-wide one. */
export function plainSessionCookie(env: AppEnv["Bindings"]): boolean {
  return ACCEPT_OLD_SESSION_COOKIE || env.ENVIRONMENT === "development";
}

/**
 * The request's live session id: the first the browser sent (the host-only cookie's first) that
 * is still signed in, the same one requireAuth found the user by, so checks on it (a kiosk PIN
 * session) are on the session in use. Undefined when none is.
 */
export async function sessionIdOf(c: Context<AppEnv>): Promise<string | undefined> {
  for (const id of sessionIdsIn(c.req.header("Cookie") ?? "", plainSessionCookie(c.env))) {
    if (await c.env.SESSIONS.get(`session:${id}`)) return id;
  }
  return undefined;
}

/**
 * The domain the old session cookie was set for: the request's last two labels (the platform's
 * domain, staging's, or gearbox.localhost in dev); none on a single-label host (tests).
 */
export function oldCookieDomain(requestUrl: string): string | undefined {
  const { hostname } = new URL(requestUrl);
  if (hostname === DEV_DOMAIN || hostname.endsWith(`.${DEV_DOMAIN}`)) return DEV_DOMAIN;
  const parts = hostname.split(".");
  return parts.length >= 2 ? parts.slice(-2).join(".") : undefined;
}

/** Clears the old domain-wide g3_session, if the browser still has one. */
function clearOldSessionCookie(c: Context<AppEnv>) {
  const domain = oldCookieDomain(c.req.url);
  if (domain) deleteCookie(c, PLAIN_SESSION_COOKIE, { path: "/", domain });
}

/** Sets the session cookie on the request's own address, and clears the old domain-wide one. */
export function setSessionCookie(c: Context<AppEnv>, sessionId: string, maxAge = WEEK_S) {
  setCookie(c, sessionCookieName(c.req.url), sessionId, {
    httpOnly: true,
    secure: isHttps(c.req.url),
    sameSite: "Lax",
    maxAge,
    path: "/",
  });
  clearOldSessionCookie(c);
}

/** Signs the browser out on this address: both names, and the old domain-wide cookie. */
export function clearSessionCookies(c: Context<AppEnv>) {
  clearOldSessionCookie(c);
  if (isHttps(c.req.url)) deleteCookie(c, SESSION_COOKIE, { path: "/", secure: true });
  deleteCookie(c, PLAIN_SESSION_COOKIE, { path: "/" });
}
