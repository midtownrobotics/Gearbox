// SPDX-License-Identifier: AGPL-3.0-only
import { EXTERNAL_APP_SCOPES, type ExternalAppScope, externalAppOriginVia } from "@g3/site-config";
import { and, eq, lt } from "drizzle-orm";
import type { Context } from "hono";
import { createDb } from "../db";
import {
  appClients,
  appGrants,
  appSessions,
  appSignInCodes,
  appTokens,
  coreUsers,
} from "../db/schema";
import type { AppEnv } from "../types";
import { sessionIdOf } from "./cookie";

// Signing members in to a team's external apps (docs/roadmap/connections.md, "Sign-in through the
// gateway"). Nobody reaches an app's address without a session for it: the gateway sends the
// browser to ID's /external page on the team's own address, where the member's Gearbox session is,
// which asks them once what the app gets, then sends a one-minute code back to the app's address.
// The gateway trades it here for a session of that app alone (its host-only cookie), and on each
// request asks who the session is, getting the member and a short-lived token for the platform API
// to hand to the app's server. Only an active member of the app's team it's open to gets in, never
// from a kiosk. The app's server can also get a token of its own (client credentials). Codes,
// sessions, tokens and client secrets are kept only as their SHA-256.

type Env = AppEnv["Bindings"];

/** How long a code, a member's token, the app's own token and a session last (seconds). */
export const CODE_SECONDS = 60;
export const MEMBER_TOKEN_SECONDS = 15 * 60;
export const APP_TOKEN_SECONDS = 60 * 60;
export const SESSION_SECONDS = 30 * 24 * 60 * 60;

const now = () => Math.floor(Date.now() / 1000);

function base64url(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

/** A random value: codes, sessions, tokens, client ids and secrets. */
export const randomToken = (bytes = 32) => base64url(crypto.getRandomValues(new Uint8Array(bytes)));

/** SHA-256 as base64url: how codes, sessions, tokens and secrets are stored. */
export async function sha256(text: string): Promise<string> {
  return base64url(
    new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text))),
  );
}

