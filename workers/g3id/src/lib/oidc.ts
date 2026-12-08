// SPDX-License-Identifier: AGPL-3.0-only
import {
  EXTERNAL_APP_SCOPES,
  type ExternalAppScope,
  externalAppOriginVia,
  idOriginVia,
} from "@g3/site-config";
import { and, eq, lt } from "drizzle-orm";
import type { Context } from "hono";
import { createDb } from "../db";
import {
  coreUsers,
  oidcClients,
  oidcCodes,
  oidcGrants,
  oidcRefreshTokens,
  oidcTokens,
} from "../db/schema";
import type { AppEnv } from "../types";
import { sessionIdOf } from "./cookie";

// ID as an OpenID Connect provider for a team's external apps (docs/roadmap/connections.md, C.4):
// the authorization code flow with PKCE (S256), for confidential clients. One issuer for the
// platform, `https://id.<platform>/api/oidc`, so an app's sign-in keeps working when its team
// changes program (and address). Each client is one team's app; only that team's active members
// it's open to sign in to it, never from a kiosk.

type Env = AppEnv["Bindings"];

/** Scopes from OpenID Connect itself. `openid` is required; `profile` adds the name. */
const OIDC_SCOPES = ["openid", "profile", "email"] as const;

/** How long a code and an access token last. */
export const CODE_SECONDS = 60;
export const TOKEN_SECONDS = 60 * 60;
export const REFRESH_SECONDS = 30 * 24 * 60 * 60;

/** The issuer, as apps' OpenID Connect libraries find it. */
export const issuer = (env: Env) => `${idOriginVia(env.LOCAL_GATEWAY_URL || undefined)}/api/oidc`;

const now = () => Math.floor(Date.now() / 1000);

function base64url(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}
const base64urlText = (text: string) => base64url(new TextEncoder().encode(text));

/** A random value: codes, tokens, client ids and secrets. */
export const randomToken = (bytes = 32) => base64url(crypto.getRandomValues(new Uint8Array(bytes)));

/** SHA-256 as base64url: how codes, tokens and secrets are stored, and PKCE's S256. */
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

// ---- Signing keys ----

type PrivateJwk = JsonWebKey & { kid: string };

/**
 * The signing keys (secret OIDC_SIGNING_KEYS: a JSON array of RSA private keys as JWKs, each with
 * a `kid`). The first signs; all are published, so a key can be replaced with an overlap. Null
 * when it isn't set: then ID isn't an OpenID Connect provider.
 */
function signingKeys(env: Env): PrivateJwk[] | null {
  if (!env.OIDC_SIGNING_KEYS) return null;
  let keys: PrivateJwk[];
  try {
    keys = JSON.parse(env.OIDC_SIGNING_KEYS) as PrivateJwk[];
  } catch {
    console.error("[oidc] OIDC_SIGNING_KEYS isn't JSON");
    return null;
  }
  return Array.isArray(keys) && keys.length && keys.every((k) => k.kty === "RSA" && k.kid && k.d)
    ? keys
    : null;
}

export const oidcReady = (env: Env) => signingKeys(env) !== null;

/** The public halves of the signing keys, for /jwks. */
export function publicKeys(env: Env): JsonWebKey[] {
  return (signingKeys(env) ?? []).map(({ kty, n, e, kid }) => ({
    kty,
    n,
    e,
    kid,
    use: "sig",
    alg: "RS256",
  }));
}

