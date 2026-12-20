// SPDX-License-Identifier: AGPL-3.0-only
import { eq } from "drizzle-orm";
import type { Context } from "hono";
import { getCookie, setCookie } from "hono/cookie";
import { createDb } from "../db";
import { coreUsers } from "../db/schema";
import type { AppEnv } from "../types";
import { isHttps } from "./cookie";
import { createSession, deleteSession } from "./session";

// Sessions for a box's display (docs/roadmap/edge.md, E.12, "Signing a screen in"): a screen that
// needs someone signed in (Attendance's QR codes, Pit's Monitor) opens ID's GET /auth/display with
// the display's sign-in token, which Edge checks (routes/auth/display.ts). The session acts as the
// admin who chose the screen, but is never admin or mentor and only reads (GET): `@g3/auth` and
// ID's middleware refuse anything else, and the gateway refuses it every app's API but its own,
// the screen's `reads`, ID's and the platform's (displayApps). Edge ends a display's sessions when
// its screen changes or the box is removed (DELETE /internal/teams/:id/display-sessions/:boxId/:output).

/** A year: the display keeps its session until its screen changes. */
const DISPLAY_TTL = 365 * 24 * 60 * 60;
/** The sessions kept per display: Cog starts again (and signs in again) now and then. */
const MAX_PER_DISPLAY = 5;

export type DisplayMeta = {
  sessionType: "display";
  app: string;
  /** Other apps the screen's page reads from (an older session has none). */
  reads?: string[];
  boxId: string;
  output: string;
};

const listKey = (teamId: string, boxId: string, output: string) =>
  `display-sessions:${teamId}:${boxId}:${output}`;

async function listed(env: AppEnv["Bindings"], key: string): Promise<string[]> {
  try {
    const value = JSON.parse((await env.SESSIONS.get(key)) ?? "[]");
    return Array.isArray(value) ? value.filter((v) => typeof v === "string") : [];
  } catch {
    return [];
  }
}

/** A new session for one of a box's displays, acting as `userId` for `app`. */
export async function createDisplaySession(
  env: AppEnv["Bindings"],
  teamId: string,
  userId: string,
  display: Omit<DisplayMeta, "sessionType">,
): Promise<string> {
  const sessionId = await createSession(userId, env, DISPLAY_TTL);
  const meta: DisplayMeta = { sessionType: "display", ...display };
  await env.SESSIONS.put(`session:${sessionId}:meta`, JSON.stringify(meta), {
    expirationTtl: DISPLAY_TTL,
  });
  const key = listKey(teamId, display.boxId, display.output);
  const sessions = [...(await listed(env, key)), sessionId];
  const old = sessions.splice(0, Math.max(0, sessions.length - MAX_PER_DISPLAY));
  await Promise.all([
    env.SESSIONS.put(key, JSON.stringify(sessions), { expirationTtl: DISPLAY_TTL }),
    ...old.map((id) => deleteSession(id, env)),
    // Signed in again: whatever signed it out before no longer holds.
    env.SESSIONS.delete(signedOutKey(teamId, display.boxId, display.output)),
  ]);
  return sessionId;
}

/**
 * Ends every session of one of a box's displays, and forgets why it was signed out (Edge calls this
 * when its screen is saved, cleared or its box removed: a new start). Safe to run again.
 */
export async function endDisplaySessions(
  env: AppEnv["Bindings"],
  teamId: string,
  boxId: string,
  output: string,
) {
  await endSessionsOnly(env, teamId, boxId, output);
  await env.SESSIONS.delete(signedOutKey(teamId, boxId, output));
}

async function endSessionsOnly(
  env: AppEnv["Bindings"],
  teamId: string,
  boxId: string,
  output: string,
) {
  const key = listKey(teamId, boxId, output);
  const sessions = await listed(env, key);
  await Promise.all([...sessions.map((id) => deleteSession(id, env)), env.SESSIONS.delete(key)]);
}

/**
 * Why a display was signed out, for the display itself (ID's /display page) and the box's page in
 * Portal: the admin who chose its screen is no longer an active admin (`admin`). Kept until its
 * screen is saved again or a year passes.
 */
