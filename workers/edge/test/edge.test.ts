// SPDX-License-Identifier: AGPL-3.0-only
import { admin, student } from "@g3/testing/users";
import { call, callAs, jsonAs } from "@g3/testing/worker";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { ALL_SERVICES, pairBox } from "./box";

// Edge: the dashboard uses G3ID (admins change things); the team's edge box uses its own key,
// from pairing (a code made on the Boxes page, traded at /agent/pair).

let AGENT_KEY = "";
beforeAll(async () => {
  AGENT_KEY = (await pairBox(admin, "Edge box", ALL_SERVICES)).key;
});
const agent = (path: string, init: RequestInit = {}) =>
  call(path, {
    ...init,
    headers: {
      Authorization: `Bearer ${AGENT_KEY}`,
      "Content-Type": "application/json",
      ...init.headers,
    },
  });

describe("dashboard sign-in", () => {
  it("needs a G3ID session", async () => {
    expect((await call("/me")).status).toBe(401);
    expect(await jsonAs(student, "/me")).toMatchObject({ userId: student.id, isAdmin: false });
  });
});

describe("agent key", () => {
  it("records the box's public address from its uploads, and when it changed", async () => {
    const checkIn = (ip: string) =>
      agent("/agent/network/state", {
        headers: {
          "X-G3-Agent-Version": "test",
          "X-G3-Agent-Started": "1000",
          "CF-Connecting-IP": ip,
        },
      });
    type Boxes = { boxes: { publicIp: string | null; publicIpSince: number | null }[] };
    const publicIp = async (ip: string) =>
      vi.waitFor(async () => {
        const [box] = (await jsonAs<Boxes>(admin, "/boxes")).boxes;
        expect(box?.publicIp).toBe(ip);
        return box?.publicIpSince;
      });

    await checkIn("198.51.100.7");
    const since = await publicIp("198.51.100.7");
    expect(since).toBeTypeOf("number");
    // The same address again keeps its "since"; a new one starts over.
    await checkIn("198.51.100.7");
    expect(await publicIp("198.51.100.7")).toBe(since);
    await checkIn("203.0.113.9");
    expect(await publicIp("203.0.113.9")).toBeGreaterThanOrEqual(since as number);
  });

  it("rejects a missing or wrong key", async () => {
    expect((await call("/agent/network/state")).status).toBe(401);
    const wrong = await call("/agent/network/state", { headers: { Authorization: "Bearer nope" } });
    expect(wrong.status).toBe(401);
    // A G3ID session isn't the agent either.
    expect((await callAs(admin, "/agent/network/state")).status).toBe(401);
  });
});
