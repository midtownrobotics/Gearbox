// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, test } from "bun:test";
import { BEHIND_METRIC, type DefaultRoute, keepRobotRouteBehind, planRoutes } from "./route";

const NET = "10.16.48";
const robot: DefaultRoute = { gateway: "10.16.48.1", dev: "eth0", metric: 100, protocol: "dhcp" };
const wifi: DefaultRoute = { gateway: "192.168.1.1", dev: "wlan0", metric: 600, protocol: "dhcp" };

/** A stand-in `ip` over a route table, recording what it was asked. */
function fakeIp(table: DefaultRoute[], fail?: RegExp) {
  const calls: string[] = [];
  const run = (args: string[]) => {
    const line = args.join(" ");
    calls.push(line);
    if (fail?.test(line))
      return { ok: false, stdout: "", stderr: "RTNETLINK answers: Operation not permitted" };
    if (args[0] === "-j") return { ok: true, stdout: JSON.stringify(table), stderr: "" };
    const [, verb, , , gateway, , dev, , metric] = args;
    const m = metric === undefined ? undefined : Number(metric);
    const same = (r: DefaultRoute) => r.gateway === gateway && r.dev === dev && r.metric === m;
    if (verb === "add") {
      if (table.some(same))
        return { ok: false, stdout: "", stderr: "RTNETLINK answers: File exists" };
      table.push({ gateway, dev, metric: m });
    } else {
      const i = table.findIndex(same);
      if (i < 0) return { ok: false, stdout: "", stderr: "RTNETLINK answers: No such process" };
      table.splice(i, 1);
    }
    return { ok: true, stdout: "", stderr: "" };
  };
  return { run, calls, table };
}

describe("planRoutes", () => {
  test("moves the robot's route behind the box's internet", () => {
    expect(planRoutes([robot, wifi], NET, ["eth0"])).toEqual({
      action: "move",
      route: robot,
      metric: BEHIND_METRIC,
      behindExists: false,
    });
  });

  test("leaves it when it's the box's only way out", () => {
    expect(planRoutes([robot], NET, ["eth0"])).toEqual({ action: "none", reason: "only-route" });
  });

  test("leaves it when it's already behind", () => {
    const behind = { ...robot, metric: BEHIND_METRIC };
    expect(planRoutes([wifi, behind], NET, ["eth0"])).toEqual({ action: "none", reason: "fine" });
  });

  test("never moves a route that isn't the robot's", () => {
    // A venue's network on the same port, or a gateway off the robot's network.
    expect(planRoutes([{ ...robot, gateway: "10.0.0.1" }, wifi], NET, ["eth0"]).action).toBe(
      "none",
    );
    expect(planRoutes([robot, wifi], NET, ["eth1"]).action).toBe("none");
  });

  test("goes behind a route with an even higher metric", () => {
    const plan = planRoutes([robot, { ...wifi, metric: 60_000 }], NET, ["eth0"]);
    expect(plan).toMatchObject({ action: "move", metric: 60_001 });
  });
});

describe("keepRobotRouteBehind", () => {
  test("adds the route behind, then removes the one in front", () => {
    const ip = fakeIp([{ ...robot }, { ...wifi }]);
    expect(keepRobotRouteBehind(NET, ["eth0"], ip.run)).toEqual({ result: "moved", dev: "eth0" });
    expect(ip.calls.slice(1)).toEqual([
      `route add default via 10.16.48.1 dev eth0 metric ${BEHIND_METRIC}`,
      "route del default via 10.16.48.1 dev eth0 metric 100",
    ]);
    expect(ip.table.map((r) => [r.dev, r.metric])).toEqual([
      ["wlan0", 600],
      ["eth0", BEHIND_METRIC],
    ]);
    // Done: nothing more the next time.
    expect(keepRobotRouteBehind(NET, ["eth0"], ip.run)).toEqual({ result: "fine" });
  });

  test("when the DHCP client puts it back, only removes the one in front", () => {
    const ip = fakeIp([{ ...robot }, { ...wifi }, { ...robot, metric: BEHIND_METRIC }]);
    expect(keepRobotRouteBehind(NET, ["eth0"], ip.run).result).toBe("moved");
    expect(ip.calls.slice(1)).toEqual(["route del default via 10.16.48.1 dev eth0 metric 100"]);
  });

  test("says why when it isn't allowed to", () => {
    const ip = fakeIp([{ ...robot }, { ...wifi }], /^route add/);
    expect(keepRobotRouteBehind(NET, ["eth0"], ip.run)).toEqual({
      result: "failed",
      error: "RTNETLINK answers: Operation not permitted",
    });
    // The route in front stays: never removed without one behind.
    expect(ip.table).toHaveLength(2);
  });

  test("does nothing off the robot's network", () => {
    const ip = fakeIp([{ ...wifi }]);
    expect(keepRobotRouteBehind(NET, [], ip.run)).toEqual({ result: "fine" });
    expect(ip.calls).toEqual([]);
  });
});
