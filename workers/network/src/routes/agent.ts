// SPDX-License-Identifier: AGPL-3.0-only
import { inTeam } from "@g3/auth";
import { Hono } from "hono";
import { createNetworkDb } from "../db";
import { netSettings } from "../db/schema";
import { isTimeZone } from "../lib/time";
import { getSettings } from "../modules/network/common";
import { networkAgentRouter } from "../modules/network/routes";
import type { AppEnv } from "../types";

// What the box running Network sends (docs/roadmap/edge.md, E.7): usage, sites, its state and its
// acks. The box signs in to Edge with its key, and Edge passes the call here
// (/api/internal/edge/router/*, its "calls out" route) with the team (X-Team-Id), once it has
// checked the box runs Network. Under /internal, so only workers reach it.
//
// From the box's own headers (passed on by Edge) it records the state version it applied and its
// time zone (the team's days are counted in it), and every answer carries the desired version
// (X-G3-State-Version), so the box re-syncs if it missed a poke.

export const agentRouter = new Hono<AppEnv>()
  .use("*", async (c, next) => {
    const teamId = c.req.header("X-Team-Id");
    if (!teamId) return c.json({ error: "Say which team." }, 400);
    c.set("teamId", teamId);
    await next();
    const db = createNetworkDb(c.env.NETWORK_DB);
    const settings = await getSettings(db, teamId);
    c.res.headers.set("X-G3-State-Version", String(settings.stateVersion));
    const applied = Number(c.req.header("X-G3-Agent-State-Version"));
    const zone = c.req.header("X-G3-Agent-Time-Zone")?.slice(0, 64);
    const changes = {
      ...(Number.isInteger(applied) && c.req.header("X-G3-Agent-State-Version") !== undefined
        ? { appliedStateVersion: applied }
        : {}),
      ...(zone && isTimeZone(zone) ? { timeZone: zone } : {}),
    };
    if (Object.keys(changes).length) {
      c.executionCtx.waitUntil(
        db.update(netSettings).set(changes).where(inTeam(netSettings, teamId)).run(),
      );
    }
  })
  .route("/", networkAgentRouter)
  // The box applied new state; the version it applied is in its header (above).
  .post("/ack", (c) => c.json({ ok: true }));

/** The box's typed client (devices/edge-agent), at Edge's /agent/services/network:router/out. */
export type AgentApp = typeof agentRouter;
