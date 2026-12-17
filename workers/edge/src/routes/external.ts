// SPDX-License-Identifier: AGPL-3.0-only
import { Hono } from "hono";
import { createEdgeDb } from "../db";
import { linkStatus } from "../lib/agent";
import { teamBoxes } from "../lib/box-key";
import { forgetApp } from "../lib/external-services";
import { pokeBoxes, serviceBoxes } from "../lib/services";
import { externalTeamServices, teamService } from "../lib/team-services";
import type { AppEnv } from "../types";
import { readChoice, saveChoice, serviceView } from "./services";

// A team's external app's own services, for other workers only (under /internal, over service
// bindings; docs/roadmap/connections.md, C.8):
//   GET    /teams/:teamId/external/:slug                 its services and the team's boxes (G3ID's
//                                                        platform API, `edge:boxes`)
//   PUT    /teams/:teamId/external/:slug/services/:name  which boxes run one { boxIds, options, by }
//   DELETE /teams/:teamId/external/:slug                 the app was removed: its services stop
// Choosing boxes never approves a permission: an admin does that on Portal.

export const externalRouter = new Hono<AppEnv>()
  .get("/teams/:teamId/external/:slug", async (c) => {
    const teamId = c.req.param("teamId");
    const db = createEdgeDb(c.env.EDGE_DB);
    const [services, boxes] = await Promise.all([
      externalTeamServices(c.env, teamId, { slug: c.req.param("slug"), reread: true }),
      teamBoxes(db, teamId),
    ]);
    const [connected, assigned] = await Promise.all([
      Promise.all(
        boxes.map((b) =>
          linkStatus(c.env, b.id).then(
            (l) => l.connected,
            () => false,
          ),
        ),
      ),
      Promise.all(services.map((s) => serviceBoxes(db, teamId, s.id))),
    ]);
    return c.json({
      boxes: boxes.map((b, i) => ({ id: b.id, name: b.name, connected: connected[i] })),
      services: services.map((s, i) => ({
        ...serviceView(s),
        name: s.name,
        assigned: assigned[i],
      })),
    });
  })
  .put("/teams/:teamId/external/:slug/services/:name", async (c) => {
    const teamId = c.req.param("teamId");
    const slug = c.req.param("slug");
    const service = await teamService(c.env, teamId, `external:${slug}:${c.req.param("name")}`);
    if (!service?.external) return c.json({ error: "Service not found.", code: "not_found" }, 404);
    const body = (await c.req.json().catch(() => null)) as {
      boxIds?: unknown;
      options?: unknown;
      by?: { id?: unknown; name?: unknown };
    } | null;
    const choice = readChoice(service, body);
    if (typeof choice === "string") return c.json({ error: choice, code: "invalid_request" }, 400);
    if (choice.boxIds.length > 0 && service.external.unapproved.length > 0) {
      return c.json(
        {
          error: `${service.label} asks for something your team's admins haven't approved yet. An admin approves it on the team's Boxes page.`,
          code: "needs_approval",
          permissions: service.external.unapproved,
        },
        409,
      );
    }
    const by = body?.by;
    const user =
      typeof by?.id === "string" && typeof by.name === "string"
        ? { id: by.id, displayName: by.name }
        : { id: `app:${slug}`, displayName: `${service.appName} (app)` };
    return saveChoice(c, service, choice, { teamId, user });
  })
  .delete("/teams/:teamId/external/:slug", async (c) => {
    const teamId = c.req.param("teamId");
    const boxes = await forgetApp(createEdgeDb(c.env.EDGE_DB), teamId, c.req.param("slug"));
    c.executionCtx.waitUntil(pokeBoxes(c.env, boxes));
    return c.json({ ok: true });
  });
