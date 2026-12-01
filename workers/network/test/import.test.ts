// SPDX-License-Identifier: AGPL-3.0-only
import { env } from "cloudflare:test";
import { teamUsers } from "@g3/testing/users";
import { jsonAs } from "@g3/testing/worker";
import { describe, expect, it } from "vitest";
import { continueAllImports, continueImport } from "../src/lib/import";
import type { AppEnv } from "../src/types";
import { OLD_TEAM } from "./edge-stub";

// The one-time copy of a team's network data from Edge's database (src/lib/import.ts), against a
// stand-in Edge (test/edge-stub.ts) that has OLD_TEAM's settings, a device and a blocklist.

const bindings = env as unknown as AppEnv["Bindings"];
const team = teamUsers(OLD_TEAM);

describe("the copy from Edge", () => {
  it("brings a team's settings, devices and blocking over, once, and says when it's done", async () => {
    expect(await jsonAs(team.admin, "/me")).toMatchObject({ importing: true });
    await continueAllImports(bindings);
    // Running again changes nothing.
    await continueImport(bindings, OLD_TEAM);

    expect(await jsonAs(team.admin, "/me")).toMatchObject({
      importing: false,
      timeZone: "America/New_York",
    });
    expect(await jsonAs(team.admin, "/network/settings")).toEqual({
      capBytes: 50_000_000_000,
      cycleStartDay: 9,
    });
    const { clients } = await jsonAs<{ clients: { mac: string; name: string }[] }>(
      team.student,
      "/network/clients",
    );
    expect(clients.map((c) => [c.mac, c.name])).toEqual([["02:00:00:00:88:01", "Old laptop"]]);
    const control = await jsonAs<{
      enforce: boolean;
      blocklists: { name: string; domains: string[] }[];
    }>(team.admin, "/network/control");
    expect(control.enforce).toBe(true);
    // It recorded sites in Edge, so it still does (E.8).
    expect((control as unknown as { recordSites: boolean }).recordSites).toBe(true);
    expect(control.blocklists.map((l) => [l.name, l.domains])).toEqual([
      ["Games", ["games.example.com"]],
    ]);
  });
});
