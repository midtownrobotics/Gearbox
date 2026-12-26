// SPDX-License-Identifier: AGPL-3.0-only
import { type ServiceNeed, inTeam, withTeam } from "@g3/auth";
import { and, eq, like } from "drizzle-orm";
import { type EdgeDb, createEdgeDb } from "../db";
import { edgeExternalApprovals, edgeExternalLists, edgeServiceBoxes } from "../db/schema";
import type { AppEnv } from "../types";

// A team's external apps' own services on its boxes (docs/roadmap/connections.md, C.8). Nobody at
// Gearbox reviews them, and nothing of theirs is stored here:
// - the app lists them at <server>/.well-known/gearbox/services.json, read with its gateway secret
//   and kept a few minutes (edge_external_lists);
// - a team's admin approves each OS permission a service asks for (edge_external_approvals); a
//   version asking for one that isn't approved waits, and the version approved before runs;
// - a box gets them only once its agent says it runs them apart from itself (`X-G3-Agent-Sandbox`),
//   and downloads each bundle through Edge, which fetches it from the app's server and checks its
//   size and SHA-256 (routes/install.ts).
// Its id is `external:<slug>:<name>`; on the box it's `x-<12 hex>` (its bundle's name), so it can
// never be a built-in one's.

type Env = AppEnv["Bindings"];

/** What an external service may be allowed to use on a box, for admins to approve. */
export const PERMISSIONS = {
  gpio: { label: "Use the box's GPIO pins", warning: null },
  audio: { label: "Play and record sound", warning: null },
  usb: { label: "Use USB devices", warning: null },
  serial: { label: "Use serial ports", warning: null },
  camera: { label: "Use cameras", warning: null },
  printers: { label: "Manage the box's printers", warning: null },
  network: {
    label: "Change the shop network's firewall",
    warning: "It can change or cut off the shop's network for everyone on it.",
  },
} as const;
export type Permission = keyof typeof PERMISSIONS;

const NEEDS: ServiceNeed[] = ["two network ports", "two network links", "cups", "gpio", "audio"];

/** A service in an app's list, as read and checked. */
export type ExternalServiceDef = {
  name: string;
  label: string;
  summary: string;
  version: string;
  /** Its bundle's address, on the app's server. */
  bundle: string;
  sha256: string;
  size: number;
  /** The service API its bundle speaks (the agent's SERVICE_API). */
  api: number;
  boxes: "one" | "many";
  needs: ServiceNeed[];
  permissions: Permission[];
  options: { key: string; label: string; help?: string; env: string; default: string }[];
  /** Pages it serves for a box's displays (E.12), under its /screen. Lists read before: none. */
  screens?: ExternalScreenDef[];
};

/** A screen a service serves on its box, for a display (docs/roadmap/edge.md, E.12). */
export type ExternalScreenDef = {
  name: string;
  label: string;
  summary: string;
  /** On the service, under /screen ("/screen", "/screen/board?big=1"). */
  path: string;
  input: "touch" | "none";
};

/** An external app, as the platform's registry gives it to workers. */
export type ExternalApp = {
  slug: string;
  name: string;
  serverUrl: string;
  gatewaySecret: string;
  /** Switched off by a Gearbox operator (C.9): its services are left out everywhere. */
  switchedOff?: boolean;
};

/** Where an app's list is on its server. */
export const LIST_PATH = "/.well-known/gearbox/services.json";
/** How long a list is kept before it's read again. */
const LIST_SECONDS = 5 * 60;
const MAX_LIST_BYTES = 64 * 1024;
export const MAX_BUNDLE_BYTES = 20 * 1024 * 1024;
const MAX_SERVICES = 10;
const MAX_OPTIONS = 10;
const MAX_SCREENS = 5;
/** A screen's path on its service: /screen or under it, plain characters, no dot segments. */
const SCREEN_PATH = /^\/screen(\/[A-Za-z0-9._~\-/]*)?(\?[A-Za-z0-9._~\-=&%+]*)?$/;
const TIMEOUT_MS = 10_000;

