// SPDX-License-Identifier: AGPL-3.0-only
import { decryptSecret, encryptSecret, inTeam, withTeam } from "@g3/auth";
import { externalAppLabel, parseExternalAppLabel, site } from "@g3/site-config";
import { count, eq } from "drizzle-orm";
import { externalApps } from "./db/schema";
import { db, now } from "./lib";
import type { AppEnv } from "./types";

// A team's external apps (docs/roadmap/connections.md, C.2): apps the team runs on its own server,
// which members open at <slug>-external-<team>.<platform>. This is the registry: what the team's
// admins register (Portal's page and its routes are C.5) and what the gateway forwards to (C.3),
// through GET /internal/teams/:id/external-apps.

type Env = AppEnv["Bindings"];

/** What an external app may use through the platform API (C.6). */
export const EXTERNAL_APP_SCOPES = [
  "members:read",
  "chat:dm",
  "chat:post",
  "edge:shop:print",
  "edge:orders:lookup",
  "edge:own",
  "edge:boxes",
] as const;
export type ExternalAppScope = (typeof EXTERNAL_APP_SCOPES)[number];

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
  createdBy: string | null;
  createdAt: number;
  updatedAt: number;
};

/** What the gateway needs to forward to one (C.3), its secret included. */
export type ExternalAppRoute = Pick<ExternalApp, "slug" | "name" | "serverUrl" | "openTo"> & {
  gatewaySecret: string;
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
    return `Its address part must start with a letter and be up to ${MAX_SLUG} lowercase letters, digits and hyphens.`;
  }
  // The gateway must read the same team and slug back from the address, and it must be one DNS
  // label (63 characters).
  const label = externalAppLabel(teamId, slug);
  const back = parseExternalAppLabel(label);
  if (slug.includes("external") || back?.team !== teamId || back.slug !== slug) {
    return "Its address part can't contain “external”.";
  }
  if (label.length > 63) return "Its address part is too long.";
  return null;
}

/** Hosts a server address may never be: the platform's own, and the names of local networks. */
function reservedHost(host: string): boolean {
  const own = [site.platformDomain, site.staging.domain, site.domain, "gearbox.localhost"];
  if (own.some((domain) => host === domain || host.endsWith(`.${domain}`))) return true;
  if (!host.includes(".")) return true;
  return /\.(localhost|local|internal|lan|home\.arpa|arpa|test|invalid|example)$/.test(host);
}

/** An IPv4 or IPv6 address written as a host ("10.0.0.2", "[::1]"), in any form URL accepts. */
const isIpLiteral = (host: string) =>
  host.startsWith("[") || /^[0-9.]+$/.test(host) || /^0x[0-9a-f.x]+$/i.test(host);

/**
 * The server address as stored, or why it can't be one: https, a public name (never an IP
 * address, a local network's name or one of the platform's hosts), no user name or password, no
 * query. In local dev (`local`), http://localhost and 127.0.0.1 too, for a creator's own server.
 */
export function serverUrlOf(value: string, local: boolean): { url: string } | { error: string } {
  let url: URL;
  try {
    url = new URL(value.trim());
  } catch {
    return { error: "Enter the app's address, starting with https://." };
  }
  const host = url.hostname.toLowerCase();
  const localServer =
    local && url.protocol === "http:" && (host === "localhost" || host === "127.0.0.1");
  if (!localServer) {
    if (url.protocol !== "https:") return { error: "The app's address must start with https://." };
    if (isIpLiteral(host)) return { error: "Use the server's name, not its IP address." };
    if (reservedHost(host)) {
      return { error: "The app's address must be a public name of your own server." };
    }
  }
  if (url.username || url.password) {
    return { error: "The app's address can't hold a user name or password." };
  }
  if (url.search || url.hash) return { error: "The app's address can't have a ? or # part." };
  return { url: url.toString().replace(/\/$/, "") };
}

const text = (value: unknown) => (typeof value === "string" ? value.trim() : "");

function scopesOf(value: unknown): ExternalAppScope[] | null {
  if (value === undefined) return [];
  if (!Array.isArray(value)) return null;
  const known = new Set<string>(EXTERNAL_APP_SCOPES);
  if (!value.every((s) => typeof s === "string" && known.has(s))) return null;
  return EXTERNAL_APP_SCOPES.filter((s) => value.includes(s));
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

function shown(row: Row): ExternalApp {
  const { teamId: _team, gatewaySecret: _secret, scopes, ...rest } = row;
  return { ...rest, scopes: scopesOf(JSON.parse(scopes)) ?? [] };
}

/** The team's external apps, by name. */
export async function externalAppsOf(env: Env, teamId: string): Promise<ExternalApp[]> {
  const rows = await db(env).select().from(externalApps).where(inTeam(externalApps, teamId)).all();
  return rows.map(shown).sort((a, b) => a.name.localeCompare(b.name));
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
  const name = text(input.name);
  if (!name || name.length > MAX_NAME) {
    return { error: `Give it a name of up to ${MAX_NAME} characters.`, status: 400 };
  }
  const summary = text(input.summary);
  if (summary.length > MAX_SUMMARY) {
    return { error: `Its summary can be up to ${MAX_SUMMARY} characters.`, status: 400 };
  }
  const server = serverUrlOf(text(input.serverUrl), local(env));
  if ("error" in server) return { error: server.error, status: 400 };
  if (!OPEN_TO.includes(input.openTo as OpenTo)) {
    return { error: "Choose who can open it.", status: 400 };
  }
  const scopes = scopesOf(input.scopes);
  if (!scopes) return { error: "Choose what it may use from the list.", status: 400 };
  const chatChannel = text(input.chatChannel) || null;
  if (scopes.includes("chat:post") && !chatChannel) {
    return { error: "Choose the channel it may post to.", status: 400 };
  }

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
    name,
    summary,
    serverUrl: server.url,
    openTo: input.openTo as OpenTo,
    scopes: JSON.stringify(scopes),
    chatChannel: scopes.includes("chat:post") ? chatChannel : null,
    gatewaySecret: await encryptSecret(gatewaySecret, env.SECRETS_KEY),
    createdBy: userId,
    createdAt: at,
    updatedAt: at,
  });
  await db(env).insert(externalApps).values(row);
  return { app: shown(row), gatewaySecret };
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
    })),
  );
}
