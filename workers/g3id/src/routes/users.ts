// SPDX-License-Identifier: AGPL-3.0-only
import { and, eq, isNull } from "drizzle-orm";
import { Hono } from "hono";
import { createDb } from "../db";
import { coreUserIdentities, coreUserPins, coreUsers } from "../db/schema";
import { requireFullSession } from "../lib/full-session";
import { teamOfUser } from "../lib/team";
import { requireAdmin, requireAuth } from "../middleware/auth";
import type { AppEnv } from "../types";

export type BasicUserInfo = {
  id: string;
  email: string;
  displayName: string;
  status: "pending" | "active" | "rejected" | "merged";
  isAdmin: boolean;
  createdAt: number;
  lastLoginAt: number | null;
  slackUserId?: string;
};

export const usersRouter = new Hono<AppEnv>()
  .get("/attendance-eligible", requireAuth, async (c) => {
    const db = createDb(c.env.DB);
    // The caller's own team's members only.
    const team = await teamOfUser(db, c.get("userId") as string);
    const users = await db
      .select({ id: coreUsers.id, displayName: coreUsers.displayName })
      .from(coreUsers)
      .where(
        and(
          eq(coreUsers.teamId, team),
          eq(coreUsers.status, "active"),
          isNull(coreUsers.deletedAt),
        ),
      )
      .all();
    return c.json({
      users: users.filter((user) => user.displayName.trim().toLowerCase() !== "admin"),
    });
  })
  .get("/", requireAdmin, async (c) => {
    const db = createDb(c.env.DB);
    const team = await teamOfUser(db, c.get("userId") as string);

    const users = await db
      .select({
        id: coreUsers.id,
        email: coreUsers.email,
        displayName: coreUsers.displayName,
        status: coreUsers.status,
        isAdmin: coreUsers.isAdmin,
        createdAt: coreUsers.createdAt,
        lastLoginAt: coreUsers.lastLoginAt,
      })
      .from(coreUsers)
      .where(and(eq(coreUsers.teamId, team), isNull(coreUsers.deletedAt)))
      .all();

    const slackIdentities = await db
      .select({ userId: coreUserIdentities.userId, slackUserId: coreUserIdentities.providerId })
      .from(coreUserIdentities)
      .innerJoin(coreUsers, eq(coreUsers.id, coreUserIdentities.userId))
      .where(and(eq(coreUserIdentities.provider, "slack"), eq(coreUsers.teamId, team)))
      .all();
    const slackIds = new Map(
      slackIdentities.map((identity) => [identity.userId, identity.slackUserId] as const),
    );
    const basicUsers: BasicUserInfo[] = users.map((user) => ({
      ...user,
      isAdmin: user.isAdmin === 1,
      status: user.status as "pending" | "active" | "rejected" | "merged",
      slackUserId: slackIds.get(user.id) ?? undefined,
    }));

    return c.json(basicUsers);
  })
  // Whose kiosk PIN this is (Skill Tree's bulk sign-off, where students type their own): only for
  // a mentor or admin, never from a kiosk or a display, and only the member's id and name. A
  // member could otherwise read every PIN on the team (there are only a thousand) and sign in as
  // anyone at a kiosk.
  .get("/by-pin/:pin", requireFullSession, async (c) => {
    const pin = c.req.param("pin");
    const db = createDb(c.env.DB);
    const caller = await db
      .select({
        teamId: coreUsers.teamId,
        status: coreUsers.status,
        isAdmin: coreUsers.isAdmin,
        isMentor: coreUsers.isMentor,
      })
      .from(coreUsers)
      .where(eq(coreUsers.id, c.get("userId") as string))
      .get();
    if (caller?.status !== "active" || (caller.isAdmin !== 1 && caller.isMentor !== 1)) {
      return c.json({ error: "Mentor access required." }, 403);
    }

    // PINs are unique only within a team: look in the caller's.
    const found = await db
      .select({ id: coreUsers.id, displayName: coreUsers.displayName })
      .from(coreUserPins)
      .innerJoin(coreUsers, eq(coreUsers.id, coreUserPins.userId))
      .where(
        and(
          eq(coreUserPins.teamId, caller.teamId),
          eq(coreUserPins.pin, pin),
          eq(coreUsers.status, "active"),
        ),
      )
      .get();
    if (!found) return c.json({ error: "User not found for this PIN." }, 404);
    return c.json(found);
  });
