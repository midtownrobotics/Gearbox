// SPDX-License-Identifier: AGPL-3.0-only
import { type ServiceNeed, inTeam, logTeamChange, requireAdmin, withTeam } from "@g3/auth";
import { eq } from "drizzle-orm";
import { type Context, Hono } from "hono";
import { validator } from "hono/validator";
import { createEdgeDb } from "../db";
import { edgeServiceBoxes } from "../db/schema";
import { linkStatus } from "../lib/agent";
import { writeAudit } from "../lib/audit";
import { teamBoxes } from "../lib/box-key";
import { type CatalogService, SERVICES, pokeBoxes, serviceBoxes } from "../lib/services";
import type { AppEnv } from "../types";
import type { HardwareReport } from "./boxes";

// Choosing boxes for an app's services (docs/roadmap/edge.md, E.5), for the team's admins. The
// shared EdgeServices part in @g3/ui calls these from the app's own page, on Edge's API through the
// gateway (/api/~edge/services). Saving tells the boxes that gained or lost the service, so they
// start or stop it within seconds.

const MAX_OPTION = 200;

/** What a box seems to lack for a service, from its hardware report; null if it hasn't said. */
export function missingNeeds(needs: ServiceNeed[], hardware: HardwareReport | null) {
  if (!hardware) return null;
  return needs.filter((need) => {
    if (need === "cups") return !hardware.cups;
    if (need === "gpio") return !hardware.gpioChips;
    if (need === "audio") return !hardware.audio?.length;
    return (hardware.network?.filter((p) => !p.wireless).length ?? 0) < 2;
  });
}

function parseHardware(raw: string | null): HardwareReport | null {
  try {
    return raw ? (JSON.parse(raw) as HardwareReport) : null;
  } catch {
    return null;
  }
}

type Choice = { boxIds: string[]; options: Record<string, Record<string, string>> };

function readChoice(service: CatalogService, v: unknown): Choice | string {
  const body = v as { boxIds?: unknown; options?: unknown } | null;
  if (!Array.isArray(body?.boxIds) || !body.boxIds.every((id) => typeof id === "string")) {
    return "Say which boxes run it.";
  }
  const boxIds = [...new Set(body.boxIds as string[])];
  if (service.boxes === "one" && boxIds.length > 1) return `${service.label} runs on one box.`;
  const keys = new Set(service.options.map((o) => o.key));
  const options: Choice["options"] = {};
  const given = (body.options ?? {}) as Record<string, unknown>;
  for (const boxId of boxIds) {
    const values = (given[boxId] ?? {}) as Record<string, unknown>;
    options[boxId] = {};
    for (const [key, value] of Object.entries(values)) {
      if (!keys.has(key)) return `${service.label} has no option ${key}.`;
      if (typeof value !== "string" || value.length > MAX_OPTION || /[\0\r\n]/.test(value)) {
        return "An option is one line of up to 200 characters.";
      }
      if (value.trim()) options[boxId][key] = value.trim();
    }
  }
  return { boxIds, options };
}

/** Saves which boxes run a service, with its options on each, and tells the boxes. */
async function saveChoice(c: Context<AppEnv>, service: CatalogService, choice: Choice) {
  const db = createEdgeDb(c.env.EDGE_DB);
  const teamId = c.get("teamId");
  const boxes = await teamBoxes(db, teamId);
  const names = new Map(boxes.map((b) => [b.id, b.name]));
  if (choice.boxIds.some((id) => !names.has(id))) {
    return c.json({ error: "Box not found." }, 404);
  }
  const before = await serviceBoxes(db, teamId, service.id);
  const user = { id: c.get("userId"), displayName: c.get("userDisplayName") };
  const at = Math.floor(Date.now() / 1000);
  await db.batch([
    db
      .delete(edgeServiceBoxes)
      .where(inTeam(edgeServiceBoxes, teamId, eq(edgeServiceBoxes.service, service.id))),
    ...choice.boxIds.map((boxId) =>
      db.insert(edgeServiceBoxes).values(
        withTeam(teamId, {
          service: service.id,
          boxId,
          options: JSON.stringify(choice.options[boxId] ?? {}),
          assignedBy: user.id,
          assignedByName: user.displayName,
          assignedAt: at,
        }),
      ),
    ),
    writeAudit(db, teamId, user, "service.boxes", {
      service: service.id,
      boxes: choice.boxIds.map((id) => names.get(id)),
    }),
  ]);
  const where = choice.boxIds.map((id) => names.get(id)).join(", ");
  await logTeamChange(c.env, teamId, {
    userId: user.id,
    app: service.app,
    what: where
      ? `${service.label} runs on ${where}`
      : `${service.label} doesn't run on any edge box`,
    changed: [`${service.label} boxes`],
  });
  // The boxes that gained, lost or changed it pick it up now, not at their next check.
  c.executionCtx.waitUntil(pokeBoxes(c.env, [...before.map((b) => b.boxId), ...choice.boxIds]));
  return c.json({ ok: true });
}