/** Compares two strings in time that doesn't depend on where they differ. */
function sameText(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

/** Where a path on the app's own address may go: only one of its own, never another site. */
export const appPath = (to: string | null | undefined): string =>
  to?.startsWith("/") && !/^\/[/\\]/.test(to) && !/[\r\n]/.test(to) ? to : "/";

// ---- Clients ----

export type AppClient = typeof appClients.$inferSelect;
type OpenTo = AppClient["openTo"];

/** The Gearbox scopes the team's admin gave the app, in a fixed order. */
export const scopesOf = (client: AppClient): ExternalAppScope[] => {
  const chosen = JSON.parse(client.scopes) as string[];
  return (Object.keys(EXTERNAL_APP_SCOPES) as ExternalAppScope[]).filter((s) => chosen.includes(s));
};

/** A client that works: none for one a Gearbox operator switched off. */
export async function clientById(env: Env, id: string): Promise<AppClient | null> {
  if (!id) return null;
  const client = await createDb(env.DB)
    .select()
    .from(appClients)
    .where(eq(appClients.id, id))
    .get();
  return client && client.switchedOffAt === null ? client : null;
}

/** The team's app at that address, if it works. */
export async function clientOfTeam(
  env: Env,
  teamId: string,
  slug: string,
): Promise<AppClient | null> {
  if (!slug) return null;
  const client = await createDb(env.DB)
    .select()
    .from(appClients)
    .where(and(eq(appClients.teamId, teamId), eq(appClients.slug, slug)))
    .get();
  return client && client.switchedOffAt === null ? client : null;
}

export type ClientSettings = {
  slug: string;
  name: string;
  openTo: OpenTo;
  scopes: ExternalAppScope[];
  /** The channel its `chat:post` posts in. */
  chatChannel: string | null;
};

/** Checks what the platform sends for a client; null when it's wrong. */
export function clientSettingsOf(body: Record<string, unknown> | null): ClientSettings | null {
  const slug = typeof body?.slug === "string" ? body.slug : "";
  const name = typeof body?.name === "string" ? body.name.trim() : "";
  const openTo = body?.openTo;
  const scopes = Array.isArray(body?.scopes) ? body.scopes : [];
  if (!/^[a-z][a-z0-9-]{0,29}$/.test(slug) || !name || name.length > 40) return null;
  if (openTo !== "everyone" && openTo !== "mentors" && openTo !== "admins") return null;
  if (!scopes.every((s) => typeof s === "string" && s in EXTERNAL_APP_SCOPES)) return null;
  const chatChannel =
    typeof body?.chatChannel === "string" && body.chatChannel.trim()
      ? body.chatChannel.trim()
      : null;
  return { slug, name, openTo, scopes: scopes as ExternalAppScope[], chatChannel };
}

/**
 * Makes the team's app's client, or updates it (the same slug): its id, and its secret when it's
 * new (shown once: only its hash is kept). Members are asked again once it's given more scopes.
 */
export async function saveClient(
  env: Env,
  teamId: string,
  settings: ClientSettings,
): Promise<{ clientId: string; clientSecret?: string }> {
  const db = createDb(env.DB);
  const at = now();
  const existing = await db
    .select({ id: appClients.id })
    .from(appClients)
    .where(and(eq(appClients.teamId, teamId), eq(appClients.slug, settings.slug)))
    .get();
  const values = {
    name: settings.name,
    openTo: settings.openTo,
    scopes: JSON.stringify(settings.scopes),
    chatChannel: settings.scopes.includes("chat:post") ? settings.chatChannel : null,
    updatedAt: at,
  };
  if (existing) {
    await db.update(appClients).set(values).where(eq(appClients.id, existing.id));
    return { clientId: existing.id };
  }
  const clientId = `gbx_${randomToken(16)}`;
  const clientSecret = randomToken();
  await db.insert(appClients).values({
    id: clientId,
    teamId,
    slug: settings.slug,
    secretHash: await sha256(clientSecret),
    createdAt: at,
    ...values,
  });
  return { clientId, clientSecret };
}

/** A new secret for the team's client (the old one stops working); null: no such client. */
export async function rotateClientSecret(
  env: Env,
  teamId: string,
  clientId: string,
): Promise<string | null> {
  const clientSecret = randomToken();
  const updated = await createDb(env.DB)
    .update(appClients)
    .set({ secretHash: await sha256(clientSecret), updatedAt: now() })
    .where(and(eq(appClients.id, clientId), eq(appClients.teamId, teamId)))
    .returning({ id: appClients.id });
  return updated.length ? clientSecret : null;
}

/** Ends everything that lets someone use a client: its sessions, codes and tokens. */
function endClient(db: ReturnType<typeof createDb>, clientId: string) {
  return [
    db.delete(appTokens).where(eq(appTokens.clientId, clientId)),
    db.delete(appSessions).where(eq(appSessions.clientId, clientId)),
    db.delete(appSignInCodes).where(eq(appSignInCodes.clientId, clientId)),
  ] as const;
}

/** Deletes the team's client, and with it every grant, session, code and token it had. */
export async function deleteClient(env: Env, teamId: string, clientId: string): Promise<boolean> {
  const db = createDb(env.DB);
  const client = await db
    .select({ id: appClients.id })
    .from(appClients)
    .where(and(eq(appClients.id, clientId), eq(appClients.teamId, teamId)))
    .get();
  if (!client) return false;
  await db.batch([
    ...endClient(db, clientId),
    db.delete(appGrants).where(eq(appGrants.clientId, clientId)),
    db.delete(appClients).where(eq(appClients.id, clientId)),
  ]);
  return true;
}

/**
 * Switches the team's client off (a Gearbox operator's C.9): it signs nobody in, and its sessions,
 * codes and tokens are deleted; members' grants are kept for when it's back on. Or back on. False:
 * no such client.
 */
export async function switchClient(
  env: Env,
  teamId: string,
  clientId: string,
  off: boolean,
): Promise<boolean> {
  const db = createDb(env.DB);
  const where = and(eq(appClients.id, clientId), eq(appClients.teamId, teamId));
  const exists = await db.select({ id: appClients.id }).from(appClients).where(where).get();
  if (!exists) return false;
  const at = now();
  const set = db
    .update(appClients)
    .set({ switchedOffAt: off ? at : null, updatedAt: at })
    .where(where);
  if (!off) {
    await set;
    return true;
  }
  await db.batch([set, ...endClient(db, clientId)]);
  return true;
}

/** Whether a client's secret is right. */
export async function clientSecretMatches(client: AppClient, secret: string): Promise<boolean> {
  return sameText(await sha256(secret), client.secretHash);
}

// ---- Who's signing in ----

export type Member = {
  id: string;
  teamId: string;
  displayName: string;
  email: string | null;
  isAdmin: boolean;
  isMentor: boolean;
};

/** The signed-in member on this request, and whether it's a kiosk's PIN session; null signed out. */
export async function signedIn(
  c: Context<AppEnv>,
): Promise<{ member: Member | null; kiosk: boolean } | null> {
  const sessionId = await sessionIdOf(c);
  if (!sessionId) return null;
  const userId = await c.env.SESSIONS.get(`session:${sessionId}`);
  if (!userId) return null;
  const meta = await c.env.SESSIONS.get(`session:${sessionId}:meta`);
  let kiosk = false;
  try {
    // A kiosk's PIN session or a box's display: never one of an app's members.
    const type = meta ? (JSON.parse(meta) as { sessionType?: string }).sessionType : undefined;
    kiosk = type === "pin" || type === "display";
  } catch {
    // Not JSON: an ordinary session.
  }
  return { member: await activeMember(c.env, userId), kiosk };
}

/** An active member by id, or null. */
export async function activeMember(env: Env, userId: string): Promise<Member | null> {
  const user = await createDb(env.DB)
    .select({
      id: coreUsers.id,
      teamId: coreUsers.teamId,
      displayName: coreUsers.displayName,
      email: coreUsers.email,
      status: coreUsers.status,
      isAdmin: coreUsers.isAdmin,
      isMentor: coreUsers.isMentor,
    })
    .from(coreUsers)
    .where(eq(coreUsers.id, userId))
    .get();
  if (!user || user.status !== "active") return null;
  return {
    id: user.id,
    teamId: user.teamId,
    displayName: user.displayName ?? "",
    email: user.email,
    isAdmin: user.isAdmin === 1,
    isMentor: user.isMentor === 1,
  };
}

/** Why a member can't open the app, or null when they can. */
export function cantOpen(client: AppClient, member: Member): string | null {
  if (member.teamId !== client.teamId) return "This app is another team's.";
  if (client.openTo === "admins" && !member.isAdmin) return "Only your team's admins can use it.";
  if (client.openTo === "mentors" && !member.isAdmin && !member.isMentor) {
    return "Only your team's mentors and admins can use it.";
  }
  return null;
}

export const rolesOf = (member: Member) =>
  [member.isAdmin && "admin", member.isMentor && "mentor"].filter((r): r is string => !!r);

/** What the consent page shows the app will get. */
export function consentItems(scopes: readonly string[]): string[] {
  return [
    "Your name, email address, team and role",
    ...scopes
      .filter((s): s is ExternalAppScope => s in EXTERNAL_APP_SCOPES)
      .map((s) => EXTERNAL_APP_SCOPES[s]),
  ];
}

/** Whether the member already agreed to everything the app has now. */
export async function consented(env: Env, client: AppClient, userId: string): Promise<boolean> {
  const grant = await createDb(env.DB)
    .select({ scope: appGrants.scope })
    .from(appGrants)
    .where(and(eq(appGrants.clientId, client.id), eq(appGrants.userId, userId)))
    .get();
  if (!grant) return false;
  const had = new Set(grant.scope.split(" "));
  return scopesOf(client).every((s) => had.has(s));
}

/**
 * Records the member's yes to what the app has now, and makes the code that goes back to the app's
 * address (`/.well-known/gearbox/signed-in`, the gateway's), where it's traded for a session.
 */
export async function approve(
  env: Env,
  client: AppClient,
  member: Member,
  to: string,
): Promise<string> {
  const db = createDb(env.DB);
  const at = now();
  const code = randomToken();
  const scope = scopesOf(client).join(" ");
  await db.batch([
    db
      .insert(appGrants)
      .values({ clientId: client.id, userId: member.id, scope, grantedAt: at })
      .onConflictDoUpdate({
        target: [appGrants.clientId, appGrants.userId],
        set: { scope, grantedAt: at },
      }),
    // Old codes go as new ones are made.
    db
      .delete(appSignInCodes)
      .where(lt(appSignInCodes.expiresAt, at)),
    db.insert(appSignInCodes).values({
      codeHash: await sha256(code),
      clientId: client.id,
      userId: member.id,
      expiresAt: at + CODE_SECONDS,
    }),
  ]);
  const back = new URL(
    `${externalAppOriginVia(env.LOCAL_GATEWAY_URL || undefined, client.teamId, client.slug)}/.well-known/gearbox/signed-in`,
  );
  back.searchParams.set("code", code);
  back.searchParams.set("to", appPath(to));
  return back.toString();
}

/** Why a session can't be used (any reason: the gateway signs the member in again). */
export type SessionProblem = { error: string };

/** The member a session or code is for, if they may still open the app. */
async function stillAllowed(env: Env, client: AppClient, userId: string) {
  const member = await activeMember(env, userId);
  if (!member || cantOpen(client, member)) return null;
  return (await consented(env, client, member.id)) ? member : null;
}

/**
 * Trades the code from the app's address for a session there (the gateway's cookie): one use, a
 * minute, only for that team's app at that address, and the member must still be allowed.
 */
export async function openSession(
  env: Env,
  teamId: string,
  slug: string,
  code: string,
): Promise<{ session: string; maxAge: number } | SessionProblem> {
  const db = createDb(env.DB);
  const [row] = await db
    .delete(appSignInCodes)
    .where(eq(appSignInCodes.codeHash, await sha256(code)))
    .returning();
  if (!row || row.expiresAt < now()) return { error: "The code is wrong or has expired." };
  const client = await clientById(env, row.clientId);
  if (!client || client.teamId !== teamId || client.slug !== slug) {
    return { error: "The code is another app's." };
  }
  if (!(await stillAllowed(env, client, row.userId))) return { error: "Not allowed." };
  const at = now();
  const session = randomToken();
  await db.batch([
    db.delete(appSessions).where(lt(appSessions.expiresAt, at)),
    db.insert(appSessions).values({
      sessionHash: await sha256(session),
      clientId: client.id,
      userId: row.userId,
      teamId: client.teamId,
      createdAt: at,
      expiresAt: at + SESSION_SECONDS,
    }),
  ]);
  return { session, maxAge: SESSION_SECONDS };
}

/** Who a session is, as the gateway tells the app's server. */
export type SessionMember = { id: string; name: string; email: string | null; roles: string[] };

/**
 * Who a session on the app's address is, and a new member token (15 minutes) for the platform API
 * with what the app has. A problem when it's wrong, expired, or the member may no longer open the
 * app or hasn't agreed to what it has now.
 */
export async function checkSession(
  env: Env,
  teamId: string,
  slug: string,
  session: string,
): Promise<{ member: SessionMember; token: string; expiresIn: number } | SessionProblem> {
  const db = createDb(env.DB);
  const row = await db
    .select()
    .from(appSessions)
    .where(eq(appSessions.sessionHash, await sha256(session)))
    .get();
  if (!row || row.expiresAt < now()) return { error: "No such session." };
  const client = await clientById(env, row.clientId);
  if (!client || client.teamId !== teamId || client.slug !== slug) {
    return { error: "The session is another app's." };
  }
  const member = await stillAllowed(env, client, row.userId);
  if (!member) return { error: "Not allowed." };
  const at = now();
  const token = randomToken();
  await db.batch([
    db.delete(appTokens).where(lt(appTokens.expiresAt, at)),
    db.insert(appTokens).values({
      tokenHash: await sha256(token),
      clientId: client.id,
      userId: member.id,
      teamId: client.teamId,
      scope: scopesOf(client).join(" "),
      expiresAt: at + MEMBER_TOKEN_SECONDS,
      createdAt: at,
    }),
  ]);
  return {
    member: {
      id: member.id,
      name: member.displayName,
      email: member.email,
      roles: rolesOf(member),
    },
    token,
    expiresIn: MEMBER_TOKEN_SECONDS,
  };
}

// ---- Tokens ----

/**
 * An app token (client credentials): acts as the app itself, with every Gearbox scope the team's
 * admin gave it, or those of them asked for. No refresh token: the app asks again.
 */
export async function appToken(
  env: Env,
  client: AppClient,
  asked: string,
): Promise<{ access_token: string; token_type: "Bearer"; expires_in: number; scope: string }> {
  const given = scopesOf(client);
  const wanted = asked.split(" ").filter(Boolean);
  const scope = (wanted.length ? given.filter((s) => wanted.includes(s)) : given).join(" ");
  const at = now();
  const accessToken = randomToken();
  const db = createDb(env.DB);
  await db.batch([
    db.delete(appTokens).where(lt(appTokens.expiresAt, at)),
    db.insert(appTokens).values({
      tokenHash: await sha256(accessToken),
      clientId: client.id,
      userId: null,
      teamId: client.teamId,
      scope,
      expiresAt: at + APP_TOKEN_SECONDS,
      createdAt: at,
    }),
  ]);
  return {
    access_token: accessToken,
    token_type: "Bearer",
    expires_in: APP_TOKEN_SECONDS,
    scope,
  };
}

/**
 * Who a token stands for: its app, its team, the member it acts for (null for the app's own token)
 * and its scope. Null for a wrong or expired token, or a member who may no longer open the app.
 */
export async function tokenHolder(
  env: Env,
  accessToken: string,
): Promise<{ client: AppClient; teamId: string; member: Member | null; scope: string } | null> {
  const token = await createDb(env.DB)
    .select()
    .from(appTokens)
    .where(eq(appTokens.tokenHash, await sha256(accessToken)))
    .get();
  if (!token || token.expiresAt < now()) return null;
  const client = await clientById(env, token.clientId);
  if (!client || client.teamId !== token.teamId) return null;
  if (token.userId === null) {
    return { client, teamId: client.teamId, member: null, scope: token.scope };
  }
  const member = await activeMember(env, token.userId);
  if (!member || cantOpen(client, member)) return null;
  return { client, teamId: client.teamId, member, scope: token.scope };
}

// ---- What a member allowed ----

/** The apps a member said yes to, for Portal's Account page: newest first. */
export async function grantsOf(
  env: Env,
  userId: string,
): Promise<{ clientId: string; name: string; url: string; items: string[]; grantedAt: number }[]> {
  const rows = await createDb(env.DB)
    .select({
      clientId: appGrants.clientId,
      scope: appGrants.scope,
      grantedAt: appGrants.grantedAt,
      name: appClients.name,
      slug: appClients.slug,
      teamId: appClients.teamId,
    })
    .from(appGrants)
    .innerJoin(appClients, eq(appClients.id, appGrants.clientId))
    .where(eq(appGrants.userId, userId))
    .all();
  return rows
    .sort((a, b) => b.grantedAt - a.grantedAt)
    .map((row) => ({
      clientId: row.clientId,
      name: row.name,
      url: `${externalAppOriginVia(env.LOCAL_GATEWAY_URL || undefined, row.teamId, row.slug)}/`,
      items: consentItems(row.scope.split(" ").filter(Boolean)),
      grantedAt: row.grantedAt,
    }));
}

/**
 * Takes back what a member gave an app: their sessions on it and its tokens for them end, and
 * they're asked again next time. False when they hadn't given it anything.
 */
export async function revokeGrant(env: Env, userId: string, clientId: string): Promise<boolean> {
  const db = createDb(env.DB);
  const mine = <T extends typeof appTokens | typeof appSessions | typeof appSignInCodes>(t: T) =>
    and(eq(t.clientId, clientId), eq(t.userId, userId));
  const [, , , removed] = await db.batch([
    db.delete(appTokens).where(mine(appTokens)),
    db.delete(appSessions).where(mine(appSessions)),
    db.delete(appSignInCodes).where(mine(appSignInCodes)),
    db
      .delete(appGrants)
      .where(and(eq(appGrants.clientId, clientId), eq(appGrants.userId, userId)))
      .returning({ clientId: appGrants.clientId }),
  ]);
  return removed.length > 0;
}
