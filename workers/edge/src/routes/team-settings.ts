// SPDX-License-Identifier: AGPL-3.0-only
import { teamSettingsRoutes } from "@g3/auth";
import { createEdgeDb } from "../db";
import { linkStatus } from "../lib/agent";
import { teamBoxes } from "../lib/box-key";
import { manifest } from "../manifest";
import type { AppEnv } from "../types";

// Edge for the team's dashboard (roadmap 4.5): no settings of its own (boxes are added on the Boxes
// page, and each app's settings for its services are on its own pages); it reports whether the
// team's boxes are connected, for the Integrations page.
export const teamSettingsRouter = teamSettingsRoutes<AppEnv>(manifest, "Edge settings", {
  async read(c) {
    const db = createEdgeDb(c.env.EDGE_DB);
    const teamId = c.get("teamId");
    const boxes = await teamBoxes(db, teamId);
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
      values: {},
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
  async save() {},
});
