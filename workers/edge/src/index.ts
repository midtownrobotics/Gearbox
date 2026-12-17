// SPDX-License-Identifier: AGPL-3.0-only
import { requireAuth } from "@g3/auth";
import { corsOrigin } from "@g3/site-config";
import { withApiPrefix } from "@g3/site-config/worker";
import { Hono } from "hono";
import { cors } from "hono/cors";
import packageJson from "../package.json";
import { CONNECT_PATH, agentLink } from "./lib/agent-link";
import { recordAgentContact, requireAgentKey } from "./middleware/auth";
import { boxesRouter } from "./routes/boxes";
import { agentDisplaysRouter, displaySignInRouter, displaysRouter } from "./routes/displays";
import { externalRouter } from "./routes/external";
import {
  agentServicesRouter,
  hardwareRouter,
  installRouter,
  releaseRouter,
} from "./routes/install";
import { internalRouter } from "./routes/internal";
import { pairRouter } from "./routes/pair";
import { agentOutRouter, serviceCallsRouter } from "./routes/service-calls";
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
  .get("/me", requireAuth, (c) =>
    c.json({
      userId: c.get("userId"),
      displayName: c.get("userDisplayName"),
      isAdmin: c.get("userIsAdmin"),
      isMentor: c.get("userIsMentor"),
    }),
  )
  .route("/boxes", boxesRouter)
  .route("/boxes", displaysRouter)
  .route("/services", servicesRouter)
  .route("/team-settings", teamSettingsRouter)
  // Agent-facing routes (a box's key, on its team's address).
  // A box's link: it opens this WebSocket and keeps it open; the worker sends its requests
  // to the agent over it (lib/agent-link.ts, one per box).
  .get("/agent/connect", requireAgentKey, async (c) => {
    recordAgentContact(c);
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
  // What its displays show (E.12).
  .route("/agent/displays", agentDisplaysRouter)
  // A box's service sending to the app that owns it (and Network's paths from before services).
  .route("/agent", agentOutRouter)
  .route("/internal", internalRouter)
  .route("/internal", serviceCallsRouter)
  .route("/internal", externalRouter)
  .route("/internal", displaySignInRouter);

export type EdgeApp = typeof app;
export { app };

export { AgentLink } from "./lib/agent-link";

export default { fetch: withApiPrefix(app.fetch) };
