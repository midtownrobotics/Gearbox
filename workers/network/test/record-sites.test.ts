// SPDX-License-Identifier: AGPL-3.0-only
import { env } from "cloudflare:test";
import { newTeamId, teamUsers } from "@g3/testing/users";
import { callAs, jsonAs } from "@g3/testing/worker";
import { describe, expect, it } from "vitest";
import { fromBox } from "./box";

// Recording the sites each device uses (docs/roadmap/edge.md, E.8): per-student browsing, so it's
// off until a team's admins switch it on, the box is told, and switching it off deletes them.

const database = (env as unknown as { NETWORK_DB: D1Database }).NETWORK_DB;
const sitesOf = async (teamId: string) =>
  (
    await database
      .prepare("SELECT count(*) AS n FROM net_site_usage WHERE team_id = ?")
      .bind(teamId)
      .first<{ n: number }>()
  )?.n ?? 0;

describe("recording sites", () => {
  it("is off for a new team: the box is told, and what it sends is dropped", async () => {
    const team = teamUsers(newTeamId());
    const state = (await (await fromBox(team.teamId, "/state")).json()) as {
      recordSites: boolean;
    };
    expect(state.recordSites).toBe(false);
    const hour = Math.floor(Date.now() / 1000 / 3600) * 3600 - 3600;
    const res = await fromBox(team.teamId, "/sites", {
      method: "POST",
      body: JSON.stringify({ rows: [[hour, "02:00:00:00:77:01", "a.example.com", 10, 1]] }),
    });
    expect(await res.json()).toMatchObject({ ignored: true });
    expect(await sitesOf(team.teamId)).toBe(0);
    expect(await jsonAs(team.admin, "/network/sites")).toMatchObject({ recording: false });
  });

  it("switched on, keeps them; switched off, deletes them and tells the box", async () => {
    const team = teamUsers(newTeamId());
    const switchTo = (recordSites: boolean) =>
      jsonAs(team.admin, "/network/control/settings", {
        method: "PATCH",
        body: { recordSites },
      });
    const before = (await (await fromBox(team.teamId, "/state")).json()) as { version: number };
    await switchTo(true);
    const on = (await (await fromBox(team.teamId, "/state")).json()) as {
      version: number;
      recordSites: boolean;
    };
    expect(on).toMatchObject({ recordSites: true });
    expect(on.version).toBeGreaterThan(before.version);
    const hour = Math.floor(Date.now() / 1000 / 3600) * 3600 - 3600;
    await fromBox(team.teamId, "/sites", {
      method: "POST",
      body: JSON.stringify({ rows: [[hour, "02:00:00:00:77:02", "b.example.com", 10, 1]] }),
    });
    expect(await sitesOf(team.teamId)).toBe(1);

    await switchTo(false);
    expect(await sitesOf(team.teamId)).toBe(0);
    expect(await jsonAs(team.admin, "/network/control")).toMatchObject({ recordSites: false });
  });

  it("is for admins only", async () => {
    const team = teamUsers(newTeamId());
    const res = await callAs(team.mentor, "/network/control/settings", {
      method: "PATCH",
      body: { recordSites: true },
    });
    expect(res.status).toBe(403);
  });
});
