// SPDX-License-Identifier: AGPL-3.0-only
import { Hono } from "hono";
import { loadConfig } from "./config";
import { getMeta, openDb } from "./db";
import type { EdgeModule, ModuleContext } from "./module";
import { SERVICE_API } from "./service-api";
import { type SyncState, createNetworkClient, createWorkerClient } from "./worker-client";

// A service: one feature (network, print, …) run by the supervisor as its own process, from its
// own bundle (docs/roadmap/edge.md, E.4). Each bundle's entry (src/services/<name>.ts) calls
// runService with its module. The supervisor (core/supervisor.ts) starts it with:
//   EDGE_SERVICE_NAME    its name
//   EDGE_SERVICE_SOCKET  the Unix socket to serve on (only the agent's user can reach it)
//   EDGE_SERVICE_API     the service API the supervisor speaks (SERVICE_API)
// plus the agent's own environment (agent.env). It answers the module's routes at /, its status
// at GET /__status and the worker's "something changed" poke at POST /__sync. A crash or exit is
// the supervisor's to handle: it restarts the service, and goes back to the previous bundle if a
// new one keeps failing.

export { SERVICE_API } from "./service-api";

/** A service exits with this when the supervisor speaks another API (it needs an update). */
export const EXIT_WRONG_API = 3;

export async function runService(name: string, create: (ctx: ModuleContext) => EdgeModule) {
  if (process.env.EDGE_SERVICE_API !== String(SERVICE_API)) {
    console.error(
      `[${name}] the agent speaks service API ${process.env.EDGE_SERVICE_API ?? "?"}, this service ${SERVICE_API}: update the agent.`,
    );
    process.exit(EXIT_WRONG_API);
  }
  const socket = process.env.EDGE_SERVICE_SOCKET;
  if (!socket) throw new Error("EDGE_SERVICE_SOCKET isn't set: services are started by the agent.");

  const config = loadConfig();
  const startedAt = Math.floor(Date.now() / 1000);
  const db = openDb(config.dbPath);
  const sync: SyncState = { applied: Number(getMeta(db, "applied_state_version") ?? 0) };
  const ctx: ModuleContext = {
    config,
    db,
    sync,
    worker: createWorkerClient(config, startedAt, sync),
    network: createNetworkClient(config, startedAt, sync),
  };
  const module = create(ctx);

  const app = new Hono()
    .get("/__status", (c) => c.json({ startedAt, ...module.status() }))
    .post("/__sync", (c) => {
      module.sync?.().catch((err) => console.error(`[${name}] sync failed:`, err));
      return c.json({ ok: true }, 202);
    });
  if (module.routes) app.route("/", module.routes);

  await module.start();
  const server = Bun.serve({
    unix: socket,
    fetch: app.fetch,
    maxRequestBodySize: 64 * 1024 * 1024,
  });
  console.log(`[${name}] running`);

  async function shutdown() {
    server.stop();
    await module.stop();
    db.close();
    process.exit(0);
  }
  process.on("SIGTERM", () => void shutdown());
  process.on("SIGINT", () => void shutdown());
}
