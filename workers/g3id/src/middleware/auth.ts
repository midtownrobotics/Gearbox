// SPDX-License-Identifier: AGPL-3.0-only
import { resolveUserId } from "@g3/auth";
import { eq } from "drizzle-orm";
import type { Context } from "hono";
import { createMiddleware } from "hono/factory";
import { createDb } from "../db";
import { coreUsers, kioskDevices } from "../db/schema";
import { plainSessionCookie, sessionIdOf } from "../lib/cookie";
import {
  type DisplayMeta,
  displayAdmin,
  displayMetaOf,
  signDisplayOut,
} from "../lib/display-sessions";
import type { AppEnv } from "../types";

const READS = new Set(["GET", "HEAD", "OPTIONS"]);

/**
 * The answer refusing a box's display (lib/display-sessions.ts), or null. A display only reads,
 * and from ID only `/auth/me` (every app asks it who's signed in): nothing of anyone's account.
 * It works only while the admin who chose its screen is an active admin; once they aren't, it's
 * signed out for that reason, which its sign-in page and the box's page in Portal then show.
 */
async function displayRefusal(c: Context<AppEnv>, meta: DisplayMeta): Promise<Response | null> {
  if (!READS.has(c.req.method) || c.req.path !== "/auth/me") {
    return c.json({ error: "Not allowed from a display." }, 403);
  }
  const admin = await displayAdmin(c.env, meta.adminId);
  if (admin?.stillAdmin) return null;
  if (admin) {
    await signDisplayOut(c.env, meta.teamId, meta.boxId, meta.output, {
      reason: "admin",
      adminName: admin.displayName,
    });
  }
  return c.json(
    {
      error: "This display is signed out: the admin who chose its screen is no longer an admin.",
      code: "display_signed_out",
    },
    401,
  );
}

/**
 * Whether a member's account still counts: active and not deleted. A session outlives a member
 * who's turned away; it stops counting at once.
 */
async function accountActive(c: Context<AppEnv>, userId: string): Promise<boolean> {
  const user = await createDb(c.env.DB)
    .select({ status: coreUsers.status, deletedAt: coreUsers.deletedAt })
    .from(coreUsers)
    .where(eq(coreUsers.id, userId))
    .get();
  return user?.status === "active" && user.deletedAt === null;
}

/** Signed in (401 otherwise): an active member's session, or a display's (see displayRefusal). */
export const requireAuth = createMiddleware<AppEnv>(async (c, next) => {
  const userId = await resolveUserId(
    c.req.header("Cookie") ?? "",
    c.env,
    plainSessionCookie(c.env),
  );
  if (!userId) return c.json({ error: "Unauthorized." }, 401);
  const display = await displayMetaOf(c.env, await sessionIdOf(c));
  if (display) {
    const refused = await displayRefusal(c, display);
    if (refused) return refused;
  } else if (!(await accountActive(c, userId))) {
    return c.json({ error: "Unauthorized." }, 401);
  }
  c.set("userId", userId);
  await next();
});

export const requireAdmin = createMiddleware<AppEnv>(async (c, next) => {
  const userId = await resolveUserId(
    c.req.header("Cookie") ?? "",
    c.env,
    plainSessionCookie(c.env),
  );
  if (!userId) return c.json({ error: "Unauthorized." }, 401);

  const sessionId = await sessionIdOf(c);
  if (sessionId) {
    const metaData = await c.env.SESSIONS.get(`session:${sessionId}:meta`);
    if (metaData) {
      try {
        const parsed = JSON.parse(metaData) as { sessionType?: string };
        if (parsed.sessionType === "pin" || parsed.sessionType === "display") {
          return c.json({ error: "Admin access not allowed from kiosk." }, 403);
        }
      } catch {
        // Ignore parse errors
      }
    }
  }

  const db = createDb(c.env.DB);
  const user = await db
    .select({ status: coreUsers.status, isAdmin: coreUsers.isAdmin })
    .from(coreUsers)
    .where(eq(coreUsers.id, userId))
    .get();

  if (!user || user.status !== "active" || !user.isAdmin) {
    return c.json({ error: "Forbidden." }, 403);
  }

  c.set("userId", userId);
  await next();
});

export const requireActive = createMiddleware<AppEnv>(async (c, next) => {
  const userId = await resolveUserId(
    c.req.header("Cookie") ?? "",
    c.env,
    plainSessionCookie(c.env),
  );
  if (!userId) return c.json({ error: "Unauthorized." }, 401);

  const db = createDb(c.env.DB);
  const user = await db
    .select({ status: coreUsers.status })
    .from(coreUsers)
    .where(eq(coreUsers.id, userId))
    .get();

  // A display's session names no member, so it never gets here.
  if (!user || user.status !== "active") return c.json({ error: "Forbidden." }, 403);

  c.set("userId", userId);
  await next();
});

export const requireKioskToken = createMiddleware<AppEnv>(async (c, next) => {
  const token = c.req.header("X-Kiosk-Token");
  if (!token) return c.json({ error: "Missing kiosk token." }, 401);

  const db = createDb(c.env.DB);
  const device = await db
    .select({ id: kioskDevices.id, teamId: kioskDevices.teamId, revokedAt: kioskDevices.revokedAt })
    .from(kioskDevices)
    .where(eq(kioskDevices.token, token))
    .get();

  if (!device || device.revokedAt !== null) {
    return c.json({ error: "Invalid or revoked kiosk token." }, 401);
  }

  const now = Math.floor(Date.now() / 1000);
  await db.update(kioskDevices).set({ lastUsedAt: now }).where(eq(kioskDevices.id, device.id));

  c.set("kioskDeviceId", device.id);
  c.set("kioskTeamId", device.teamId);
  await next();
});
