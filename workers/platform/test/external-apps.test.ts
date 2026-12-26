// SPDX-License-Identifier: AGPL-3.0-only
import { env } from "cloudflare:test";
import { exports } from "cloudflare:workers";
import { externalServerUrl, site } from "@g3/site-config";
import { type TestUser, asUser, teamUsers } from "@g3/testing/users";
import { describe, expect, it } from "vitest";
import {
  MAX_EXTERNAL_APPS,
  addExternalApp,
  externalAppsOf,
  removeExternalApp,
  rotateGatewaySecret,
  slugProblem,
  switchExternalApp,
} from "../src/external-apps";
import type { AppEnv } from "../src/types";

// The registry of a team's external apps (docs/roadmap/connections.md, C.2): what a team's admins
// register, and what the gateway reads to forward to the team's server.

const testEnv = env as unknown as AppEnv["Bindings"];

const newNumber = () => 20000 + (crypto.getRandomValues(new Uint32Array(1))[0] % 70000);

async function newTeam(program: "frc" | "ftc" = "frc") {
  const number = newNumber();
  const id = `${program}${number}`;
  await testEnv.PLATFORM_DB.prepare(
    `INSERT INTO teams (id, program, team_number, name, country, status, created_at, updated_at)
     VALUES (?1, ?2, ?3, 'A Team', 'US', 'active', 1, 1)`,
  )
    .bind(id, program, number)
    .run();
  return id;
}

const stats = {
  slug: "stats",
  name: "Robot Stats",
  summary: "Our match numbers",
  serverUrl: "https://stats.example.org/",
  openTo: "everyone",
  scopes: ["members:read"],
};

const routesOf = async (teamId: string) =>
  (
    (await (
      await exports.default.fetch(
        new Request(`http://platform/api/internal/teams/${teamId}/external-apps`),
      )
    ).json()) as { apps: { slug: string; serverUrl: string; gatewaySecret: string }[] }
  ).apps;

describe("an external app's address part", () => {
  it("is lowercase letters, digits and hyphens, starting with a letter", () => {
    expect(slugProblem("frc1648", "stats")).toBeNull();
    expect(slugProblem("frc1648", "robot-stats-2")).toBeNull();
    expect(slugProblem("ftc12345", "stats")).toBeNull();
    for (const bad of ["", "2stats", "Stats", "stats-", "st_ats", "stats.io", "a".repeat(31)]) {
      expect(slugProblem("frc1648", bad), bad).not.toBeNull();
    }
  });

  it("can't contain “external”, which would make its address read as another", () => {
    expect(slugProblem("frc1648", "external")).not.toBeNull();
    expect(slugProblem("frc1648", "stats-external")).not.toBeNull();
    expect(slugProblem("frc1648", "a-external-1648")).not.toBeNull();
  });
});

describe("an external app's server address", () => {
  it("is an https address on a public name", () => {
    expect(externalServerUrl("https://stats.example.org/", false)).toEqual({
      url: "https://stats.example.org",
    });
    expect(externalServerUrl(" https://robots.team254.com/stats ", false)).toEqual({
      url: "https://robots.team254.com/stats",
    });
  });

  it("is never an IP address, a local name or one of the platform's hosts", () => {
    for (const bad of [
      "http://stats.example.org",
      "https://10.0.0.2",
      "https://127.0.0.1:8080",
      "https://[::1]",
      "https://0x7f000001",
      "https://2130706433",
      "https://localhost",
      "https://printer",
      "https://nas.local",
      "https://box.lan",
      "https://router.home.arpa",
      `https://${site.platformDomain}`,
      `https://1648.${site.platformDomain}`,
      `https://stats-external-1648.${site.platformDomain}`,
      `https://1648-dev.${site.staging.domain}`,
      "https://user:pass@stats.example.org",
      "https://stats.example.org/?x=1",
      "ftp://stats.example.org",
      "stats.example.org",
    ]) {
      expect("error" in externalServerUrl(bad, false), bad).toBe(true);
    }
  });

  it("can be on the site's own domain only by a name the site lists", () => {
    for (const host of site.externalAppServers) {
      expect(externalServerUrl(`https://${host}/`, false)).toEqual({ url: `https://${host}` });
      for (const bad of [`http://${host}`, `https://a.${host}`, `https://a-${host}`]) {
        expect("error" in externalServerUrl(bad, false), bad).toBe(true);
      }
    }
  });

  it("can be the creator's own computer, only in local dev", () => {
    expect(externalServerUrl("http://localhost:3000", true)).toEqual({
      url: "http://localhost:3000",
    });
    expect(externalServerUrl("http://127.0.0.1:3000", true)).toEqual({
      url: "http://127.0.0.1:3000",
    });
    expect("error" in externalServerUrl("http://localhost:3000", false)).toBe(true);
    expect("error" in externalServerUrl("http://10.0.0.2:3000", true)).toBe(true);
  });
});

