// SPDX-License-Identifier: AGPL-3.0-only
import { env } from "cloudflare:test";
import { newTeamId, teamUsers } from "@g3/testing/users";
import { call, callAs, jsonAs } from "@g3/testing/worker";
import { describe, expect, it } from "vitest";
import { withoutSignInToken } from "../src/lib/display-sign-in";
import { boxCall, pairBox } from "./box";

// What a box's displays show (docs/roadmap/edge.md, E.12): chosen per display by an admin, read by
// the box with its key.

type Listing = {
  reported: boolean;
  outputs: { output: string; connected: boolean; monitor: string | null }[];
  touchscreens: string[];
  screens: { id: string; needsUrl: boolean; signsIn: boolean }[];
  displays: {
    output: string;
    screen: string;
    url: string | null;
    rotation: number;
    signedOut?: { reason: string; adminName: string | null } | null;
  }[];
};
type AgentDisplays = {
  displays: {
    output: string;
    rotation: number;
    touchscreen: string | null;
    show: { kind: string; url?: string };
  }[];
};

const HARDWARE = {
  arch: "arm64",
  displays: [
    { output: "HDMI-A-1", connected: true, monitor: "Pit TV", mode: "1920x1080" },
    { output: "HDMI-A-2", connected: false, monitor: null, mode: null },
  ],
  touchscreens: ["ILITEK Multi-Touch"],
  desktop: false,
};

async function setup() {
  const team = teamUsers(newTeamId());
  const box = await pairBox(team.admin, "Pit box");
  const res = await boxCall(team.admin.teamId, box.key, "/agent/hardware", {
    method: "POST",
    body: JSON.stringify(HARDWARE),
  });
  expect(res.status).toBe(200);
  return { team, box };
}

/** The sign-in code in the address the box gets for one of its displays. */
async function agentCode(teamId: string, key: string, output = "HDMI-A-1"): Promise<string> {
  const body = (await (await boxCall(teamId, key, "/agent/displays")).json()) as AgentDisplays;
  const url = body.displays.find((d) => d.output === output)?.show.url ?? "";
  return new URL(url).searchParams.get("code") ?? "";
}

