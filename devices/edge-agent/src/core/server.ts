// SPDX-License-Identifier: AGPL-3.0-only
import { Hono } from "hono";
import { readAllInterfaces } from "./interfaces";
import { bearerMatches } from "./key";
import type { Supervisor } from "./supervisor";
import { readUpdateStatus, requestUpdate } from "./update";
import { AGENT_VERSION } from "./version";

/** Whether a request named the agent by its local address (127.0.0.1, localhost), not a site's. */
export function isLocalName(url: string): boolean {
  try {
    const { hostname } = new URL(url);
    return hostname === "127.0.0.1" || hostname === "localhost" || hostname === "[::1]";
  } catch {
    return false;
  }
}

/**
 * The agent's API: /health, POST /sync (the worker's "something changed" poke), /update, and each
 * service's routes at /<service>, passed to that service's own process (core/supervisor.ts).
 * Everything but /health requires the box's key. The worker reaches it over the link
 * (core/link.ts), which calls it directly with the key; it's also served on 127.0.0.1 for checks
 * on the box.
 */
export function createAgentApp(
  supervisor: Supervisor,
  startedAt: number,
  agentKey: string,
  /** Extra /health fields from core (the link's state). */
  coreStatus: () => Record<string, unknown> = () => ({}),
  /** The box's displays (core/display.ts): their state, the status screen, and the poke. */
  displays?: {
    status(): Promise<unknown>;
    refresh(): Promise<void>;
    statusScreen(): Promise<string>;
    statusView(): Promise<unknown>;
    /** What a desktop's session shows (core/desktop-run.ts). */
    desktop(): { mode: string; displays: unknown[] };
    /** The desktop's session helper's report on its windows; whether it was one. */
    reportDesktop(value: unknown): boolean;
  },
) {
  const authorized = (header: string | undefined) => bearerMatches(header, agentKey);
  const app = new Hono()
    .get("/health", async (c) =>
      c.json({
        version: AGENT_VERSION,
        startedAt,
        uptimeSeconds: Math.floor(Date.now() / 1000) - startedAt,
        ...coreStatus(),
        update: readUpdateStatus(),
        supervisor: {
          lastRefreshAt: supervisor.lastRefreshAt,
          lastRefreshError: supervisor.lastRefreshError,
        },
        services: await supervisor.status(),
        displays: displays ? await displays.status() : null,
      }),
    )
    // The box's status screen (Edge's `edge:status`), shown on its displays: nothing secret, so
    // no key, like /health.
    .get("/screen/status", async (c) =>
      displays ? c.html(await displays.statusScreen()) : c.notFound(),
    )
    // What the status screen redraws from, every few seconds.
    .get("/screen/status.json", async (c) =>
      displays ? c.json(await displays.statusView()) : c.notFound(),
    )
    // What the desktop's session helper opens (core/desktop-run.ts, run as the signed-in user):
    // the displays' addresses, which for a screen that signs in hold its sign-in token. No key
    // (the helper has none), but only by the agent's own local name: a web page whose address
    // was pointed at 127.0.0.1 (DNS rebinding) comes with its own name and gets nothing.
    .get("/screen/displays", (c) => {
      if (!isLocalName(c.req.url)) return c.json({ error: "Not found." }, 404);
      return displays ? c.json(displays.desktop()) : c.json({ mode: "off", displays: [] });
    })
    // The session helper's report on its windows, shown on the box's page. Only JSON: a page in
    // a browser can't send that here without asking first, which the agent never allows.
    .post("/screen/desktop", async (c) => {
      if (!displays) return c.notFound();
      if (!c.req.header("Content-Type")?.startsWith("application/json")) {
        return c.json({ error: "JSON only." }, 415);
      }
      const text = await c.req.text();
      if (text.length > 64 * 1024) return c.json({ error: "Too big." }, 413);
      let value: unknown;
      try {
        value = JSON.parse(text);
      } catch {
        return c.json({ error: "Not JSON." }, 400);
      }
      return displays.reportDesktop(value)
        ? c.json({ ok: true })
        : c.json({ error: "Not a report." }, 400);
    })
    // The worker's "something changed" poke: which services to run may have changed, and the
    // services fetch their own desired state from the worker.
    .post("/sync", (c) => {
      if (!authorized(c.req.header("Authorization"))) {
        return c.json({ error: "Unauthorized." }, 401);
      }
      void supervisor.refresh().then(() => supervisor.syncServices());
      void displays?.refresh();
      return c.json({ ok: true }, 202);
    })
    // Update this box to the latest published agent (core/update.ts): the root updater does it,
    // started by the request file, and restarts the agent on the new version.
    .post("/update", (c) => {
      if (!authorized(c.req.header("Authorization"))) {
        return c.json({ error: "Unauthorized." }, 401);
      }
      if (!requestUpdate()) {
        return c.json(
          {
            error:
              "This box isn't set up to update itself. Run its install command once more (Re-pair on the Boxes page).",
          },
          409,
        );
      }
      return c.json({ ok: true, from: AGENT_VERSION }, 202);
    })
    // The box's own addresses, every port: not a service's, so every box answers.
    .get("/interfaces", async (c) => {
      if (!authorized(c.req.header("Authorization"))) {
        return c.json({ error: "Unauthorized." }, 401);
      }
      return c.json({
        checkedAt: Math.floor(Date.now() / 1000),
        interfaces: await readAllInterfaces(),
      });
    })
    .get("/update", (c) => {
      if (!authorized(c.req.header("Authorization"))) {
        return c.json({ error: "Unauthorized." }, 401);
      }
      return c.json({ version: AGENT_VERSION, status: readUpdateStatus() });
    })
    // A service's routes, in its own process.
    .all("/:service", (c) => toService(c.req.param("service"), c.req.raw))
    .all("/:service/*", (c) => toService(c.req.param("service"), c.req.raw));

  async function toService(name: string, request: Request) {
    const json = (body: unknown, status: number) => Response.json(body, { status });
    if (!authorized(request.headers.get("Authorization") ?? undefined)) {
      return json({ error: "Unauthorized." }, 401);
    }
    const svc = supervisor.get(name);
    if (!svc) return json({ error: `The ${name} service isn't running on this box.` }, 503);
    const url = new URL(request.url);
    const path = url.pathname.slice(name.length + 1) || "/";
    const headers = new Headers(request.headers);
    headers.delete("Authorization");
    const hasBody = !["GET", "HEAD"].includes(request.method);
    try {
      return await svc.fetch(path + url.search, {
        method: request.method,
        headers,
        body: hasBody ? request.body : undefined,
        duplex: hasBody ? "half" : undefined,
      } as RequestInit);
    } catch {
      return json({ error: `The ${name} service didn't answer.` }, 503);
    }
  }
  return app;
}

export type AgentApp = ReturnType<typeof createAgentApp>;

/** Local-only: bound to 127.0.0.1, never reachable from the LAN or the internet. */
export function startServer(port: number, app: AgentApp) {
  return Bun.serve({
    hostname: "127.0.0.1",
    port,
    fetch: app.fetch,
    maxRequestBodySize: 64 * 1024 * 1024,
  });
}
