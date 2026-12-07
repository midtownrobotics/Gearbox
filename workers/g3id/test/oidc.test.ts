import { exports } from "cloudflare:workers";
// SPDX-License-Identifier: AGPL-3.0-only
import { externalAppOriginVia } from "@g3/site-config";
import { describe, expect, it } from "vitest";
import { siteTeamId } from "../src/lib/team";
import { createTeam, createUser, g3id, sessionCookie, testEnv } from "./helpers";

// ID as an OpenID Connect provider for a team's external apps (src/lib/oidc.ts, src/routes/oidc.ts;
// docs/roadmap/connections.md C.4): the platform makes a client, a member agrees once on their
// team's address, and the app's server trades the code for tokens.

const ISSUER = "https://id.frcgearbox.com/api/oidc";

const b64url = (bytes: Uint8Array) =>
  btoa(String.fromCharCode(...bytes))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
const random = () => b64url(crypto.getRandomValues(new Uint8Array(32)));
const s256 = async (text: string) =>
  b64url(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text))));

let slugs = 0;

/** A client for an app of the team's (G3's by default), as the platform makes one. */
async function newClient(
  settings: { teamId?: string; openTo?: string; scopes?: string[] } = {},
): Promise<{ clientId: string; clientSecret: string; teamId: string; origin: string }> {
  const teamId = settings.teamId ?? siteTeamId;
  const slug = `app${++slugs}${Math.random().toString(36).slice(2, 7)}`;
  const res = await g3id(`/internal/teams/${teamId}/oidc-clients`, {
    method: "PUT",
    body: {
      slug,
      name: "Robot Stats",
      openTo: settings.openTo ?? "everyone",
      scopes: settings.scopes ?? [],
    },
  });
  expect(res.status).toBe(200);
  const { clientId, clientSecret } = (await res.json()) as {
    clientId: string;
    clientSecret: string;
  };
  return { clientId, clientSecret, teamId, origin: externalAppOriginVia(undefined, teamId, slug) };
}

