// SPDX-License-Identifier: AGPL-3.0-only
import { expect, it } from "bun:test";
import { statusScreen } from "./status-screen";

// The box's status screen (Edge's `edge:status`), served at /screen/status.

it("shows the box's team, addresses and services, escaped", () => {
  const html = statusScreen({
    workerUrl: "https://1648.frcgearbox.com/edge/api",
    version: "0.8.0",
    connected: true,
    addresses: [{ name: "eth0", addresses: ["192.168.50.1"] }],
    services: [{ name: "<print>", running: false }],
  });
  expect(html).toContain("Team 1648");
  expect(html).toContain("192.168.50.1");
  expect(html).toContain("&lt;print&gt;");
  expect(html).not.toContain("<print>");
});
