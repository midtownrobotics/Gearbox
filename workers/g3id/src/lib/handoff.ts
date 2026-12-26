// SPDX-License-Identifier: AGPL-3.0-only
import { consoleUrlVia } from "@g3/site-config";
import type { Context } from "hono";
import type { AppEnv } from "../types";
import { setSessionCookie } from "./cookie";
import { teamFrontend } from "./team";

// A sign-in finished somewhere else (a provider's callback on id.<platform>, the platform's
// sign-up), handed to the address it's for so the session cookie (host-only) is set there: a
// one-time token for a session, good for 5 minutes, spent at /auth/handoff on the team's own
// address, or at the console's /api/auth/handoff (the platform passes it to /auth/handoff/console).

export async function createHandoff(
  env: AppEnv["Bindings"],
  teamId: string,
  sessionId: string,
): Promise<string> {
  const token = Array.from(crypto.getRandomValues(new Uint8Array(24)))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
  await env.RATE_LIMIT.put(`handoff:${token}`, JSON.stringify({ teamId, sessionId }), {
    expirationTtl: 300,
  });
  return token;
}

/** The session a token hands over, once; null when it's unknown, spent or expired. */
export async function takeHandoff(
  env: AppEnv["Bindings"],
  token: string,
): Promise<{ teamId: string; sessionId: string } | null> {
  const key = `handoff:${token}`;
  const value = await env.RATE_LIMIT.get(key);
  if (!value) return null;
  await env.RATE_LIMIT.delete(key);
  return JSON.parse(value) as { teamId: string; sessionId: string };
}

/**
 * Ends a provider's sign-in callback: sets the session cookie and goes on to `to`. The cookie is
 * host-only, so unless `to` is on the callback's own address it's set at `to`'s instead, through
 * a handoff: the team's ID address (/auth/handoff), or the console's for an operator signing in to
 * it. A path (`/x`) is on the team's ID address.
 */
export async function finishSignIn(
  c: Context<AppEnv>,
  teamId: string,
  sessionId: string,
  to: string,
): Promise<Response> {
  const frontend = teamFrontend(c.env, teamId);
  const target = new URL(to, `${frontend}/`);
  const here = new URL(c.req.url);
  // A single-label host other than localhost (tests' http://g3id) keeps the cookie where it is.
  const testHost = !here.hostname.includes(".") && here.hostname !== "localhost";
  if (target.host === here.host || testHost) {
    setSessionCookie(c, sessionId);
    return c.redirect(to);
  }
  const token = await createHandoff(c.env, teamId, sessionId);
  const params = new URLSearchParams({ token, redirect: to });
  const console = new URL(consoleUrlVia(c.env.LOCAL_GATEWAY_URL));
  return c.redirect(
    target.host === console.host
      ? `${console.origin}/api/auth/handoff?${params}`
      : `${frontend}/api/auth/handoff?${params}`,
  );
}
