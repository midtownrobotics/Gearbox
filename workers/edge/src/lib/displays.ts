// SPDX-License-Identifier: AGPL-3.0-only
import { type AppScreen, type ServiceNeed, inTeam } from "@g3/auth";
import { type AppName, teamAppUrlVia } from "@g3/site-config";
import { eq } from "drizzle-orm";
import type { EdgeDb } from "../db";
import { edgeBoxDisplays } from "../db/schema";
import type { AppEnv } from "../types";
import { signInUrl } from "./display-sign-in";
import { MANIFESTS, SERVICES } from "./services";
import { externalTeamServices } from "./team-services";

// Screens on a box's displays (docs/roadmap/edge.md, E.12). Apps offer screens in their manifests
// (`screens`, AppScreen in @g3/auth); Edge adds two of its own: the box's status and a web address.
// An admin chooses each display's screen on the box's page in Portal (edge_box_displays,
// routes/displays.ts), and the box's agent asks what to show (GET /agent/displays) and draws it
// (devices/edge-agent/src/core/display.ts). A display without a choice is left alone.

export type CatalogScreen = {
  /**
   * `<app>:<name>`, Edge's own `edge:status` and `edge:url`, or an external app's service's
   * `external:<slug>:<service>:<name>`.
   */
  id: string;
  /** Its app's slug ("pit"), or `external:<slug>`. */
  app: string;
  appName: string;
  /**
   * For a service's screen: the service's label, what a box needs to run it, and (an external
   * one's) its name on the box.
   */
  service?: { label: string; needs: ServiceNeed[]; bundle?: string };
  label: string;
  summary: string;
  source: AppScreen["source"] | { kind: "status" } | { kind: "url" };
  session: AppScreen["session"];
  reads?: AppScreen["reads"];
  input: AppScreen["input"];
};

export const STATUS_SCREEN = "edge:status";
export const URL_SCREEN = "edge:url";

const BUILT_IN: CatalogScreen[] = [
  {
    id: STATUS_SCREEN,
    app: "edge",
    appName: "Edge",
    label: "Box status",
    summary: "The box's name, team, addresses and services.",
    source: { kind: "status" },
    session: "none",
    input: "none",
  },
  {
    id: URL_SCREEN,
    app: "edge",
    appName: "Edge",
    label: "A web address",
    summary: "Any website, or a page on your shop's network.",
    source: { kind: "url" },
    session: "none",
    input: "touch",
  },
];

/** A built-in service's screen's service: its label and what a box needs to run it. */
function serviceOf(m: (typeof MANIFESTS)[number], name: string): CatalogScreen["service"] {
  const service = m.services?.find((x) => x.name === name);
  return { label: service?.label ?? name, needs: service?.needs ?? [] };
}

export const SCREENS: ReadonlyMap<string, CatalogScreen> = new Map(
  [
    ...BUILT_IN,
    ...MANIFESTS.flatMap((m) =>
      (m.screens ?? []).map(
        (s): CatalogScreen => ({
          ...s,
          id: `${m.slug}:${s.name}`,
          app: m.slug,
          appName: m.name,
          ...(s.source.kind === "service" ? { service: serviceOf(m, s.source.service) } : {}),
        }),
      ),
    ),
  ].map((s) => [s.id, s]),
);

export const ROTATIONS = [0, 90, 180, 270] as const;
/** An output's or a touchscreen's name, as a box reports them. */
const OUTPUT = /^[A-Za-z0-9][A-Za-z0-9-]{0,31}$/;
const MAX_URL = 2000;
const MAX_TOUCH_NAME = 120;

export const isOutputName = (value: unknown): value is string =>
  typeof value === "string" && OUTPUT.test(value);

const hasControl = (text: string) =>
  [...text].some((ch) => ch.charCodeAt(0) < 0x20 || ch.charCodeAt(0) === 0x7f);