const NAME = /^[a-z][a-z0-9-]{0,30}$/;
const VERSION = /^[0-9A-Za-z.+-]{1,40}$/;
const OPTION_KEY = /^[a-zA-Z][a-zA-Z0-9_]{0,40}$/;
const OPTION_ENV = /^EDGE_[A-Z0-9_]{1,60}$/;
/** Variables an option may never set: the box's own, as the agent keeps them for itself. */
const PROTECTED_ENV = new Set([
  "EDGE_AGENT_KEY",
  "EDGE_WORKER_URL",
  "EDGE_DB_PATH",
  "EDGE_STATE_DIR",
  "EDGE_SERVICES_FROM_SOURCE",
  "EDGE_SERVICE_NAME",
  "EDGE_SERVICE_SOCKET",
  "EDGE_SERVICE_API",
]);

const now = () => Math.floor(Date.now() / 1000);
const text = (value: unknown, max: number) =>
  typeof value === "string" && value.trim() && value.length <= max ? value.trim() : null;

export const externalServiceId = (slug: string, name: string) => `external:${slug}:${name}`;

/** The app and service an id names (`external:<slug>:<name>`), or null for any other id. */
export function parseExternalId(id: string): { slug: string; name: string } | null {
  const match = id.match(/^external:([a-z][a-z0-9-]*):([a-z][a-z0-9-]*)$/);
  return match ? { slug: match[1], name: match[2] } : null;
}

/** The service's name on a box (its bundle's): `x-` and 12 hex digits of its id's SHA-256. */
export async function boxNameOf(id: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(id));
  const hex = [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
  return `x-${hex.slice(0, 12)}`;
}

/**
 * Checks an app's list (the JSON of its services.json): every service, or why the list can't be
 * used. A bundle's address must be on the app's own server.
 */
