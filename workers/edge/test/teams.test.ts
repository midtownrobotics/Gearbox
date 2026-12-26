// SPDX-License-Identifier: AGPL-3.0-only
import { env } from "cloudflare:test";
import { type TestUser, newTeamId, teamUsers } from "@g3/testing/users";
import { call, callAs, jsonAs } from "@g3/testing/worker";
import { afterEach, describe, expect, it } from "vitest";
import { ALL_SERVICES, boxCall, pairBox, runOn, trade } from "./box";

// Each team has its own boxes (roadmap Phase 3, E.1 and E.2; docs/roadmap/edge.md, E.3): each box
// is paired with a code and has its own key and link; admins choose which boxes run each service
// (E.5), and the team's data, settings and days (in its Network box's time zone) are its own.

const database = (env as unknown as { EDGE_DB: D1Database }).EDGE_DB;

async function teamWithBox() {
  const team = teamUsers(newTeamId());
  const box = await pairBox(team.admin, "Edge box", ALL_SERVICES);
  return { team, key: box.key, boxId: box.boxId };
}

async function makeCode(admin: TestUser, body: Record<string, unknown> = { name: "Laser" }) {
  return jsonAs<{ code: string; expiresAt: number }>(
    admin,
    "/boxes/pairing-codes",
    { method: "POST", body: body },
    201,
  );
}

const state = (teamId: string, key: string) =>
  boxCall(teamId, key, "/agent/network/state").then((r) => r.status);

const open: WebSocket[] = [];
afterEach(() => {
  for (const ws of open.splice(0)) ws.close(1000);
});

describe("pairing", () => {
  it("gives each box its own key, which opens only its own team's address", async () => {
    const a = await teamWithBox();
    const b = await teamWithBox();
    expect(await state(a.team.teamId, a.key)).toBe(200);
    expect(await state(b.team.teamId, a.key)).toBe(401);
    // A team with no box at all.
    expect(await state(newTeamId(), a.key)).toBe(401);
  });

  it("starts a new box with no services; only the Network box sends network data", async () => {
    const a = await teamWithBox();
    const laser = await pairBox(a.team.admin, "Laser");
    expect(await state(a.team.teamId, laser.key)).toBe(409);
    const { boxes } = await jsonAs<{ boxes: { name: string; services: { id: string }[] }[] }>(
      a.team.admin,
      "/boxes",
    );
    expect(boxes.map((b) => [b.name, b.services.length])).toEqual([
      ["Edge box", ALL_SERVICES.length],
      ["Laser", 0],
    ]);
  });

  it("takes a code once, only on the team that made it, and only before it expires", async () => {
    const a = teamUsers(newTeamId());
    const b = teamUsers(newTeamId());
    const { code } = await makeCode(a.admin);
    await expect(trade(b.admin.teamId, code)).rejects.toThrow("400");
    // Typed in lower case without its dash still works.
    const box = await trade(a.admin.teamId, code.toLowerCase().replace("-", ""));
    expect(box).toMatchObject({ name: "Laser" });
    await expect(trade(a.admin.teamId, code)).rejects.toThrow("400");

    const late = await makeCode(a.admin);
    await database
      .prepare("UPDATE edge_pairing_codes SET expires_at = 1 WHERE team_id = ?")
      .bind(a.admin.teamId)
      .run();
    await expect(trade(a.admin.teamId, late.code)).rejects.toThrow("400");
  });

  it("re-pairs a box: same box, new key, and the old key stops working", async () => {
    const a = await teamWithBox();
    const { code } = await makeCode(a.team.admin, { boxId: a.boxId });
    const again = await trade(a.team.teamId, code);
    expect(again).toMatchObject({ boxId: a.boxId, name: "Edge box" });
    expect(await state(a.team.teamId, a.key)).toBe(401);
    expect(await state(a.team.teamId, again.key)).toBe(200);
  });

  it("lets admins move a service to another box, rename and remove boxes", async () => {
    const a = await teamWithBox();
    const laser = await pairBox(a.team.admin, "Laser");
    await runOn(a.team.admin, "network:router", [laser.boxId]);
    expect(await state(a.team.teamId, laser.key)).toBe(200);
    expect(await state(a.team.teamId, a.key)).toBe(409);
    await jsonAs(a.team.admin, `/boxes/${laser.boxId}`, {
      method: "PATCH",
      body: { name: "Shop box" },
    });
    const { boxes } = await jsonAs<{ boxes: { name: string; services: { id: string }[] }[] }>(
      a.team.admin,
      "/boxes",
    );
    const runsNetwork = (b: { services: { id: string }[] }) =>
      b.services.some((s) => s.id === "network:router");
    expect(boxes.filter(runsNetwork).map((b) => b.name)).toEqual(["Shop box"]);

    // Removing a box stops its key and its services.
    await jsonAs(a.team.admin, `/boxes/${laser.boxId}`, { method: "DELETE" });
    expect(await state(a.team.teamId, laser.key)).toBe(401);
    const left = await jsonAs<{ services: { id: string; assigned: unknown[] }[] }>(
      a.team.admin,
      "/services?app=network",
    );
    expect(left.services.find((s) => s.id === "network:router")?.assigned).toEqual([]);
  });

  it("is for admins only, never from a kiosk", async () => {
    const team = teamUsers(newTeamId());
    for (const user of [team.student, team.mentor, team.kioskAdmin]) {
      const made = await callAs(user, "/boxes/pairing-codes", {
        method: "POST",
        body: { name: "Laser" },
      });
      expect(made.status).toBe(403);
      expect((await callAs(user, "/boxes")).status).toBe(403);
    }
  });

  it("never reaches another team's box", async () => {
    const a = await teamWithBox();
    const b = teamUsers(newTeamId());
    for (const [method, path, body] of [
      ["PATCH", `/boxes/${a.boxId}`, { name: "Mine" }],
      ["DELETE", `/boxes/${a.boxId}`, undefined],
      ["GET", `/boxes/${a.boxId}/connection`, undefined],
      ["POST", "/boxes/pairing-codes", { boxId: a.boxId }],
    ] as const) {
      expect((await callAs(b.admin, path, { method, body })).status).toBe(404);
    }
    expect(await state(a.team.teamId, a.key)).toBe(200);
  });
});

