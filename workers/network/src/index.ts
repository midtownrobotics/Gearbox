// SPDX-License-Identifier: AGPL-3.0-only
import { requireAuth } from "@g3/auth";
import { corsOrigin } from "@g3/site-config";
import { withApiPrefix } from "@g3/site-config/worker";
import { Hono } from "hono";
import { cors } from "hono/cors";
import { createMiddleware } from "hono/factory";
import packageJson from "../package.json";
import { createNetworkDb } from "./db";
import { continueAllImports, continueImport, importDone } from "./lib/import";
import { networkRouter, networkScheduled } from "./modules/network";
import { teamTimeZone } from "./modules/network/common";
import { switchRouter } from "./modules/switch/routes";
import { internalRouter } from "./routes/internal";
import { teamSettingsRouter } from "./routes/team-settings";
import type { AppEnv } from "./types";

// Network (docs/roadmap/edge.md, E.7): the shop network through the team's edge box running
// Network's `network:router` service (usage, sites, who's online, blocking), its shop drive and
// door sounds. Its data came from Edge's database, copied once per team (lib/import.ts).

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

/** A signed-in team's copy from Edge carries on in the background of its requests until done. */
const keepImporting = createMiddleware<AppEnv>(async (c, next) => {
  await next();
  const teamId = c.get("teamId");
  if (teamId) c.executionCtx.waitUntil(continueImport(c.env, teamId).catch(() => undefined));
});

const app = base
  .get("/health", (c) => c.json({ status: "ok", service: "network", version: packageJson.version }))
  .use("/me", keepImporting)
  .use("/network/*", keepImporting)
  .get("/me", requireAuth, async (c) => {
    const db = createNetworkDb(c.env.NETWORK_DB);
    const teamId = c.get("teamId");
    return c.json({
      userId: c.get("userId"),
      displayName: c.get("userDisplayName"),
      isAdmin: c.get("userIsAdmin"),
      isMentor: c.get("userIsMentor"),
      /** The Network box's time zone (UTC until it has said): pages show its days and times. */
      timeZone: await teamTimeZone(db, teamId),
      /** The team's history is still being copied from Edge (some charts are partial). */
      importing: !(await importDone(db, teamId)),
    });
  })
  .route("/network", networkRouter)
  .route("/switch", switchRouter)
  .route("/team-settings", teamSettingsRouter)
  .route("/internal", internalRouter);

export type NetworkApp = typeof app;
export { app };

export default {
  fetch: withApiPrefix(app.fetch),
  async scheduled(_controller: ScheduledController, env: AppEnv["Bindings"]) {
    await continueAllImports(env);
    await networkScheduled(env);
  },
};