export function parseServiceList(
  json: unknown,
  serverUrl: string,
): { services: ExternalServiceDef[] } | { error: string } {
  const list = (json as { services?: unknown } | null)?.services;
  if (!Array.isArray(list)) return { error: "It has no services list." };
  if (list.length > MAX_SERVICES) return { error: `It lists more than ${MAX_SERVICES} services.` };
  const server = new URL(serverUrl);
  const services: ExternalServiceDef[] = [];
  for (const raw of list as Record<string, unknown>[]) {
    const name = typeof raw?.name === "string" && NAME.test(raw.name) ? raw.name : null;
    const which = name ? `Service ${name}` : "A service";
    if (!name) return { error: "A service's name is lowercase letters, digits and hyphens." };
    if (services.some((s) => s.name === name)) return { error: `${which} is listed twice.` };
    const label = text(raw.label, 60);
    const summary = text(raw.summary, 200);
    if (!label || !summary) return { error: `${which} needs a label and a summary.` };
    const version =
      typeof raw.version === "string" && VERSION.test(raw.version) ? raw.version : null;
    if (!version) return { error: `${which}'s version isn't one.` };
    let bundle: URL;
    try {
      bundle = new URL(String(raw.bundle), server);
    } catch {
      return { error: `${which}'s bundle isn't an address.` };
    }
    if (bundle.origin !== server.origin) {
      return { error: `${which}'s bundle must be on the app's own server.` };
    }
    const sha256 = typeof raw.sha256 === "string" ? raw.sha256.toLowerCase() : "";
    if (!/^[0-9a-f]{64}$/.test(sha256)) return { error: `${which}'s sha256 isn't one.` };
    const size = raw.size;
    if (
      typeof size !== "number" ||
      !Number.isInteger(size) ||
      size < 1 ||
      size > MAX_BUNDLE_BYTES
    ) {
      return { error: `${which}'s size is 1 byte to ${MAX_BUNDLE_BYTES / 1024 / 1024} MB.` };
    }
    const api = raw.api;
    if (typeof api !== "number" || !Number.isInteger(api) || api < 1) {
      return { error: `${which}'s api isn't one.` };
    }
    const boxes =
      raw.boxes === "one" ? "one" : raw.boxes === "many" || raw.boxes === undefined ? "many" : null;
    if (!boxes) return { error: `${which}'s boxes is "one" or "many".` };
    const needs = raw.needs ?? [];
    if (!Array.isArray(needs) || !needs.every((n) => NEEDS.includes(n as ServiceNeed))) {
      return { error: `${which} needs something Gearbox doesn't know: ${NEEDS.join(", ")}.` };
    }
    const permissions = raw.permissions ?? [];
    if (!Array.isArray(permissions) || !permissions.every((p) => p in PERMISSIONS)) {
      return {
        error: `${which} asks for a permission Gearbox doesn't know: ${Object.keys(PERMISSIONS).join(", ")}.`,
      };
    }
    const options = raw.options ?? [];
    if (!Array.isArray(options) || options.length > MAX_OPTIONS) {
      return { error: `${which} has up to ${MAX_OPTIONS} options.` };
    }
    const parsedOptions: ExternalServiceDef["options"] = [];
    for (const option of options as Record<string, unknown>[]) {
      const key =
        typeof option?.key === "string" && OPTION_KEY.test(option.key) ? option.key : null;
      const env =
        typeof option?.env === "string" && OPTION_ENV.test(option.env) ? option.env : null;
      const optionLabel = text(option?.label, 60);
      if (!key || !env || !optionLabel || PROTECTED_ENV.has(env)) {
        return { error: `${which} has an option without a key, a label or an EDGE_ variable.` };
      }
      const help = text(option.help, 200);
      const fallback = typeof option.default === "string" ? option.default.slice(0, 200) : "";
      parsedOptions.push({
        key,
        label: optionLabel,
        ...(help ? { help } : {}),
        env,
        default: fallback,
      });
    }
    const screens = raw.screens ?? [];
    if (!Array.isArray(screens) || screens.length > MAX_SCREENS) {
      return { error: `${which} has up to ${MAX_SCREENS} screens.` };
    }
    const parsedScreens: ExternalScreenDef[] = [];
    for (const screen of screens as Record<string, unknown>[]) {
      const screenName =
        typeof screen?.name === "string" && NAME.test(screen.name) ? screen.name : null;
      const screenLabel = text(screen?.label, 60);
      const screenSummary = text(screen?.summary, 200);
      const path = typeof screen?.path === "string" ? screen.path : "";
      if (!screenName || !screenLabel || !screenSummary) {
        return { error: `${which} has a screen without a name, a label or a summary.` };
      }
      if (
        path.length > 200 ||
        !SCREEN_PATH.test(path) ||
        path
          .split("?")[0]
          .split("/")
          .some((part) => part === "." || part === "..")
      ) {
        return { error: `${which}'s screen ${screenName} needs a path under /screen.` };
      }
      if (parsedScreens.some((s) => s.name === screenName)) {
        return { error: `${which}'s screen ${screenName} is listed twice.` };
      }
      const input =
        screen.input === "touch"
          ? "touch"
          : screen.input === undefined || screen.input === "none"
            ? "none"
            : null;
      if (!input) return { error: `${which}'s screen ${screenName}: input is "touch" or "none".` };
      parsedScreens.push({
        name: screenName,
        label: screenLabel,
        summary: screenSummary,
        path,
        input,
      });
    }
    services.push({
      name,
      label,
      summary,
      version,
      bundle: bundle.toString(),
      sha256,
      size,
      api,
      boxes,
      needs: [...new Set(needs as ServiceNeed[])],
      permissions: [...new Set(permissions as Permission[])],
      options: parsedOptions,
      ...(parsedScreens.length ? { screens: parsedScreens } : {}),
    });
  }
  return { services };
}

/**
 * The team's external apps that run, from the platform's registry (empty when it can't say): one
 * a Gearbox operator switched off is left out, so its services drop off the team's boxes, and its
 * approvals are kept for when it's back on.
 */
