// SPDX-License-Identifier: AGPL-3.0-only
import { env } from "cloudflare:test";
import { newTeamId, teamUsers } from "@g3/testing/users";
import { call, callAs, jsonAs } from "@g3/testing/worker";
import { describe, expect, it } from "vitest";
import { parseServiceList } from "../src/lib/external-services";
import { boxCall, pairBox } from "./box";

// A team's external apps' own services on its boxes (src/lib/external-services.ts;
// docs/roadmap/connections.md, C.8). The tests' platform gives every team the app "stats", and
// its server (vitest.config.mts) serves the list each test sets.

const database = (env as unknown as { EDGE_DB: D1Database }).EDGE_DB;
const BUNDLE = "console.log('scale');\n";
const ID = "external:stats:scale";

async function sha256(text: string) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** A service as an app lists it. */
async function scale(extra: Record<string, unknown> = {}) {
  return {
    name: "scale",
    label: "Scale",
    summary: "Reads the shop's scale.",
    version: "1.0.0",
    bundle: "/bundles/scale.js",
    sha256: await sha256(BUNDLE),
    size: new TextEncoder().encode(BUNDLE).byteLength,
    api: 1,
    boxes: "one",
    permissions: ["usb"],
    options: [{ key: "port", label: "Port", env: "EDGE_SCALE_PORT", default: "" }],
    ...extra,
  };
}

/** Sets the team's stats app's list on its server, and has Edge read it again. */
async function list(teamId: string, services: unknown[]) {
  await fetch(`https://stats.example.org/__list/${teamId}`, {
    method: "POST",
    body: JSON.stringify({ services }),
  });
  await database.prepare("DELETE FROM edge_external_lists WHERE team_id = ?").bind(teamId).run();
}

async function teamWithBox() {
  const team = teamUsers(newTeamId());
  const box = await pairBox(team.admin, "Shop box");
  return { team, ...box };
}

type Listing = {
  services: {
    id: string;
    label: string;
    appName: string;
    page: string | null;
    external: {
      version: string;
      running: string | null;
      permissions: { key: string; approved: boolean; warning: string | null }[];
    } | null;
    assigned: { boxId: string }[];
  }[];
};

const agentServices = (teamId: string, key: string, sandbox = true) =>
  boxCall(teamId, key, "/agent/services", {
    headers: sandbox ? { "X-G3-Agent-Sandbox": "1" } : {},
  }).then((r) => r.json() as Promise<{ services: Record<string, unknown>[] }>);

const internal = (path: string, init: RequestInit = {}) => call(`/internal${path}`, init);

describe("reading an app's list", () => {
  it("takes a good list, and says why a bad one can't be used", async () => {
    const server = "https://stats.example.org";
    expect(parseServiceList({ services: [await scale()] }, server)).toMatchObject({
      services: [{ name: "scale", bundle: `${server}/bundles/scale.js`, permissions: ["usb"] }],
    });
    const bad = async (extra: Record<string, unknown>) =>
      parseServiceList({ services: [await scale(extra)] }, server);
    expect(await bad({ bundle: "https://elsewhere.example.com/x.js" })).toMatchObject({
      error: expect.stringContaining("own server"),
    });
    expect(await bad({ permissions: ["root"] })).toMatchObject({
      error: expect.stringContaining("permission"),
    });
    expect(
      await bad({ options: [{ key: "k", label: "K", env: "EDGE_AGENT_KEY", default: "" }] }),
    ).toMatchObject({ error: expect.stringContaining("option") });
    expect(await bad({ size: 100 * 1024 * 1024 })).toMatchObject({
      error: expect.stringContaining("size"),
    });
    expect(parseServiceList({}, server)).toMatchObject({ error: expect.any(String) });
  });

  it("lists the team's external services beside the built-in ones", async () => {
    const { team } = await teamWithBox();
    await list(team.teamId, [await scale()]);
    const { services } = await jsonAs<Listing>(team.admin, "/services");
    const mine = services.find((s) => s.id === ID);
    expect(mine).toMatchObject({
      label: "Scale",
      appName: "Robot Stats",
      page: null,
      external: { version: "1.0.0", running: null, permissions: [{ key: "usb", approved: false }] },
    });
    expect(services.some((s) => s.id === "shop:print")).toBe(true);
    // One app's.
    const only = await jsonAs<Listing>(team.admin, "/services?app=external:stats");
    expect(only.services.map((s) => s.id)).toEqual([ID]);
  });

  it("leaves out an app Gearbox switched off", async () => {
    const { team } = await teamWithBox();
    await list(team.teamId, [await scale()]);
    await fetch(`https://stats.example.org/__off/${team.teamId}`, { method: "POST" });
    const { services } = await jsonAs<Listing>(team.admin, "/services");
    expect(services.some((s) => s.id === ID)).toBe(false);
    expect(services.some((s) => s.id === "shop:print")).toBe(true);
  });
});

