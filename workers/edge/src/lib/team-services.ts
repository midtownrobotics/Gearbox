// SPDX-License-Identifier: AGPL-3.0-only
import type { AppServiceOption, ServiceNeed } from "@g3/auth";
import { createEdgeDb } from "../db";
import type { AppEnv } from "../types";
import {
  type Approval,
  type ExternalApp,
  type ExternalServiceDef,
  type Permission,
  appServices,
  approvalOf,
  approved,
  boxNameOf,
  externalApps,
  externalServiceId,
  parseExternalId,
  runnable,
} from "./external-services";
import { SERVICES } from "./services";

// Every service a team's boxes can run: the built-in apps' (their manifests, lib/services.ts) and
// the team's external apps' (lib/external-services.ts), in one shape, so choosing boxes, calls in
// and calls out treat them alike.

type Env = AppEnv["Bindings"];

/** What an external service has besides a built-in one's. */
export type ExternalPart = {
  app: ExternalApp;
  /** The service as its app lists it now. */
  listed: ExternalServiceDef;
  /** What runs on boxes: the listed version, the one approved before, or nothing. */
  runs: ExternalServiceDef | null;
  approval: Approval | null;
  /** Permissions the listed version asks for that aren't approved yet. */
  unapproved: Permission[];
  /** Why the app's list couldn't be read last time, if it couldn't. */
  listError: string | null;
};

export type TeamService = {
  /** `<app>:<name>`, or `external:<slug>:<name>`. */
  id: string;
  name: string;
  label: string;
  summary: string;
  /** Its name on the box: the bundle's. */
  bundle: string;
  boxes: "one" | "many";
  needs: ServiceNeed[];
  options: AppServiceOption[];
  /** Where admins choose its boxes: a page in its app, or null for an external app's. */
  page: string | null;
  /** Its app's slug ("shop"), or `external:<slug>`. */
  app: string;
  appName: string;
  external?: ExternalPart;
};

async function fromExternal(
  env: Env,
  teamId: string,
  app: ExternalApp,
  def: ExternalServiceDef,
  listError: string | null,
): Promise<TeamService> {
  const id = externalServiceId(app.slug, def.name);
  const approval = await approvalOf(createEdgeDb(env.EDGE_DB), teamId, id);
  return {
    id,
    name: def.name,
    label: def.label,
    summary: def.summary,
    bundle: await boxNameOf(id),
    boxes: def.boxes,
    needs: def.needs,
    options: def.options,
    page: null,
    app: `external:${app.slug}`,
    appName: app.name,
    external: {
      app,
      listed: def,
      runs: runnable(def, approval),
      approval,
      unapproved: approved(def, approval)
        ? []
        : def.permissions.filter((p) => !approval?.permissions.includes(p)),
      listError,
    },
  };
}

/** The team's external apps' services (one app's with `slug`). */
export async function externalTeamServices(
  env: Env,
  teamId: string,
  { slug, reread = false }: { slug?: string; reread?: boolean } = {},
): Promise<TeamService[]> {
  const apps = (await externalApps(env, teamId)).filter((a) => !slug || a.slug === slug);
  const lists = await Promise.all(apps.map((app) => appServices(env, teamId, app, { reread })));
  return Promise.all(
    apps.flatMap((app, i) =>
      lists[i].services.map((def) => fromExternal(env, teamId, app, def, lists[i].error)),
    ),
  );
}

/** A service by its id, for the team: a built-in app's, or one of its external apps'. */
export async function teamService(
  env: Env,
  teamId: string,
  id: string,
): Promise<TeamService | null> {
  const builtIn = SERVICES.get(id);
  if (builtIn) return { ...builtIn };
  const external = parseExternalId(id);
  if (!external) return null;
  const app = (await externalApps(env, teamId)).find((a) => a.slug === external.slug);
  if (!app) return null;
  const list = await appServices(env, teamId, app);
  const def = list.services.find((s) => s.name === external.name);
  return def ? fromExternal(env, teamId, app, def, list.error) : null;
}
