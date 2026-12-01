// SPDX-License-Identifier: AGPL-3.0-only
import { env } from "cloudflare:test";
import { type TestUser, newTeamId, teamUsers } from "@g3/testing/users";
import { call, callAs, jsonAs } from "@g3/testing/worker";
import { afterEach, describe, expect, it } from "vitest";
import { networkScheduled } from "../src/modules/network";
import { ALL_SERVICES, boxCall, pairBox, runOn, trade } from "./box";

// Each team has its own boxes (roadmap Phase 3, E.1 and E.2; docs/roadmap/edge.md, E.3): each box
// is paired with a code and has its own key and link; admins choose which boxes run each service
// (E.5), and the team's data, settings and days (in its Network box's time zone) are its own.

const database = (env as unknown as { EDGE_DB: D1Database }).EDGE_DB;
const DAY = 86400;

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
    await runOn(a.team.admin, "edge:network", [laser.boxId]);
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
      b.services.some((s) => s.id === "edge:network");
    expect(boxes.filter(runsNetwork).map((b) => b.name)).toEqual(["Shop box"]);

    // Removing a box stops its key and its services.
    await jsonAs(a.team.admin, `/boxes/${laser.boxId}`, { method: "DELETE" });
    expect(await state(a.team.teamId, laser.key)).toBe(401);
    const left = await jsonAs<{ services: { id: string; assigned: unknown[] }[] }>(
      a.team.admin,
      "/services?app=edge",
    );
    expect(left.services.find((s) => s.id === "edge:network")?.assigned).toEqual([]);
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

describe("a team's network data", () => {
  it("is counted per team, even for keys every box sends", async () => {
    const a = await teamWithBox();
    const b = await teamWithBox();
    const ts = Math.floor(Date.now() / 1000 / 300) * 300 - 600;
    for (const [{ team, key }, bytes] of [
      [a, 1000],
      [b, 7000],
    ] as const) {
      await boxCall(team.teamId, key, "/agent/network/usage", {
        method: "POST",
        body: JSON.stringify({ samples: [[ts, "_wan", bytes, 0]], clients: [] }),
      });
    }
    const used = async (user: typeof a.team.student) =>
      (await jsonAs<{ used: number }>(user, "/network/overview")).used;
    expect(await used(a.team.student)).toBe(1000);
    expect(await used(b.team.student)).toBe(7000);
  });

  it("starts a new team with no cap set and cycles from the 1st", async () => {
    const team = teamUsers(newTeamId());
    expect(await jsonAs(team.student, "/network/settings")).toEqual({
      capBytes: 0,
      cycleStartDay: 1,
    });
  });
});

describe("local time", () => {
  it("is the box's: days and 'until midnight' grants follow the zone it reports", async () => {
    const { team, key } = await teamWithBox();
    const mac = "02:aa:bb:cc:dd:01";
    const now = Math.floor(Date.now() / 1000);
    await boxCall(team.teamId, key, "/agent/network/usage", {
      method: "POST",
      headers: { "X-G3-Agent-Time-Zone": "Pacific/Auckland" },
      body: JSON.stringify({
        samples: [[Math.floor(now / 300) * 300 - 300, mac, 10, 10]],
        clients: [{ mac, hostname: "laptop", ip: "192.168.50.9" }],
      }),
    });
    await new Promise((r) => setTimeout(r, 50));
    expect(await jsonAs(team.student, "/me")).toMatchObject({ timeZone: "Pacific/Auckland" });

    const grant = await jsonAs<{ expiresAt: number }>(team.admin, "/network/control/grants", {
      method: "POST",
      body: { mac, blocklistId: null, duration: "today" },
    });
    const midnight = new Intl.DateTimeFormat("en-US", {
      timeZone: "Pacific/Auckland",
      hourCycle: "h23",
      hour: "numeric",
      minute: "numeric",
    }).format(new Date(grant.expiresAt * 1000));
    expect(midnight).toBe("00:00");
    expect(grant.expiresAt - now).toBeLessThanOrEqual(DAY);
  });
});

describe("the nightly rollup", () => {
  it("rolls each team's old rows into its own, in its box's days", async () => {
    const a = await teamWithBox();
    const b = await teamWithBox();
    const old = Math.floor((Date.now() / 1000 - 40 * DAY) / 3600) * 3600;
    for (const { team } of [a, b]) {
      await database
        .prepare(
          "INSERT INTO net_usage (team_id, mac, ts, dl_bytes, ul_bytes) VALUES (?1, '_wan', ?2, 5, 1), (?1, '_wan', ?3, 7, 1)",
        )
        .bind(team.teamId, old, old + 300)
        .run();
      await database
        .prepare(
          "INSERT INTO net_site_usage (team_id, mac, ts, site, dl_bytes, ul_bytes) VALUES (?, 'm', ?, 'x.com', 3, 1)",
        )
        .bind(team.teamId, old)
        .run();
    }
    await database
      .prepare(
        "INSERT INTO net_settings (team_id, cap_bytes, cycle_start_day, updated_at, time_zone) VALUES (?, 0, 1, 1, 'Pacific/Auckland') ON CONFLICT (team_id) DO UPDATE SET time_zone = excluded.time_zone",
      )
      .bind(b.team.teamId)
      .run();

    await networkScheduled(env as never);

    for (const { team } of [a, b]) {
      const hourly = await database
        .prepare("SELECT ts, dl_bytes AS dl FROM net_usage_hourly WHERE team_id = ?")
        .bind(team.teamId)
        .all<{ ts: number; dl: number }>();
      expect(hourly.results).toEqual([{ ts: old, dl: 12 }]);
      const raw = await database
        .prepare("SELECT count(*) AS n FROM net_usage WHERE team_id = ?")
        .bind(team.teamId)
        .first<{ n: number }>();
      expect(raw?.n).toBe(0);
    }
    const day = async (teamId: string) =>
      (
        await database
          .prepare("SELECT ts FROM net_site_usage_daily WHERE team_id = ?")
          .bind(teamId)
          .first<{ ts: number }>()
      )?.ts;
    // A (no zone reported): a UTC day. B: Auckland's standard-time day (UTC+12).
    expect(await day(a.team.teamId)).toBe(Math.floor(old / DAY) * DAY);
    expect(await day(b.team.teamId)).toBe(Math.floor((old + 12 * 3600) / DAY) * DAY - 12 * 3600);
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
