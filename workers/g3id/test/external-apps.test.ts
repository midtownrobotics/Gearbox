// SPDX-License-Identifier: AGPL-3.0-only
import { exports } from "cloudflare:workers";
import { externalAppOriginVia } from "@g3/site-config";
import { describe, expect, it } from "vitest";
import { siteTeamId } from "../src/lib/team";
import {
  answer,
  checkSession,
  codeFrom,
  newClient,
  openSession,
  signIn,
  token,
} from "./app-helpers";
import { createTeam, createUser, g3id, sessionCookie, testEnv } from "./helpers";

// Opening a team's external app (src/lib/external-apps.ts, src/routes/external-apps.ts;
// docs/roadmap/connections.md, "Sign-in through the gateway"): the platform makes a client, a
// member agrees on their team's address, and the gateway trades the code for a session on the
// app's address, which it checks on every request for who it is and a token for the app.

const asKiosk = async (cookie: string) => {
  await testEnv.SESSIONS.put(
    `session:${cookie.split("=")[1]}:meta`,
    JSON.stringify({ sessionType: "pin", kioskDeviceId: 1 }),
  );
  return cookie;
};

describe("opening a team's external app", () => {
  it("asks once, then gives the gateway a session that says who the member is", async () => {
    const client = await newClient({ scopes: ["members:read"] });
    const userId = await createUser({ displayName: "Ada Member", isMentor: true });
    const cookie = await sessionCookie(userId);
    const ask = () =>
      g3id(`/external/consent?app=${client.slug}`, {
        cookie,
        headers: { "X-Team-Id": client.teamId },
      });
    const first = await ask();
    expect(first.headers.get("Cache-Control")).toContain("no-store");
    const asked = (await first.json()) as { app: string; items: string[]; consented: boolean };
    expect(asked).toMatchObject({ app: "Robot Stats", consented: false });
    expect(asked.items[0]).toBe("Your name, email address, team and role");
    expect(asked.items.length).toBe(2);

    const code = await codeFrom(
      client,
      await answer(client, cookie, true, "/scores?x=1"),
      "/scores?x=1",
    );
    const opened = await openSession(client, code);
    expect(opened.status).toBe(200);
    const { session, maxAge } = (await opened.json()) as { session: string; maxAge: number };
    expect(maxAge).toBe(30 * 86_400);
    const checked = await checkSession(client, session);
    expect(checked.status).toBe(200);
    const holder = (await checked.json()) as {
      member: Record<string, unknown>;
      token: string;
      expiresIn: number;
    };
    expect(holder.member).toMatchObject({ id: userId, name: "Ada Member", roles: ["mentor"] });
    expect(holder.expiresIn).toBe(900);
    // The token acts as them on the platform API, with the app's scopes.
    const me = await exports.default.fetch(
      new Request("http://g3id/api/connect/me", {
        headers: { Authorization: `Bearer ${holder.token}` },
      }),
    );
    expect(await me.json()).toMatchObject({
      member: { id: userId },
      scopes: ["members:read"],
    });

    // Now it doesn't ask; given more, its sessions end and it asks again.
    expect(((await (await ask()).json()) as { consented: boolean }).consented).toBe(true);
    await g3id(`/internal/teams/${client.teamId}/app-clients`, {
      method: "PUT",
      body: {
        slug: client.slug,
        name: "Robot Stats",
        openTo: "everyone",
        scopes: ["members:read", "chat:dm"],
      },
    });
    expect(((await (await ask()).json()) as { consented: boolean }).consented).toBe(false);
    expect((await checkSession(client, session)).status).toBe(401);
  });

  it("uses a code once, only for its own app and team, and a session only for its own", async () => {
    const client = await newClient();
    const other = await newClient();
    const cookie = await sessionCookie(await createUser());
    const code = () => answer(client, cookie).then((res) => codeFrom(client, res));
    // Another app, or another team, can't take it, and it's used up by trying.
    const stolen = await code();
    expect((await openSession(other, stolen)).status).toBe(400);
    expect((await openSession(client, stolen)).status).toBe(400);
    expect(
      (
        await g3id(`/internal/teams/${await createTeam()}/app-sessions`, {
          method: "POST",
          body: { slug: client.slug, code: await code() },
        })
      ).status,
    ).toBe(400);
    const good = await code();
    const opened = await openSession(client, good);
    expect(opened.status).toBe(200);
    // Used up.
    expect((await openSession(client, good)).status).toBe(400);
    expect((await openSession(client, "made-up")).status).toBe(400);

    const { session } = (await opened.json()) as { session: string };
    expect((await checkSession(other, session)).status).toBe(401);
    expect((await checkSession(client, session, await createTeam())).status).toBe(401);
    expect((await checkSession(client, "made-up")).status).toBe(401);
  });

  it("goes back to the team's home when the member says no, and makes no code", async () => {
    const client = await newClient();
    const res = await answer(client, await sessionCookie(await createUser()), false);
    const { to } = (await res.json()) as { to: string };
    expect(to).not.toContain("signed-in");
    expect(to).not.toContain("code=");
  });

  it("takes the member's answer only as JSON from the page", async () => {
    const client = await newClient();
    const cookie = await sessionCookie(await createUser());
    const res = await exports.default.fetch(
      new Request("http://g3id/api/external/consent", {
        method: "POST",
        headers: { Cookie: cookie, "Content-Type": "text/plain" },
        body: JSON.stringify({ app: client.slug, to: "/", approve: true }),
      }),
    );
    expect(res.status).toBe(415);
  });

  it("refuses the signed out, kiosks, other teams and members it isn't open to", async () => {
    const client = await newClient({ openTo: "mentors" });
    const ask = (cookie?: string) => g3id(`/external/consent?app=${client.slug}`, { cookie });
    expect((await ask()).status).toBe(401);

    const student = await sessionCookie(await createUser());
    expect((await ask(student)).status).toBe(403);
    expect((await answer(client, student)).status).toBe(403);

    // A kiosk's PIN session, even a mentor's.
    const kiosk = await asKiosk(await sessionCookie(await createUser({ isMentor: true })));
    expect((await ask(kiosk)).status).toBe(403);
    expect((await answer(client, kiosk)).status).toBe(403);

    const otherTeam = await createTeam();
    const outsider = await sessionCookie(await createUser({ teamId: otherTeam, isAdmin: true }));
    expect((await ask(outsider)).status).toBe(403);
    // On their own team's address it's no app of theirs.
    expect(
      (
        await g3id(`/external/consent?app=${client.slug}`, {
          cookie: outsider,
          headers: { "X-Team-Id": otherTeam },
        })
      ).status,
    ).toBe(404);

    const pending = await sessionCookie(await createUser({ status: "pending", isMentor: true }));
    expect((await ask(pending)).status).toBe(403);

    const mentor = await sessionCookie(await createUser({ isMentor: true }));
    expect((await ask(mentor)).status).toBe(200);
  });

  it("ends a removed member's session, and every session when the client is deleted", async () => {
    const client = await newClient();
    const userId = await createUser();
    const { session } = await signIn(client, userId);
    await testEnv.DB.prepare("UPDATE core_users SET status = 'rejected' WHERE id = ?")
      .bind(userId)
      .run();
    expect((await checkSession(client, session)).status).toBe(401);

    const second = await signIn(client, await createUser());
    const deleted = await g3id(`/internal/teams/${siteTeamId}/app-clients/${client.clientId}`, {
      method: "DELETE",
    });
    expect(deleted.status).toBe(200);
    expect((await checkSession(client, second.session)).status).toBe(401);
  });

  it("ends its sessions while an operator has it switched off", async () => {
    const client = await newClient();
    const userId = await createUser();
    const { session } = await signIn(client, userId);
    const sw = (off: boolean) =>
      g3id(`/internal/teams/${client.teamId}/app-clients/${client.clientId}/switch`, {
        method: "POST",
        body: { off },
      });
    expect((await sw(true)).status).toBe(200);
    expect((await checkSession(client, session)).status).toBe(401);
    expect((await answer(client, await sessionCookie(userId))).status).toBe(404);
    // Back on: a new sign-in works without asking again; the old session stays gone.
    expect((await sw(false)).status).toBe(200);
    expect((await checkSession(client, session)).status).toBe(401);
    const asked = await g3id(`/external/consent?app=${client.slug}`, {
      cookie: await sessionCookie(userId),
    });
    expect(((await asked.json()) as { consented: boolean }).consented).toBe(true);
  });

  it("rotates a secret, and another team can't rotate or delete it", async () => {
    const client = await newClient();
    const rotated = await g3id(
      `/internal/teams/${siteTeamId}/app-clients/${client.clientId}/secret`,
      { method: "POST" },
    );
    const { clientSecret } = (await rotated.json()) as { clientSecret: string };
    expect(clientSecret).not.toBe(client.clientSecret);
    const form = { grant_type: "client_credentials" };
    expect((await token(form, { id: client.clientId, secret: client.clientSecret })).status).toBe(
      401,
    );
    expect((await token(form, { id: client.clientId, secret: clientSecret })).status).toBe(200);

    const otherTeam = await createTeam();
    for (const [path, method] of [
      [`/${client.clientId}/secret`, "POST"],
      [`/${client.clientId}`, "DELETE"],
    ]) {
      expect(
        (await g3id(`/internal/teams/${otherTeam}/app-clients${path}`, { method })).status,
      ).toBe(404);
    }
  });

  it("goes with its team when the team moves, and is deleted with it", async () => {
    const from = await createTeam();
    const to = from.replace(/^frc/, "ftc");
    const client = await newClient({ teamId: from });
    const userId = await createUser({ teamId: from });
    const { session } = await signIn(client, userId);

    expect(
      (await g3id(`/internal/teams/${from}/move`, { method: "POST", body: { to } })).status,
    ).toBe(200);
    const moved = await testEnv.DB.prepare("SELECT team_id FROM app_clients WHERE id = ?")
      .bind(client.clientId)
      .first<{ team_id: string }>();
    expect(moved?.team_id).toBe(to);
    // Its address changed, so its sessions end; signing in again works at the new one.
    expect((await checkSession({ ...client, teamId: to }, session)).status).toBe(401);
    const again = await signIn(
      { ...client, teamId: to, origin: externalAppOriginVia(undefined, to, client.slug) },
      userId,
    );
    expect(again.member.id).toBe(userId);

    expect((await g3id(`/internal/teams/${to}`, { method: "DELETE" })).status).toBe(200);
    for (const table of ["app_clients", "app_tokens", "app_sessions"]) {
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
    expect(await (await g3id("/external/grants", { cookie })).json()).toEqual([]);

    const { session, token: memberToken } = await signIn(client, userId);
    const granted = await g3id("/external/grants", { cookie });
    expect(granted.headers.get("Cache-Control")).toContain("no-store");
    expect(await granted.json()).toMatchObject([
      { clientId: client.clientId, name: "Robot Stats", url: `${client.origin}/` },
    ]);

    // Another member can't take it back for them.
    const other = await sessionCookie(await createUser());
    expect(
      (await g3id(`/external/grants/${client.clientId}`, { method: "DELETE", cookie: other }))
        .status,
    ).toBe(404);

    expect(
      (await g3id(`/external/grants/${client.clientId}`, { method: "DELETE", cookie })).status,
    ).toBe(200);
    expect(await (await g3id("/external/grants", { cookie })).json()).toEqual([]);
    // Signed out of it, its token for them stops, and it asks again.
    expect((await checkSession(client, session)).status).toBe(401);
    const me = await exports.default.fetch(
      new Request("http://g3id/api/connect/me", {
        headers: { Authorization: `Bearer ${memberToken}` },
      }),
    );
    expect(me.status).toBe(401);
    const asked = await g3id(`/external/consent?app=${client.slug}`, { cookie });
    expect(((await asked.json()) as { consented: boolean }).consented).toBe(false);

    expect((await g3id("/external/grants")).status).toBe(401);
    expect(
      (await g3id("/external/grants", { cookie: await asKiosk(await sessionCookie(userId)) }))
        .status,
    ).toBe(403);
  });
});