describe("approving and choosing boxes", () => {
  it("runs nothing until an admin approves what it asks for", async () => {
    const { team, boxId, key } = await teamWithBox();
    await list(team.teamId, [await scale()]);
    const choose = (approve?: boolean) =>
      callAs(team.admin, `/services/${ID}`, {
        method: "PUT",
        body: { boxIds: [boxId], options: { [boxId]: { port: "/dev/ttyUSB0" } }, approve },
      });
    const refused = await choose();
    expect(refused.status).toBe(409);
    expect(await refused.json()).toMatchObject({ code: "needs_approval", permissions: ["usb"] });
    expect((await callAs(team.mentor, `/services/${ID}`, { method: "PUT", body: {} })).status).toBe(
      403,
    );

    expect((await choose(true)).status).toBe(200);
    const { services } = await agentServices(team.teamId, key);
    expect(services).toEqual([
      expect.objectContaining({
        service: ID,
        name: expect.stringMatching(/^x-[0-9a-f]{12}$/),
        version: "1.0.0",
        env: { EDGE_SCALE_PORT: "/dev/ttyUSB0" },
        external: { app: "stats", permissions: ["usb"] },
      }),
    ]);
    // An agent that can't run it apart from itself never gets it.
    expect((await agentServices(team.teamId, key, false)).services).toEqual([]);
  });

  it("keeps running the approved version while a new one waits for a new permission", async () => {
    const { team, boxId, key } = await teamWithBox();
    await list(team.teamId, [await scale()]);
    await jsonAs(team.admin, `/services/${ID}`, {
      method: "PUT",
      body: { boxIds: [boxId], options: {}, approve: true },
    });
    // A new version asking for nothing new runs.
    await list(team.teamId, [await scale({ version: "1.1.0" })]);
    expect((await agentServices(team.teamId, key)).services[0]).toMatchObject({ version: "1.1.0" });
    // One asking for the network waits; 1.1.0 runs meanwhile.
    await list(team.teamId, [await scale({ version: "2.0.0", permissions: ["usb", "network"] })]);
    expect((await agentServices(team.teamId, key)).services[0]).toMatchObject({ version: "1.1.0" });
    const { services } = await jsonAs<Listing>(team.admin, "/services?app=external:stats");
    expect(services[0].external).toMatchObject({
      version: "2.0.0",
      running: "1.1.0",
      permissions: [
        { key: "usb", approved: true },
        { key: "network", approved: false, warning: expect.any(String) },
      ],
    });
    await jsonAs(team.admin, `/services/${ID}/approval`, { method: "POST" });
    expect((await agentServices(team.teamId, key)).services[0]).toMatchObject({ version: "2.0.0" });
  });
});

