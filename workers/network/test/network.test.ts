import { env } from "cloudflare:test";
// SPDX-License-Identifier: AGPL-3.0-only
import { admin, kioskAdmin, student } from "@g3/testing/users";
import { newTeamId, teamUsers } from "@g3/testing/users";
import { call, callAs, jsonAs } from "@g3/testing/worker";
import { describe, expect, it } from "vitest";
import { networkScheduled } from "../src/modules/network";
import { fromBox } from "./box";

// Network: the pages use G3ID (admins change things); the team's Network box sends through Edge,
// which checks its key (here, calls as Edge passes them on: test/box.ts).

const database = (env as unknown as { NETWORK_DB: D1Database }).NETWORK_DB;
const DAY = 86400;

/** A team of its own (its Network box's calls are fromBox). */
const newTeam = () => ({ team: teamUsers(newTeamId()) });

const agent = (path: string, init: RequestInit = {}) => fromBox(admin.teamId, path, init);

describe("dashboard sign-in and roles", () => {
  it("needs a G3ID session", async () => {
    expect((await call("/me")).status).toBe(401);
    expect((await call("/network/overview")).status).toBe(401);
    expect(await jsonAs(student, "/me")).toMatchObject({ userId: student.id, isAdmin: false });
  });

  it("keeps per-site browsing data and blocking controls to admins", async () => {
    for (const path of ["/network/sites", "/network/control"]) {
      expect((await callAs(student, path)).status).toBe(403);
      expect((await callAs(kioskAdmin, path)).status).toBe(403);
      expect((await callAs(admin, path)).status).toBe(200);
    }
  });
});

describe("what the Network box sends", () => {
  it("gives the agent the blocking state an admin set", async () => {
    const before = (await (await agent("/state")).json()) as { version: number };
    const created = await callAs(admin, "/network/control/blocklists", {
      method: "POST",
      body: { name: "Games", action: "block", enabled: true, domains: ["Example-Games.com"] },
    });
    expect(created.status).toBeLessThan(300);

    const res = await agent("/state");
    expect(res.status).toBe(200);
    const state = (await res.json()) as {
      version: number;
      blocklists: { action: string; domains: string[] }[];
    };
    expect(state.version).toBeGreaterThan(before.version);
    expect(state.blocklists).toEqual([
      expect.objectContaining({ action: "block", domains: ["example-games.com"] }),
    ]);
    expect(res.headers.get("X-G3-State-Version")).toBe(String(state.version));
  });

  it("rejects bad blocklists", async () => {
    const res = await callAs(admin, "/network/control/blocklists", {
      method: "POST",
      body: { name: "Bad", action: "block", enabled: true, domains: ["not a domain"] },
    });
    expect(res.status).toBe(400);
  });

  it("stores usage the agent pushes, and replays don't double-count", async () => {
    const bucket = Math.floor(Date.now() / 1000 / 300) * 300;
    const batch = {
      samples: [[bucket, "aa:bb:cc:dd:ee:ff", 1000, 200]],
      clients: [{ mac: "aa:bb:cc:dd:ee:ff", hostname: "robot-laptop", ip: "192.168.50.20" }],
    };
    for (let i = 0; i < 2; i++) {
      const res = await agent("/usage", {
        method: "POST",
        body: JSON.stringify(batch),
      });
      expect(res.status).toBe(200);
    }
    const clients = await jsonAs<{ mac: string }[] | { clients: { mac: string }[] }>(
      student,
      "/network/clients",
    );
    expect(JSON.stringify(clients)).toContain("aa:bb:cc:dd:ee:ff");
    // No edge box in tests: the list still loads, without online status.
    const list = await jsonAs<{
      presence: { available: boolean; error: string | null };
      clients: { mac: string; online: boolean | null }[];
    }>(student, "/network/clients");
    expect(list.presence.available).toBe(false);
    expect(list.presence.error).toBeTruthy();
    expect(list.clients.find((c) => c.mac === "aa:bb:cc:dd:ee:ff")?.online).toBeNull();
    expect(
      (
        await agent("/usage", {
          method: "POST",
          body: JSON.stringify({ samples: "x" }),
        })
      ).status,
    ).toBe(400);
  });

  it("stores a push with more clients than fit in one D1 statement", async () => {
    const bucket = Math.floor(Date.now() / 1000 / 300) * 300;
    const macs = Array.from(
      { length: 40 },
      (_, i) => `02:00:00:00:01:${i.toString(16).padStart(2, "0")}`,
    );
    const res = await agent("/usage", {
      method: "POST",
      body: JSON.stringify({
        samples: macs.map((mac) => [bucket, mac, 100, 10]),
        clients: macs.map((mac, i) => ({
          mac,
          hostname: `device-${i}`,
          ip: `192.168.50.${100 + i}`,
        })),
      }),
    });
    expect(res.status).toBe(200);
    const list = await jsonAs<{ clients: { mac: string }[] }>(student, "/network/clients");
    for (const mac of macs) expect(list.clients.some((c) => c.mac === mac)).toBe(true);
  });
});

describe("a team's network data", () => {
  it("is counted per team, even for keys every box sends", async () => {
    const a = newTeam();
    const b = newTeam();
    const ts = Math.floor(Date.now() / 1000 / 300) * 300 - 600;
    for (const [{ team }, bytes] of [
      [a, 1000],
      [b, 7000],
    ] as const) {
      await fromBox(team.teamId, "/usage", {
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
    const { team } = newTeam();
    const mac = "02:aa:bb:cc:dd:01";
    const now = Math.floor(Date.now() / 1000);
    await fromBox(team.teamId, "/usage", {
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
    const a = newTeam();
    const b = newTeam();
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
