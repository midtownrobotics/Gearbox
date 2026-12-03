// SPDX-License-Identifier: AGPL-3.0-only
import { inTeam, withTeam } from "@g3/auth";
import type { SQLiteTable } from "drizzle-orm/sqlite-core";
import { type NetworkDb, createNetworkDb } from "../db";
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
  networkImports,
} from "../db/schema";
import type { AppEnv } from "../types";
import { chunk, rowsPerInsert } from "./d1";

// The one-time copy of a team's network data from Edge's database (docs/roadmap/edge.md, E.7),
// where it was before Network had its own. It runs by itself: the first time a team uses Network
// (in the background of its requests), and nightly for every team Edge still has data for, until
// it's done. Edge answers its rows a page at a time (`GET /api/internal/teams/:id/network-rows/
// :table`, in the order they were added); how far it got is kept in network_imports, so it picks
// up where it stopped, and copying a row again changes nothing. A team's settings are Edge's (a
// default row made here before the copy reached them is replaced); every other row is kept as it
// was copied, so new data that arrived meanwhile stays.

/** Edge's tables, in an order where every row's parent comes first. */
const TABLES: [name: string, table: SQLiteTable][] = [
  ["net_settings", netSettings],
  ["net_clients", netClients],
  ["net_blocklists", netBlocklists],
  ["net_blocklist_domains", netBlocklistDomains],
  ["net_grants", netGrants],
  ["net_usage", netUsage],
  ["net_usage_hourly", netUsageHourly],
  ["net_site_usage", netSiteUsage],
  ["net_site_usage_daily", netSiteUsageDaily],
];

const PAGE = 500;
/** How long one run may copy for, so a request's background work stays short. */
const BUDGET_MS = 15_000;

const now = () => Math.floor(Date.now() / 1000);

async function progress(db: NetworkDb, teamId: string) {
  return db.select().from(networkImports).where(inTeam(networkImports, teamId)).get();
}

/** Whether the team's copy from Edge is finished. */
export async function importDone(db: NetworkDb, teamId: string) {
  return Boolean((await progress(db, teamId))?.doneAt);
}

/** Copies the next pages of the team's rows from Edge, for up to `budgetMs`. */
export async function continueImport(
  env: AppEnv["Bindings"],
  teamId: string,
  budgetMs = BUDGET_MS,
) {
  const db = createNetworkDb(env.NETWORK_DB);
  let state = await progress(db, teamId);
  if (state?.doneAt) return;
  if (!state) {
    await db
      .insert(networkImports)
      .values(withTeam(teamId, { startedAt: now() }))
      .onConflictDoNothing()
      .run();
    state = await progress(db, teamId);
    if (!state) return;
  }
  const until = Date.now() + budgetMs;
  let { tableIndex, afterRow } = state;
  while (tableIndex < TABLES.length && Date.now() < until) {
    const [name, table] = TABLES[tableIndex];
    const res = await env.EDGE.fetch(
      `http://edge/api/internal/teams/${encodeURIComponent(teamId)}/network-rows/${name}?after=${afterRow}&limit=${PAGE}`,
    );
    // Edge can't be asked now: try again on the next run.
    if (!res.ok) return;
    const { rows } = (await res.json()) as {
      rows: (Record<string, unknown> & { rowid: number })[];
    };
    const values = rows.map(({ rowid: _rowid, ...row }) => ({ ...row, teamId }));
    for (const group of chunk(values, rowsPerInsert(table))) {
      const insert = db.insert(table).values(group as never);
      if (table === netSettings) {
        const settings = group[0] as Record<string, unknown>;
        await insert
          .onConflictDoUpdate({ target: netSettings.teamId, set: settings as never })
          .run();
      } else {
        await insert.onConflictDoNothing().run();
      }
    }
    // A team that recorded sites in Edge keeps recording them (docs/roadmap/edge.md, E.8).
    if (rows.length > 0 && (table === netSiteUsage || table === netSiteUsageDaily)) {
      await db.update(netSettings).set({ recordSites: 1 }).where(inTeam(netSettings, teamId)).run();
    }
    if (rows.length < PAGE) {
      tableIndex++;
      afterRow = 0;
    } else {
      afterRow = rows[rows.length - 1].rowid;
    }
    await db
      .update(networkImports)
      .set({ tableIndex, afterRow, ...(tableIndex >= TABLES.length ? { doneAt: now() } : {}) })
      .where(inTeam(networkImports, teamId))
      .run();
  }
}

/** Nightly: carries on every team's copy that isn't finished, for the teams Edge has data for. */
export async function continueAllImports(env: AppEnv["Bindings"]) {
  const res = await env.EDGE.fetch("http://edge/api/internal/network-teams").catch(() => null);
  if (!res?.ok) return;
  const { teams } = (await res.json()) as { teams: string[] };
  for (const teamId of teams) {
    try {
      await continueImport(env, teamId, 60_000);
    } catch (err) {
      console.error("[Import] Failed for team", teamId, err);
    }
  }
}
