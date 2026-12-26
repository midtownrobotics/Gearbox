// SPDX-License-Identifier: AGPL-3.0-only
import { type Context, Hono } from "hono";
import { createEdgeDb } from "../db";
import { AgentError, boxFetch, linkStatus } from "../lib/agent";
import { teamBoxes } from "../lib/box-key";
import { readLimited, serverRequest } from "../lib/external-services";
import { NoServiceBox, boxRuns, pokeBoxes, serviceBox, serviceBoxes } from "../lib/services";
import { teamService } from "../lib/team-services";
import { recordAgentContact, requireAgentKey } from "../middleware/auth";
import type { AppEnv } from "../types";

// How an app's worker reaches its own services on the team's boxes (docs/roadmap/edge.md, E.6),
// through `edgeService()` in @g3/auth: under /internal, so only other workers reach it, over their
// service bindings (the gateway never answers /internal). The app does its own checks of who may do
// what; Edge only carries the call to a box that runs the service, prefixing the service's bundle
// so the box's agent passes it on.
//
//   GET  /teams/:teamId/services/:service/boxes    the boxes running it: [{ id, name, connected }]
//   ANY  /teams/:teamId/services/:service/call/*   the call, on `?box=` or the service's box
//   POST /teams/:teamId/services/:service/poke     every box running it: something changed

const json = (body: unknown, status: number) => Response.json(body, { status });

export const serviceCallsRouter = new Hono<AppEnv>()
  .get("/teams/:teamId/services/:service/boxes", async (c) => {
    const teamId = c.req.param("teamId");
    const service = await teamService(c.env, teamId, c.req.param("service"));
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
  .post("/teams/:teamId/services/:service/poke", async (c) => {
    const teamId = c.req.param("teamId");
    const service = await teamService(c.env, teamId, c.req.param("service"));
    if (!service) return c.json({ error: "Service not found." }, 404);
    const running = await serviceBoxes(createEdgeDb(c.env.EDGE_DB), teamId, service.id);
    c.executionCtx.waitUntil(
      pokeBoxes(
        c.env,
        running.map((r) => r.boxId),
      ),
    );
    return c.json({ ok: true }, 202);
  })
  .all("/teams/:teamId/services/:service/call/*", async (c) => {
    const teamId = c.req.param("teamId");
    const service = await teamService(c.env, teamId, c.req.param("service"));
    if (!service) return json({ error: "Service not found." }, 404);
    // An external service with no version approved runs nowhere yet.
    if (service.external && !service.external.runs) {
      return json(
        { error: new NoServiceBox(service.id, service.label).message, code: "no_box" },
        503,
      );
    }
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
        boxId = await serviceBox(c.env, teamId, service.id, service.label);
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

/** Each app with services on boxes, and its worker's binding here. */
const APP_BINDINGS: Partial<Record<string, "NETWORK" | "PIT">> = {
  network: "NETWORK",
  pit: "PIT",
};

/** The most an external app's server may answer a box with. */
const MAX_OUT_ANSWER = 1024 * 1024;

/**
 * Passes a box's call for one of its services on to the app that owns it (docs/roadmap/edge.md,
 * E.7): the box signs in here with its key, and the app's worker gets it at
 * /api/internal/edge/<service's name>/<rest> with the team (X-Team-Id) and box (X-Edge-Box-Id),
 * and the box's own X-G3-Agent-* headers. An external app's server gets it at
 * /gearbox/edge/<name>/<rest>, with its gateway secret, the team and the box (C.8). A box that
 * doesn't run the service gets 409.
 */
export async function forwardOut(c: Context<AppEnv>, serviceId: string, rest: string) {
  const teamId = c.get("teamId");
  const service = await teamService(c.env, teamId, serviceId);
  const binding = service && !service.external ? APP_BINDINGS[service.app] : undefined;
  if (!service || (!binding && !service.external)) {
    return c.json({ error: "Service not found." }, 404);
  }
  const boxId = c.get("boxId");
  const runs = await boxRuns(createEdgeDb(c.env.EDGE_DB), teamId, boxId, service.id);
  recordAgentContact(c);
  if (!runs) return c.json({ error: `This box doesn't run the team's ${service.label}.` }, 409);
  const hasBody = !["GET", "HEAD"].includes(c.req.method);
  const search = new URL(c.req.url).search;
  const body = hasBody ? await c.req.arrayBuffer() : undefined;
  if (service.external) {
    const headers = new Headers({ "X-Gearbox-Box": boxId });
    const type = c.req.header("Content-Type");
    if (type) headers.set("Content-Type", type);
    const res = await fetch(
      serverRequest(service.external.app, teamId, `/gearbox/edge/${service.name}${rest}${search}`, {
        method: c.req.method,
        headers,
        body,
      }),
    ).catch(() => null);
    if (!res) return c.json({ error: "The app's server didn't answer." }, 502);
    const answer = await readLimited(res, MAX_OUT_ANSWER);
    if (!answer) return c.json({ error: "The app's server answered too much." }, 502);
    return new Response(answer, {
      status: res.status,
      headers: { "Content-Type": res.headers.get("Content-Type") ?? "application/octet-stream" },
    });
  }
  const headers = new Headers({ "X-Team-Id": teamId, "X-Edge-Box-Id": boxId });
  for (const [name, value] of c.req.raw.headers) {
    if (/^x-g3-agent-/i.test(name) || /^content-type$/i.test(name)) headers.set(name, value);
  }
  return c.env[binding as "NETWORK" | "PIT"].fetch(
    new Request(`http://${service.app}/api/internal/edge/${service.name}${rest}${search}`, {
      method: c.req.method,
      headers,
      body,
    }),
  );
}

/**
 * Boxes' calls out (their key): `/agent/services/:service/out/*`, and the paths agents from before
 * services use for Network (`/agent/network/*`, `/agent/ack`).
 */
export const agentOutRouter = new Hono<AppEnv>()
  .all("/services/:service/out/*", requireAgentKey, (c) => {
    const rest = new URL(c.req.url).pathname.match(/\/services\/[^/]+\/out(\/.*)?$/)?.[1] ?? "/";
    return forwardOut(c, decodeURIComponent(c.req.param("service")), rest);
  })
  .all("/network/*", requireAgentKey, (c) => {
    const rest = new URL(c.req.url).pathname.match(/\/agent\/network(\/.*)?$/)?.[1] ?? "/";
    return forwardOut(c, "network:router", rest);
  })
  .post("/ack", requireAgentKey, (c) => forwardOut(c, "network:router", "/ack"));
