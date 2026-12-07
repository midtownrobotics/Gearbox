// SPDX-License-Identifier: AGPL-3.0-only
import { exports } from "cloudflare:workers";
import { externalAppOriginVia } from "@g3/site-config";
import { expect } from "vitest";
import { siteTeamId } from "../src/lib/team";
import { g3id, sessionCookie } from "./helpers";

// Signing in to a team's external app, for the OIDC and platform API tests: a client as the
// platform makes one, the member's consent, and the token endpoint.

export const ISSUER = "https://id.frcgearbox.com/api/oidc";

export const b64url = (bytes: Uint8Array) =>
  btoa(String.fromCharCode(...bytes))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
export const random = () => b64url(crypto.getRandomValues(new Uint8Array(32)));
const s256 = async (text: string) =>
  b64url(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text))));

let slugs = 0;

/** A client for an app of the team's (G3's by default), as the platform makes one. */
export async function newClient(
  settings: { teamId?: string; openTo?: string; scopes?: string[]; chatChannel?: string } = {},
): Promise<{
  clientId: string;
  clientSecret: string;
  teamId: string;
  slug: string;
  origin: string;
}> {
  const teamId = settings.teamId ?? siteTeamId;
  const slug = `app${++slugs}${Math.random().toString(36).slice(2, 7)}`;
  const res = await g3id(`/internal/teams/${teamId}/oidc-clients`, {
    method: "PUT",
    body: {
      slug,
      name: "Robot Stats",
      openTo: settings.openTo ?? "everyone",
      scopes: settings.scopes ?? [],
      chatChannel: settings.chatChannel,
    },
  });
  expect(res.status).toBe(200);
  const { clientId, clientSecret } = (await res.json()) as {
    clientId: string;
    clientSecret: string;
  };
  return {
    clientId,
    clientSecret,
    teamId,
    slug,
    origin: externalAppOriginVia(undefined, teamId, slug),
  };
}

/** An authorization request's query, with its PKCE verifier. */
export async function authRequest(
  client: { clientId: string; origin: string },
  extra: Record<string, string> = {},
) {
  const verifier = random();
  const params = new URLSearchParams({
    response_type: "code",
    client_id: client.clientId,
    redirect_uri: `${client.origin}/callback`,
    scope: "openid profile email",
    state: "st8",
    nonce: "n0nce",
    code_challenge: await s256(verifier),
    code_challenge_method: "S256",
    ...extra,
  });
  return { query: params.toString(), verifier, redirectUri: `${client.origin}/callback` };
}

export const approve = (query: string, cookie: string, yes = true) =>
  g3id("/oidc/consent", { method: "POST", cookie, body: { query, approve: yes } });

/** The code from the address the consent page sends the browser to. */
export async function codeFrom(res: Response): Promise<string> {
  expect(res.status).toBe(200);
  const { to } = (await res.json()) as { to: string };
  const url = new URL(to);
  expect(url.searchParams.get("state")).toBe("st8");
  expect(url.searchParams.get("iss")).toBe(ISSUER);
  return url.searchParams.get("code") ?? "";
}

export function token(form: Record<string, string>, basic?: { id: string; secret: string }) {
  const headers = new Headers({ "Content-Type": "application/x-www-form-urlencoded" });
  if (basic) headers.set("Authorization", `Basic ${btoa(`${basic.id}:${basic.secret}`)}`);
  return exports.default.fetch(
    new Request("http://g3id/api/oidc/token", {
      method: "POST",
      headers,
      body: new URLSearchParams(form).toString(),
    }),
  );
}

/** Signs a member in to the app, through to the token endpoint's answer. */
export async function signIn(
  client: Awaited<ReturnType<typeof newClient>>,
  userId: string,
  scope = "openid profile email",
) {
  const cookie = await sessionCookie(userId);
  const request = await authRequest(client, { scope });
  const code = await codeFrom(await approve(request.query, cookie));
  return token(
    {
      grant_type: "authorization_code",
      code,
      redirect_uri: request.redirectUri,
      code_verifier: request.verifier,
    },
    { id: client.clientId, secret: client.clientSecret },
  );
}
