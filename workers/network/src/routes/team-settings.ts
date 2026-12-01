// SPDX-License-Identifier: AGPL-3.0-only
import { inTeam, teamSettingsRoutes } from "@g3/auth";
import { createNetworkDb } from "../db";
import { netSettings } from "../db/schema";
import { writeAudit } from "../lib/audit";
import { manifest } from "../manifest";
import { getSettings, recordSitesStatements } from "../modules/network/common";
import { bumpStateVersion, pokeAgent } from "../modules/network/control";
import type { AppEnv } from "../types";

// The team's Network settings for the team's dashboard (roadmap 4.5), by manifest key: the data
// cap and billing day (Overview's), and blocking and DNS hardening (Controls'). A change to either
// of the last two goes to the Network box like one made on Controls.
export const teamSettingsRouter = teamSettingsRoutes<AppEnv>(manifest, "Network settings", {
  async read(c) {
    const settings = await getSettings(createNetworkDb(c.env.NETWORK_DB), c.get("teamId"));
    return {
      values: {
        capBytes: settings.capBytes,
        cycleStartDay: settings.cycleStartDay,
        enforce: settings.enforce === 1,
        dnsHardening: settings.dnsHardening === 1,
        recordSites: settings.recordSites === 1,
      },
      secretsSet: {},
      integrations: {},
    };
  },
  async save(c, changes) {
    const db = createNetworkDb(c.env.NETWORK_DB);
    const teamId = c.get("teamId");
    await getSettings(db, teamId);
    const flag = (v: unknown) => (v === undefined ? undefined : v ? 1 : 0);
    const before = await getSettings(db, teamId);
    const sitesChange =
      changes.recordSites !== undefined &&
      Boolean(changes.recordSites) !== (before.recordSites === 1);
    const toBox =
      changes.enforce !== undefined || changes.dnsHardening !== undefined || sitesChange;
    await db.batch([
      db
        .update(netSettings)
        .set({
          capBytes: changes.capBytes as number | undefined,
          cycleStartDay: changes.cycleStartDay as number | undefined,
          enforce: flag(changes.enforce),
          dnsHardening: flag(changes.dnsHardening),
          updatedAt: Math.floor(Date.now() / 1000),
        })
        .where(inTeam(netSettings, teamId)),
      writeAudit(
        db,
        teamId,
        { id: c.get("userId"), displayName: c.get("userDisplayName") },
        "network.settings.update",
        changes,
      ),
      ...(sitesChange ? recordSitesStatements(db, teamId, Boolean(changes.recordSites)) : []),
      ...(toBox ? [bumpStateVersion(db, teamId)] : []),
    ]);
    if (toBox) c.executionCtx.waitUntil(pokeAgent(c.env, teamId));
  },
});