export type SignedOut = { reason: "admin"; adminName: string | null; at: number };

const signedOutKey = (teamId: string, boxId: string, output: string) =>
  `display-signed-out:${teamId}:${boxId}:${output}`;

/** Signs a display out for a reason: ends its sessions and keeps the reason. */
export async function signDisplayOut(
  env: AppEnv["Bindings"],
  teamId: string,
  boxId: string,
  output: string,
  why: Omit<SignedOut, "at">,
) {
  await endSessionsOnly(env, teamId, boxId, output);
  const value: SignedOut = { ...why, at: Math.floor(Date.now() / 1000) };
  await env.SESSIONS.put(signedOutKey(teamId, boxId, output), JSON.stringify(value), {
    expirationTtl: DISPLAY_TTL,
  });
}

/** Why a display was signed out, or null when it wasn't (or its screen was saved since). */
export async function displaySignedOut(
  env: AppEnv["Bindings"],
  teamId: string,
  boxId: string,
  output: string,
): Promise<SignedOut | null> {
  try {
    const value = JSON.parse(
      (await env.SESSIONS.get(signedOutKey(teamId, boxId, output))) ?? "null",
    );
    return value?.reason === "admin" ? (value as SignedOut) : null;
  } catch {
    return null;
  }
}

/**
 * A cookie saying this browser is one of a box's displays (`<box> <output>`, nothing secret), so
 * once it's signed out, ID's sign-in page shows why instead of a sign-in nobody at a display can
 * use. Set once its token checks out; kept 400 days (the most a browser keeps one), past the
 * year-long session.
 */
const markName = (url: string) => (isHttps(url) ? "__Host-g3_display" : "g3_display");
const MARK_TTL = 400 * 24 * 60 * 60;

export function markDisplay(c: Context<AppEnv>, boxId: string, output: string) {
  setCookie(c, markName(c.req.url), `${boxId} ${output}`, {
    httpOnly: true,
    secure: isHttps(c.req.url),
    sameSite: "Lax",
    maxAge: MARK_TTL,
    path: "/",
  });
}

/** The display this browser is, from its cookie, or null. */
export function markedDisplay(c: Context<AppEnv>): { boxId: string; output: string } | null {
  const [boxId, output, ...rest] = (getCookie(c, markName(c.req.url)) ?? "").split(" ");
  if (!boxId || !output || rest.length || boxId.length > 64 || output.length > 32) return null;
  return { boxId, output };
}

/**
 * The apps a display's session may call, its own first: the gateway refuses it every other app's
 * API but ID's and the platform's, which every page uses.
 */
export const displayApps = (meta: DisplayMeta): string[] => [meta.app, ...(meta.reads ?? [])];

/** The session's metadata, if it's a display's. */
export async function displayMetaOf(
  env: AppEnv["Bindings"],
  sessionId: string | undefined,
): Promise<DisplayMeta | null> {
  if (!sessionId) return null;
  try {
    const meta = JSON.parse((await env.SESSIONS.get(`session:${sessionId}:meta`)) ?? "null");
    return meta?.sessionType === "display" ? (meta as DisplayMeta) : null;
  } catch {
    return null;
  }
}

/**
 * The admin a display acts as, and whether they still are an active admin: a display is signed
 * out once the admin who chose its screen leaves, is demoted or is turned away. Null when the
 * account is gone.
 */
export async function displayAdmin(
  env: AppEnv["Bindings"],
  userId: string,
): Promise<{ teamId: string; displayName: string; stillAdmin: boolean } | null> {
  const user = await createDb(env.DB)
    .select({
      teamId: coreUsers.teamId,
      displayName: coreUsers.displayName,
      status: coreUsers.status,
      isAdmin: coreUsers.isAdmin,
    })
    .from(coreUsers)
    .where(eq(coreUsers.id, userId))
    .get();
  if (!user) return null;
  return {
    teamId: user.teamId,
    displayName: user.displayName,
    stillAdmin: user.status === "active" && user.isAdmin === 1,
  };
}