export async function externalApps(env: Env, teamId: string): Promise<ExternalApp[]> {
  if (!env.PLATFORM) return [];
  const res = await env.PLATFORM.fetch(
    new Request(`http://platform/api/internal/teams/${encodeURIComponent(teamId)}/external-apps`),
  ).catch(() => null);
  if (!res?.ok) return [];
  const { apps } = (await res.json()) as { apps: ExternalApp[] };
  return apps.filter((app) => !app.switchedOff);
}

/** The request Gearbox makes to an app's server, with its gateway secret. */
export function serverRequest(
  app: ExternalApp,
  teamId: string,
  path: string,
  init: RequestInit = {},
): Request {
  // Typed through Headers' own constructor: the edge agent's typecheck reads this file with Bun's
  // types, whose HeadersInit isn't the Workers one.
  const headers = new Headers(init.headers as ConstructorParameters<typeof Headers>[0]);
  headers.set("X-Gearbox-Gateway", app.gatewaySecret);
  headers.set("X-Gearbox-Team", teamId);
  return new Request(new URL(path, app.serverUrl).toString(), {
    ...init,
    headers,
    redirect: "manual",
    signal: init.signal ?? AbortSignal.timeout(TIMEOUT_MS),
  });
}

/** Reads a body, refusing one bigger than `max` bytes. Null when it's too big. */
export async function readLimited(
  res: Response,
  max: number,
): Promise<Uint8Array<ArrayBuffer> | null> {
  if (Number(res.headers.get("Content-Length") ?? 0) > max) return null;
  const reader = res.body?.getReader();
  if (!reader) return new Uint8Array();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > max) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  const out = new Uint8Array(new ArrayBuffer(total));
  let at = 0;
  for (const chunk of chunks) {
    out.set(chunk, at);
    at += chunk.byteLength;
  }
  return out;
}

/** Reads an app's list from its server. */
async function readList(app: ExternalApp, teamId: string) {
  try {
    const res = await fetch(serverRequest(app, teamId, LIST_PATH));
    if (res.status === 404) return { services: [] };
    if (!res.ok) return { error: `The app's server answered ${res.status}.` };
    const bytes = await readLimited(res, MAX_LIST_BYTES);
    if (!bytes) return { error: "The list is too big." };
    return parseServiceList(JSON.parse(new TextDecoder().decode(bytes)), app.serverUrl);
  } catch (err) {
    return {
      error:
        err instanceof SyntaxError ? "The list isn't JSON." : "The app's server didn't answer.",
    };
  }
}

/**
 * An app's services: the kept list while it's fresh (or `fresh` is false), else read again. A read
 * that fails keeps the services read before, with the reason.
 */
export async function appServices(
  env: Env,
  teamId: string,
  app: ExternalApp,
  { reread = false }: { reread?: boolean } = {},
): Promise<{ services: ExternalServiceDef[]; error: string | null; fetchedAt: number }> {
  const db = createEdgeDb(env.EDGE_DB);
  const kept = await db
    .select()
    .from(edgeExternalLists)
    .where(inTeam(edgeExternalLists, teamId, eq(edgeExternalLists.slug, app.slug)))
    .get();
  const keptServices = kept ? (JSON.parse(kept.services) as ExternalServiceDef[]) : [];
  if (kept && !reread && now() - kept.fetchedAt < LIST_SECONDS) {
    return { services: keptServices, error: kept.error, fetchedAt: kept.fetchedAt };
  }
  const read = await readList(app, teamId);
  const services = "services" in read ? read.services : keptServices;
  const error = "error" in read ? read.error : null;
  const at = now();
  await db
    .insert(edgeExternalLists)
    .values(
      withTeam(teamId, {
        slug: app.slug,
        services: JSON.stringify(services),
        error,
        fetchedAt: at,
      }),
    )
    .onConflictDoUpdate({
      target: [edgeExternalLists.teamId, edgeExternalLists.slug],
      set: { services: JSON.stringify(services), error, fetchedAt: at },
    });
  return { services, error, fetchedAt: at };
}