/** A JWT signed with the first key (RS256). */
async function signJwt(env: Env, claims: Record<string, unknown>): Promise<string> {
  const keys = signingKeys(env);
  if (!keys) throw new Error("OIDC_SIGNING_KEYS isn't set.");
  const [jwk] = keys;
  const key = await crypto.subtle.importKey(
    "jwk",
    { ...jwk, alg: "RS256", key_ops: ["sign"] },
    { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const head = base64urlText(JSON.stringify({ alg: "RS256", typ: "JWT", kid: jwk.kid }));
  const body = base64urlText(JSON.stringify(claims));
  const signature = await crypto.subtle.sign(
    "RSASSA-PKCS1-v1_5",
    key,
    new TextEncoder().encode(`${head}.${body}`),
  );
  return `${head}.${body}.${base64url(new Uint8Array(signature))}`;
}

// ---- Clients ----

export type OidcClient = typeof oidcClients.$inferSelect;
type OpenTo = OidcClient["openTo"];

export const gearboxScopesOf = (client: OidcClient): ExternalAppScope[] => {
  const chosen = JSON.parse(client.scopes) as string[];
  return (Object.keys(EXTERNAL_APP_SCOPES) as ExternalAppScope[]).filter((s) => chosen.includes(s));
};

/** A client that works: none for one a Gearbox operator switched off. */
export async function clientById(env: Env, id: string): Promise<OidcClient | null> {
  if (!id) return null;
  const client = await createDb(env.DB)
    .select()
    .from(oidcClients)
    .where(eq(oidcClients.id, id))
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
 * new (shown once: only its hash is kept).
 */
export async function saveClient(
  env: Env,
  teamId: string,
  settings: ClientSettings,
): Promise<{ clientId: string; clientSecret?: string }> {
  const db = createDb(env.DB);
  const at = now();
  const existing = await db
    .select({ id: oidcClients.id })
    .from(oidcClients)
    .where(and(eq(oidcClients.teamId, teamId), eq(oidcClients.slug, settings.slug)))
    .get();
  const values = {
    name: settings.name,
    openTo: settings.openTo,
    scopes: JSON.stringify(settings.scopes),
    chatChannel: settings.scopes.includes("chat:post") ? settings.chatChannel : null,
    updatedAt: at,
  };
  if (existing) {
    await db.update(oidcClients).set(values).where(eq(oidcClients.id, existing.id));
    return { clientId: existing.id };
  }
  const clientId = `gbx_${randomToken(16)}`;
  const clientSecret = randomToken();
  await db.insert(oidcClients).values({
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
    .update(oidcClients)
    .set({ secretHash: await sha256(clientSecret), updatedAt: now() })
    .where(and(eq(oidcClients.id, clientId), eq(oidcClients.teamId, teamId)))
    .returning({ id: oidcClients.id });
  return updated.length ? clientSecret : null;
}

/** Deletes the team's client, and with it every grant, code and token it had. */
export async function deleteClient(env: Env, teamId: string, clientId: string): Promise<boolean> {
  const db = createDb(env.DB);
  const client = await db
    .select({ id: oidcClients.id })
    .from(oidcClients)
    .where(and(eq(oidcClients.id, clientId), eq(oidcClients.teamId, teamId)))
    .get();
  if (!client) return false;
  await db.batch([
    db.delete(oidcTokens).where(eq(oidcTokens.clientId, clientId)),
    db.delete(oidcRefreshTokens).where(eq(oidcRefreshTokens.clientId, clientId)),
    db.delete(oidcCodes).where(eq(oidcCodes.clientId, clientId)),
    db.delete(oidcGrants).where(eq(oidcGrants.clientId, clientId)),
    db.delete(oidcClients).where(eq(oidcClients.id, clientId)),
  ]);
  return true;
}

/**
 * Switches the team's client off (a Gearbox operator's C.9): it signs nobody in, and its tokens
 * and codes are deleted; members' grants are kept for when it's back on. Or back on. False: no
 * such client.
 */
export async function switchClient(
  env: Env,
  teamId: string,
  clientId: string,
  off: boolean,
): Promise<boolean> {
  const db = createDb(env.DB);
  const where = and(eq(oidcClients.id, clientId), eq(oidcClients.teamId, teamId));
  const exists = await db.select({ id: oidcClients.id }).from(oidcClients).where(where).get();
  if (!exists) return false;
  const at = now();
  const set = db
    .update(oidcClients)
    .set({ switchedOffAt: off ? at : null, updatedAt: at })
    .where(where);
  if (!off) {
    await set;
    return true;
  }
  await db.batch([
    set,
    db.delete(oidcTokens).where(eq(oidcTokens.clientId, clientId)),
    db.delete(oidcRefreshTokens).where(eq(oidcRefreshTokens.clientId, clientId)),
    db.delete(oidcCodes).where(eq(oidcCodes.clientId, clientId)),
  ]);
  return true;
}

/** Whether a client's secret is right. */
export async function clientSecretMatches(client: OidcClient, secret: string): Promise<boolean> {
  return sameText(await sha256(secret), client.secretHash);
}

// ---- Authorization requests ----

/** An authorization request that checked out. */
export type AuthRequest = {
  client: OidcClient;
  redirectUri: string;
  state: string | null;
  nonce: string | null;
  /** Space-separated: what's asked for that the app may have. */
  scope: string;
  codeChallenge: string;
};

/** An authorization request's problem, and whether it can go back to the app (`redirect`). */
export type AuthProblem = {
  error: string;
  description: string;
  redirect?: { redirectUri: string; state: string | null };
};

/** Where an app may have codes sent: any address on its own Gearbox address (no fragment). */
export function redirectAllowed(env: Env, client: OidcClient, uri: string): boolean {
  let url: URL;
  try {
    url = new URL(uri);
  } catch {
    return false;
  }
  const origin = externalAppOriginVia(
    env.LOCAL_GATEWAY_URL || undefined,
    client.teamId,
    client.slug,
  );
  return url.origin === origin && !url.hash && !url.username && !url.password;
}

/** Checks an authorization request's parameters (the query of /authorize). */
export async function checkAuthRequest(
  env: Env,
  params: URLSearchParams,
): Promise<AuthRequest | AuthProblem> {
  const client = await clientById(env, params.get("client_id") ?? "");
  if (!client) return { error: "invalid_client", description: "This app isn't known to Gearbox." };
  const redirectUri = params.get("redirect_uri") ?? "";
  if (!redirectAllowed(env, client, redirectUri)) {
    return {
      error: "invalid_request",
      description: "This app asked to come back to an address that isn't its own.",
    };
  }
  const state = params.get("state");
  const back = { redirectUri, state };
  const problem = (error: string, description: string): AuthProblem => ({
    error,
    description,
    redirect: back,
  });
  if (params.get("response_type") !== "code") {
    return problem("unsupported_response_type", "Only response_type=code is supported.");
  }
  const asked = (params.get("scope") ?? "").split(" ").filter(Boolean);
  if (!asked.includes("openid")) return problem("invalid_scope", "The openid scope is required.");
  const codeChallenge = params.get("code_challenge") ?? "";
  if (params.get("code_challenge_method") !== "S256" || !/^[\w-]{43,128}$/.test(codeChallenge)) {
    return problem("invalid_request", "PKCE with S256 is required.");
  }
  const allowed = new Set<string>([...OIDC_SCOPES, ...gearboxScopesOf(client)]);
  const scope = [...new Set(asked.filter((s) => allowed.has(s)))].join(" ");
  return { client, redirectUri, state, nonce: params.get("nonce"), scope, codeChallenge };
}

/** An address back to the app with these parameters (and the issuer, RFC 9207). */
export function backToApp(
  env: Env,
  redirectUri: string,
  params: Record<string, string | null>,
): string {
  const url = new URL(redirectUri);
  for (const [name, value] of Object.entries(params)) {
    if (value !== null) url.searchParams.set(name, value);
  }
  url.searchParams.set("iss", issuer(env));
  return url.toString();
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
    kiosk = meta ? (JSON.parse(meta) as { sessionType?: string }).sessionType === "pin" : false;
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

/** Why a member can't sign in to the app, or null when they can. */
export function cantSignIn(client: OidcClient, member: Member): string | null {
  if (member.teamId !== client.teamId) return "This app is another team's.";
  if (client.openTo === "admins" && !member.isAdmin) return "Only your team's admins can use it.";
  if (client.openTo === "mentors" && !member.isAdmin && !member.isMentor) {
    return "Only your team's mentors and admins can use it.";
  }
  return null;
}

/** What the consent page shows the app will get. */
export function consentItems(scope: string): string[] {
  const asked = scope.split(" ");
  return [
    asked.includes("profile") ? "Your name, team and role" : "Your team and role",
    ...(asked.includes("email") ? ["Your email address"] : []),
    ...asked
      .filter((s): s is ExternalAppScope => s in EXTERNAL_APP_SCOPES)
      .map((s) => EXTERNAL_APP_SCOPES[s]),
  ];
}

/** Whether the member already agreed to at least this much. */
export async function consented(env: Env, clientId: string, userId: string, scope: string) {
  const grant = await createDb(env.DB)
    .select({ scope: oidcGrants.scope })
    .from(oidcGrants)
    .where(and(eq(oidcGrants.clientId, clientId), eq(oidcGrants.userId, userId)))
    .get();
  if (!grant) return false;
  const had = new Set(grant.scope.split(" "));
  return scope.split(" ").every((s) => had.has(s));
}

/** Records the member's yes, and makes the code that goes back to the app. */
export async function approve(env: Env, request: AuthRequest, member: Member): Promise<string> {
  const db = createDb(env.DB);
  const at = now();
  const code = randomToken();
  await db.batch([
    db
      .insert(oidcGrants)
      .values({
        clientId: request.client.id,
        userId: member.id,
        scope: request.scope,
        grantedAt: at,
      })
      .onConflictDoUpdate({
        target: [oidcGrants.clientId, oidcGrants.userId],
        set: { scope: request.scope, grantedAt: at },
      }),
    // Old codes go as new ones are made.
    db
      .delete(oidcCodes)
      .where(lt(oidcCodes.expiresAt, at)),
    db.insert(oidcCodes).values({
      codeHash: await sha256(code),
      clientId: request.client.id,
      userId: member.id,
      redirectUri: request.redirectUri,
      codeChallenge: request.codeChallenge,
      nonce: request.nonce,
      scope: request.scope,
      authTime: at,
      expiresAt: at + CODE_SECONDS,
    }),
  ]);
  return code;
}

// ---- Tokens ----

const rolesOf = (member: Member) =>
  [member.isAdmin && "admin", member.isMentor && "mentor"].filter((r): r is string => !!r);

/** The claims about a member that the app may have. */
export function claimsOf(member: Member, scope: string): Record<string, unknown> {
  const asked = scope.split(" ");
  return {
    sub: member.id,
    team: member.teamId,
    roles: rolesOf(member),
    session_type: "oauth",
    ...(asked.includes("profile") ? { name: member.displayName } : {}),
    ...(asked.includes("email") && member.email ? { email: member.email } : {}),
  };
}

export type TokenError = { error: string; description: string; status: 400 | 401 };

/** Trades a code for an ID token and an access token (the token endpoint). */
export async function exchangeCode(
  env: Env,
  client: OidcClient,
  code: string,
  redirectUri: string,
  verifier: string,
): Promise<
  | {
      access_token: string;
      token_type: "Bearer";
      expires_in: number;
      id_token: string;
      refresh_token: string;
      scope: string;
    }
  | TokenError
> {
  const db = createDb(env.DB);
  const [row] = await db
    .delete(oidcCodes)
    .where(eq(oidcCodes.codeHash, await sha256(code)))
    .returning();
  const invalid = (description: string): TokenError => ({
    error: "invalid_grant",
    description,
    status: 400,
  });
  if (!row || row.expiresAt < now()) return invalid("The code is wrong or has expired.");
  if (row.clientId !== client.id) return invalid("The code is another app's.");
  if (row.redirectUri !== redirectUri) return invalid("redirect_uri isn't the one asked with.");
  if (!sameText(await sha256(verifier), row.codeChallenge)) {
    return invalid("code_verifier doesn't match.");
  }
  // Still a member it's open to: they may have been removed or changed in the last minute.
  const member = await activeMember(env, row.userId);
  if (!member || cantSignIn(client, member)) return invalid("The member can't use this app.");

  const issued = await issueMemberTokens(env, client, member, row.scope);
  const at = now();
  const idToken = await signJwt(env, {
    iss: issuer(env),
    aud: client.id,
    iat: at,
    exp: at + TOKEN_SECONDS,
    auth_time: row.authTime,
    ...(row.nonce ? { nonce: row.nonce } : {}),
    ...claimsOf(member, row.scope),
  });
  return { ...issued, id_token: idToken };
}

/** A new access token and refresh token for a member (a code, or a refresh token, traded). */
async function issueMemberTokens(env: Env, client: OidcClient, member: Member, scope: string) {
  const db = createDb(env.DB);
  const at = now();
  const accessToken = randomToken();
  const refreshToken = randomToken();
  await db.batch([
    // Old ones go as new ones are made.
    db
      .delete(oidcTokens)
      .where(lt(oidcTokens.expiresAt, at)),
    db.delete(oidcRefreshTokens).where(lt(oidcRefreshTokens.expiresAt, at)),
    db.insert(oidcTokens).values({
      tokenHash: await sha256(accessToken),
      clientId: client.id,
      userId: member.id,
      teamId: member.teamId,
      scope,
      expiresAt: at + TOKEN_SECONDS,
      createdAt: at,
    }),
    db.insert(oidcRefreshTokens).values({
      tokenHash: await sha256(refreshToken),
      clientId: client.id,
      userId: member.id,
      teamId: member.teamId,
      scope,
      expiresAt: at + REFRESH_SECONDS,
      createdAt: at,
    }),
  ]);
  return {
    access_token: accessToken,
    token_type: "Bearer" as const,
    expires_in: TOKEN_SECONDS,
    refresh_token: refreshToken,
    scope,
  };
}

/**
 * Trades a refresh token for a new access token and refresh token (the old one is used up). The
 * member must still be one the app is open to, and still have allowed it.
 */
export async function refreshMemberToken(
  env: Env,
  client: OidcClient,
  refreshToken: string,
): Promise<Awaited<ReturnType<typeof issueMemberTokens>> | TokenError> {
  const db = createDb(env.DB);
  const [row] = await db
    .delete(oidcRefreshTokens)
    .where(eq(oidcRefreshTokens.tokenHash, await sha256(refreshToken)))
    .returning();
  const invalid = (description: string): TokenError => ({
    error: "invalid_grant",
    description,
    status: 400,
  });
  if (!row || row.expiresAt < now()) return invalid("The refresh token is wrong or has expired.");
  if (row.clientId !== client.id) return invalid("The refresh token is another app's.");
  const member = await activeMember(env, row.userId);
  if (!member || cantSignIn(client, member)) return invalid("The member can't use this app.");
  if (!(await consented(env, client.id, member.id, row.scope))) {
    return invalid("The member took back what they allowed.");
  }
  return issueMemberTokens(env, client, member, row.scope);
}

/**
 * An app token (client credentials): acts as the app itself, with every Gearbox scope the team's
 * admin gave it, or those of them asked for. No refresh token: the app asks again.
 */
export async function appToken(
  env: Env,
  client: OidcClient,
  asked: string,
): Promise<{ access_token: string; token_type: "Bearer"; expires_in: number; scope: string }> {
  const given = gearboxScopesOf(client);
  const wanted = asked.split(" ").filter(Boolean);
  const scope = (wanted.length ? given.filter((s) => wanted.includes(s)) : given).join(" ");
  const at = now();
  const accessToken = randomToken();
  const db = createDb(env.DB);
  await db.batch([
    db.delete(oidcTokens).where(lt(oidcTokens.expiresAt, at)),
    db.insert(oidcTokens).values({
      tokenHash: await sha256(accessToken),
      clientId: client.id,
      userId: null,
      teamId: client.teamId,
      scope,
      expiresAt: at + TOKEN_SECONDS,
      createdAt: at,
    }),
  ]);
  return { access_token: accessToken, token_type: "Bearer", expires_in: TOKEN_SECONDS, scope };
}

/**
 * Who an access token stands for: its app, its team, the member it acts for (null for the app's own
 * token) and its scope. Null for a wrong or expired token, or a member who can no longer use the
 * app.
 */
export async function tokenHolder(
  env: Env,
  accessToken: string,
): Promise<{ client: OidcClient; teamId: string; member: Member | null; scope: string } | null> {
  const token = await createDb(env.DB)
    .select()
    .from(oidcTokens)
    .where(eq(oidcTokens.tokenHash, await sha256(accessToken)))
    .get();
  if (!token || token.expiresAt < now()) return null;
  const client = await clientById(env, token.clientId);
  if (!client || client.teamId !== token.teamId) return null;
  if (token.userId === null)
    return { client, teamId: client.teamId, member: null, scope: token.scope };
  const member = await activeMember(env, token.userId);
  if (!member || cantSignIn(client, member)) return null;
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
      clientId: oidcGrants.clientId,
      scope: oidcGrants.scope,
      grantedAt: oidcGrants.grantedAt,
      name: oidcClients.name,
      slug: oidcClients.slug,
      teamId: oidcClients.teamId,
    })
    .from(oidcGrants)
    .innerJoin(oidcClients, eq(oidcClients.id, oidcGrants.clientId))
    .where(eq(oidcGrants.userId, userId))
    .all();
  return rows
    .sort((a, b) => b.grantedAt - a.grantedAt)
    .map((row) => ({
      clientId: row.clientId,
      name: row.name,
      url: `${externalAppOriginVia(env.LOCAL_GATEWAY_URL || undefined, row.teamId, row.slug)}/`,
      items: consentItems(row.scope),
      grantedAt: row.grantedAt,
    }));
}

/**
 * Takes back what a member gave an app: its tokens stop working and they're asked again next
 * time. False when they hadn't given it anything.
 */
export async function revokeGrant(env: Env, userId: string, clientId: string): Promise<boolean> {
  const db = createDb(env.DB);
  const [, , , removed] = await db.batch([
    db
      .delete(oidcTokens)
      .where(and(eq(oidcTokens.clientId, clientId), eq(oidcTokens.userId, userId))),
    db
      .delete(oidcRefreshTokens)
      .where(and(eq(oidcRefreshTokens.clientId, clientId), eq(oidcRefreshTokens.userId, userId))),
    db.delete(oidcCodes).where(and(eq(oidcCodes.clientId, clientId), eq(oidcCodes.userId, userId))),
    db
      .delete(oidcGrants)
      .where(and(eq(oidcGrants.clientId, clientId), eq(oidcGrants.userId, userId)))
      .returning({ clientId: oidcGrants.clientId }),
  ]);
  return removed.length > 0;
}