/** A web address a display may show: http or https, plain text, or null. */
export function displayUrl(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > MAX_URL || hasControl(trimmed)) return null;
  try {
    const url = new URL(trimmed);
    if (url.protocol !== "https:" && url.protocol !== "http:") return null;
    return url.href;
  } catch {
    return null;
  }
}

/** A touchscreen's name as the box reported it, or null for none. */
export function touchscreenName(value: unknown): string | null | undefined {
  if (value === null || value === undefined || value === "") return null;
  if (typeof value !== "string" || value.length > MAX_TOUCH_NAME || hasControl(value)) {
    return undefined;
  }
  return value;
}

/** A box's displays as chosen. */
export function boxDisplays(db: EdgeDb, teamId: string, boxId: string) {
  return db
    .select()
    .from(edgeBoxDisplays)
    .where(inTeam(edgeBoxDisplays, teamId, eq(edgeBoxDisplays.boxId, boxId)))
    .orderBy(edgeBoxDisplays.output)
    .all();
}

/** What a display shows, as the box's agent takes it (devices/edge-agent/src/core/display.ts). */
export type AgentShow =
  | { kind: "url"; url: string }
  | { kind: "status" }
  | { kind: "service"; bundle: string; path: string };

export type AgentDisplay = {
  output: string;
  screen: string;
  label: string;
  rotation: number;
  touchscreen: string | null;
  input: "touch" | "none";
  show: AgentShow;
};

/**
 * One display's row as the box gets it, or null when its screen is gone (an app that dropped it).
 * An app's page is on the team's own address; a service's page is served on the box.
 */
export function agentDisplay(
  env: AppEnv["Bindings"],
  teamId: string,
  row: typeof edgeBoxDisplays.$inferSelect,
  screens: ReadonlyMap<string, CatalogScreen>,
): AgentDisplay | null {
  const screen = screens.get(row.screen);
  if (!screen) return null;
  const base = {
    output: row.output,
    screen: screen.id,
    label: screen.label,
    rotation: row.rotation,
    touchscreen: row.touchscreen,
    input: screen.input,
  };
  const source = screen.source;
  if (source.kind === "status") return { ...base, show: { kind: "status" } };
  if (source.kind === "url") {
    const url = displayUrl(row.url);
    return url ? { ...base, show: { kind: "url", url } } : null;
  }
  if (source.kind === "page") {
    // A screen that needs someone signed in opens through ID, which signs the display in first.
    if (screen.session === "display") {
      if (!row.signInToken) return null;
      const url = signInUrl(env, teamId, {
        boxId: row.boxId,
        output: row.output,
        token: row.signInToken,
      });
      return { ...base, show: { kind: "url", url } };
    }
    const path = source.path.startsWith("/") ? source.path : `/${source.path}`;
    return {
      ...base,
      show: {
        kind: "url",
        url: `${teamAppUrlVia(env.LOCAL_GATEWAY_URL, teamId, screen.app as AppName)}${path}`,
      },
    };
  }
  const bundle = screen.service?.bundle ?? SERVICES.get(`${screen.app}:${source.service}`)?.bundle;
  if (!bundle) return null;
  return { ...base, show: { kind: "service", bundle, path: source.path } };
}

/**
 * Every screen the team can show: the built-in ones, and those of the services its external apps
 * run (the version that runs on boxes: an unapproved one has none yet).
 */
export async function teamScreens(
  env: AppEnv["Bindings"],
  teamId: string,
): Promise<ReadonlyMap<string, CatalogScreen>> {
  const external = await externalTeamServices(env, teamId).catch(() => []);
  const screens = new Map(SCREENS);
  for (const service of external) {
    const runs = service.external?.runs;
    for (const screen of runs?.screens ?? []) {
      const id = `${service.id}:${screen.name}`;
      screens.set(id, {
        id,
        app: service.app,
        appName: service.appName,
        label: screen.label,
        summary: screen.summary,
        service: { label: service.label, needs: runs?.needs ?? [], bundle: service.bundle },
        source: { kind: "service", service: service.name, path: screen.path },
        session: "none",
        input: screen.input,
      });
    }
  }
  return screens;
}