describe("a box's link", () => {
  it("is the box's own: another team never sees it connected", async () => {
    const a = await teamWithBox();
    const b = await teamWithBox();
    const res = await boxCall(a.team.teamId, a.key, "/agent/connect", {
      headers: { Upgrade: "websocket" },
    });
    expect(res.status).toBe(101);
    res.webSocket?.accept();
    if (res.webSocket) open.push(res.webSocket);
    const connected = async (admin: TestUser) =>
      (await jsonAs<{ boxes: { connected: boolean }[] }>(admin, "/boxes")).boxes.map(
        (box) => box.connected,
      );
    expect(await connected(a.team.admin)).toEqual([true]);
    expect(await connected(b.team.admin)).toEqual([false]);
  });
});

describe("a box's calls out to the app that owns a service", () => {
  type Passed = { path: string; team: string; box: string; agentVersion: string; body: string };
  it("pass on to the app, with the team and box, only from a box that runs it", async () => {
    const { team, key, boxId } = await teamWithBox();
    const res = await boxCall(team.teamId, key, "/agent/services/network:router/out/usage?x=1", {
      method: "POST",
      body: JSON.stringify({ samples: [] }),
    });
    expect(res.status).toBe(200);
    // Network's answer comes back as it was, its state version too.
    expect(res.headers.get("X-G3-State-Version")).toBe("7");
    expect((await res.json()) as Passed).toMatchObject({
      path: "/api/internal/edge/router/usage?x=1",
      team: team.teamId,
      box: boxId,
      agentVersion: "test",
      body: '{"samples":[]}',
    });
    const laser = await pairBox(team.admin, "Laser");
    const other = await boxCall(
      team.teamId,
      laser.key,
      "/agent/services/network:router/out/usage",
      {
        method: "POST",
        body: "{}",
      },
    );
    expect(other.status).toBe(409);
  });

  it("pass on to Pit for its match log downloader", async () => {
    const team = teamUsers(newTeamId());
    const box = await pairBox(team.admin, "Cart box", ["pit:logs"]);
    const res = await boxCall(
      team.teamId,
      box.key,
      "/agent/services/pit:logs/out/uploads/3/parts/1",
      {
        method: "PUT",
        body: "bytes",
      },
    );
    expect(res.status).toBe(200);
    expect((await res.json()) as Passed).toMatchObject({
      path: "/api/internal/edge/logs/uploads/3/parts/1",
      team: team.teamId,
      box: box.boxId,
      body: "bytes",
    });
  });

  it("keep the paths agents from before services use for Network", async () => {
    const { team, key } = await teamWithBox();
    const state = (await (
      await boxCall(team.teamId, key, "/agent/network/state")
    ).json()) as Passed;
    expect(state.path).toBe("/api/internal/edge/router/state");
    const ack = (await (
      await boxCall(team.teamId, key, "/agent/ack", { method: "POST" })
    ).json()) as Passed;
    expect(ack.path).toBe("/api/internal/edge/router/ack");
  });
});

describe("an app's calls to its services", () => {
  const lookup = (teamId: string, query = "") =>
    call(`/internal/teams/${teamId}/services/orders:lookup/call/${query}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ url: "https://example.com/product" }),
    });

  it("say when no box runs the service, apart from a box that's offline", async () => {
    const none = await lookup(newTeamId());
    expect(none.status).toBe(503);
    expect(await none.json()).toMatchObject({ code: "no_box" });

    const { team } = await teamWithBox();
    const offline = await lookup(team.teamId);
    expect(offline.status).toBe(503);
    expect(await offline.json()).not.toMatchObject({ code: "no_box" });
  });

  it("pass the service its own path, with the service's name encoded as edgeService sends it", async () => {
    const { team, boxId } = await teamWithBox();
    const res = await call(
      `/internal/teams/${team.teamId}/services/${encodeURIComponent("shop:print")}/call/printers?box=${boxId}`,
    );
    // The box isn't connected in tests: what matters is that it got as far as the box, and the
    // agent's own path is /print/printers (link.test.ts checks paths that reach a connected box).
    expect(res.status).toBe(503);
    expect(await res.json()).not.toMatchObject({ code: "no_box" });
  });

  it("list the boxes running it, and only go to one of the team's that does", async () => {
    const a = await teamWithBox();
    const b = await teamWithBox();
    const listed = await call(`/internal/teams/${a.team.teamId}/services/shop:print/boxes`);
    expect(await listed.json()).toEqual({
      boxes: [{ id: a.boxId, name: "Edge box", connected: false }],
    });
    // Another team's box, or a box that doesn't run it.
    expect((await lookup(a.team.teamId, `?box=${b.boxId}`)).status).toBe(404);
    const laser = await pairBox(a.team.admin, "Laser");
    expect((await lookup(a.team.teamId, `?box=${laser.boxId}`)).status).toBe(404);
    expect((await call(`/internal/teams/${a.team.teamId}/services/nope:x/boxes`)).status).toBe(404);
  });
});
