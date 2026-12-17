// SPDX-License-Identifier: AGPL-3.0-only
import { deleteTeamRows, exportTeamRows, moveTarget, moveTeamRows, teamExport } from "@g3/auth";
import { isDemoTeam } from "@g3/demo";
import { Hono } from "hono";
import { createNetworkDb } from "../db";
import {
  netBlocklistDomains,
  netBlocklists,
  netClients,
  netGrants,
  netSettings,
  netSiteUsage,
  netSiteUsageDaily,
  netUsage,
  netUsageHourly,
  networkAudit,
  networkImports,
} from "../db/schema";
import { demoWords, loadDemo } from "../demo";
import { manifest } from "../manifest";
import type { AppEnv } from "../types";
import { agentRouter } from "./agent";

/** Every table with the team's rows, children before the rows they point at. */
const TEAM_TABLES = [
  netBlocklistDomains,
  netGrants,
  netBlocklists,
  netUsage,
  netUsageHourly,
  netSiteUsage,
  netSiteUsageDaily,
  netClients,
  netSettings,
  networkAudit,
  networkImports,
];

/**
 * For other workers only: the gateway never answers /internal. The platform calls the team hooks
 * (delete, move, export, demo); Edge passes on what the team's Network box sends (/edge/router).
 */
export const internalRouter = new Hono<AppEnv>()
  .route("/edge/router", agentRouter)
  // The public demo (roadmap Phase 5): its sample data, after the nightly reset deleted the
  // team's, and the words in it, which the gateway lets demo visitors send.
  .post("/teams/:teamId/demo", async (c) => {
    const teamId = c.req.param("teamId");
    if (!isDemoTeam(teamId)) return c.json({ error: "Only the demo team." }, 403);
    return c.json(await loadDemo(createNetworkDb(c.env.NETWORK_DB), teamId));
  })
  .get("/demo/words", (c) => c.json({ words: demoWords() }))
  // The team's data, for its admins to download before switching Network off.
  .get("/teams/:teamId/export", async (c) => {
    const teamId = c.req.param("teamId");
    const tables = await exportTeamRows(createNetworkDb(c.env.NETWORK_DB), teamId, [
      netSettings,
      netClients,
      netBlocklists,
      netBlocklistDomains,
      netGrants,
      netUsage,
      netUsageHourly,
      netSiteUsage,
      netSiteUsageDaily,
      networkAudit,
    ]);
    return c.json(teamExport(manifest, teamId, tables, []));
  })
  .delete("/teams/:teamId", async (c) => {
    await deleteTeamRows(createNetworkDb(c.env.NETWORK_DB), c.req.param("teamId"), TEAM_TABLES);
    return c.json({ ok: true });
  })
  // The team changed program, and so its id (the platform's team moves): its rows go with it.
  .post("/teams/:teamId/move", async (c) => {
    const from = c.req.param("teamId");
    const to = await moveTarget(c.req.raw, from);
    if (!to) return c.json({ error: "Say which team id to move to." }, 400);
    await moveTeamRows(createNetworkDb(c.env.NETWORK_DB), from, to, TEAM_TABLES);
    return c.json({ done: true });
  });
