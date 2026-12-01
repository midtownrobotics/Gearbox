// SPDX-License-Identifier: AGPL-3.0-only
import { inTeam, teamSettingsRoutes } from "@g3/auth";
import { createEdgeDb } from "../db";
import { netSettings } from "../db/schema";
import { linkStatus } from "../lib/agent";
import { writeAudit } from "../lib/audit";
import { teamBoxes } from "../lib/box-key";
import { manifest } from "../manifest";
import { getSettings } from "../modules/network/common";
import { bumpStateVersion, pokeAgent } from "../modules/network/control";
import type { AppEnv } from "../types";

// The team's Edge settings for the team's dashboard (roadmap 4.5), by manifest key: the data cap
// and billing day (the Network page's), and blocking and DNS hardening (Controls'). A change to
// either of the last two goes to the main box like one made on Controls. Boxes are paired on the
// Boxes page; this only reports which are connected.
export const teamSettingsRouter = teamSettingsRoutes<AppEnv>(manifest, "Edge settings", {
  async read(c) {
    const db = createEdgeDb(c.env.EDGE_DB);
    const teamId = c.get("teamId");
    const [settings, boxes] = await Promise.all([getSettings(db, teamId), teamBoxes(db, teamId)]);
    const connected = await Promise.all(
      boxes.map((b) =>
        linkStatus(c.env, b.id).then(
          (l) => l.connected,
          () => false,
        ),
      ),
    );
    const main = boxes.find((b) => b.main === 1);
    const mainConnected = main ? connected[boxes.indexOf(main)] : false;
    return {
      values: {
        capBytes: settings.capBytes,
        cycleStartDay: settings.cycleStartDay,
        enforce: settings.enforce === 1,
        dnsHardening: settings.dnsHardening === 1,
      },
      secretsSet: { boxKey: boxes.length > 0 },
      integrations: {
        "edge box": main
          ? {
              connected: mainConnected,
              detail: mainConnected ? undefined : "The main box is paired but isn't connected.",
              facts: [
                { label: "Main box", value: main.name },
                {
                  label: "Boxes connected",
                  value: `${connected.filter(Boolean).length} of ${boxes.length}`,
                },
                ...(main.lastSeenAt ? [{ label: "Last heard from", at: main.lastSeenAt }] : []),
                ...(main.agentVersion
                  ? [{ label: "Agent version", value: main.agentVersion }]
                  : []),
                ...(main.timeZone ? [{ label: "Time zone", value: main.timeZone }] : []),
              ],
            }
          : {
              connected: false,
              ...(boxes.length ? { detail: "None of the team's boxes is the main box." } : {}),
            },
      },
    };
  },
  async save(c, changes) {
    const db = createEdgeDb(c.env.EDGE_DB);
    const teamId = c.get("teamId");
    await getSettings(db, teamId);
    const flag = (v: unknown) => (v === undefined ? undefined : v ? 1 : 0);
    const toBox = changes.enforce !== undefined || changes.dnsHardening !== undefined;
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
      ...(toBox ? [bumpStateVersion(db, teamId)] : []),
    ]);
    if (toBox) c.executionCtx.waitUntil(pokeAgent(c.env, teamId));
  },
});