describe("bundles and calls", () => {
  async function running() {
    const box = await teamWithBox();
    await list(box.team.teamId, [await scale()]);
    await jsonAs(box.team.admin, `/services/${ID}`, {
      method: "PUT",
      body: { boxIds: [box.boxId], options: {}, approve: true },
    });
    const [service] = (await agentServices(box.team.teamId, box.key)).services;
    return { ...box, name: String(service.name) };
  }

  it("passes a bundle on only when it's the one listed, and only to a box that runs it", async () => {
    const { team, key, name } = await running();
    const res = await boxCall(team.teamId, key, `/agent/services/${name}/download`);
    expect(res.status).toBe(200);
    expect(await res.text()).toBe(BUNDLE);

    const other = await pairBox(team.admin, "Laser");
    expect((await boxCall(team.teamId, other.key, `/agent/services/${name}/download`)).status).toBe(
      404,
    );

    // The server's bundle no longer matches the hash listed.
    await list(team.teamId, [await scale({ sha256: "0".repeat(64) })]);
    await database
      .prepare("UPDATE edge_external_approvals SET approved_service = NULL WHERE team_id = ?")
      .bind(team.teamId)
      .run();
    await jsonAs(team.admin, `/services/${ID}/approval`, { method: "POST" });
    expect((await boxCall(team.teamId, key, `/agent/services/${name}/download`)).status).toBe(502);
  });

  it("sends a box's calls out to the app's server, with the team and the box", async () => {
    const { team, key, boxId } = await running();
    const res = await boxCall(team.teamId, key, `/agent/services/${ID}/out/reading?g=12`, {
      method: "POST",
      body: JSON.stringify({ grams: 12 }),
    });
    expect(await res.json()).toEqual({
      path: "/gearbox/edge/scale/reading?g=12",
      team: team.teamId,
      box: boxId,
      body: '{"grams":12}',
    });
    const other = await pairBox(team.admin, "Laser");
    expect(
      (await boxCall(team.teamId, other.key, `/agent/services/${ID}/out/reading`)).status,
    ).toBe(409);
  });

  it("calls in only once a version is approved", async () => {
    const { team } = await teamWithBox();
    await list(team.teamId, [await scale()]);
    const res = await internal(`/teams/${team.teamId}/services/${ID}/call/weight`);
    expect(res.status).toBe(503);
    expect(await res.json()).toMatchObject({ code: "no_box" });
  });
});

describe("for the platform API and the platform", () => {
  it("lets the app choose its boxes, but never approve", async () => {
    const { team, boxId, key } = await teamWithBox();
    await list(team.teamId, [await scale()]);
    const path = `/teams/${team.teamId}/external/stats`;
    const listing = (await (await internal(path)).json()) as Listing & {
      boxes: { id: string }[];
    };
    expect(listing.boxes.map((b) => b.id)).toEqual([boxId]);
    expect(listing.services.map((s) => s.id)).toEqual([ID]);

    const choose = () =>
      internal(`${path}/services/scale`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ boxIds: [boxId], options: {} }),
      });
    expect((await choose()).status).toBe(409);
    await jsonAs(team.admin, `/services/${ID}/approval`, { method: "POST" });
    expect((await choose()).status).toBe(200);
    expect((await agentServices(team.teamId, key)).services).toHaveLength(1);
  });

  it("forgets a removed app's services, approvals and list", async () => {
    const { team, boxId, key } = await teamWithBox();
    await list(team.teamId, [await scale()]);
    await jsonAs(team.admin, `/services/${ID}`, {
      method: "PUT",
      body: { boxIds: [boxId], options: {}, approve: true },
    });
    expect(
      (await internal(`/teams/${team.teamId}/external/stats`, { method: "DELETE" })).status,
    ).toBe(200);
    expect((await agentServices(team.teamId, key)).services).toEqual([]);
    const left = await database
      .prepare(
        "SELECT (SELECT COUNT(*) FROM edge_external_approvals WHERE team_id = ?1) + (SELECT COUNT(*) FROM edge_external_lists WHERE team_id = ?1) AS n",
      )
      .bind(team.teamId)
      .first<{ n: number }>();
    expect(left?.n).toBe(0);
  });
});