export type Approval = {
  permissions: Permission[];
  /** The service as last approved: what runs while a newer version waits. */
  approvedService: ExternalServiceDef | null;
  approvedByName: string;
  approvedAt: number;
};

export async function approvalOf(db: EdgeDb, teamId: string, id: string): Promise<Approval | null> {
  const row = await db
    .select()
    .from(edgeExternalApprovals)
    .where(inTeam(edgeExternalApprovals, teamId, eq(edgeExternalApprovals.service, id)))
    .get();
  if (!row) return null;
  return {
    permissions: JSON.parse(row.permissions) as Permission[],
    approvedService: row.approvedService
      ? (JSON.parse(row.approvedService) as ExternalServiceDef)
      : null,
    approvedByName: row.approvedByName,
    approvedAt: row.approvedAt,
  };
}

/** Whether every permission the service asks for is approved. */
export const approved = (def: ExternalServiceDef, approval: Approval | null) =>
  def.permissions.every((p) => approval?.permissions.includes(p));

/**
 * What runs on the team's boxes: the service as listed when its permissions are approved, else the
 * version approved before (waiting for an admin), else nothing.
 */
export function runnable(def: ExternalServiceDef, approval: Approval | null) {
  if (approved(def, approval)) return def;
  return approval?.approvedService && approved(approval.approvedService, approval)
    ? approval.approvedService
    : null;
}

/** Approves the permissions a service asks for now, and keeps this version as approved. */
export async function approve(
  db: EdgeDb,
  teamId: string,
  id: string,
  def: ExternalServiceDef,
  by: { id: string; displayName: string },
) {
  const at = now();
  const values = {
    permissions: JSON.stringify(def.permissions),
    approvedService: JSON.stringify(def),
    approvedBy: by.id,
    approvedByName: by.displayName,
    approvedAt: at,
  };
  await db
    .insert(edgeExternalApprovals)
    .values(withTeam(teamId, { service: id, ...values }))
    .onConflictDoUpdate({
      target: [edgeExternalApprovals.teamId, edgeExternalApprovals.service],
      set: values,
    });
}

/**
 * Keeps the version that runs as the approved one, once its permissions are approved (a new
 * version asking for nothing new), so it's the one that runs if a later one waits.
 */
export async function keepApproved(
  db: EdgeDb,
  teamId: string,
  id: string,
  def: ExternalServiceDef,
  approval: Approval | null,
) {
  if (!approval || !approved(def, approval)) return;
  if (
    approval.approvedService?.version === def.version &&
    approval.approvedService.sha256 === def.sha256
  ) {
    return;
  }
  await db
    .update(edgeExternalApprovals)
    .set({ approvedService: JSON.stringify(def) })
    .where(inTeam(edgeExternalApprovals, teamId, eq(edgeExternalApprovals.service, id)));
}

/** Forgets an app's services on the team's boxes: which boxes ran them, approvals, its list. */
export async function forgetApp(db: EdgeDb, teamId: string, slug: string) {
  const prefix = `external:${slug}:%`;
  const boxes = await db
    .select({ boxId: edgeServiceBoxes.boxId })
    .from(edgeServiceBoxes)
    .where(inTeam(edgeServiceBoxes, teamId, like(edgeServiceBoxes.service, prefix)))
    .all();
  await db.batch([
    db
      .delete(edgeServiceBoxes)
      .where(inTeam(edgeServiceBoxes, teamId, like(edgeServiceBoxes.service, prefix))),
    db
      .delete(edgeExternalApprovals)
      .where(inTeam(edgeExternalApprovals, teamId, like(edgeExternalApprovals.service, prefix))),
    db
      .delete(edgeExternalLists)
      .where(inTeam(edgeExternalLists, teamId, and(eq(edgeExternalLists.slug, slug)))),
  ]);
  return boxes.map((b) => b.boxId);
}