describe("registering an external app", () => {
  it("shows its gateway secret once, keeps it encrypted, and gives the gateway the secret", async () => {
    const team = await newTeam();
    const added = await addExternalApp(testEnv, team, stats, "u-admin");
    if (!("app" in added)) throw new Error(added.error);
    expect(added.app).toMatchObject({
      slug: "stats",
      name: "Robot Stats",
      serverUrl: "https://stats.example.org",
      openTo: "everyone",
      scopes: ["members:read"],
      chatChannel: null,
      createdBy: "u-admin",
    });
    expect(added.gatewaySecret).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(JSON.stringify(added.app)).not.toContain(added.gatewaySecret);

    const stored = await testEnv.PLATFORM_DB.prepare(
      "SELECT gateway_secret FROM external_apps WHERE team_id = ?",
    )
      .bind(team)
      .first<{ gateway_secret: string }>();
    expect(stored?.gateway_secret).not.toContain(added.gatewaySecret);

    const listed = await externalAppsOf(testEnv, team);
    expect(listed).toEqual([added.app]);
    expect(JSON.stringify(listed)).not.toContain(added.gatewaySecret);

    expect(await routesOf(team)).toEqual([
      {
        slug: "stats",
        name: "Robot Stats",
        serverUrl: "https://stats.example.org",
        openTo: "everyone",
        gatewaySecret: added.gatewaySecret,
        switchedOff: false,
      },
    ]);
  });

  it("keeps each team's apps to itself, at the same address part", async () => {
    const a = await newTeam();
    const b = await newTeam("ftc");
    const fromA = await addExternalApp(testEnv, a, stats, null);
    const fromB = await addExternalApp(testEnv, b, { ...stats, name: "B's Stats" }, null);
    if (!("app" in fromA) || !("app" in fromB)) throw new Error("not added");
    expect((await externalAppsOf(testEnv, a)).map((app) => app.name)).toEqual(["Robot Stats"]);
    expect((await routesOf(b)).map((app) => app.gatewaySecret)).toEqual([fromB.gatewaySecret]);
    expect(await removeExternalApp(testEnv, a, "stats")).toBe(true);
    expect(await routesOf(a)).toEqual([]);
    expect(await routesOf(b)).toHaveLength(1);
  });

  it("refuses a taken address part, more than the limit, and a bad field", async () => {
    const team = await newTeam();
    expect("app" in (await addExternalApp(testEnv, team, stats, null))).toBe(true);
    expect(await addExternalApp(testEnv, team, stats, null)).toMatchObject({ status: 409 });

    const refused = async (change: Record<string, unknown>) =>
      "error" in
      (await addExternalApp(testEnv, team, { ...stats, slug: "other", ...change }, null));
    expect(await refused({ name: "" })).toBe(true);
    expect(await refused({ summary: "x".repeat(141) })).toBe(true);
    expect(await refused({ openTo: "students" })).toBe(true);
    expect(await refused({ scopes: ["members:write"] })).toBe(true);
    expect(await refused({ scopes: "members:read" })).toBe(true);
    expect(await refused({ serverUrl: "https://10.0.0.2" })).toBe(true);
    // Posting needs the channel it posts to.
    expect(await refused({ scopes: ["chat:post"] })).toBe(true);
    const posting = await addExternalApp(
      testEnv,
      team,
      { ...stats, slug: "poster", scopes: ["chat:post", "members:read"], chatChannel: "C123" },
      null,
    );
    expect(posting).toMatchObject({
      app: { scopes: ["members:read", "chat:post"], chatChannel: "C123" },
    });

    for (let i = 2; i < MAX_EXTERNAL_APPS; i++) {
      const more = await addExternalApp(testEnv, team, { ...stats, slug: `app${i}` }, null);
      expect("app" in more).toBe(true);
    }
    expect(await addExternalApp(testEnv, team, { ...stats, slug: "onemore" }, null)).toMatchObject({
      status: 409,
    });
  });

  it("gives a new gateway secret, and the gateway only knows the new one", async () => {
    const team = await newTeam();
    const added = await addExternalApp(testEnv, team, stats, null);
    if (!("app" in added)) throw new Error(added.error);
    const rotated = await rotateGatewaySecret(testEnv, team, "stats");
    expect(rotated).not.toBeNull();
    expect(rotated).not.toBe(added.gatewaySecret);
    expect((await routesOf(team))[0].gatewaySecret).toBe(rotated);
    expect(await rotateGatewaySecret(testEnv, team, "nothing")).toBeNull();
  });
});