/** An authorization request's query, with its PKCE verifier. */
async function authRequest(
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

const approve = (query: string, cookie: string, yes = true) =>
  g3id("/oidc/consent", { method: "POST", cookie, body: { query, approve: yes } });

/** The code from the address the consent page sends the browser to. */
async function codeFrom(res: Response): Promise<string> {
  expect(res.status).toBe(200);
  const { to } = (await res.json()) as { to: string };
  const url = new URL(to);
  expect(url.searchParams.get("state")).toBe("st8");
  expect(url.searchParams.get("iss")).toBe(ISSUER);
  return url.searchParams.get("code") ?? "";
}

function token(form: Record<string, string>, basic?: { id: string; secret: string }) {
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
async function signIn(client: Awaited<ReturnType<typeof newClient>>, userId: string) {
  const cookie = await sessionCookie(userId);
  const request = await authRequest(client);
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

/** Checks a JWT's signature against /jwks and returns its claims. */
async function verified(jwt: string): Promise<Record<string, unknown>> {
  const [head, body, signature] = jwt.split(".");
  const { kid } = JSON.parse(atob(head.replace(/-/g, "+").replace(/_/g, "/")));
  const { keys } = (await (await g3id("/oidc/jwks")).json()) as { keys: JsonWebKey[] };
  const jwk = keys.find((k) => (k as { kid?: string }).kid === kid);
  expect(jwk).toBeTruthy();
  const key = await crypto.subtle.importKey(
    "jwk",
    jwk as JsonWebKey,
    { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
    false,
    ["verify"],
  );
  const bytes = (s: string) =>
    Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/")), (ch) => ch.charCodeAt(0));
  const ok = await crypto.subtle.verify(
    "RSASSA-PKCS1-v1_5",
    key,
    bytes(signature),
    new TextEncoder().encode(`${head}.${body}`),
  );
  expect(ok).toBe(true);
  return JSON.parse(new TextDecoder().decode(bytes(body)));
}

describe("OpenID Connect for external apps", () => {
  it("publishes discovery and its public keys only", async () => {
    const config = (await (await g3id("/oidc/.well-known/openid-configuration")).json()) as Record<
      string,
      unknown
    >;
    expect(config).toMatchObject({
      issuer: ISSUER,
      authorization_endpoint: `${ISSUER}/authorize`,
      token_endpoint: `${ISSUER}/token`,
      userinfo_endpoint: `${ISSUER}/userinfo`,
      jwks_uri: `${ISSUER}/jwks`,
      code_challenge_methods_supported: ["S256"],
    });
    const { keys } = (await (await g3id("/oidc/jwks")).json()) as { keys: JsonWebKey[] };
    expect(keys).toHaveLength(1);
    expect(keys[0]).toMatchObject({ kty: "RSA", kid: "test-key", alg: "RS256" });
    expect(keys[0]).not.toHaveProperty("d");
    expect(keys[0]).not.toHaveProperty("p");
  });

  it("sends the browser to the app's team's address, and answers a bad request there", async () => {
    const client = await newClient();
    const { query } = await authRequest(client);
    const res = await g3id(`/oidc/authorize?${query}`, { redirect: "manual" });
    expect(res.status).toBe(302);
    const to = new URL(res.headers.get("Location") ?? "");
    expect(to.pathname).toMatch(/\/authorize$/);
    expect(to.searchParams.get("client_id")).toBe(client.clientId);

    // Codes only ever go to the app's own address.
    const elsewhere = await authRequest(client, { redirect_uri: "https://evil.example/cb" });
    const refused = await g3id(`/oidc/authorize?${elsewhere.query}`, { redirect: "manual" });
    expect(refused.status).toBe(400);
    const otherApp = await authRequest(client, {
      redirect_uri: `${externalAppOriginVia(undefined, siteTeamId, "other")}/cb`,
    });
    expect((await g3id(`/oidc/authorize?${otherApp.query}`, { redirect: "manual" })).status).toBe(
      400,
    );

    // Without PKCE: back to the app with the error.
    const noPkce = await authRequest(client, { code_challenge_method: "plain" });
    const back = await g3id(`/oidc/authorize?${noPkce.query}`, { redirect: "manual" });
    expect(back.status).toBe(302);
    const backTo = new URL(back.headers.get("Location") ?? "");
    expect(backTo.origin).toBe(client.origin);
    expect(backTo.searchParams.get("error")).toBe("invalid_request");
  });

  it("asks once, then signs the member in with a signed ID token and userinfo", async () => {
    const client = await newClient({ scopes: ["members:read"] });
    const userId = await createUser({ displayName: "Ada Lovelace", isMentor: true });
    const cookie = await sessionCookie(userId);
    const request = await authRequest(client, {
      scope: "openid profile email members:read chat:dm",
    });

    const asked = await g3id(`/oidc/consent?${request.query}`, { cookie });
    expect(asked.status).toBe(200);
    const shown = (await asked.json()) as { app: string; items: string[]; consented: boolean };
    expect(shown.app).toBe("Robot Stats");
    expect(shown.consented).toBe(false);
    expect(shown.items).toContain("Your email address");
    // Only what the admin chose for the app: chat:dm isn't.
    expect(shown.items.some((i) => i.includes("members"))).toBe(true);
    expect(shown.items.some((i) => i.includes("messages"))).toBe(false);

    const code = await codeFrom(await approve(request.query, cookie));
    const res = await token({
      grant_type: "authorization_code",
      code,
      redirect_uri: request.redirectUri,
      code_verifier: request.verifier,
      client_id: client.clientId,
      client_secret: client.clientSecret,
    });
    expect(res.status).toBe(200);
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    const tokens = (await res.json()) as {
      access_token: string;
      id_token: string;
      scope: string;
    };
    expect(tokens.scope).toBe("openid profile email members:read");
    const claims = await verified(tokens.id_token);
    expect(claims).toMatchObject({
      iss: ISSUER,
      aud: client.clientId,
      sub: userId,
      nonce: "n0nce",
      name: "Ada Lovelace",
      team: siteTeamId,
      roles: ["mentor"],
      session_type: "oauth",
    });
    expect(claims.email).toBe(`${userId}@test.g3`);

    const info = await g3id("/oidc/userinfo", {
      headers: { Authorization: `Bearer ${tokens.access_token}` },
    });
    expect(await info.json()).toMatchObject({ sub: userId, name: "Ada Lovelace" });
    expect(
      (await g3id("/oidc/userinfo", { headers: { Authorization: "Bearer nope" } })).status,
    ).toBe(401);

    // Asked again: already agreed.
    const again = await authRequest(client);
    const second = (await (await g3id(`/oidc/consent?${again.query}`, { cookie })).json()) as {
      consented: boolean;
    };
    expect(second.consented).toBe(true);
  });

  it("uses a code once, for its own app, verifier and address", async () => {
    const client = await newClient();
    const other = await newClient();
    const cookie = await sessionCookie(await createUser());
    const request = await authRequest(client);
    const code = await codeFrom(await approve(request.query, cookie));
    const form = {
      grant_type: "authorization_code",
      code,
      redirect_uri: request.redirectUri,
      code_verifier: request.verifier,
    };
    const me = { id: client.clientId, secret: client.clientSecret };

    expect((await token(form, { id: client.clientId, secret: "wrong" })).status).toBe(401);
    // A wrong verifier spends the code.
    expect((await token({ ...form, code_verifier: random() }, me)).status).toBe(400);
    expect((await token(form, me)).status).toBe(400);

    const fresh = await codeFrom(await approve((await authRequest(client)).query, cookie));
    expect(
      (await token({ ...form, code: fresh }, { id: other.clientId, secret: other.clientSecret }))
        .status,
    ).toBe(400);

    const third = await authRequest(client);
    const thirdCode = await codeFrom(await approve(third.query, cookie));
    const ok = await token(
      { ...form, code: thirdCode, code_verifier: third.verifier, redirect_uri: third.redirectUri },
      me,
    );
    expect(ok.status).toBe(200);
    const replay = await token(
      { ...form, code: thirdCode, code_verifier: third.verifier, redirect_uri: third.redirectUri },
      me,
    );
    expect(replay.status).toBe(400);
  });

  it("goes back to the app with access_denied when the member says no", async () => {
    const client = await newClient();
    const cookie = await sessionCookie(await createUser());
    const { query } = await authRequest(client);
    const res = await approve(query, cookie, false);
    const { to } = (await res.json()) as { to: string };
    const url = new URL(to);
    expect(url.searchParams.get("error")).toBe("access_denied");
    expect(url.searchParams.get("code")).toBeNull();
  });

  it("takes the member's answer only as JSON from the page", async () => {
    const client = await newClient();
    const cookie = await sessionCookie(await createUser());
    const { query } = await authRequest(client);
    const res = await exports.default.fetch(
      new Request("http://g3id/api/oidc/consent", {
        method: "POST",
        headers: { Cookie: cookie, "Content-Type": "text/plain" },
        body: JSON.stringify({ query, approve: true }),
      }),
    );
    expect(res.status).toBe(415);
  });

  it("refuses the signed out, kiosks, other teams and members it isn't open to", async () => {
    const client = await newClient({ openTo: "mentors" });
    const { query } = await authRequest(client);
    expect((await g3id(`/oidc/consent?${query}`)).status).toBe(401);

    const student = await sessionCookie(await createUser());
    const refused = await g3id(`/oidc/consent?${query}`, { cookie: student });
    expect(refused.status).toBe(403);
    expect(((await refused.json()) as { back?: string }).back).toContain("access_denied");
    expect((await approve(query, student)).status).toBe(403);

    // A kiosk's PIN session, even a mentor's.
    const mentorId = await createUser({ isMentor: true });
    const kiosk = await sessionCookie(mentorId);
    await testEnv.SESSIONS.put(
      `session:${kiosk.split("=")[1]}:meta`,
      JSON.stringify({ sessionType: "pin", kioskDeviceId: 1 }),
    );
    expect((await g3id(`/oidc/consent?${query}`, { cookie: kiosk })).status).toBe(403);
    expect((await approve(query, kiosk)).status).toBe(403);

    const otherTeam = await createTeam();
    const outsider = await sessionCookie(await createUser({ teamId: otherTeam, isAdmin: true }));
    expect((await g3id(`/oidc/consent?${query}`, { cookie: outsider })).status).toBe(403);

    const pending = await sessionCookie(await createUser({ status: "pending", isMentor: true }));
    expect((await g3id(`/oidc/consent?${query}`, { cookie: pending })).status).toBe(403);

    const mentor = await sessionCookie(await createUser({ isMentor: true }));
    expect((await g3id(`/oidc/consent?${query}`, { cookie: mentor })).status).toBe(200);
  });

  it("stops a removed member's token, and a client's when it's deleted", async () => {
    const client = await newClient();
    const userId = await createUser();
    const tokens = (await (await signIn(client, userId)).json()) as { access_token: string };
    const userinfo = () =>
      g3id("/oidc/userinfo", { headers: { Authorization: `Bearer ${tokens.access_token}` } });
    expect((await userinfo()).status).toBe(200);

    await testEnv.DB.prepare("UPDATE core_users SET status = 'rejected' WHERE id = ?")
      .bind(userId)
      .run();
    expect((await userinfo()).status).toBe(401);

    const second = await createUser();
    const more = (await (await signIn(client, second)).json()) as { access_token: string };
    const deleted = await g3id(`/internal/teams/${siteTeamId}/oidc-clients/${client.clientId}`, {
      method: "DELETE",
    });
    expect(deleted.status).toBe(200);
    expect(
      (
        await g3id("/oidc/userinfo", {
          headers: { Authorization: `Bearer ${more.access_token}` },
        })
      ).status,
    ).toBe(401);
  });

  it("rotates a secret and updates a client without a new secret", async () => {
    const client = await newClient();
    const rotated = await g3id(
      `/internal/teams/${siteTeamId}/oidc-clients/${client.clientId}/secret`,
      { method: "POST" },
    );
    const { clientSecret } = (await rotated.json()) as { clientSecret: string };
    expect(clientSecret).not.toBe(client.clientSecret);

    const userId = await createUser();
    const cookie = await sessionCookie(userId);
    const request = await authRequest(client);
    const code = await codeFrom(await approve(request.query, cookie));
    const form = {
      grant_type: "authorization_code",
      code,
      redirect_uri: request.redirectUri,
      code_verifier: request.verifier,
    };
    expect((await token(form, { id: client.clientId, secret: client.clientSecret })).status).toBe(
      401,
    );
    expect((await token(form, { id: client.clientId, secret: clientSecret })).status).toBe(200);

    // Another team can't rotate or delete it.
    const otherTeam = await createTeam();
    expect(
      (
        await g3id(`/internal/teams/${otherTeam}/oidc-clients/${client.clientId}/secret`, {
          method: "POST",
        })
      ).status,
    ).toBe(404);
    expect(
      (
        await g3id(`/internal/teams/${otherTeam}/oidc-clients/${client.clientId}`, {
          method: "DELETE",
        })
      ).status,
    ).toBe(404);
  });

  it("goes with its team when the team moves, and is deleted with it", async () => {
    const from = await createTeam();
    const to = from.replace(/^frc/, "ftc");
    const client = await newClient({ teamId: from });
    const userId = await createUser({ teamId: from });
    expect((await signIn(client, userId)).status).toBe(200);

    expect(
      (await g3id(`/internal/teams/${from}/move`, { method: "POST", body: { to } })).status,
    ).toBe(200);
    const moved = await testEnv.DB.prepare("SELECT team_id FROM oidc_clients WHERE id = ?")
      .bind(client.clientId)
      .first<{ team_id: string }>();
    expect(moved?.team_id).toBe(to);
    // Its address moved too: codes now go to the new one.
    const request = await authRequest({
      clientId: client.clientId,
      origin: externalAppOriginVia(undefined, to, new URL(client.origin).hostname.split("-")[0]),
    });
    expect(
      (await g3id(`/oidc/consent?${request.query}`, { cookie: await sessionCookie(userId) }))
        .status,
    ).toBe(200);

    expect((await g3id(`/internal/teams/${to}`, { method: "DELETE" })).status).toBe(200);
    for (const table of ["oidc_clients", "oidc_tokens"]) {
      const left = await testEnv.DB.prepare(`SELECT count(*) AS n FROM ${table} WHERE team_id = ?`)
        .bind(to)
        .first<{ n: number }>();
      expect(left?.n).toBe(0);
    }
  });

  it("lists the apps a member allowed, and takes one back", async () => {
    const client = await newClient();
    const userId = await createUser();
    const cookie = await sessionCookie(userId);
    expect(await (await g3id("/oidc/grants", { cookie })).json()).toEqual([]);

    const tokens = (await (await signIn(client, userId)).json()) as { access_token: string };
    const granted = await g3id("/oidc/grants", { cookie });
    expect(granted.headers.get("Cache-Control")).toBe("no-store");
    const list = (await granted.json()) as { clientId: string; name: string; url: string }[];
    expect(list).toMatchObject([
      { clientId: client.clientId, name: "Robot Stats", url: `${client.origin}/` },
    ]);

    // Another member can't take it back for them.
    const other = await sessionCookie(await createUser());
    expect(
      (await g3id(`/oidc/grants/${client.clientId}`, { method: "DELETE", cookie: other })).status,
    ).toBe(404);

    expect(
      (await g3id(`/oidc/grants/${client.clientId}`, { method: "DELETE", cookie })).status,
    ).toBe(200);
    expect(await (await g3id("/oidc/grants", { cookie })).json()).toEqual([]);
    expect(
      (
        await g3id("/oidc/userinfo", {
          headers: { Authorization: `Bearer ${tokens.access_token}` },
        })
      ).status,
    ).toBe(401);
    const again = await authRequest(client);
    const asked = (await (await g3id(`/oidc/consent?${again.query}`, { cookie })).json()) as {
      consented: boolean;
    };
    expect(asked.consented).toBe(false);

    expect((await g3id("/oidc/grants")).status).toBe(401);
    const kiosk = await sessionCookie(userId);
    await testEnv.SESSIONS.put(
      `session:${kiosk.split("=")[1]}:meta`,
      JSON.stringify({ sessionType: "pin", kioskDeviceId: 1 }),
    );
    expect((await g3id("/oidc/grants", { cookie: kiosk })).status).toBe(403);
  });
});