describe("screens for boxes' displays", () => {
  const SCREEN = {
    name: "big",
    label: "Big scale",
    summary: "The weight, big.",
    path: "/screen/big",
  };

  it("takes a service's screens under /screen, and nothing else", async () => {
    const server = "https://stats.example.org";
    const parsed = parseServiceList({ services: [await scale({ screens: [SCREEN] })] }, server);
    expect(parsed).toMatchObject({ services: [{ screens: [{ ...SCREEN, input: "none" }] }] });
    for (const path of ["/jobs", "/screen/../jobs", "/screens", "screen", "/screen/a b"]) {
      const bad = parseServiceList(
        { services: [await scale({ screens: [{ ...SCREEN, path }] })] },
        server,
      );
      expect(bad).toHaveProperty("error");
    }
    const touch = await scale({ screens: [{ ...SCREEN, input: "swipe" }] });
    expect(parseServiceList({ services: [touch] }, server)).toHaveProperty("error");
  });

  it("offers a running service's screen for a display, and the box gets it from the service", async () => {
    const { team, boxId, key } = await teamWithBox();
    await list(team.teamId, [await scale({ permissions: [], screens: [SCREEN] })]);
    const listing = await jsonAs<{ screens: { id: string; service: string | null }[] }>(
      team.admin,
      `/boxes/${boxId}/displays`,
    );
    expect(listing.screens).toContainEqual(
      expect.objectContaining({ id: `${ID}:big`, service: "Scale" }),
    );
    await jsonAs(team.admin, `/boxes/${boxId}/displays/HDMI-A-1`, {
      method: "PUT",
      body: { screen: `${ID}:big` },
    });
    const res = await boxCall(team.teamId, key, "/agent/displays");
    const body = (await res.json()) as { displays: { show: unknown }[] };
    expect(body.displays).toEqual([
      expect.objectContaining({
        show: {
          kind: "service",
          bundle: expect.stringMatching(/^x-[0-9a-f]{12}$/),
          path: "/screen/big",
        },
      }),
    ]);
  });

  it("offers no screen of a service the box can't run", async () => {
    const { team, boxId, key } = await teamWithBox();
    await list(team.teamId, [await scale({ permissions: [], needs: ["cups"], screens: [SCREEN] })]);
    const hardware = await boxCall(team.teamId, key, "/agent/hardware", {
      method: "POST",
      body: JSON.stringify({ arch: "arm64", cups: false, displays: [] }),
    });
    expect(hardware.status).toBe(200);
    const listing = await jsonAs<{ screens: { id: string }[] }>(
      team.admin,
      `/boxes/${boxId}/displays`,
    );
    expect(listing.screens.map((s) => s.id)).toContain("edge:status");
    expect(listing.screens.map((s) => s.id)).not.toContain(`${ID}:big`);
    const refused = await callAs(team.admin, `/boxes/${boxId}/displays/HDMI-A-1`, {
      method: "PUT",
      body: { screen: `${ID}:big` },
    });
    expect(refused.status).toBe(400);
  });

  it("offers no screens of a version nobody approved, and drops a screen its app stops listing", async () => {
    const { team, boxId, key } = await teamWithBox();
    await list(team.teamId, [await scale({ screens: [SCREEN] })]);
    const listing = await jsonAs<{ screens: { id: string }[] }>(
      team.admin,
      `/boxes/${boxId}/displays`,
    );
    expect(listing.screens.map((s) => s.id)).not.toContain(`${ID}:big`);
    const refused = await callAs(team.admin, `/boxes/${boxId}/displays/HDMI-A-1`, {
      method: "PUT",
      body: { screen: `${ID}:big` },
    });
    expect(refused.status).toBe(400);

    await list(team.teamId, [await scale({ permissions: [], screens: [SCREEN] })]);
    await jsonAs(team.admin, `/boxes/${boxId}/displays/HDMI-A-1`, {
      method: "PUT",
      body: { screen: `${ID}:big` },
    });
    await list(team.teamId, [await scale({ permissions: [] })]);
    const res = await boxCall(team.teamId, key, "/agent/displays");
    expect(((await res.json()) as { displays: unknown[] }).displays).toEqual([]);
  });
});
