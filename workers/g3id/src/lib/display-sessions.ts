// SPDX-License-Identifier: AGPL-3.0-only
import { and, desc, eq, inArray } from "drizzle-orm";
import type { Context } from "hono";
import { getCookie, setCookie } from "hono/cookie";
import { createDb } from "../db";
import { coreSessions, coreUsers, displaySessions } from "../db/schema";
import type { AppEnv } from "../types";
import { isHttps } from "./cookie";
import { newId } from "./id";
import { deleteSession } from "./session";

// Sessions for a box's display (docs/roadmap/edge.md, E.12, "Signing a screen in"): a screen that
// needs someone signed in (Attendance's QR codes, Pit's Monitor) opens ID's GET /auth/display with a
// one-time code, which Edge checks (routes/auth/display.ts). The display acts as itself
// (`display-<box>-<output>`), never as a member: an admin chose its screen and vouches for it, and
// it works only while they're an active admin. It only reads (GET): `@g3/auth` and ID's middleware
// refuse anything else, ID answers it only `/auth/me`, and the gateway refuses it every app's API
// but its own, the screen's `reads`, ID's and the platform's list of apps (displayApps). Each
// session is a row in `display_sessions` (migration 0031), so Edge ends them all when its screen
// changes or the box is removed (DELETE /internal/teams/:id/display-sessions/:boxId/:output).

/** 30 days: then the box signs it in again by itself, with a new code from Edge. */
export const DISPLAY_TTL = 30 * 24 * 60 * 60;
/** The sessions kept per display: Cog starts again (and may sign in again) now and then. */
const MAX_PER_DISPLAY = 5;

export type DisplayMeta = {
  sessionType: "display";
  teamId: string;
  /** The admin who chose its screen: it works only while they're an active admin. */
  adminId: string;
  /** What `/auth/me` calls it ("Shop TV's display"). */
  name: string;
  app: string;
  /** Its screen's page in the app, which /auth/display opens again while it's signed in. */
  path: string;
  /** Other apps the screen's page reads from. */
  reads: string[];
  boxId: string;
  output: string;
};

/** Who a display is to every app: itself, never a member. */
export const displayPrincipal = (boxId: string, output: string) => `display-${boxId}-${output}`;

const ofDisplay = (teamId: string, boxId: string, output: string) =>
  and(
    eq(displaySessions.teamId, teamId),
    eq(displaySessions.boxId, boxId),
    eq(displaySessions.output, output),
  );

/** A new session for one of a box's displays. */
export async function createDisplaySession(
  env: AppEnv["Bindings"],
  display: Omit<DisplayMeta, "sessionType">,
): Promise<string> {
  const db = createDb(env.DB);
  const sessionId = newId();
  const now = Math.floor(Date.now() / 1000);
  const meta: DisplayMeta = { sessionType: "display", ...display };
  await db.batch([
    db.insert(coreSessions).values({
      id: sessionId,
      userId: display.adminId,
      expiresAt: now + DISPLAY_TTL,
      createdAt: now,
    }),
    db.insert(displaySessions).values({
      sessionId,
      teamId: display.teamId,
      boxId: display.boxId,
      output: display.output,
      createdAt: now,
    }),
  ]);
  await Promise.all([
    env.SESSIONS.put(`session:${sessionId}`, displayPrincipal(display.boxId, display.output), {
      expirationTtl: DISPLAY_TTL,
    }),
    env.SESSIONS.put(`session:${sessionId}:meta`, JSON.stringify(meta), {
      expirationTtl: DISPLAY_TTL,
    }),
    // Signed in again: whatever signed it out before no longer holds.
    env.SESSIONS.delete(signedOutKey(display.teamId, display.boxId, display.output)),
  ]);
  // Only the newest few.
  const old = await db
    .select({ sessionId: displaySessions.sessionId })
    .from(displaySessions)
    .where(ofDisplay(display.teamId, display.boxId, display.output))
    .orderBy(desc(displaySessions.createdAt), desc(displaySessions.sessionId))
    .limit(100)
    .offset(MAX_PER_DISPLAY);
  await endSessions(
    env,
    old.map((r) => r.sessionId),
  );
  return sessionId;
}

/** Ends these display sessions: their KV entries and rows. */
async function endSessions(env: AppEnv["Bindings"], ids: string[]) {
  if (!ids.length) return;
  await Promise.all(ids.map((id) => deleteSession(id, env)));
  await createDb(env.DB).delete(displaySessions).where(inArray(displaySessions.sessionId, ids));
}

/**
 * Ends every session of one of a box's displays, and forgets why it was signed out (Edge calls this
 * before its screen is saved or cleared or its box removed: a new start). Safe to run again.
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
  const rows = await createDb(env.DB)
    .select({ sessionId: displaySessions.sessionId })
    .from(displaySessions)
    .where(ofDisplay(teamId, boxId, output))
    .all();
  await endSessions(
    env,
    rows.map((r) => r.sessionId),
  );
}

/**
 * Whether a display has a session that's still signed in. Edge asks before giving its box a new
 * code: one that's signed in keeps the address it has, so its browser isn't started again.
 */
export async function displayLive(
  env: AppEnv["Bindings"],
  teamId: string,
  boxId: string,
  output: string,
): Promise<boolean> {
  const rows = await createDb(env.DB)
    .select({ sessionId: displaySessions.sessionId })
    .from(displaySessions)
    .where(ofDisplay(teamId, boxId, output))
    .all();
  for (const { sessionId } of rows) {
    if (await env.SESSIONS.get(`session:${sessionId}`)) return true;
  }
  return false;
}

/**
 * Why a display was signed out, for the display itself (ID's /display page) and the box's page in
 * Portal: the admin who chose its screen is no longer an active admin (`admin`). Kept until its
 * screen is saved again or it signs in again.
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
    expirationTtl: MARK_TTL,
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
 * use. Set once its code checks out; kept 400 days, the most a browser keeps one.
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
export const displayApps = (meta: DisplayMeta): string[] => [meta.app, ...meta.reads];

/** The session's metadata, if it's a display's. */
export async function displayMetaOf(
  env: AppEnv["Bindings"],
  sessionId: string | undefined,
): Promise<DisplayMeta | null> {
  if (!sessionId) return null;
  try {
    const meta = JSON.parse((await env.SESSIONS.get(`session:${sessionId}:meta`)) ?? "null");
    // A display session from before it acted as itself (no `adminId`) counts as none.
    return meta?.sessionType === "display" && typeof meta.adminId === "string"
      ? (meta as DisplayMeta)
      : null;
  } catch {
    return null;
  }
}

/**
 * The admin who chose a display's screen, and whether they still are an active admin: a display
 * is signed out once they leave, are demoted or are turned away. Null when the account is gone.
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
