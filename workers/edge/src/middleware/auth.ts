// SPDX-License-Identifier: AGPL-3.0-only
import { inTeam, requestTeamId } from "@g3/auth";
import { eq, sql } from "drizzle-orm";
import type { Context } from "hono";
import { createMiddleware } from "hono/factory";
import { createEdgeDb } from "../db";
import { edgeBoxes, netSettings } from "../db/schema";
import { boxForKey } from "../lib/box-key";
import { boxRuns } from "../lib/services";
import { getSettings } from "../modules/network/common";
import type { AppEnv } from "../types";

// A box signs in with its own key (lib/box-key.ts), on its team's own address: the gateway says
// which team (X-Team-Id), and the key must be one of that team's boxes. The team is then
// `c.get("teamId")` like on a member's request, and the box `c.get("boxId")`.

/** The team's box whose key the request carries (Authorization: Bearer <key>), if any. */
function boxOf(c: Context<AppEnv>, teamId: string) {
  const header = c.req.header("Authorization") ?? "";
  const provided = header.startsWith("Bearer ") ? header.slice("Bearer ".length) : "";
  return boxForKey(createEdgeDb(c.env.EDGE_DB), teamId, provided);
}

/**
 * Records the box's agent version, last-seen time, applied state version, time zone and public
 * address from its X-G3-Agent-* headers (how the Boxes page knows it's online and whether changes
 * are pending). The time zone of the box running Network is also the team's network days'
 * (net_settings).
 */
export function recordAgentContact(c: Context<AppEnv>, runsNetwork: boolean) {
  const teamId = c.get("teamId");
  const boxId = c.get("boxId");
  const version = c.req.header("X-G3-Agent-Version");
  const startedAt = Number(c.req.header("X-G3-Agent-Started"));
  const appliedHeader = c.req.header("X-G3-Agent-State-Version");
  const applied = Number(appliedHeader ?? 0);
  if (!version || !Number.isInteger(startedAt)) return;
  const now = Math.floor(Date.now() / 1000);
  // Set by Cloudflare where the request arrived (the gateway passes it on), so
  // it's the carrier's address, not one the box could choose.
  const publicIp = c.req.header("CF-Connecting-IP")?.slice(0, 64) || null;
  // Older agents don't say; the last one known stays.
  const zone = c.req.header("X-G3-Agent-Time-Zone")?.slice(0, 64) || null;
  const db = createEdgeDb(c.env.EDGE_DB);
  const work = async () => {
    await db
      .update(edgeBoxes)
      .set({
        agentVersion: version,
        agentStartedAt: startedAt,
        lastSeenAt: now,
        // Only when it said (an agent's own requests and its network service's do).
        ...(appliedHeader !== undefined && Number.isInteger(applied)
          ? { appliedStateVersion: applied }
          : {}),
        // Without the header (local dev), keep the last known address.
        publicIp: sql`coalesce(${publicIp}, ${edgeBoxes.publicIp})`,
        publicIpSince: sql`case
          when ${publicIp} is null or ${publicIp} is ${edgeBoxes.publicIp}
          then ${edgeBoxes.publicIpSince} else ${now} end`,
        timeZone: sql`coalesce(${zone}, ${edgeBoxes.timeZone})`,
      })
      .where(inTeam(edgeBoxes, teamId, eq(edgeBoxes.id, boxId)))
      .run();
    if (runsNetwork && zone) {
      await getSettings(db, teamId);
      await db.update(netSettings).set({ timeZone: zone }).where(inTeam(netSettings, teamId)).run();
    }
  };
  c.executionCtx.waitUntil(work());
}

/** Only the box's key; for the link's upgrade, whose 101 response can't take headers. */
export const requireAgentKey = createMiddleware<AppEnv>(async (c, next) => {
  const teamId = requestTeamId(c);
  const box = await boxOf(c, teamId);
  if (!box) return c.json({ error: "Unauthorized." }, 401);
  c.set("teamId", teamId);
  c.set("boxId", box.id);
  await next();
});

/**
 * Authenticates the box running the team's Network service (edge:network) by its key and records
 * its contact, for that service's routes (uploads, its state, acks). Another of the team's boxes
 * gets 409, so two boxes' network data never mix. Returns the desired state version in
 * X-G3-State-Version so the service re-syncs if it missed a poke.
 */
export const requireAgent = createMiddleware<AppEnv>(async (c, next) => {
  const teamId = requestTeamId(c);
  const box = await boxOf(c, teamId);
  if (!box) return c.json({ error: "Unauthorized." }, 401);
  c.set("teamId", teamId);
  c.set("boxId", box.id);
  if (!(await boxRuns(createEdgeDb(c.env.EDGE_DB), teamId, box.id, "edge:network"))) {
    recordAgentContact(c, false);
    return c.json({ error: "This box doesn't run the team's Network service." }, 409);
  }
  await next();
  const settings = await getSettings(createEdgeDb(c.env.EDGE_DB), teamId);
  c.res.headers.set("X-G3-State-Version", String(settings.stateVersion));
  recordAgentContact(c, true);
});
