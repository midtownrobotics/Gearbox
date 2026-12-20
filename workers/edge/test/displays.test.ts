// SPDX-License-Identifier: AGPL-3.0-only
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
    const token = url.searchParams.get("token") ?? "";

    const signIn = (t: string) =>
      call(`/internal/teams/${team.teamId}/displays/sign-in`, {
        method: "POST",
        body: JSON.stringify({ boxId: box.boxId, output: "HDMI-A-1", token: t }),
      });
    const ok = await signIn(token);
    expect(ok.status).toBe(200);
    expect(await ok.json()).toEqual({
      userId: team.admin.id,
      app: "attendance",
      path: "/kiosk",
      reads: [],
    });
    const wrong = `${token.slice(0, -1)}${token.endsWith("0") ? "1" : "0"}`;
    expect((await signIn(wrong)).status).toBe(403);

    // Saved again (here as another screen that signs in): a new token, and the old one is no good.
    await jsonAs(team.admin, path, { method: "PUT", body: { screen: "pit:monitor" } });
    expect((await signIn(token)).status).toBe(403);
    const monitor = (await (
      await boxCall(team.admin.teamId, box.key, "/agent/displays")
    ).json()) as AgentDisplays;
    const monitorToken = new URL(monitor.displays[0].show.url ?? "").searchParams.get("token");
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