describe("box displays", () => {
  it("lists the box's displays, touchscreens and the screens there are", async () => {
    const { team, box } = await setup();
    const listing = await jsonAs<Listing>(team.admin, `/boxes/${box.boxId}/displays`);
    expect(listing.reported).toBe(true);
    expect(listing.outputs.map((o) => o.output)).toEqual(["HDMI-A-1", "HDMI-A-2"]);
    expect(listing.touchscreens).toEqual(["ILITEK Multi-Touch"]);
    expect(listing.screens.map((s) => s.id)).toEqual(
      expect.arrayContaining(["edge:status", "edge:url"]),
    );
    expect(listing.displays).toEqual([]);
  });

  it("shows a web address on a display, and the box gets it", async () => {
    const { team, box } = await setup();
    await jsonAs(team.admin, `/boxes/${box.boxId}/displays/HDMI-A-1`, {
      method: "PUT",
      body: {
        screen: "edge:url",
        url: "http://192.168.50.20:8080/board",
        rotation: 90,
        touchscreen: "ILITEK Multi-Touch",
      },
    });
    const listing = await jsonAs<Listing>(team.admin, `/boxes/${box.boxId}/displays`);
    expect(listing.displays).toMatchObject([
      { output: "HDMI-A-1", screen: "edge:url", url: "http://192.168.50.20:8080/board" },
    ]);
    const res = await boxCall(team.admin.teamId, box.key, "/agent/displays");
    const body = (await res.json()) as AgentDisplays;
    expect(body.displays).toEqual([
      expect.objectContaining({
        output: "HDMI-A-1",
        rotation: 90,
        touchscreen: "ILITEK Multi-Touch",
        show: { kind: "url", url: "http://192.168.50.20:8080/board" },
      }),
    ]);
  });

  it("changes a display's screen and clears it", async () => {
    const { team, box } = await setup();
    const path = `/boxes/${box.boxId}/displays/HDMI-A-1`;
    await jsonAs(team.admin, path, {
      method: "PUT",
      body: { screen: "edge:url", url: "https://example.com" },
    });
    await jsonAs(team.admin, path, { method: "PUT", body: { screen: "edge:status" } });
    let body = (await (
      await boxCall(team.admin.teamId, box.key, "/agent/displays")
    ).json()) as AgentDisplays;
    expect(body.displays.map((d) => d.show)).toEqual([{ kind: "status" }]);
    await jsonAs(team.admin, path, { method: "DELETE" });
    body = (await (
      await boxCall(team.admin.teamId, box.key, "/agent/displays")
    ).json()) as AgentDisplays;
    expect(body.displays).toEqual([]);
  });

  it("signs a display in through ID for a screen that needs it, and ends that on a change", async () => {
    const { team, box } = await setup();
    const path = `/boxes/${box.boxId}/displays/HDMI-A-1`;
    const listing = await jsonAs<Listing>(team.admin, `/boxes/${box.boxId}/displays`);
    expect(listing.screens).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: "attendance:kiosk", signsIn: true }),
        expect.objectContaining({ id: "pit:monitor", signsIn: true }),
      ]),
    );
    await jsonAs(team.admin, path, { method: "PUT", body: { screen: "attendance:kiosk" } });
    const body = (await (
      await boxCall(team.admin.teamId, box.key, "/agent/displays")
    ).json()) as AgentDisplays;
    const url = new URL(body.displays[0].show.url ?? "");
    expect(url.pathname).toMatch(/\/id\/api\/auth\/display$/);
    expect(url.searchParams.get("box")).toBe(box.boxId);
    expect(url.searchParams.get("output")).toBe("HDMI-A-1");
    const token = url.searchParams.get("code") ?? "";
    // Until it's used, the box keeps the same address.
    expect(await agentCode(team.admin.teamId, box.key)).toBe(token);

    const signIn = (t: string, output = "HDMI-A-1") =>
      call(`/internal/teams/${team.teamId}/displays/sign-in`, {
        method: "POST",
        body: JSON.stringify({ boxId: box.boxId, output, code: t }),
      });
    const wrong = `${token.slice(0, -1)}${token.endsWith("0") ? "1" : "0"}`;
    expect((await signIn(wrong)).status).toBe(403);
    const ok = await signIn(token);
    expect(ok.status).toBe(200);
    expect(await ok.json()).toEqual({
      userId: team.admin.id,
      app: "attendance",
      path: "/kiosk",
      reads: [],
      name: "Pit box display (HDMI-A-1)",
    });
    // One use only.
    expect((await signIn(token)).status).toBe(403);
    // Spent and not signed in (the ID stand-in says so for HDMI-A-1): its box gets a new code.
    const next = await agentCode(team.admin.teamId, box.key);
    expect(next).not.toBe(token);
    expect((await signIn(next)).status).toBe(200);

    // Saved again (here as another screen that signs in): a new code, and the old one is no good.
    await jsonAs(team.admin, path, { method: "PUT", body: { screen: "pit:monitor" } });
    expect((await signIn(next)).status).toBe(403);
    const monitorToken = await agentCode(team.admin.teamId, box.key);
    // The Monitor also reads who's in the pit from Schedule.
    expect(await (await signIn(monitorToken ?? "")).json()).toMatchObject({
      app: "pit",
      reads: ["schedule"],
    });
    await jsonAs(team.admin, path, { method: "PUT", body: { screen: "edge:status" } });
    const status = (await (
      await boxCall(team.admin.teamId, box.key, "/agent/displays")
    ).json()) as AgentDisplays;
    expect(status.displays.map((d) => d.show)).toEqual([{ kind: "status" }]);
  });

  it("keeps a signed-in display's address, and gives none to one signed out for its admin", async () => {
    const { team, box } = await setup();
    const signIn = (output: string, code: string) =>
      call(`/internal/teams/${team.teamId}/displays/sign-in`, {
        method: "POST",
        body: JSON.stringify({ boxId: box.boxId, output, code }),
      });
    for (const output of ["HDMI-A-2", "DP-9"]) {
      await jsonAs(team.admin, `/boxes/${box.boxId}/displays/${output}`, {
        method: "PUT",
        body: { screen: "attendance:kiosk" },
      });
      const code = await agentCode(team.admin.teamId, box.key, output);
      expect((await signIn(output, code)).status).toBe(200);
      // The ID stand-in says HDMI-A-2 is still signed in, and DP-9 signed out (its admin isn't
      // one): neither gets a new code, so its browser isn't started again for nothing.
      expect(await agentCode(team.admin.teamId, box.key, output)).toBe(code);
    }
  });

  it("refuses a code past its 15 minutes, and gives the box a new one", async () => {
    const { team, box } = await setup();
    await jsonAs(team.admin, `/boxes/${box.boxId}/displays/HDMI-A-1`, {
      method: "PUT",
      body: { screen: "attendance:kiosk" },
    });
    const code = await agentCode(team.admin.teamId, box.key);
    await (env as unknown as { EDGE_DB: D1Database }).EDGE_DB.prepare(
      "UPDATE edge_box_displays SET sign_in_code_expires_at = 1 WHERE team_id = ? AND box_id = ?",
    )
      .bind(team.teamId, box.boxId)
      .run();
    const res = await call(`/internal/teams/${team.teamId}/displays/sign-in`, {
      method: "POST",
      body: JSON.stringify({ boxId: box.boxId, output: "HDMI-A-1", code }),
    });
    expect(res.status).toBe(403);
    expect(await agentCode(team.admin.teamId, box.key)).not.toBe(code);
  });

  it("changes nothing when ID can't sign the display out", async () => {
    const { team, box } = await setup();
    const path = `/boxes/${box.boxId}/displays/DP-DOWN`;
    await jsonAs(team.admin, path, { method: "PUT", body: { screen: "attendance:kiosk" } });
    const put = await callAs(team.admin, path, { method: "PUT", body: { screen: "edge:status" } });
    expect(put.status).toBe(503);
    expect((await callAs(team.admin, path, { method: "DELETE" })).status).toBe(503);
    expect((await callAs(team.admin, `/boxes/${box.boxId}`, { method: "DELETE" })).status).toBe(
      503,
    );
    const listing = await jsonAs<Listing>(team.admin, `/boxes/${box.boxId}/displays`);
    expect(listing.displays.map((d) => d.screen)).toEqual(["attendance:kiosk"]);
  });

  it("says when a display that signs in was signed out, and why", async () => {
    const { team, box } = await setup();
    // The ID stand-in signed DP-9's display out: its admin, Alex Admin, no longer is one.
    for (const output of ["DP-9", "HDMI-A-1"]) {
      await jsonAs(team.admin, `/boxes/${box.boxId}/displays/${output}`, {
        method: "PUT",
        body: { screen: "attendance:kiosk" },
      });
    }
    const listing = await jsonAs<Listing>(team.admin, `/boxes/${box.boxId}/displays`);
    const of = (output: string) => listing.displays.find((d) => d.output === output)?.signedOut;
    expect(of("DP-9")).toMatchObject({ reason: "admin", adminName: "Alex Admin" });
    expect(of("HDMI-A-1")).toBeNull();
  });

  it("refuses what isn't a screen, an address or a turn", async () => {
    const { team, box } = await setup();
    const path = `/boxes/${box.boxId}/displays/HDMI-A-1`;
    const put = (body: unknown) => callAs(team.admin, path, { method: "PUT", body });
    expect((await put({ screen: "edge:nothing" })).status).toBe(400);
    expect((await put({ screen: "edge:url" })).status).toBe(400);
    expect((await put({ screen: "edge:url", url: "javascript:alert(1)" })).status).toBe(400);
    expect((await put({ screen: "edge:url", url: "file:///etc/passwd" })).status).toBe(400);
    expect((await put({ screen: "edge:status", rotation: 45 })).status).toBe(400);
    expect((await put({ screen: "edge:status", touchscreen: "a\nb" })).status).toBe(400);
    const bad = await callAs(team.admin, `/boxes/${box.boxId}/displays/..%2Fetc`, {
      method: "PUT",
      body: { screen: "edge:status" },
    });
    expect(bad.status).toBe(400);
  });

  it("is for admins only", async () => {
    const { team, box } = await setup();
    const path = `/boxes/${box.boxId}/displays/HDMI-A-1`;
    expect((await callAs(team.student, `/boxes/${box.boxId}/displays`)).status).toBe(403);
    expect(
      (await callAs(team.mentor, path, { method: "PUT", body: { screen: "edge:status" } })).status,
    ).toBe(403);
  });

  it("forgets a box's displays when the box is removed", async () => {
    const { team, box } = await setup();
    await jsonAs(team.admin, `/boxes/${box.boxId}/displays/HDMI-A-1`, {
      method: "PUT",
      body: { screen: "edge:status" },
    });
    await jsonAs(team.admin, `/boxes/${box.boxId}`, { method: "DELETE" });
    const again = await pairBox(team.admin, "Pit box");
    const listing = await jsonAs<Listing>(team.admin, `/boxes/${again.boxId}/displays`);
    expect(listing.displays).toEqual([]);
  });
});

describe("a display's sign-in token on the box's page", () => {
  it("is left out of the address the page shows, and nothing else is", () => {
    const signIn = "https://1648.example.org/id/api/auth/display?box=b1&output=HDMI-A-1&token=abc";
    expect(withoutSignInToken(signIn)).toBe(
      "https://1648.example.org/id/api/auth/display?box=b1&output=HDMI-A-1",
    );
    expect(withoutSignInToken("https://example.com/?token=mine")).toBe(
      "https://example.com/?token=mine",
    );
  });
});
