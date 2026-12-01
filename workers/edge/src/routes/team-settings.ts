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
// either of the last two goes to the Network box like one made on Controls. Boxes are paired on the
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
    const lastSeen = Math.max(0, ...boxes.map((b) => b.lastSeenAt ?? 0));
    const anyConnected = connected.some(Boolean);
    return {
      values: {
        capBytes: settings.capBytes,
        cycleStartDay: settings.cycleStartDay,
        enforce: settings.enforce === 1,
        dnsHardening: settings.dnsHardening === 1,
      },
      secretsSet: { boxKey: boxes.length > 0 },
      integrations: {
        "edge box": boxes.length
          ? {
              connected: anyConnected,
              detail: anyConnected
                ? undefined
                : "The team's boxes are paired but none is connected.",
              facts: [
                {
                  label: "Boxes connected",
                  value: `${connected.filter(Boolean).length} of ${boxes.length}`,
                },
                ...(lastSeen ? [{ label: "Last heard from", at: lastSeen }] : []),
              ],
            }
          : { connected: false },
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
