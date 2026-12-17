// SPDX-License-Identifier: AGPL-3.0-only
import {
  deleteTeamRows,
  exportTeamRows,
  inTeam,
  moveTarget,
  moveTeamRows,
  teamExport,
} from "@g3/auth";
import { getTableColumns, sql } from "drizzle-orm";
import { Hono } from "hono";
import { createEdgeDb } from "../db";
import {
  edgeAudit,
  edgeBoxDisplays,
  edgeBoxes,
  edgeExternalApprovals,
  edgeExternalLists,
  edgePairingCodes,
  edgeServiceBoxes,
  netBlocklistDomains,
  netBlocklists,
  netClients,
  netGrants,
  netSettings,
  netSiteUsage,
  netSiteUsageDaily,
  netUsage,
  netUsageHourly,
} from "../db/schema";
import { disconnectBox } from "../lib/agent";
import { teamBoxes } from "../lib/box-key";
import { manifest } from "../manifest";
import type { AppEnv } from "../types";

/** Every table with the team's rows: the boxes' keys first, so no box can sign in again. */
const TEAM_TABLES = [
  edgeBoxes,
  edgePairingCodes,
  edgeServiceBoxes,
  edgeBoxDisplays,
  edgeExternalApprovals,
  edgeExternalLists,
  netBlocklistDomains,
  netGrants,
  netBlocklists,
  netUsage,
  netUsageHourly,
  netSiteUsage,
  netSiteUsageDaily,
  netClients,
  netSettings,
  edgeAudit,
];

/** Network's tables, still here until every team's copy to Network is done. */
const NETWORK_TABLES: Record<string, (typeof TEAM_TABLES)[number]> = {
  net_settings: netSettings,
  net_clients: netClients,
  net_blocklists: netBlocklists,
  net_blocklist_domains: netBlocklistDomains,
  net_grants: netGrants,
  net_usage: netUsage,
  net_usage_hourly: netUsageHourly,
  net_site_usage: netSiteUsage,
  net_site_usage_daily: netSiteUsageDaily,
};

function disconnectAll(env: AppEnv["Bindings"], boxes: { id: string }[]) {
  return Promise.all(boxes.map((b) => disconnectBox(env, b.id).catch(() => undefined)));
}

/**
 * For other workers only: the gateway never answers /internal. When an operator deletes a team
 * (the platform's console), or 90 days after the team switches Edge off (the platform's app
 * library), its boxes' keys, links and data go too.
 */
export const internalRouter = new Hono<AppEnv>()
  // Network's one-time copy of its data (docs/roadmap/edge.md, E.7; Network's src/lib/import.ts):
  // the teams with network data here, and a team's rows of one table, a page at a time in the
  // order they were added. Edge's network tables go once every team's copy is done.
  .get("/network-teams", async (c) => {
    const db = createEdgeDb(c.env.EDGE_DB);
    // tenancy: all teams (which teams still have network data to copy to Network)
    const rows = await db.selectDistinct({ teamId: netSettings.teamId }).from(netSettings).all();
    // tenancy: all teams (which teams still have network data to copy to Network)
    const usage = await db
      .selectDistinct({ teamId: netUsageHourly.teamId })
      .from(netUsageHourly)
      .all();
    return c.json({ teams: [...new Set([...rows, ...usage].map((r) => r.teamId))] });
  })
  .get("/teams/:teamId/network-rows/:table", async (c) => {
    const table = NETWORK_TABLES[c.req.param("table")];
    if (!table) return c.json({ error: "Not a network table." }, 404);
    const after = Number(c.req.query("after")) || 0;
    const limit = Math.min(Math.max(Number(c.req.query("limit")) || 500, 1), 1000);
    const rows = await createEdgeDb(c.env.EDGE_DB)
      .select({ rowid: sql<number>`rowid`, ...getTableColumns(table) })
      .from(table)
      .where(inTeam(table, c.req.param("teamId"), sql`rowid > ${after}`))
      .orderBy(sql`rowid`)
      .limit(limit)
      .all();
    return c.json({ rows });
  })
  // The team's data, for its admins to download before switching Edge off (the platform's app
  // library). Key and pairing code hashes are left out.
  .get("/teams/:teamId/export", async (c) => {
    const teamId = c.req.param("teamId");
    const tables = await exportTeamRows(
      createEdgeDb(c.env.EDGE_DB),
      teamId,
      [
        edgeBoxes,
        edgeServiceBoxes,
        edgeBoxDisplays,
        edgeExternalApprovals,
        netSettings,
        netClients,
        netBlocklists,
        netBlocklistDomains,
        netGrants,
        netUsage,
        netUsageHourly,
        netSiteUsage,
        netSiteUsageDaily,
        edgeAudit,
      ],
      { edge_boxes: ["keyHash"], edge_box_displays: ["signInToken"] },
    );
    return c.json(
      teamExport(manifest, teamId, tables, [
        "Box keys aren't included: pair the boxes again on the Boxes page.",
      ]),
    );
  })
  .delete("/teams/:teamId", async (c) => {
    const teamId = c.req.param("teamId");
    const db = createEdgeDb(c.env.EDGE_DB);
    const boxes = await teamBoxes(db, teamId);
    // Rows before the rows they point at; the keys first, so no box can sign in again.
    await deleteTeamRows(db, teamId, TEAM_TABLES);
    await disconnectAll(c.env, boxes);
    return c.json({ ok: true });
  })
  // The team changed program, and so its id (the platform's team moves): its rows go with it, and
  // its boxes' links are dropped, so they connect again (their keys are now the new id's).
  .post("/teams/:teamId/move", async (c) => {
    const from = c.req.param("teamId");
    const to = await moveTarget(c.req.raw, from);
    if (!to) return c.json({ error: "Say which team id to move to." }, 400);
    const db = createEdgeDb(c.env.EDGE_DB);
    const boxes = await teamBoxes(db, from);
    await moveTeamRows(db, from, to, TEAM_TABLES);
    await disconnectAll(c.env, boxes);
    return c.json({ done: true });
  });
