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
import { PERMISSIONS, approve } from "../lib/external-services";
import { SERVICES, pokeBoxes, serviceBoxes } from "../lib/services";
import { type TeamService, externalTeamServices, teamService } from "../lib/team-services";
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
    if (need === "two network links") return (hardware.network?.length ?? 0) < 2;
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

export type Choice = { boxIds: string[]; options: Record<string, Record<string, string>> };

export function readChoice(service: TeamService, v: unknown): Choice | string {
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

/**
 * An external service's permissions still to approve before it runs on a box: refused unless the
 * admin approves them with this choice (`approve: true`), then approved. Null when it may go on.
 */
async function approvalProblem(
  c: Context<AppEnv>,
  service: TeamService,
  choice: Choice,
  approveNow: unknown,
) {
  const external = service.external;
  if (!external || choice.boxIds.length === 0 || external.unapproved.length === 0) return null;
  if (approveNow !== true) {
    return c.json(
      {
        error: `${service.label} asks to: ${external.unapproved.map((p) => PERMISSIONS[p].label.toLowerCase()).join(", ")}. Approve that to run it.`,
        code: "needs_approval",
        permissions: external.unapproved,
      },
      409,
    );
  }
  await approveService(c, service);
  return null;
}

/** Approves what an external service asks for now, in the box's audit and the team's log. */
async function approveService(c: Context<AppEnv>, service: TeamService) {
  const external = service.external;
  if (!external) return;
  const db = createEdgeDb(c.env.EDGE_DB);
  const teamId = c.get("teamId");
  const user = { id: c.get("userId"), displayName: c.get("userDisplayName") };
  await approve(db, teamId, service.id, external.listed, user);
  await writeAudit(db, teamId, user, "service.approve", {
    service: service.id,
    version: external.listed.version,
    permissions: external.listed.permissions,
  }).run();
  await logTeamChange(c.env, teamId, {
    userId: user.id,
    app: "edge",
    what: `${service.appName}'s ${service.label} approved (version ${external.listed.version})`,
    changed: [`${service.label} permissions`],
  });
}

/** A service as the admins' pages show it. */
export function serviceView(s: TeamService) {
  return {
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
    /** An external app's service: what it asks for, what's approved, which version runs. */
    external: s.external
      ? {
          version: s.external.listed.version,
          running: s.external.runs?.version ?? null,
          permissions: s.external.listed.permissions.map((p) => ({
            key: p,
            label: PERMISSIONS[p].label,
            warning: PERMISSIONS[p].warning,
            approved: !s.external?.unapproved.includes(p),
          })),
          approvedByName: s.external.approval?.approvedByName ?? null,
          listError: s.external.listError,
        }
      : null,
  };
}

/** Saves which boxes run a service, with its options on each, and tells the boxes. */
export async function saveChoice(
  c: Context<AppEnv>,
  service: TeamService,
  choice: Choice,
  as?: { teamId: string; user: { id: string; displayName: string } },
) {
  const db = createEdgeDb(c.env.EDGE_DB);
  const teamId = as?.teamId ?? c.get("teamId");
  const boxes = await teamBoxes(db, teamId);
  const names = new Map(boxes.map((b) => [b.id, b.name]));
  if (choice.boxIds.some((id) => !names.has(id))) {
    return c.json({ error: "Box not found." }, 404);
  }
  const before = await serviceBoxes(db, teamId, service.id);
  const user = as?.user ?? { id: c.get("userId"), displayName: c.get("userDisplayName") };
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
    // An app choosing with its own token: no member did it.
    userId: user.id.startsWith("app:") ? null : user.id,
    app: service.external ? "edge" : service.app,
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
    const builtIn: TeamService[] = [...SERVICES.values()].filter((s) => !app || s.app === app);
    const external =
      !app || app.startsWith("external:")
        ? await externalTeamServices(c.env, teamId, {
            slug: app?.slice("external:".length),
          })
        : [];
    const services = [...builtIn, ...external];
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
        ...serviceView(s),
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
    validator("json", (v) => v as Choice & { approve?: unknown }),
    async (c) => {
      const service = await teamService(c.env, c.get("teamId"), c.req.param("id"));
      if (!service) return c.json({ error: "Service not found." }, 404);
      const body = c.req.valid("json");
      const choice = readChoice(service, body);
      if (typeof choice === "string") return c.json({ error: choice }, 400);
      const refused = await approvalProblem(c, service, choice, body?.approve);
      if (refused) return refused;
      return saveChoice(c, service, choice);
    },
  )
  // One box's part in a service, from the box's own page: `run` adds or removes it, with its
  // options; other boxes keep theirs. A service on one box moves here from the box it was on.
  .put(
    "/:id/boxes/:boxId",
    requireAdmin,
    validator("json", (v) => v as { run?: unknown; options?: unknown; approve?: unknown }),
    async (c) => {
      const service = await teamService(c.env, c.get("teamId"), c.req.param("id"));
      if (!service) return c.json({ error: "Service not found." }, 404);
      const { run, options, approve: approveNow } = c.req.valid("json") ?? {};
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
      const refused = run
        ? await approvalProblem(c, service, { ...choice, boxIds: [boxId] }, approveNow)
        : null;
      if (refused) return refused;
      return saveChoice(c, service, choice);
    },
  )
  // Approves what an external app's service asks for now: a new version waiting for a permission
  // runs once it's approved.
  .post("/:id/approval", requireAdmin, async (c) => {
    const teamId = c.get("teamId");
    const service = await teamService(c.env, teamId, c.req.param("id"));
    if (!service?.external) return c.json({ error: "Service not found." }, 404);
    await approveService(c, service);
    const running = await serviceBoxes(createEdgeDb(c.env.EDGE_DB), teamId, service.id);
    c.executionCtx.waitUntil(
      pokeBoxes(
        c.env,
        running.map((r) => r.boxId),
      ),
    );
    return c.json({ ok: true });
  });
