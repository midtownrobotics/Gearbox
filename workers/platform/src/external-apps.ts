// SPDX-License-Identifier: AGPL-3.0-only
import { decryptSecret, encryptSecret, inTeam, requireAdmin, withTeam } from "@g3/auth";
import {
  EXTERNAL_APP_SCOPES,
  type ExternalAppScope,
  demoTeamId,
  externalAppLabel,
  externalAppOriginVia,
  externalServerUrl,
  idOriginVia,
  parseExternalAppLabel,
} from "@g3/site-config";
import { count, eq } from "drizzle-orm";
import { Hono } from "hono";
import { externalApps, teamAuditLog } from "./db/schema";
import { db, g3id, now, tellAdmins } from "./lib";
import type { AppEnv } from "./types";

// A team's external apps (docs/roadmap/connections.md, C.2 and C.5): apps the team runs on its own
// server, which members open at <slug>-external-<team>.<platform>. This is the registry: what the
// team's admins register on Portal's Apps page (externalAppsRouter, /team/external-apps), what the
// gateway forwards to (C.3, GET /internal/teams/:id/external-apps) and what the team's home and
// menu list (`openableExternalApps`). Each app has a client in G3ID, which signs members in to it
// and gives it its tokens, made, changed and deleted with it here (`/internal/teams/:id/app-clients`);
// its client secret and the gateway secret are shown to the admin once.

type Env = AppEnv["Bindings"];

/** What an external app may use through the platform API (C.6). */
const SCOPES = Object.keys(EXTERNAL_APP_SCOPES) as ExternalAppScope[];

export const OPEN_TO = ["everyone", "mentors", "admins"] as const;
export type OpenTo = (typeof OPEN_TO)[number];

/** How many external apps a team may have. */
export const MAX_EXTERNAL_APPS = 10;
const MAX_SLUG = 30;
const MAX_NAME = 40;
const MAX_SUMMARY = 140;

/** An external app as the team's admins see it: never its gateway secret. */
export type ExternalApp = {
  slug: string;
  name: string;
  summary: string;
  serverUrl: string;
  openTo: OpenTo;
  scopes: ExternalAppScope[];
  chatChannel: string | null;
  /** Its sign-in client's id in G3ID (null: not made yet). */
  clientId: string | null;
  /** Where members open it. */
  url: string;
  /** Switched off by a Gearbox operator (C.9): when, and why. Only an operator switches it on. */
  switchedOff: { at: number; reason: string } | null;
  createdBy: string | null;
  createdAt: number;
  updatedAt: number;
};

/** What the gateway needs to forward to one (C.3), its secret included. */
export type ExternalAppRoute = Pick<ExternalApp, "slug" | "name" | "serverUrl" | "openTo"> & {
  gatewaySecret: string;
  /** Switched off by an operator: the gateway says so, and Edge leaves its services out. */
  switchedOff: boolean;
};

export type NewExternalApp = {
  slug: unknown;
  name: unknown;
  summary?: unknown;
  serverUrl: unknown;
  openTo: unknown;
  scopes?: unknown;
  chatChannel?: unknown;
};

/** Why a slug can't be the team's app's, or null when it can. */
export function slugProblem(teamId: string, slug: string): string | null {
  if (!/^[a-z][a-z0-9-]*$/.test(slug) || slug.endsWith("-") || slug.length > MAX_SLUG) {
    return `Its web address must start with a letter and be up to ${MAX_SLUG} lowercase letters, digits and hyphens.`;
  }
  // The gateway must read the same team and slug back from the address, and it must be one DNS
  // label (63 characters).
  const label = externalAppLabel(teamId, slug);
  const back = parseExternalAppLabel(label);
  if (slug.includes("external") || back?.team !== teamId || back.slug !== slug) {
    return "Its web address can't contain “external”.";
  }
  if (label.length > 63) return "Its web address is too long.";
  return null;
}

const text = (value: unknown) => (typeof value === "string" ? value.trim() : "");

function scopesOf(value: unknown): ExternalAppScope[] | null {
  if (value === undefined) return [];
  if (!Array.isArray(value)) return null;
  const known = new Set<string>(SCOPES);
  if (!value.every((s) => typeof s === "string" && known.has(s))) return null;
  return SCOPES.filter((s) => value.includes(s));
}

