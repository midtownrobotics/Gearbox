// SPDX-License-Identifier: AGPL-3.0-only
import { exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { siteTeamId } from "../src/lib/team";
import { createTeam, createUser, g3id, sessionCookie, testEnv } from "./helpers";
import { approve, authRequest, newClient, signIn, token } from "./oidc-helpers";

// The platform API for a team's external apps (src/routes/connect.ts; docs/roadmap/connections.md
// C.6): member tokens from sign-in, app tokens from client credentials, refresh tokens, and each
// route's scope.

type Client = Awaited<ReturnType<typeof newClient>>;

const connect = (path: string, accessToken: string, init: RequestInit = {}) => {
  const headers = new Headers(init.headers);
  headers.set("Authorization", `Bearer ${accessToken}`);
  return exports.default.fetch(new Request(`http://g3id/api/connect${path}`, { ...init, headers }));
};
const post = (path: string, accessToken: string, body: unknown) =>
  connect(path, accessToken, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });

const basic = (client: Client) => ({ id: client.clientId, secret: client.clientSecret });

/** A member's tokens for the app, asking for every scope (they agree). */
async function memberTokens(
  client: Client,
  userId: string,
  scope = "openid profile members:read chat:dm chat:post edge:shop:print edge:orders:lookup",
) {
  const res = await signIn(client, userId, scope);
  expect(res.status).toBe(200);
  return (await res.json()) as { access_token: string; refresh_token: string; scope: string };
}

/** The app's own token. */
async function appToken(client: Client, scope?: string) {
  const res = await token(
    { grant_type: "client_credentials", ...(scope ? { scope } : {}) },
    basic(client),
  );
  expect(res.status).toBe(200);
  return (await res.json()) as { access_token: string; scope: string; refresh_token?: string };
}

const sent = async () =>
  (await (await fetch("https://slack.com/__sent")).json()) as { channel: string; text: string }[];

/** A member with the team's Slack linked (G3's chat is the site's Slack). */
async function slackMember(teamId = siteTeamId) {
  const id = await createUser({ teamId, displayName: "Chat Member" });
  const slackId = `U${crypto.randomUUID().slice(0, 8).toUpperCase()}`;
  await testEnv.DB.prepare(
    "INSERT INTO core_user_identities (id, user_id, provider, provider_id, created_at, updated_at) VALUES (?1, ?2, 'slack', ?3, 0, 0)",
  )
    .bind(crypto.randomUUID(), id, slackId)
    .run();
  return { id, slackId };
}

describe("tokens", () => {
  it("gives an app token every scope the admin chose, without a refresh token", async () => {
    const client = await newClient({ scopes: ["members:read", "chat:dm"] });
    const tokens = await appToken(client);
    expect(tokens.scope).toBe("members:read chat:dm");
    expect(tokens.refresh_token).toBeUndefined();
    expect((await appToken(client, "chat:dm edge:own")).scope).toBe("chat:dm");

    const me = (await (await connect("/me", tokens.access_token)).json()) as Record<
      string,
      unknown
    >;
    expect(me).toMatchObject({
      team: siteTeamId,
      member: null,
      scopes: ["members:read", "chat:dm"],
    });
    // An app token has no member to describe.
    const info = await exports.default.fetch(
      new Request("http://g3id/api/oidc/userinfo", {
        headers: { Authorization: `Bearer ${tokens.access_token}` },
      }),
    );
    expect(info.status).toBe(401);
  });

  it("refuses client credentials with the wrong secret", async () => {
    const client = await newClient();
    const res = await token(
      { grant_type: "client_credentials" },
      { id: client.clientId, secret: "wrong" },
    );
    expect(res.status).toBe(401);
  });

  it("trades a refresh token once, and not after the member takes their yes back", async () => {
    const client = await newClient({ scopes: ["members:read"] });
    const member = await createUser();
    const first = await memberTokens(client, member);
    expect(first.refresh_token).toBeTruthy();

    const refresh = (refreshToken: string, as = basic(client)) =>
      token({ grant_type: "refresh_token", refresh_token: refreshToken }, as);
    const second = await refresh(first.refresh_token);
    expect(second.status).toBe(200);
    const next = (await second.json()) as { access_token: string; refresh_token: string };
    expect(next.refresh_token).not.toBe(first.refresh_token);
    expect((await connect("/members", next.access_token)).status).toBe(200);
    // Used up.
    expect((await refresh(first.refresh_token)).status).toBe(400);
    // Another app's client can't use it.
    const other = await newClient();
    expect((await refresh(next.refresh_token, basic(other))).status).toBe(400);

    const cookie = await sessionCookie(member);
    expect(
      (await g3id(`/oidc/grants/${client.clientId}`, { method: "DELETE", cookie })).status,
    ).toBe(200);
    expect((await refresh(next.refresh_token)).status).toBe(400);
    expect((await connect("/me", next.access_token)).status).toBe(401);
  });
});

