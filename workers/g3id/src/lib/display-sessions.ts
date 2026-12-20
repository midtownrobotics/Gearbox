// SPDX-License-Identifier: AGPL-3.0-only
import { and, eq } from "drizzle-orm";
import { createDb } from "../db";
import { coreUsers } from "../db/schema";
import type { AppEnv } from "../types";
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
  ]);
  return sessionId;
}

/** Ends every session of one of a box's displays. Safe to run again. */
export async function endDisplaySessions(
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
 * Whether the admin a display acts as still is one, and active: a display stops working once the
 * admin who chose its screen leaves, is demoted or is turned away.
 */
export async function stillDisplayAdmin(env: AppEnv["Bindings"], userId: string): Promise<boolean> {
  const user = await createDb(env.DB)
    .select({ id: coreUsers.id })
    .from(coreUsers)
    .where(and(eq(coreUsers.id, userId), eq(coreUsers.status, "active"), eq(coreUsers.isAdmin, 1)))
    .get();
  return Boolean(user);
}
