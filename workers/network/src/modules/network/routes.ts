// SPDX-License-Identifier: AGPL-3.0-only
import {
  changedFields,
  inTeam,
  logTeamChange,
  requireAdmin,
  requireAuth,
  settingLabels,
} from "@g3/auth";
import { LOOKUP_USAGE_KEY } from "@g3/worker-orders/lookup-types";
import { desc, eq } from "drizzle-orm";
import { Hono } from "hono";
import { validator } from "hono/validator";
import { createNetworkDb } from "../../db";
import { netClients, netSettings } from "../../db/schema";
import { writeAudit } from "../../lib/audit";
import { DAY, billingCycle } from "../../lib/time";
import { manifest } from "../../manifest";
import { type AppEnv, WAN_KEY } from "../../types";
import { clientName, getSettings, teamTimeZone } from "./common";
import { desiredState } from "./control";
import { controlRouter } from "./control-routes";
import { ingestUsage, parseUsageBatch } from "./ingest";
import { livePresence, onlineFlag, presenceSummary } from "./presence";
import { rangeOf, rangeQuery, usageStats } from "./range";
import { ingestSites, parseSiteBatch } from "./sites";
import { sitesRouter } from "./sites-routes";
import {
  SEVEN_DAYS,
  dailyFor,
  earliestSample,
  everyHour,
  hourlyFor,
  project,
  totalsByMac,
} from "./usage";

const now = () => Math.floor(Date.now() / 1000);

/** Routes the box running Network calls, through Edge (routes/agent.ts sets the team). */
export const networkAgentRouter = new Hono<AppEnv>()
  // Full desired state (blocklists, grants, switches); fetched after a sync poke.
  .get("/state", async (c) =>
    c.json(await desiredState(createNetworkDb(c.env.NETWORK_DB), c.get("teamId"))),
  )
  .post(
    "/usage",
    validator("json", (value, c) => {
      const batch = parseUsageBatch(value);
      if (!batch) return c.json({ error: "Invalid usage batch." }, 400);
      return batch;
    }),
    async (c) => {
      const result = await ingestUsage(
        createNetworkDb(c.env.NETWORK_DB),
        c.get("teamId"),
        c.req.valid("json"),
      );
      return c.json(result);
    },
  )
  .post(
    "/sites",
    validator("json", (value, c) => {
      const batch = parseSiteBatch(value);
      if (!batch) return c.json({ error: "Invalid sites batch." }, 400);
      return batch;
    }),
    async (c) => {
      const db = createNetworkDb(c.env.NETWORK_DB);
      const teamId = c.get("teamId");
      // Recording sites is off (docs/roadmap/edge.md, E.8): a box that hasn't heard yet is told by
      // the state version, and what it sent is dropped.
      if ((await getSettings(db, teamId)).recordSites !== 1) {
        return c.json({ ok: true, ignored: true });
      }
      return c.json(await ingestSites(db, teamId, c.req.valid("json").rows));
    },
  );