describe("the platform API", () => {
  it("refuses a missing or made-up token, and a scope the app wasn't given", async () => {
    expect((await exports.default.fetch(new Request("http://g3id/api/connect/me"))).status).toBe(
      401,
    );
    expect((await connect("/me", "made-up")).status).toBe(401);
    const client = await newClient({ scopes: ["members:read"] });
    const { access_token } = await appToken(client);
    const res = await post("/chat/dm", access_token, { userIds: ["x"], text: "hi" });
    expect(res.status).toBe(403);
    expect(((await res.json()) as { code: string }).code).toBe("insufficient_scope");
  });

  it("describes the member a member token acts for", async () => {
    const client = await newClient();
    const member = await createUser({ displayName: "Ada Member", isMentor: true });
    const { access_token } = await memberTokens(client, member);
    const me = (await (await connect("/me", access_token)).json()) as {
      member: { id: string; name: string; roles: string[] };
    };
    expect(me.member).toEqual({ id: member, name: "Ada Member", roles: ["mentor"] });
  });

  it("describes the team, with the apps the token's member can open in the team's order", async () => {
    const client = await newClient();
    const team = (await (await connect("/team", (await appToken(client)).access_token)).json()) as {
      id: string;
      name: string;
      home: string;
      colors: { light: { fill: string; onFill: string; page: string } };
      links: { key: string; url: string }[];
      apps: { key: string; name: string; url: string; external: boolean }[];
    };
    expect(team.id).toBe(siteTeamId);
    expect(team.home).toMatch(/^https?:\/\//);
    expect(team.colors.light.fill).toMatch(/^#[0-9a-f]{6}$/);
    expect(team.colors.light.onFill).toMatch(/^#[0-9a-f]{6}$/i);
    expect(team.links.length).toBeGreaterThan(0);
    // Only the home's apps (no Edge), and only the external apps open to everyone.
    expect(team.apps.map((app) => app.key)).toEqual(["shop", "orders", "external:stats"]);
    expect(team.apps[0].url).toMatch(/\/shop$/);
    expect(team.apps[2]).toMatchObject({ name: "Robot Stats", external: true });
    // An admin's token sees the apps only admins open.
    const admin = await createUser({ isAdmin: true });
    const adminTeam = (await (
      await connect("/team", (await memberTokens(client, admin)).access_token)
    ).json()) as { apps: { key: string }[] };
    expect(adminTeam.apps.map((app) => app.key)).toContain("external:keys");
  });

  it("lists only the token's team's active members", async () => {
    const other = await createTeam();
    const outsider = await createUser({ teamId: other, displayName: "Other Team Person" });
    const waiting = await createUser({ status: "pending", displayName: "Still Waiting" });
    const admin = await createUser({ isAdmin: true, displayName: "Team Admin" });
    const client = await newClient({ scopes: ["members:read"] });
    const { access_token } = await appToken(client);
    const { members } = (await (await connect("/members", access_token)).json()) as {
      members: { id: string; name: string; roles: string[] }[];
    };
    const ids = members.map((m) => m.id);
    expect(ids).toContain(admin);
    expect(ids).not.toContain(outsider);
    expect(ids).not.toContain(waiting);
    expect(members.find((m) => m.id === admin)?.roles).toEqual(["admin"]);
  });

  it("DMs the team's members with a line saying an external app sent it, and never another team's", async () => {
    const client = await newClient({ scopes: ["chat:dm"] });
    const { access_token } = await appToken(client);
    const member = await slackMember();
    const other = await createTeam();
    const outsider = await slackMember(other);

    const res = await post("/chat/dm", access_token, {
      userIds: [member.id, outsider.id],
      text: "Your part arrived",
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ sent: 1, reachable: 1 });
    const messages = await sent();
    const dm = messages.find((m) => m.channel === `D-${member.slackId}`);
    expect(dm?.text).toMatch(/^ᵀʰⁱˢ ᵐᵉˢˢᵃᵍᵉ ᶜᵒᵐᵉˢ ᶠʳᵒᵐ ᵃⁿ ᵉˣᵗᵉʳⁿᵃˡ ᵃᵖᵖ\n/);
    expect(dm?.text).toContain("Your part arrived");
    expect(messages.some((m) => m.channel === `D-${outsider.slackId}`)).toBe(false);

    expect((await post("/chat/dm", access_token, { userIds: [member.id], text: "" })).status).toBe(
      400,
    );
    expect((await post("/chat/dm", access_token, { userIds: [], text: "hi" })).status).toBe(400);
  });

  it("posts only in the channel the admin chose", async () => {
    const client = await newClient({ scopes: ["chat:post"], chatChannel: "C0000000777" });
    const { access_token } = await appToken(client);
    const res = await post("/chat/post", access_token, {
      text: "Build season starts",
      channel: "C1",
    });
    expect(res.status).toBe(200);
    const posted = (await sent()).filter((m) => m.text.includes("Build season starts"));
    expect(posted.map((m) => m.channel)).toEqual(["C0000000777"]);

    const noChannel = await newClient({ scopes: ["chat:post"] });
    const token2 = (await appToken(noChannel)).access_token;
    const refused = await post("/chat/post", token2, { text: "hi" });
    expect(refused.status).toBe(409);
    expect(((await refused.json()) as { code: string }).code).toBe("no_channel");
  });

  it("says a team without chat hasn't connected it", async () => {
    const other = await createTeam();
    const client = await newClient({ teamId: other, scopes: ["chat:dm"] });
    const { access_token } = await appToken(client);
    const res = await post("/chat/dm", access_token, { userIds: ["x"], text: "hi" });
    expect(res.status).toBe(409);
    expect(((await res.json()) as { code: string }).code).toBe("no_chat");
  });

  it("prints as the member, or as the app, on the team's own box", async () => {
    const client = await newClient({ scopes: ["edge:shop:print"] });
    const member = await createUser();
    const asMember = (await memberTokens(client, member)).access_token;
    const asApp = (await appToken(client)).access_token;

    const printers = (await (await connect("/edge/printers", asApp)).json()) as {
      printers: { name: string; box: string }[];
    };
    expect(printers.printers).toEqual([
      expect.objectContaining({ name: "Laser", box: "box1", boxName: "Shop box" }),
    ]);

    const print = (accessToken: string, type = "text/plain") =>
      connect("/edge/print?title=Hello&printer=Laser", accessToken, {
        method: "POST",
        headers: { "Content-Type": type },
        body: "hello",
      });
    const mine = await print(asMember);
    expect(mine.status).toBe(200);
    expect(await mine.json()).toMatchObject({ jobId: 7, user: member, box: "box1" });
    expect(await (await print(asApp)).json()).toMatchObject({ user: `app-${client.slug}` });
    expect((await print(asApp, "application/zip")).status).toBe(415);

    const calls = (await (await testEnv.EDGE?.fetch("http://edge/__calls"))?.json()) as {
      team: string;
    }[];
    expect(calls.every((c) => c.team === siteTeamId || c.team === "frc4242")).toBe(true);
  });

  it("says a team without a box running the service has none", async () => {
    await testEnv.DB.prepare(
      "INSERT OR IGNORE INTO teams (id, team_number, name, created_at, updated_at) VALUES ('frc4242', 4242, 'No Box', 0, 0)",
    ).run();
    const client = await newClient({
      teamId: "frc4242",
      scopes: ["edge:shop:print", "edge:orders:lookup"],
    });
    const { access_token } = await appToken(client);
    const res = await connect("/edge/printers", access_token);
    expect(res.status).toBe(409);
    expect(((await res.json()) as { code: string }).code).toBe("no_box");
    const lookup = await post("/edge/lookup", access_token, { url: "https://vendor.test/bolt" });
    expect(((await lookup.json()) as { code: string }).code).toBe("no_box");
  });

  it("looks up a part through the team's box", async () => {
    const client = await newClient({ scopes: ["edge:orders:lookup"] });
    const { access_token } = await appToken(client);
    const res = await post("/edge/lookup", access_token, { url: "https://vendor.test/bolt" });
    expect(await res.json()).toMatchObject({ name: "Bolt", url: "https://vendor.test/bolt" });
    expect((await post("/edge/lookup", access_token, { url: "file:///etc" })).status).toBe(400);
  });

  it("stops a token when its app is removed or the member is no longer one it's open to", async () => {
    const client = await newClient({ scopes: ["members:read"] });
    const member = await createUser();
    const { access_token } = await memberTokens(client, member);
    expect((await connect("/me", access_token)).status).toBe(200);
    await testEnv.DB.prepare("UPDATE core_users SET status = 'rejected' WHERE id = ?")
      .bind(member)
      .run();
    expect((await connect("/me", access_token)).status).toBe(401);

    const app = (await appToken(client)).access_token;
    expect(
      (
        await g3id(`/internal/teams/${client.teamId}/oidc-clients/${client.clientId}`, {
          method: "DELETE",
        })
      ).status,
    ).toBe(200);
    expect((await connect("/me", app)).status).toBe(401);
  });

  it("stops every token and sign-in while Gearbox has the app switched off", async () => {
    const client = await newClient({ scopes: ["members:read"] });
    const member = await createUser();
    const { access_token, refresh_token } = await memberTokens(client, member);
    const app = (await appToken(client)).access_token;
    const sw = (off: unknown) =>
      g3id(`/internal/teams/${client.teamId}/oidc-clients/${client.clientId}/switch`, {
        method: "POST",
        body: { off },
      });
    expect((await sw("yes")).status).toBe(400);
    expect((await sw(true)).status).toBe(200);
    expect((await connect("/me", access_token)).status).toBe(401);
    expect((await connect("/me", app)).status).toBe(401);
    expect(
      (await token({ grant_type: "refresh_token", refresh_token }, basic(client))).status,
    ).toBe(401);
    expect((await token({ grant_type: "client_credentials" }, basic(client))).status).toBe(401);
    const asked = await authRequest(client, { scope: "openid" });
    expect((await approve(asked.query, await sessionCookie(member))).status).not.toBe(200);

    // Back on: new sign-ins work (without asking again), the old tokens stay gone.
    expect((await sw(false)).status).toBe(200);
    expect((await connect("/me", access_token)).status).toBe(401);
    expect((await signIn(client, member, "openid")).status).toBe(200);
    // Removing it still works while it's off.
    await sw(true);
    expect(
      (
        await g3id(`/internal/teams/${client.teamId}/oidc-clients/${client.clientId}`, {
          method: "DELETE",
        })
      ).status,
    ).toBe(200);
  });
});

describe("the app's own box services", () => {
  it("calls its own services, and only its own", async () => {
    const client = await newClient({ scopes: ["edge:own"] });
    const member = await createUser();
    const { access_token } = await memberTokens(client, member, "openid edge:own");
    const res = await connect("/edge/own/scale/weight?unit=g", access_token, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: '{"tare":true}',
    });
    expect(await res.json()).toEqual({
      service: `external:${client.slug}:scale`,
      path: "/weight?unit=g",
      member,
      body: '{"tare":true}',
    });
    // The app token calls as the app: no member.
    const app = (await appToken(client)).access_token;
    expect(await (await connect("/edge/own/scale/weight", app)).json()).toMatchObject({
      member: "",
    });
    const without = await newClient();
    expect(
      (await connect("/edge/own/scale/weight", (await appToken(without)).access_token)).status,
    ).toBe(403);
  });

  it("chooses boxes for its services: an admin's member token or the app's token, never a member's", async () => {
    const client = await newClient({ scopes: ["edge:boxes"] });
    const app = (await appToken(client)).access_token;
    expect(await (await connect("/edge/boxes", app)).json()).toMatchObject({
      team: siteTeamId,
      slug: client.slug,
      method: "GET",
    });
    const put = (accessToken: string) =>
      connect("/edge/boxes/scale", accessToken, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ boxIds: ["box1"] }),
      });
    expect(await (await put(app)).json()).toMatchObject({
      rest: "/services/scale",
      body: { boxIds: ["box1"], options: {}, by: null },
    });
    const admin = await createUser({ isAdmin: true, displayName: "Box Admin" });
    const asAdmin = (await memberTokens(client, admin, "openid edge:boxes")).access_token;
    expect(await (await put(asAdmin)).json()).toMatchObject({
      body: { by: { id: admin, name: "Box Admin" } },
    });
    const student = await createUser();
    const asStudent = (await memberTokens(client, student, "openid edge:boxes")).access_token;
    expect((await put(asStudent)).status).toBe(403);
  });
});
