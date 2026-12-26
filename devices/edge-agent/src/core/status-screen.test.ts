// SPDX-License-Identifier: AGPL-3.0-only
import { expect, it } from "bun:test";
import { statusScreen, statusView } from "./status-screen";

// The box's status screen (Edge's `edge:status`), served at /screen/status.

const data = {
  workerUrl: "https://1648.frcgearbox.com/edge/api",
  boxName: "Pit box",
  version: "0.8.0",
  connected: true,
  addresses: [
    { name: "eth0", addresses: ["192.168.50.1"] },
    { name: "wlan0", addresses: [] },
  ],
  services: [{ name: "Testing: Hello", running: false }],
};

it("shows the box's name, team, addresses and services", () => {
  const view = statusView(data);
  expect(view.title).toBe("Pit box");
  expect(view.team).toBe("Team 1648");
  expect(view.addresses).toEqual([{ name: "eth0", addresses: ["192.168.50.1"] }]);
  expect(view.services).toEqual([{ name: "Testing: Hello", running: false }]);
  // Before Edge has said its name: its hostname.
  expect(statusView({ ...data, boxName: null }).title).not.toBe("");
});

it("keeps every value from ending its script", () => {
  const html = statusScreen({ ...data, boxName: "</script><b>x" });
  expect(html).not.toContain("</script><b>");
  expect(html).toContain("\\u003c/script>\\u003cb>x");
});