/** Routes for the UI (G3ID session). Everyone can read; admins can edit. */
export const networkRouter = new Hono<AppEnv>()
  .route("/sites", sitesRouter)
  .route("/control", controlRouter)
  .get("/overview", requireAuth, rangeQuery, async (c) => {
    const db = createNetworkDb(c.env.NETWORK_DB);
    const teamId = c.get("teamId");
    const t = now();
    const [settings, tz] = await Promise.all([getSettings(db, teamId), teamTimeZone(db, teamId)]);
    const cycle = billingCycle(t, settings.cycleStartDay, tz);
    // The cap and its projection are the cycle's; everything else is the range's (?from=&to=).
    const range = rangeOf(c, t, tz, settings.cycleStartDay);
    if ("error" in range) return c.json({ error: range.error }, 400);

    const [cycleTotals, totals, clients, daily, hourly, recent, firstTs] = await Promise.all([
      range.isCycle ? null : totalsByMac(db, teamId, cycle.start, cycle.end),
      totalsByMac(db, teamId, range.from, range.to),
      db.select().from(netClients).where(inTeam(netClients, teamId)).all(),
      dailyFor(db, teamId, tz, WAN_KEY, range.from, range.to),
      hourlyFor(db, teamId, WAN_KEY, range.from, range.to),
      totalsByMac(db, teamId, t - SEVEN_DAYS, t + 1),
      earliestSample(db, teamId, WAN_KEY),
    ]);

    const cycleWan = (cycleTotals ?? totals).get(WAN_KEY) ?? { dl: 0, ul: 0 };
    const used = cycleWan.dl + cycleWan.ul;
    const wan = totals.get(WAN_KEY) ?? { dl: 0, ul: 0 };
    const rangeUsed = wan.dl + wan.ul;
    const recentWan = recent.get(WAN_KEY) ?? { dl: 0, ul: 0 };
    const recentStart = Math.max(t - SEVEN_DAYS, firstTs ?? t);

    const byMac = new Map(clients.map((cl) => [cl.mac, cl]));
    const lookups = totals.get(LOOKUP_USAGE_KEY) ?? { dl: 0, ul: 0 };
    let attributed = 0;
    const topClients = [];
    for (const [mac, u] of totals) {
      // Pseudo-clients ("_wan", "_lookup") aren't LAN devices.
      if (mac.startsWith("_")) continue;
      attributed += u.dl + u.ul;
      const cl = byMac.get(mac);
      topClients.push({
        mac,
        name: cl ? clientName(cl) : mac,
        isInfrastructure: cl?.isInfrastructure === 1,
        dl: u.dl,
        ul: u.ul,
      });
    }
    topClients.sort((a, b) => b.dl + b.ul - (a.dl + a.ul));

    return c.json({
      now: t,
      cycle,
      capBytes: settings.capBytes,
      used,
      wan,
      // The box's own part lookups for Orders (measured on the box; part of the WAN total).
      lookups,
      // WAN bytes not attributed to any LAN client or to lookups: the box's other traffic plus overhead.
      unattributed: Math.max(0, rangeUsed - attributed - lookups.dl - lookups.ul),
      projection: project({
        used,
        now: t,
        cycleStart: cycle.start,
        cycleEnd: cycle.end,
        recentBytes: recentWan.dl + recentWan.ul,
        recentSeconds: t - recentStart,
      }),
      range,
      rangeUsed,
      daily,
      // A single day's hours, every one up to now, for its chart (longer ranges show days).
      hourly: range.days === 1 ? everyHour(hourly, range.from, Math.min(range.to, t + 1)) : [],
      stats: usageStats(range, daily, hourly, t, tz),
      topClients: topClients.slice(0, 10),
    });
  })
  .get("/clients", requireAuth, async (c) => {
    const db = createNetworkDb(c.env.NETWORK_DB);
    const teamId = c.get("teamId");
    const t = now();
    const [settings, tz] = await Promise.all([getSettings(db, teamId), teamTimeZone(db, teamId)]);
    const cycle = billingCycle(t, settings.cycleStartDay, tz);
    // Live from the box on every load, before reading the list, so devices
    // that just showed up (and ones that never use data) are in it.
    const presence = await livePresence(c.env, db, teamId);
    const [clients, cycleTotals, dayTotals] = await Promise.all([
      db
        .select()
        .from(netClients)
        .where(inTeam(netClients, teamId))
        .orderBy(desc(netClients.lastSeenAt))
        .all(),
      totalsByMac(db, teamId, cycle.start, cycle.end),
      totalsByMac(db, teamId, t - DAY, t + 1),
    ]);
    const zero = { dl: 0, ul: 0 };
    return c.json({
      cycle,
      presence: presenceSummary(presence),
      clients: clients.map((cl) => ({
        ...cl,
        isInfrastructure: cl.isInfrastructure === 1,
        name: clientName(cl),
        online: onlineFlag(presence, cl.mac),
        cycle: cycleTotals.get(cl.mac) ?? zero,
        last24h: dayTotals.get(cl.mac) ?? zero,
      })),
    });
  })
  .get("/clients/:mac", requireAuth, rangeQuery, async (c) => {
    const db = createNetworkDb(c.env.NETWORK_DB);
    const teamId = c.get("teamId");
    const mac = c.req.param("mac");
    const presence = await livePresence(c.env, db, teamId);
    const client = await db
      .select()
      .from(netClients)
      .where(inTeam(netClients, teamId, eq(netClients.mac, mac)))
      .get();
    if (!client) return c.json({ error: "Client not found." }, 404);
    const t = now();
    const [settings, tz] = await Promise.all([getSettings(db, teamId), teamTimeZone(db, teamId)]);
    const cycle = billingCycle(t, settings.cycleStartDay, tz);
    const range = rangeOf(c, t, tz, settings.cycleStartDay);
    if ("error" in range) return c.json({ error: range.error }, 400);
    const [daily, rangeHourly, lastDay] = await Promise.all([
      dailyFor(db, teamId, tz, mac, range.from, range.to),
      hourlyFor(db, teamId, mac, range.from, range.to),
      range.days === 1 ? null : hourlyFor(db, teamId, mac, t - DAY, t + 1),
    ]);
    // A single day shows its own hours; otherwise the last 24 hours, as before. Every hour, so the
    // chart's hours are evenly spaced.
    const hourly = lastDay
      ? everyHour(lastDay, t - DAY, t + 1)
      : everyHour(rangeHourly, range.from, Math.min(range.to, t + 1));
    return c.json({
      client: {
        ...client,
        isInfrastructure: client.isInfrastructure === 1,
        name: clientName(client),
        online: onlineFlag(presence, client.mac),
      },
      presence: presenceSummary(presence),
      cycle,
      range,
      daily,
      hourly,
      stats: usageStats(range, daily, rangeHourly, t, tz),
    });
  })
  .patch(
    "/clients/:mac",
    requireAdmin,
    validator("json", (value, c) => {
      const { displayName } = (value ?? {}) as { displayName?: unknown };
      if (displayName !== null && typeof displayName !== "string") {
        return c.json({ error: "displayName must be a string or null." }, 400);
      }
      const trimmed = displayName?.trim() ?? "";
      if (trimmed.length > 64) return c.json({ error: "Name is too long." }, 400);
      return { displayName: trimmed || null };
    }),
    async (c) => {
      const db = createNetworkDb(c.env.NETWORK_DB);
      const teamId = c.get("teamId");
      const mac = c.req.param("mac");
      const { displayName } = c.req.valid("json");
      const updated = await db
        .update(netClients)
        .set({ displayName })
        .where(inTeam(netClients, teamId, eq(netClients.mac, mac)))
        .returning({ mac: netClients.mac });
      if (updated.length === 0) return c.json({ error: "Client not found." }, 404);
      await writeAudit(
        db,
        teamId,
        { id: c.get("userId"), displayName: c.get("userDisplayName") },
        "network.client.rename",
        { mac, displayName },
      );
      return c.json({ ok: true });
    },
  )
  .get("/settings", requireAuth, async (c) => {
    const { capBytes, cycleStartDay } = await getSettings(
      createNetworkDb(c.env.NETWORK_DB),
      c.get("teamId"),
    );
    return c.json({ capBytes, cycleStartDay });
  })
  .patch(
    "/settings",
    requireAdmin,
    validator("json", (value, c) => {
      const { capBytes, cycleStartDay } = (value ?? {}) as Record<string, unknown>;
      const out: { capBytes?: number; cycleStartDay?: number } = {};
      if (capBytes !== undefined) {
        // 0: no cap.
        if (!Number.isSafeInteger(capBytes) || (capBytes as number) < 0) {
          return c.json({ error: "capBytes must be a whole number of bytes (0 for no cap)." }, 400);
        }
        out.capBytes = capBytes as number;
      }
      if (cycleStartDay !== undefined) {
        if (
          !Number.isInteger(cycleStartDay) ||
          (cycleStartDay as number) < 1 ||
          (cycleStartDay as number) > 31
        ) {
          return c.json({ error: "cycleStartDay must be 1-31." }, 400);
        }
        out.cycleStartDay = cycleStartDay as number;
      }
      return out;
    }),
    async (c) => {
      const db = createNetworkDb(c.env.NETWORK_DB);
      const teamId = c.get("teamId");
      const changes = c.req.valid("json");
      if (Object.keys(changes).length === 0) return c.json({ ok: true });
      const before = await getSettings(db, teamId);
      const changed = changedFields(
        { capBytes: before.capBytes, cycleStartDay: before.cycleStartDay },
        changes,
      );
      await db
        .update(netSettings)
        .set({ ...changes, updatedAt: now() })
        .where(inTeam(netSettings, teamId));
      await writeAudit(
        db,
        teamId,
        { id: c.get("userId"), displayName: c.get("userDisplayName") },
        "network.settings.update",
        changes,
      );
      if (changed.length > 0) {
        await logTeamChange(c.env, teamId, {
          userId: c.get("userId"),
          app: "network",
          what: "Data cap",
          changed: settingLabels(manifest, changed),
        });
      }
      return c.json({ ok: true });
    },
  );
