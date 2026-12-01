// SPDX-License-Identifier: AGPL-3.0-only
import { requireAuth } from "@g3/auth";
import { corsOrigin } from "@g3/site-config";
import { withApiPrefix } from "@g3/site-config/worker";
import { Hono } from "hono";
import { cors } from "hono/cors";
import packageJson from "../package.json";
import { createEdgeDb } from "./db";
import { CONNECT_PATH, agentLink } from "./lib/agent-link";
import { boxRuns } from "./lib/services";
import { recordAgentContact, requireAgent, requireAgentKey } from "./middleware/auth";
import { lookupRouter } from "./modules/lookup/routes";
import { networkAgentRouter, networkRouter, networkScheduled } from "./modules/network";
import { teamTimeZone } from "./modules/network/common";
import { printRouter } from "./modules/print/routes";
import { switchRouter } from "./modules/switch/routes";
import { boxesRouter } from "./routes/boxes";
import {
  agentServicesRouter,
  hardwareRouter,
  installRouter,
  releaseRouter,
} from "./routes/install";
import { internalRouter } from "./routes/internal";
import { pairRouter } from "./routes/pair";
import { servicesRouter } from "./routes/services";
import { teamSettingsRouter } from "./routes/team-settings";
import type { AppEnv } from "./types";

const base = new Hono<AppEnv>();

base.onError((err, c) => {
  console.error(err);
  return c.json({ error: "Internal server error." }, 500);
});

base.use(
  "*",
  cors({
    origin: corsOrigin,
    allowMethods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
    allowHeaders: ["Content-Type"],
    credentials: true,
  }),
);

const app = base
  .get("/health", (c) => c.json({ status: "ok", service: "edge", version: packageJson.version }))
  .get("/me", requireAuth, async (c) =>
    c.json({
      userId: c.get("userId"),
      displayName: c.get("userDisplayName"),
      isAdmin: c.get("userIsAdmin"),
      isMentor: c.get("userIsMentor"),
      /** The Network box's time zone (UTC until it has said): pages show its days and times. */
      timeZone: await teamTimeZone(createEdgeDb(c.env.EDGE_DB), c.get("teamId")),
    }),
  )
  .route("/boxes", boxesRouter)
  .route("/services", servicesRouter)
  .route("/network", networkRouter)
  .route("/print", printRouter)
  .route("/lookup", lookupRouter)
  .route("/switch", switchRouter)
  .route("/team-settings", teamSettingsRouter)
  // Agent-facing routes (a box's key, on its team's address), one prefix per module.
  // The agent calls this right after applying new state; requireAgent records the
  // applied version (X-G3-Agent-State-Version) so the UI can clear "pending".
  .post("/agent/ack", requireAgent, (c) => c.json({ ok: true }))
  // A box's link: it opens this WebSocket and keeps it open; the worker sends its requests
  // to the agent over it (lib/agent-link.ts, one per box).
  .get("/agent/connect", requireAgentKey, async (c) => {
    const db = createEdgeDb(c.env.EDGE_DB);
    recordAgentContact(c, await boxRuns(db, c.get("teamId"), c.get("boxId"), "edge:network"));
    return agentLink(c.env, c.get("boxId")).fetch(
      new Request(`http://agent${CONNECT_PATH}`, c.req.raw),
    );
  })
  // A new box trades its pairing code for its key (no key yet).
  .route("/agent/pair", pairRouter)
  // A blank box's install script and the agent's download, with the same code.
  .route("/agent", installRouter)
  // A paired box's update: the latest build for it (its key).
  .route("/agent/release", releaseRouter)
  // A box's supervisor: which services it runs and their bundles, and what hardware it has.
  .route("/agent/services", agentServicesRouter)
  .route("/agent/hardware", hardwareRouter)
  .route("/agent/network", networkAgentRouter)
  .route("/internal", internalRouter);

export type EdgeApp = typeof app;
export { app };

export { AgentLink } from "./lib/agent-link";

export default {
  fetch: withApiPrefix(app.fetch),
  async scheduled(_controller: ScheduledController, env: AppEnv["Bindings"]) {
    await networkScheduled(env);
  },
};
