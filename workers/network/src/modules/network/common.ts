// SPDX-License-Identifier: AGPL-3.0-only
import { inTeam, withTeam } from "@g3/auth";
import type { NetworkDb } from "../../db";
import { netSettings, netSiteUsage, netSiteUsageDaily } from "../../db/schema";
import { DEFAULT_TIME_ZONE, isTimeZone } from "../../lib/time";

/** The team's network settings, made with the defaults (no cap, cycles from the 1st) if new. */
export async function getSettings(db: NetworkDb, teamId: string) {
  const settings = await db.select().from(netSettings).where(inTeam(netSettings, teamId)).get();
  if (settings) return settings;
  const now = Math.floor(Date.now() / 1000);
  await db
    .insert(netSettings)
    .values(withTeam(teamId, { capBytes: 0, cycleStartDay: 1, updatedAt: now }))
    .onConflictDoNothing();
  const made = await db.select().from(netSettings).where(inTeam(netSettings, teamId)).get();
  if (!made) throw new Error("net_settings row missing");
  return made;
}

/**
 * Switching site recording on or off (docs/roadmap/edge.md, E.8). Off deletes the sites the team
 * has recorded: what each device browsed isn't kept once the team stops recording it.
 */
export function recordSitesStatements(db: NetworkDb, teamId: string, on: boolean) {
  return [
    db
      .update(netSettings)
      .set({ recordSites: on ? 1 : 0 })
      .where(inTeam(netSettings, teamId)),
    ...(on
      ? []
      : [
          db.delete(netSiteUsage).where(inTeam(netSiteUsage, teamId)),
          db.delete(netSiteUsageDaily).where(inTeam(netSiteUsageDaily, teamId)),
        ]),
  ] as const;
}

/** The time zone of the box running Network (UTC until one has said). */
export async function teamTimeZone(db: NetworkDb, teamId: string) {
  const row = await db
    .select({ timeZone: netSettings.timeZone })
    .from(netSettings)
    .where(inTeam(netSettings, teamId))
    .get();
  return row?.timeZone && isTimeZone(row.timeZone) ? row.timeZone : DEFAULT_TIME_ZONE;
}

export const clientName = (c: {
  mac: string;
  displayName: string | null;
  hostname: string | null;
}) => c.displayName ?? c.hostname ?? c.mac;