/** A new gateway secret: 32 random bytes, base64url. */
function newGatewaySecret(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  return btoa(String.fromCharCode(...bytes))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

const local = (env: Env) => Boolean(env.LOCAL_GATEWAY_URL);

type Row = typeof externalApps.$inferSelect;

/** Where members open the team's app: its own address (through the dev gateway in local dev). */
export const externalAppUrl = (env: Env, teamId: string, slug: string) =>
  `${externalAppOriginVia(env.LOCAL_GATEWAY_URL || undefined, teamId, slug)}/`;

function shown(env: Env, row: Row): ExternalApp {
  const { teamId, gatewaySecret: _secret, scopes, switchedOffAt, switchedOffReason, ...rest } = row;
  return {
    ...rest,
    scopes: scopesOf(JSON.parse(scopes)) ?? [],
    url: externalAppUrl(env, teamId, row.slug),
    switchedOff:
      switchedOffAt === null ? null : { at: switchedOffAt, reason: switchedOffReason ?? "" },
  };
}

/** The team's external apps, by name. */
export async function externalAppsOf(env: Env, teamId: string): Promise<ExternalApp[]> {
  const rows = await db(env).select().from(externalApps).where(inTeam(externalApps, teamId)).all();
  return rows.map((row) => shown(env, row)).sort((a, b) => a.name.localeCompare(b.name));
}

type Settings = Pick<
  ExternalApp,
  "name" | "summary" | "serverUrl" | "openTo" | "scopes" | "chatChannel"
>;

/** Checks what an admin entered for an app (all but its address part), or says what's wrong. */
function settingsOf(env: Env, input: NewExternalApp): Settings | { error: string } {
  const name = text(input.name);
  if (!name || name.length > MAX_NAME) {
    return { error: `Give it a name of up to ${MAX_NAME} characters.` };
  }
  const summary = text(input.summary);
  if (summary.length > MAX_SUMMARY) {
    return { error: `Its summary can be up to ${MAX_SUMMARY} characters.` };
  }
  const server = externalServerUrl(text(input.serverUrl), local(env));
  if ("error" in server) return { error: server.error };
  if (!OPEN_TO.includes(input.openTo as OpenTo)) return { error: "Choose who can open it." };
  const scopes = scopesOf(input.scopes);
  if (!scopes) return { error: "Choose what it may use from the list." };
  const chatChannel = text(input.chatChannel) || null;
  if (scopes.includes("chat:post") && !chatChannel) {
    return { error: "Choose the channel it may post to." };
  }
  return {
    name,
    summary,
    serverUrl: server.url,
    openTo: input.openTo as OpenTo,
    scopes,
    chatChannel: scopes.includes("chat:post") ? chatChannel : null,
  };
}

/**
 * Registers one of the team's external apps. Answers it with its gateway secret, which is shown
 * to the admin this once, or why it can't be registered.
 */
export async function addExternalApp(
  env: Env,
  teamId: string,
  input: NewExternalApp,
  userId: string | null,
): Promise<{ app: ExternalApp; gatewaySecret: string } | { error: string; status: 400 | 409 }> {
  const slug = text(input.slug).toLowerCase();
  const slugError = slugProblem(teamId, slug);
  if (slugError) return { error: slugError, status: 400 };
  const settings = settingsOf(env, input);
  if ("error" in settings) return { error: settings.error, status: 400 };

  const { n } = (await db(env)
    .select({ n: count() })
    .from(externalApps)
    .where(inTeam(externalApps, teamId))
    .get()) ?? { n: 0 };
  if (n >= MAX_EXTERNAL_APPS) {
    return { error: `A team can have up to ${MAX_EXTERNAL_APPS} external apps.`, status: 409 };
  }
  const taken = await db(env)
    .select({ slug: externalApps.slug })
    .from(externalApps)
    .where(inTeam(externalApps, teamId, eq(externalApps.slug, slug)))
    .get();
  if (taken) return { error: "Your team already has an app at that address.", status: 409 };

  const gatewaySecret = newGatewaySecret();
  const at = now();
  const row = withTeam(teamId, {
    slug,
    ...settings,
    scopes: JSON.stringify(settings.scopes),
    gatewaySecret: await encryptSecret(gatewaySecret, env.SECRETS_KEY),
    clientId: null,
    switchedOffAt: null,
    switchedOffReason: null,
    createdBy: userId,
    createdAt: at,
    updatedAt: at,
  });
  await db(env).insert(externalApps).values(row);
  return { app: shown(env, row), gatewaySecret };
}

/** Changes one of the team's apps (never its address part); null: no such app. */
export async function updateExternalApp(
  env: Env,
  teamId: string,
  slug: string,
  input: NewExternalApp,
): Promise<{ app: ExternalApp; changed: string[] } | { error: string; status: 400 } | null> {
  const before = await db(env)
    .select()
    .from(externalApps)
    .where(inTeam(externalApps, teamId, eq(externalApps.slug, slug)))
    .get();
  if (!before) return null;
  const settings = settingsOf(env, input);
  if ("error" in settings) return { error: settings.error, status: 400 };
  const labels: [keyof Settings, string][] = [
    ["name", "Name"],
    ["summary", "Summary"],
    ["serverUrl", "Server address"],
    ["openTo", "Who can open it"],
    ["scopes", "What it may use"],
    ["chatChannel", "Channel"],
  ];
  const old = shown(env, before);
  const changed = labels
    .filter(([key]) => JSON.stringify(old[key]) !== JSON.stringify(settings[key]))
    .map(([, label]) => label);
  const [row] = await db(env)
    .update(externalApps)
    .set({ ...settings, scopes: JSON.stringify(settings.scopes), updatedAt: now() })
    .where(inTeam(externalApps, teamId, eq(externalApps.slug, slug)))
    .returning();
  return { app: shown(env, row), changed };
}

/** A new gateway secret for one of the team's apps, shown this once; null: no such app. */
export async function rotateGatewaySecret(
  env: Env,
  teamId: string,
  slug: string,
): Promise<string | null> {
  const gatewaySecret = newGatewaySecret();
  const updated = await db(env)
    .update(externalApps)
    .set({
      gatewaySecret: await encryptSecret(gatewaySecret, env.SECRETS_KEY),
      updatedAt: now(),
    })
    .where(inTeam(externalApps, teamId, eq(externalApps.slug, slug)))
    .returning({ slug: externalApps.slug });
  return updated.length ? gatewaySecret : null;
}

/** Removes one of the team's apps: false when it has none by that slug. */
export async function removeExternalApp(env: Env, teamId: string, slug: string): Promise<boolean> {
  const removed = await db(env)
    .delete(externalApps)
    .where(inTeam(externalApps, teamId, eq(externalApps.slug, slug)))
    .returning({ slug: externalApps.slug });
  return removed.length > 0;
}

/** The team's external apps as the gateway forwards to them, secrets decrypted. */
export async function externalAppRoutes(env: Env, teamId: string): Promise<ExternalAppRoute[]> {
  const rows = await db(env).select().from(externalApps).where(inTeam(externalApps, teamId)).all();
  return Promise.all(
    rows.map(async (row) => ({
      slug: row.slug,
      name: row.name,
      serverUrl: row.serverUrl,
      openTo: row.openTo,
      gatewaySecret: await decryptSecret(row.gatewaySecret, env.SECRETS_KEY),
      switchedOff: row.switchedOffAt !== null,
    })),
  );
}

/** Who may open an app, by role: what the team's home and menu list for a member. */
const canOpen = (openTo: OpenTo, role: { isAdmin: boolean; isMentor: boolean }) =>
  openTo === "everyone" || role.isAdmin || (openTo === "mentors" && role.isMentor);

/**
 * The team's external apps this member can open, for the team's home and the All Apps menu: none
 * an operator switched off.
 */
export async function openableExternalApps(
  env: Env,
  teamId: string,
  role: { isAdmin: boolean; isMentor: boolean },
): Promise<{ slug: string; name: string; summary: string; url: string }[]> {
  return (await externalAppsOf(env, teamId))
    .filter((app) => !app.switchedOff && canOpen(app.openTo, role))
    .map(({ slug, name, summary, url }) => ({ slug, name, summary, url }));
}

/**
 * A Gearbox operator switches one of the team's apps off (C.9), with their reason, or back on:
 * its sign-in client first (so a failure changes nothing here), then the registry, which the
 * gateway and Edge read. Null: no such app; an error: G3ID didn't answer.
 */
export async function switchExternalApp(
  env: Env,
  teamId: string,
  slug: string,
  off: boolean,
  reason: string,
): Promise<ExternalApp | { error: string } | null> {
  const app = (await externalAppsOf(env, teamId)).find((a) => a.slug === slug);
  if (!app) return null;
  if (app.clientId) {
    const res = await g3id(
      env,
      `/teams/${encodeURIComponent(teamId)}/app-clients/${encodeURIComponent(app.clientId)}/switch`,
      { method: "POST", body: { off } },
    ).catch(() => null);
    if (!res?.ok && res?.status !== 404) {
      return { error: "Couldn't switch its sign-in. Try again." };
    }
  }
  const [row] = await db(env)
    .update(externalApps)
    .set(
      off
        ? { switchedOffAt: now(), switchedOffReason: reason, updatedAt: now() }
        : { switchedOffAt: null, switchedOffReason: null, updatedAt: now() },
    )
    .where(inTeam(externalApps, teamId, eq(externalApps.slug, slug)))
    .returning();
  return shown(env, row);
}

// ---- The app's sign-in client in G3ID (C.4) ----

/** Makes or updates the app's client; the client secret only when it's new. */
async function saveClient(
  env: Env,
  teamId: string,
  app: Pick<ExternalApp, "slug" | "name" | "openTo" | "scopes" | "chatChannel">,
): Promise<{ clientId: string; clientSecret?: string } | null> {
  const res = await g3id(env, `/teams/${encodeURIComponent(teamId)}/app-clients`, {
    method: "PUT",
    body: {
      slug: app.slug,
      name: app.name,
      openTo: app.openTo,
      scopes: app.scopes,
      chatChannel: app.chatChannel,
    },
  });
  if (!res.ok) {
    console.error(
      "[external-apps] saving the client",
      res.status,
      await res.text().catch(() => ""),
    );
    return null;
  }
  return (await res.json()) as { clientId: string; clientSecret?: string };
}

/** Deletes the app's client, and with it everything members gave it. */
async function deleteClient(env: Env, teamId: string, clientId: string): Promise<boolean> {
  const res = await g3id(
    env,
    `/teams/${encodeURIComponent(teamId)}/app-clients/${encodeURIComponent(clientId)}`,
    { method: "DELETE" },
  );
  return res.ok || res.status === 404;
}

/** Stops the app's own services on the team's boxes and forgets their approvals (C.8). */
async function forgetBoxServices(env: Env, teamId: string, slug: string): Promise<boolean> {
  const res = await env.EDGE.fetch(
    new Request(
      `http://edge/api/internal/teams/${encodeURIComponent(teamId)}/external/${encodeURIComponent(slug)}`,
      { method: "DELETE" },
    ),
  ).catch(() => null);
  return Boolean(res?.ok);
}

/** A line in the team's log: an app's name and what changed (never a secret's value). */
async function logChange(
  env: Env,
  teamId: string,
  userId: string,
  name: string,
  changed: string[],
) {
  await db(env)
    .insert(teamAuditLog)
    .values({
      id: crypto.randomUUID(),
      teamId,
      userId,
      action: "settings_changed",
      app: "portal",
      details: JSON.stringify({ what: `External app ${name}`, changed }),
      createdAt: now(),
    });
}

const SECRET_KINDS = { client: "Client secret", gateway: "Gateway secret" } as const;

/**
 * The team's admins manage its external apps (Portal's Apps page), at /team/external-apps. Adding
 * one makes its client in G3ID; the client and gateway secrets are answered once, when made or
 * replaced. Every change goes in the team's log and to the team's admins on chat.
 */
export const externalAppsRouter = new Hono<AppEnv>()
  .use("*", requireAdmin)
  // With the platform API's address, which the app's server is given (G3ID's).
  .get("/", async (c) =>
    c.json({
      apps: await externalAppsOf(c.env, c.get("teamId")),
      apiUrl: `${idOriginVia(c.env.LOCAL_GATEWAY_URL || undefined)}/api/connect`,
      max: MAX_EXTERNAL_APPS,
    }),
  )
  .post("/", async (c) => {
    const teamId = c.get("teamId");
    if (teamId === demoTeamId) return c.json({ error: "The demo can't add apps." }, 403);
    const input = (await c.req.json().catch(() => null)) as NewExternalApp | null;
    if (!input) return c.json({ error: "Fill in the app's details." }, 400);
    const added = await addExternalApp(c.env, teamId, input, c.get("userId"));
    if ("error" in added) return c.json({ error: added.error }, added.status);
    const client = await saveClient(c.env, teamId, added.app);
    if (!client?.clientSecret) {
      await removeExternalApp(c.env, teamId, added.app.slug);
      return c.json({ error: "Couldn't set up the app's sign-in. Try again." }, 502);
    }
    await db(c.env)
      .update(externalApps)
      .set({ clientId: client.clientId })
      .where(inTeam(externalApps, teamId, eq(externalApps.slug, added.app.slug)));
    await logChange(c.env, teamId, c.get("userId"), added.app.name, ["Added"]);
    await tellAdmins(
      c.env,
      teamId,
      `${c.get("userDisplayName")} added the external app **${added.app.name}** at ${added.app.url}`,
    );
    return c.json({
      app: { ...added.app, clientId: client.clientId },
      clientSecret: client.clientSecret,
      gatewaySecret: added.gatewaySecret,
    });
  })
  .put("/:slug", async (c) => {
    const teamId = c.get("teamId");
    const input = (await c.req.json().catch(() => null)) as NewExternalApp | null;
    if (!input) return c.json({ error: "Fill in the app's details." }, 400);
    const updated = await updateExternalApp(c.env, teamId, c.req.param("slug"), input);
    if (!updated) return c.json({ error: "No such app." }, 404);
    if ("error" in updated) return c.json({ error: updated.error }, updated.status);
    // Its name, who can open it and what it may use are its client's too.
    const client = await saveClient(c.env, teamId, updated.app);
    if (!client)
      return c.json({ error: "Saved, but its sign-in wasn't updated. Save again." }, 502);
    if (updated.changed.length > 0) {
      await logChange(c.env, teamId, c.get("userId"), updated.app.name, updated.changed);
    }
    return c.json({ app: updated.app });
  })
  // A new client or gateway secret, answered this once; the old one stops working.
  .post("/:slug/secrets/:kind", async (c) => {
    const teamId = c.get("teamId");
    const kind = c.req.param("kind");
    if (kind !== "client" && kind !== "gateway") return c.json({ error: "No such secret." }, 404);
    const app = (await externalAppsOf(c.env, teamId)).find((a) => a.slug === c.req.param("slug"));
    if (!app) return c.json({ error: "No such app." }, 404);
    let secret: string | null;
    if (kind === "gateway") {
      secret = await rotateGatewaySecret(c.env, teamId, app.slug);
    } else {
      if (!app.clientId) return c.json({ error: "No such app." }, 404);
      const res = await g3id(
        c.env,
        `/teams/${encodeURIComponent(teamId)}/app-clients/${encodeURIComponent(app.clientId)}/secret`,
        { method: "POST" },
      );
      secret = res.ok ? ((await res.json()) as { clientSecret: string }).clientSecret : null;
    }
    if (!secret) return c.json({ error: "Couldn't make a new secret. Try again." }, 502);
    await logChange(c.env, teamId, c.get("userId"), app.name, [SECRET_KINDS[kind]]);
    await tellAdmins(
      c.env,
      teamId,
      `${c.get("userDisplayName")} replaced the ${SECRET_KINDS[kind].toLowerCase()} of the external app **${app.name}**. The old one no longer works.`,
    );
    return c.json({ secret });
  })
  // Removes the app: nobody can open or sign in to it, and members' sign-ins to it are forgotten.
  .delete("/:slug", async (c) => {
    const teamId = c.get("teamId");
    const app = (await externalAppsOf(c.env, teamId)).find((a) => a.slug === c.req.param("slug"));
    if (!app) return c.json({ error: "No such app." }, 404);
    if (app.clientId && !(await deleteClient(c.env, teamId, app.clientId))) {
      return c.json({ error: "Couldn't remove its sign-in. Try again." }, 502);
    }
    if (!(await forgetBoxServices(c.env, teamId, app.slug))) {
      return c.json({ error: "Couldn't stop its services on your boxes. Try again." }, 502);
    }
    await removeExternalApp(c.env, teamId, app.slug);
    await logChange(c.env, teamId, c.get("userId"), app.name, ["Removed"]);
    await tellAdmins(
      c.env,
      teamId,
      `${c.get("userDisplayName")} removed the external app **${app.name}**.`,
    );
    return c.json({ ok: true });
  });