export const servicesRouter = new Hono<AppEnv>()
  // An app's services (`?app=shop`; every app's without), the boxes running each with their
  // options, and the team's boxes to choose from with what each seems to lack.
  .get("/", requireAdmin, async (c) => {
    const db = createEdgeDb(c.env.EDGE_DB);
    const teamId = c.get("teamId");
    const app = c.req.query("app");
    const services = [...SERVICES.values()].filter((s) => !app || s.app === app);
    const boxes = await teamBoxes(db, teamId);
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
    const hardware = new Map(boxes.map((b) => [b.id, parseHardware(b.hardware)]));
    return c.json({
      boxes: boxes.map((b, i) => ({ id: b.id, name: b.name, connected: connected[i] })),
      services: services.map((s, i) => ({
        id: s.id,
        label: s.label,
        summary: s.summary,
        /** The app it belongs to, and its page there that sets it up (`<app>:<path>` for another's). */
        app: s.app,
        appName: s.appName,
        page: s.page,
        boxes: s.boxes,
        needs: s.needs,
        options: s.options.map(({ key, label, help, default: fallback }) => ({
          key,
          label,
          help: help ?? null,
          default: fallback,
        })),
        assigned: assigned[i],
        /** By box: what it seems to lack for this service (null: it hasn't said what it has). */
        missing: Object.fromEntries(
          boxes.map((b) => [b.id, missingNeeds(s.needs, hardware.get(b.id) ?? null)]),
        ),
      })),
    });
  })
  // Which boxes run a service, and its options on each. Replaces what was chosen before.
  .put(
    "/:id",
    requireAdmin,
    validator("json", (v) => v as Choice),
    async (c) => {
      const service = SERVICES.get(c.req.param("id"));
      if (!service) return c.json({ error: "Service not found." }, 404);
      const choice = readChoice(service, c.req.valid("json"));
      if (typeof choice === "string") return c.json({ error: choice }, 400);
      return saveChoice(c, service, choice);
    },
  )
  // One box's part in a service, from the box's own page: `run` adds or removes it, with its
  // options; other boxes keep theirs. A service on one box moves here from the box it was on.
  .put(
    "/:id/boxes/:boxId",
    requireAdmin,
    validator("json", (v) => v as { run?: unknown; options?: unknown }),
    async (c) => {
      const service = SERVICES.get(c.req.param("id"));
      if (!service) return c.json({ error: "Service not found." }, 404);
      const { run, options } = c.req.valid("json") ?? {};
      if (typeof run !== "boolean")
        return c.json({ error: "Say whether it runs on the box." }, 400);
      const boxId = c.req.param("boxId");
      const db = createEdgeDb(c.env.EDGE_DB);
      const current = await serviceBoxes(db, c.get("teamId"), service.id);
      // Turning a one-box service on here takes it off the box it was on; off leaves others alone.
      const others = run && service.boxes === "one" ? [] : current.filter((a) => a.boxId !== boxId);
      const choice = readChoice(service, {
        boxIds: [...others.map((a) => a.boxId), ...(run ? [boxId] : [])],
        options: {
          ...Object.fromEntries(others.map((a) => [a.boxId, a.options])),
          ...(run ? { [boxId]: options ?? {} } : {}),
        },
      });
      if (typeof choice === "string") return c.json({ error: choice }, 400);
      return saveChoice(c, service, choice);
    },
  );
