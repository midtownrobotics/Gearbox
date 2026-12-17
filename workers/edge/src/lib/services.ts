// SPDX-License-Identifier: AGPL-3.0-only
import { type AppService, inTeam } from "@g3/auth";
import type { AppName } from "@g3/site-config";
import { manifest as attendanceManifest } from "@g3/worker-attendance/manifest";
import { manifest as networkManifest } from "@g3/worker-network/manifest";
import { manifest as ordersManifest } from "@g3/worker-orders/manifest";
import { manifest as pitManifest } from "@g3/worker-pit/manifest";
import { manifest as shopManifest } from "@g3/worker-shop/manifest";
import { and, eq } from "drizzle-orm";
import { type EdgeDb, createEdgeDb } from "../db";
import { edgeServiceBoxes } from "../db/schema";
import { manifest as edgeManifest } from "../manifest";
import type { AppEnv } from "../types";
import { AgentError, boxFetch, linkStatus } from "./agent";

// Services on boxes (docs/roadmap/edge.md, E.5): an app lists them in its manifest, a team's admins
// choose which boxes run each one (edge_service_boxes, routes/services.ts), a box's supervisor runs
// what it's given (GET /agent/services), and calls go to the box that runs the service: its one
// box, or for a service on many boxes, the first one that's connected.

export type CatalogService = AppService & {
  /** `<app>:<name>`. */
  id: string;
  app: AppName;
  /** The app's name ("Shop"), for messages. */
  appName: string;
};

/** The manifests with services or screens. An app that gets some is added here. */
export const MANIFESTS = [
  edgeManifest,
  networkManifest,
  shopManifest,
  ordersManifest,
  attendanceManifest,
  pitManifest,
];

export const SERVICES: ReadonlyMap<string, CatalogService> = new Map(
  MANIFESTS.flatMap((m) =>
    (m.services ?? []).map((s): [string, CatalogService] => {
      const id = `${m.slug}:${s.name}`;
      return [id, { ...s, id, app: m.slug, appName: m.name }];
    }),
  ),
);

/** The boxes running a service for the team, with its options there. */
export async function serviceBoxes(db: EdgeDb, teamId: string, service: string) {
  const rows = await db
    .select({ boxId: edgeServiceBoxes.boxId, options: edgeServiceBoxes.options })
    .from(edgeServiceBoxes)
    .where(inTeam(edgeServiceBoxes, teamId, eq(edgeServiceBoxes.service, service)))
    // Saved in the same second, boxes keep one order (the first connected one answers).
    .orderBy(edgeServiceBoxes.assignedAt, edgeServiceBoxes.boxId)
    .all();
  return rows.map((r) => ({ boxId: r.boxId, options: parseOptions(r.options) }));
}

/** The services a box runs, with their options. */
export async function boxServices(db: EdgeDb, teamId: string, boxId: string) {
  const rows = await db
    .select({ service: edgeServiceBoxes.service, options: edgeServiceBoxes.options })
    .from(edgeServiceBoxes)
    .where(inTeam(edgeServiceBoxes, teamId, eq(edgeServiceBoxes.boxId, boxId)))
    .all();
  return rows.map((r) => ({ service: r.service, options: parseOptions(r.options) }));
}

/** Whether a box runs a service. */
export async function boxRuns(db: EdgeDb, teamId: string, boxId: string, service: string) {
  const row = await db
    .select({ boxId: edgeServiceBoxes.boxId })
    .from(edgeServiceBoxes)
    .where(
      inTeam(
        edgeServiceBoxes,
        teamId,
        and(eq(edgeServiceBoxes.service, service), eq(edgeServiceBoxes.boxId, boxId)),
      ),
    )
    .get();
  return Boolean(row);
}

export function parseOptions(raw: string): Record<string, string> {
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    return Object.fromEntries(
      Object.entries(parsed).filter((e): e is [string, string] => typeof e[1] === "string"),
    );
  } catch {
    return {};
  }
}

/**
 * A service's options as the environment its process gets on the box: each set option's variable.
 * Unset ones are left out, so the box's own agent.env or the service's default applies.
 */
export function optionsEnv(
  service: Pick<CatalogService, "options">,
  options: Record<string, string>,
) {
  const env: Record<string, string> = {};
  for (const option of service.options) {
    const value = options[option.key]?.trim();
    if (value) env[option.env] = value;
  }
  return env;
}

/** No box runs the service: `code` lets an app say it needs one, not that a box is offline. */
export class NoServiceBox extends AgentError {
  readonly code = "no_box";
  constructor(service: string, label?: string) {
    const known = SERVICES.get(service);
    super(
      known
        ? `No edge box runs ${known.label}. An admin chooses one on ${known.appName}'s Admin page.`
        : `No edge box runs ${label ?? service}. An admin chooses one on the team's Boxes page.`,
      503,
    );
  }
}

/** The box a call to a service goes to: its box, or the first connected one of many. */
export async function serviceBox(
  env: AppEnv["Bindings"],
  teamId: string,
  service: string,
  label?: string,
) {
  const boxes = await serviceBoxes(createEdgeDb(env.EDGE_DB), teamId, service);
  if (boxes.length === 0) throw new NoServiceBox(service, label);
  if (boxes.length === 1) return boxes[0].boxId;
  for (const { boxId } of boxes) {
    const link = await linkStatus(env, boxId).catch(() => null);
    if (link?.connected) return boxId;
  }
  return boxes[0].boxId;
}

/**
 * Calls a service on the box that runs it (its agent passes `path`, which starts with the bundle's
 * name, to the service). Throws NoServiceBox when no box runs it, AgentError when it's offline.
 */
export async function serviceFetch(
  env: AppEnv["Bindings"],
  teamId: string,
  service: string,
  path: string,
  init: RequestInit & { timeoutMs?: number } = {},
) {
  return boxFetch(env, await serviceBox(env, teamId, service), path, init);
}

/** Tells boxes something changed (POST /sync): which services they run, or a service's state. */
export async function pokeBoxes(env: AppEnv["Bindings"], boxIds: Iterable<string>) {
  await Promise.all(
    [...new Set(boxIds)].map((boxId) =>
      boxFetch(env, boxId, "/sync", { method: "POST", timeoutMs: 5000 }).catch((err) =>
        console.warn("[Agent] sync poke failed", err instanceof Error ? err.message : err),
      ),
    ),
  );
}
