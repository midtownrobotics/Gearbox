// SPDX-License-Identifier: AGPL-3.0-only
import { Hono } from "hono";
import { createEdgeDb } from "../db";
import { AgentError, boxFetch, linkStatus } from "../lib/agent";
import { teamBoxes } from "../lib/box-key";
import { NoServiceBox, SERVICES, boxRuns, serviceBox, serviceBoxes } from "../lib/services";
import type { AppEnv } from "../types";

// How an app's worker reaches its own services on the team's boxes (docs/roadmap/edge.md, E.6),
// through `edgeService()` in @g3/auth: under /internal, so only other workers reach it, over their
// service bindings (the gateway never answers /internal). The app does its own checks of who may do
// what; Edge only carries the call to a box that runs the service, prefixing the service's bundle
// so the box's agent passes it on.
//
//   GET  /teams/:teamId/services/:service/boxes    the boxes running it: [{ id, name, connected }]
//   ANY  /teams/:teamId/services/:service/call/*   the call, on `?box=` or the service's box

const json = (body: unknown, status: number) => Response.json(body, { status });

export const serviceCallsRouter = new Hono<AppEnv>()
  .get("/teams/:teamId/services/:service/boxes", async (c) => {
    const teamId = c.req.param("teamId");
    const service = SERVICES.get(c.req.param("service"));
    if (!service) return c.json({ error: "Service not found." }, 404);
    const db = createEdgeDb(c.env.EDGE_DB);
    const [running, boxes] = await Promise.all([
      serviceBoxes(db, teamId, service.id),
      teamBoxes(db, teamId),
    ]);
    const names = new Map(boxes.map((b) => [b.id, b.name]));
    const connected = await Promise.all(
      running.map((r) =>
        linkStatus(c.env, r.boxId).then(
          (l) => l.connected,
          () => false,
        ),
      ),
    );
    return c.json({
      boxes: running.map((r, i) => ({
        id: r.boxId,
        name: names.get(r.boxId) ?? "Edge box",
        connected: connected[i],
      })),
    });
  })
  .all("/teams/:teamId/services/:service/call/*", async (c) => {
    const teamId = c.req.param("teamId");
    const service = SERVICES.get(c.req.param("service"));
    if (!service) return json({ error: "Service not found." }, 404);
    const url = new URL(c.req.url);
    // What follows /call: the service's own path. The service's name may come encoded
    // (shop%3Aprint), so it's matched by position, not by its text.
    const rest = url.pathname.match(/\/services\/[^/]+\/call(\/.*)?$/)?.[1] ?? "/";
    const query = new URLSearchParams(url.search);
    // Read whole first (a print job is at most 50 MB): an answer that comes before the box would
    // read it (no box, offline) must not leave the caller's stream unread.
    const hasBody = !["GET", "HEAD"].includes(c.req.method);
    const body = hasBody ? await c.req.arrayBuffer() : undefined;
    const asked = query.get("box");
    query.delete("box");
    const search = query.size ? `?${query}` : "";
    try {
      let boxId: string;
      if (asked) {
        if (!(await boxRuns(createEdgeDb(c.env.EDGE_DB), teamId, asked, service.id))) {
          return json({ error: "That box doesn't run this service." }, 404);
        }
        boxId = asked;
      } else {
        boxId = await serviceBox(c.env, teamId, service.id);
      }
      const timeoutMs = Number(c.req.header("X-G3-Timeout")) || 15_000;
      const headers = new Headers(c.req.raw.headers);
      headers.delete("X-G3-Timeout");
      return await boxFetch(c.env, boxId, `/${service.bundle}${rest}${search}`, {
        method: c.req.method,
        headers,
        body,
        timeoutMs,
      });
    } catch (err) {
      if (err instanceof NoServiceBox) return json({ error: err.message, code: err.code }, 503);
      if (err instanceof AgentError) return json({ error: err.message }, err.status);
      throw err;
    }
  });