describe("the team's admins manage external apps on Portal", () => {
  const call = (user: TestUser, path: string, init: { method?: string; body?: unknown } = {}) =>
    exports.default.fetch(new Request(`http://platform/api${path}`, asUser(user, init)));

  const clients = async (team: string) =>
    (await (
      await testEnv.G3ID.fetch(`http://g3id/api/internal/teams/${team}/app-clients`)
    ).json()) as [string, unknown][];

  it("adds one with its sign-in client, showing both secrets once", async () => {
    const team = await newTeam();
    const { admin } = teamUsers(team);
    const res = await call(admin, "/team/external-apps", { method: "POST", body: stats });
    expect(res.status).toBe(200);
    const added = (await res.json()) as {
      app: { clientId: string; url: string };
      clientSecret: string;
      gatewaySecret: string;
    };
    expect(added.app.clientId).toBe(`gbx-${team}-stats`);
    expect(added.app.url).toBe(`https://stats-external-${team.slice(3)}.${site.platformDomain}/`);
    expect(added.clientSecret).toBe(`secret-gbx-${team}-stats`);
    expect(added.gatewaySecret).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(await clients(team)).toEqual([
      [
        `gbx-${team}-stats`,
        {
          slug: "stats",
          name: "Robot Stats",
          openTo: "everyone",
          scopes: ["members:read"],
          chatChannel: null,
        },
      ],
    ]);

    const list = (await (await call(admin, "/team/external-apps")).json()) as {
      apps: { slug: string; clientId: string }[];
      apiUrl: string;
    };
    expect(list.apps).toMatchObject([{ slug: "stats", clientId: `gbx-${team}-stats` }]);
    expect(list.apiUrl).toBe(`https://id.${site.platformDomain}/api/connect`);
    expect(JSON.stringify(list)).not.toContain(added.gatewaySecret);

    const log = (await (await call(admin, "/team/log")).json()) as { details: unknown }[];
    expect(log[0].details).toEqual({ what: "External app Robot Stats", changed: ["Added"] });
  });

  it("is only for admins, never on a kiosk", async () => {
    const team = await newTeam();
    const { student, mentor, kioskAdmin: kiosk } = teamUsers(team);
    for (const user of [student, mentor, kiosk]) {
      expect((await call(user, "/team/external-apps")).status).toBe(403);
      expect(
        (await call(user, "/team/external-apps", { method: "POST", body: stats })).status,
      ).toBe(403);
    }
  });

  it("keeps nothing when its sign-in client can't be made", async () => {
    const team = await newTeam();
    const { admin } = teamUsers(team);
    const res = await call(admin, "/team/external-apps", {
      method: "POST",
      body: { ...stats, name: "fail" },
    });
    expect(res.status).toBe(502);
    expect(await externalAppsOf(testEnv, team)).toEqual([]);
  });

  it("changes one and its client, logging which parts", async () => {
    const team = await newTeam();
    const { admin } = teamUsers(team);
    await call(admin, "/team/external-apps", { method: "POST", body: stats });
    const res = await call(admin, "/team/external-apps/stats", {
      method: "PUT",
      body: { ...stats, name: "Stats", openTo: "mentors", slug: "ignored" },
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ app: { slug: "stats", name: "Stats" } });
    expect((await clients(team))[0][1]).toMatchObject({ name: "Stats", openTo: "mentors" });
    const log = (await (await call(admin, "/team/log")).json()) as { details: unknown }[];
    expect(log[0].details).toEqual({
      what: "External app Stats",
      changed: ["Name", "Who can open it"],
    });
    expect(
      (await call(admin, "/team/external-apps/nope", { method: "PUT", body: stats })).status,
    ).toBe(404);
  });

  it("replaces either secret, once", async () => {
    const team = await newTeam();
    const { admin } = teamUsers(team);
    await call(admin, "/team/external-apps", { method: "POST", body: stats });
    const client = await call(admin, "/team/external-apps/stats/secrets/client", {
      method: "POST",
    });
    expect(await client.json()).toEqual({ secret: `new-secret-gbx-${team}-stats` });
    const gateway = (await (
      await call(admin, "/team/external-apps/stats/secrets/gateway", { method: "POST" })
    ).json()) as { secret: string };
    expect((await routesOf(team))[0].gatewaySecret).toBe(gateway.secret);
    expect(
      (await call(admin, "/team/external-apps/stats/secrets/other", { method: "POST" })).status,
    ).toBe(404);
  });

  it("removes one and its client", async () => {
    const team = await newTeam();
    const { admin } = teamUsers(team);
    await call(admin, "/team/external-apps", { method: "POST", body: stats });
    expect((await call(admin, "/team/external-apps/stats", { method: "DELETE" })).status).toBe(200);
    expect(await externalAppsOf(testEnv, team)).toEqual([]);
    expect(await clients(team)).toEqual([[`gbx-${team}-stats`, "deleted"]]);
    expect((await call(admin, "/team/external-apps/stats", { method: "DELETE" })).status).toBe(404);
  });

  it("lists on the home and menu only the apps a member can open, and none on a kiosk", async () => {
    const team = await newTeam();
    const { admin, mentor, student, kioskAdmin: kiosk } = teamUsers(team);
    for (const [slug, openTo] of [
      ["all", "everyone"],
      ["coach", "mentors"],
      ["boss", "admins"],
    ]) {
      await call(admin, "/team/external-apps", {
        method: "POST",
        body: { ...stats, slug, name: slug, openTo },
      });
    }
    const listed = async (user: TestUser) =>
      ((await (await call(user, "/team/apps")).json()) as { external: { slug: string }[] }).external
        .map((a) => a.slug)
        .sort();
    expect(await listed(admin)).toEqual(["all", "boss", "coach"]);
    expect(await listed(mentor)).toEqual(["all", "coach"]);
    expect(await listed(student)).toEqual(["all"]);
    expect(await listed(kiosk)).toEqual([]);
  });

  it("leaves out an app Gearbox switched off, and shows the team's admins why", async () => {
    const team = await newTeam();
    const { admin } = teamUsers(team);
    await call(admin, "/team/external-apps", { method: "POST", body: stats });
    await switchExternalApp(testEnv, team, "stats", true, "Reported");
    const apps = (await (await call(admin, "/team/apps")).json()) as { external: unknown[] };
    expect(apps.external).toEqual([]);
    const list = (await (await call(admin, "/team/external-apps")).json()) as {
      apps: { switchedOff: { reason: string } | null }[];
    };
    expect(list.apps[0].switchedOff).toMatchObject({ reason: "Reported" });
    // The team's admins can still change it, but never switch it back on.
    const put = await call(admin, "/team/external-apps/stats", { method: "PUT", body: stats });
    expect(
      ((await put.json()) as { app: { switchedOff: unknown } }).app.switchedOff,
    ).not.toBeNull();
  });
});
