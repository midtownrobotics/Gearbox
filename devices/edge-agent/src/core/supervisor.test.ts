// SPDX-License-Identifier: AGPL-3.0-only
import { afterAll, afterEach, describe, expect, it } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentConfig } from "./config";
import { openDb } from "./db";
import { SERVICE_API } from "./service-api";
import { Supervisor, type WantedService } from "./supervisor";

// The supervisor against a stand-in worker: it downloads bundles, checks them, runs each as its own
// process on a Unix socket, passes requests to it, goes back to the previous bundle when a new one
// keeps failing, and stops what the box no longer runs. The bundles here are tiny scripts that
// speak the service protocol (core/service.ts).

const goodBundle = (text: string) => `
const server = Bun.serve({
  unix: process.env.EDGE_SERVICE_SOCKET,
  fetch: (r) => new URL(r.url).pathname === "/__status" ? Response.json({ ok: true }) : new Response(${JSON.stringify(text)}),
});
process.on("SIGTERM", () => { server.stop(); process.exit(0); });
`;
const crashingBundle = "process.exit(1);";

const bundles = new Map<string, string>();
let wanted: WantedService[] = [];
const worker = Bun.serve({
  port: 0,
  fetch(req) {
    const path = new URL(req.url).pathname;
    if (path === "/agent/services") return Response.json({ services: wanted });
    const m = path.match(/^\/agent\/services\/([a-z]+)\/download$/);
    const want = m && wanted.find((s) => s.name === m[1]);
    const body = want && bundles.get(`${want.name}@${want.version}`);
    return body ? new Response(body) : new Response("no", { status: 404 });
  },
});
afterAll(() => worker.stop());

function publish(name: string, version: string, body: string, damaged = false): WantedService {
  bundles.set(`${name}@${version}`, body);
  const sha = createHash("sha256")
    .update(damaged ? `${body}!` : body)
    .digest("hex");
  return { name, version, sha256: sha, size: body.length, api: SERVICE_API };
}

const dirs: string[] = [];
const running: Supervisor[] = [];
afterEach(async () => {
  for (const s of running.splice(0)) await s.stop();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function supervisor(
  stateDir = mkdtempSync(join(tmpdir(), "sv-")),
  workerUrl = `http://127.0.0.1:${worker.port}`,
) {
  dirs.push(stateDir);
  const config = { workerUrl, stateDir, servicesFromSource: false } as AgentConfig;
  const s = new Supervisor(config, openDb(join(stateDir, "agent.db")), () => ({}), 20);
  running.push(s);
  return s;
}

const until = async (check: () => Promise<boolean> | boolean, ms = 8000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await check()) return;
    await Bun.sleep(50);
  }
  throw new Error("timed out");
};

const answer = async (s: Supervisor, name: string) => {
  const svc = s.get(name);
  if (!svc) return null;
  return svc
    .fetch("/hello")
    .then((r) => r.text())
    .catch(() => null);
};

describe("the supervisor", () => {
  it("downloads a service, runs it in its own process and passes requests to it", async () => {
    wanted = [publish("alpha", "1.0.0", goodBundle("alpha 1"))];
    const s = supervisor();
    await s.start();
    await until(async () => (await answer(s, "alpha")) === "alpha 1");
    const [status] = await s.status();
    expect(status).toMatchObject({ name: "alpha", version: "1.0.0", running: true, error: null });
    expect(status.details).toEqual({ ok: true });
  });

  it("updates to a new version, and goes back when the new one keeps failing", async () => {
    wanted = [publish("beta", "1.0.0", goodBundle("beta 1"))];
    const s = supervisor();
    await s.start();
    await until(async () => (await answer(s, "beta")) === "beta 1");

    wanted = [publish("beta", "1.1.0", goodBundle("beta 1.1"))];
    await s.refresh();
    await until(async () => (await answer(s, "beta")) === "beta 1.1");

    wanted = [publish("beta", "2.0.0", crashingBundle)];
    await s.refresh();
    await until(async () => (await answer(s, "beta")) === "beta 1.1");
    const [status] = await s.status();
    expect(status.version).toBe("1.1.0");
    expect(status.error).toContain("kept failing");
    // The bad version isn't tried again.
    await s.refresh();
    expect((await s.status())[0].version).toBe("1.1.0");
  });

  it("refuses a damaged download, and a bundle for another service API", async () => {
    wanted = [
      publish("gamma", "1.0.0", goodBundle("gamma"), true),
      { ...publish("delta", "1.0.0", goodBundle("delta")), api: SERVICE_API + 1 },
    ];
    const s = supervisor();
    await s.start();
    await until(async () => (await s.status()).length === 2);
    const rows = await s.status();
    expect(rows.find((r) => r.name === "gamma")?.error).toContain("damaged");
    expect(rows.find((r) => r.name === "delta")?.error).toContain("newer agent");
    expect(s.get("gamma")).toBeNull();
    expect(s.get("delta")).toBeNull();
    // Switched off, a service that never started no longer shows its old problem.
    wanted = [];
    await s.refresh();
    expect(await s.status()).toEqual([]);
  });

  it("runs its last list after a restart without the worker (a reboot offline)", async () => {
    wanted = [publish("zeta", "1.0.0", goodBundle("zeta"))];
    const first = supervisor();
    await first.start();
    await until(async () => (await answer(first, "zeta")) === "zeta");
    await first.stop();
    const stateDir = dirs[dirs.length - 1];
    const offline = supervisor(stateDir, "http://127.0.0.1:9");
    await offline.start();
    await until(async () => (await answer(offline, "zeta")) === "zeta");
  });

  it("stops a service the box no longer runs", async () => {
    wanted = [publish("epsilon", "1.0.0", goodBundle("epsilon"))];
    const s = supervisor();
    await s.start();
    await until(async () => (await answer(s, "epsilon")) === "epsilon");
    wanted = [];
    await s.refresh();
    expect(s.get("epsilon")).toBeNull();
    expect(await s.status()).toEqual([]);
  });
});

describe("a service's options", () => {
  it("reach its process as environment variables, and a change restarts it", async () => {
    const echo = `
const server = Bun.serve({
  unix: process.env.EDGE_SERVICE_SOCKET,
  fetch: () => new Response(\`\${process.env.EDGE_LAN_IF}|\${process.env.EDGE_AGENT_KEY ?? ""}\`),
});
process.on("SIGTERM", () => { server.stop(); process.exit(0); });
`;
    const want = publish("eta", "1.0.0", echo);
    wanted = [{ ...want, env: { EDGE_LAN_IF: "eth1", EDGE_AGENT_KEY: "stolen", PATH: "/x" } }];
    const s = supervisor();
    await s.start();
    // Its option, never the box's key (or anything that isn't EDGE_*).
    await until(async () => (await answer(s, "eta")) === "eth1|");
    wanted = [{ ...want, env: { EDGE_LAN_IF: "eth2" } }];
    await s.refresh();
    await until(async () => (await answer(s, "eta")) === "eth2|");
  });
});
