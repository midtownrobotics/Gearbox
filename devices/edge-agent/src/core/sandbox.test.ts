// SPDX-License-Identifier: AGPL-3.0-only
import { afterAll, afterEach, describe, expect, it } from "bun:test";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentConfig } from "./config";
import { openDb } from "./db";
import {
  type ExternalRunner,
  type SandboxInstance,
  type SandboxPaths,
  type UnitState,
  checkInstance,
  dropIn,
  envFile,
  parseShow,
  passedOn,
  readStatus,
} from "./sandbox";
import { applyOnce, installSandbox } from "./sandbox-apply";
import { SERVICE_API } from "./service-api";
import { Supervisor, type WantedService } from "./supervisor";

// The sandbox for external apps' services (core/sandbox.ts, core/sandbox-apply.ts): what the root
// helper takes from the agent, what it writes, and how the supervisor follows the units. systemd
// is a stand-in here; the units themselves are tried on a real box (docs/roadmap/connections.md).

const NAME = "x-0123456789ab";
const TOKEN_A = "a".repeat(32);
const TOKEN_B = "b".repeat(32);

const instance = (extra: Partial<SandboxInstance> = {}): SandboxInstance => ({
  name: NAME,
  version: "1.0.0",
  permissions: ["usb"],
  env: { EDGE_SCALE_PORT: "/dev/ttyUSB0" },
  serviceToken: TOKEN_A,
  agentToken: TOKEN_B,
  ...extra,
});

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
const tempDir = () => {
  const dir = mkdtempSync(join(tmpdir(), "sandbox-"));
  dirs.push(dir);
  return dir;
};

function paths(): SandboxPaths {
  const root = tempDir();
  const p: SandboxPaths = {
    agentDir: join(root, "agent/ext"),
    bundlesFrom: join(root, "agent/services"),
    agentRun: join(root, "run/agent"),
    bundlesTo: join(root, "opt/ext"),
    envDir: join(root, "etc/ext"),
    unitDir: join(root, "systemd"),
    serviceRun: join(root, "run/ext"),
    serviceState: [join(root, "state"), join(root, "private")],
    binary: "/opt/g3-edge/current/g3-edge-agent",
    groupFile: join(root, "group"),
  };
  for (const dir of [p.agentDir, p.bundlesFrom, p.unitDir]) mkdirSync(dir, { recursive: true });
  writeFileSync(p.groupFile, "root:x:0:\nplugdev:x:46:\naudio:x:29:\n");
  return p;
}

describe("what the helper takes from the agent", () => {
  it("takes a checked instance", () => {
    const checked = checkInstance(instance({ permissions: ["usb", "audio", "usb"] }));
    expect(checked).toEqual({ ok: instance({ permissions: ["audio", "usb"] }) });
  });

  it("refuses names, versions, permissions and options it doesn't know", () => {
    const bad = (extra: Record<string, unknown>) =>
      "error" in checkInstance({ ...instance(), ...extra });
    expect(bad({ name: "shop-print" })).toBe(true);
    expect(bad({ name: "x-../../etc" })).toBe(true);
    expect(bad({ version: "../1" })).toBe(true);
    expect(bad({ version: ".." })).toBe(true);
    expect(bad({ permissions: ["root"] })).toBe(true);
    expect(bad({ permissions: ["constructor"] })).toBe(true);
    expect(bad({ serviceToken: "/etc/shadow" })).toBe(true);
    expect(bad({ env: { PATH: "/tmp" } })).toBe(true);
    expect(bad({ env: { EDGE_AGENT_KEY: "x" } })).toBe(true);
    expect(bad({ env: { EDGE_SERVICE_SOCKET: "/tmp/x" } })).toBe(true);
    expect(bad({ env: { EDGE_AGENT_SOCKET: "/tmp/x" } })).toBe(true);
    expect(bad({ env: { EDGE_X: "a\nExecStart=/bin/sh" } })).toBe(true);
    expect(bad({ env: { EDGE_X: 1 } })).toBe(true);
  });

  it("writes permissions as fixed lines, leaving out a group the box lacks", () => {
    const has = (g: string) => g === "plugdev";
    const out = dropIn(instance({ permissions: ["network", "serial", "usb"] }), has);
    expect(out.text).toContain("SupplementaryGroups=plugdev");
    expect(out.text).not.toContain("dialout");
    expect(out.text).toContain("AmbientCapabilities=CAP_NET_ADMIN");
    expect(out.missing).toEqual(["serial"]);
  });

  it("quotes every option, and adds only the sandbox's own variables", () => {
    const p = paths();
    const text = envFile(p, instance({ env: { EDGE_NOTE: 'say "hi" \\ $HOME' } }));
    expect(text).toContain('EDGE_NOTE="say \\"hi\\" \\\\ $HOME"');
    expect(text).toContain(`EDGE_SERVICE_SOCKET="${p.serviceRun}/${NAME}/${TOKEN_A}.sock"`);
    expect(text).toContain(`EDGE_AGENT_SOCKET="${p.agentRun}/out/${TOKEN_B}.sock"`);
    expect(text).toContain(`EDGE_SERVICE_API="${SERVICE_API}"`);
    expect(text).not.toContain("EDGE_AGENT_KEY");
  });

  it("reads systemctl show", () => {
    expect(
      parseShow(
        "ActiveState=active\nMainPID=812\nNRestarts=2\nExecMainStatus=0\nLoadState=loaded\n",
      ),
    ).toEqual({ active: true, state: "active", pid: 812, restarts: 2, exitStatus: 0 });
    expect(parseShow("LoadState=not-found\nActiveState=inactive\n")).toBeNull();
  });
});

describe("the root helper", () => {
  const BUNDLE = "console.log('scale');";

  function setUp(p: SandboxPaths, wanted: unknown[], bundle = BUNDLE) {
    mkdirSync(join(p.bundlesFrom, NAME), { recursive: true });
    writeFileSync(join(p.bundlesFrom, NAME, "1.0.0.js"), bundle);
    writeFileSync(join(p.agentDir, "wanted.json"), JSON.stringify({ instances: wanted }));
  }

  function systemd() {
    const calls: string[] = [];
    const run = (args: string[]) => {
      calls.push(args.join(" "));
      return true;
    };
    return { calls, run };
  }

  it("copies the bundle, writes its unit's files, and starts it once", () => {
    const p = paths();
    setUp(p, [instance()]);
    const sd = systemd();
    expect(applyOnce(p, sd.run)).toBe(0);
    expect(readFileSync(join(p.bundlesTo, `${NAME}.js`), "utf8")).toBe(BUNDLE);
    expect(statSync(join(p.envDir, `${NAME}.env`)).mode & 0o777).toBe(0o600);
    const drop = readFileSync(
      join(p.unitDir, `g3-edge-ext@${NAME}.service.d`, "50-permissions.conf"),
      "utf8",
    );
    expect(drop).toContain("SupplementaryGroups=plugdev");
    expect(sd.calls).toEqual([
      "daemon-reload",
      `reset-failed g3-edge-ext@${NAME}.service`,
      `restart g3-edge-ext@${NAME}.service`,
    ]);
    expect(readStatus(p).errors).toEqual({});

    // Nothing changed: only started, in case it had stopped.
    const again = systemd();
    applyOnce(p, again.run);
    expect(again.calls).toEqual([`start g3-edge-ext@${NAME}.service`]);
  });

  it("stops and removes a service the agent no longer wants, with its data", () => {
    const p = paths();
    setUp(p, [instance()]);
    applyOnce(p, systemd().run);
    mkdirSync(join(p.serviceState[1], NAME), { recursive: true });
    writeFileSync(join(p.agentDir, "wanted.json"), JSON.stringify({ instances: [] }));
    const sd = systemd();
    applyOnce(p, sd.run);
    expect(sd.calls).toContain(`stop g3-edge-ext@${NAME}.service`);
    expect(existsSync(join(p.envDir, `${NAME}.env`))).toBe(false);
    expect(existsSync(join(p.bundlesTo, `${NAME}.js`))).toBe(false);
    expect(existsSync(join(p.serviceState[1], NAME))).toBe(false);
  });

  it("follows no link the agent made: not wanted.json, not a bundle, not its folder", () => {
    const p = paths();
    const secret = join(tempDir(), "secret.js");
    writeFileSync(secret, "the box's secret");
    // A bundle that's a link.
    mkdirSync(join(p.bundlesFrom, NAME), { recursive: true });
    symlinkSync(secret, join(p.bundlesFrom, NAME, "1.0.0.js"));
    writeFileSync(join(p.agentDir, "wanted.json"), JSON.stringify({ instances: [instance()] }));
    applyOnce(p, systemd().run);
    expect(existsSync(join(p.bundlesTo, `${NAME}.js`))).toBe(false);
    expect(readStatus(p).errors[NAME]).toBe("Its bundle isn't on the box.");

    // A bundle folder that's a link.
    rmSync(join(p.bundlesFrom, NAME), { recursive: true });
    const elsewhere = tempDir();
    writeFileSync(join(elsewhere, "1.0.0.js"), "elsewhere");
    symlinkSync(elsewhere, join(p.bundlesFrom, NAME));
    applyOnce(p, systemd().run);
    expect(existsSync(join(p.bundlesTo, `${NAME}.js`))).toBe(false);

    // wanted.json itself a link: nothing changes.
    rmSync(join(p.agentDir, "wanted.json"));
    symlinkSync(secret, join(p.agentDir, "wanted.json"));
    const sd = systemd();
    expect(applyOnce(p, sd.run)).toBe(1);
    expect(sd.calls).toEqual([]);
  });

  it("says which permission the box can't give, and still runs it without", () => {
    const p = paths();
    setUp(p, [instance({ permissions: ["usb", "camera"] })]);
    applyOnce(p, systemd().run);
    expect(readStatus(p).errors[NAME]).toBe("This box can't give it: camera.");
  });

  it("skips an instance it can't take, and runs the others", () => {
    const p = paths();
    setUp(p, [{ ...instance(), env: { PATH: "/x" } }]);
    const sd = systemd();
    applyOnce(p, sd.run);
    expect(sd.calls).toEqual([]);
    expect(readStatus(p).errors[NAME]).toBe("It can't set PATH.");
  });
});

describe("installing the sandbox", () => {
  it("writes the units from the agent's own text, and gives the agent its runtime folder", () => {
    const p = paths();
    const calls: string[] = [];
    expect(
      installSandbox(p, (args) => {
        calls.push(args.join(" "));
        return true;
      }),
    ).toBe(0);
    const template = readFileSync(join(p.unitDir, "g3-edge-ext@.service"), "utf8");
    expect(template).toContain("DynamicUser=yes");
    expect(template).toContain("CapabilityBoundingSet=\n");
    // Nothing on the box's 127.0.0.1, and no other process's command line.
    expect(template).toContain("IPAddressDeny=localhost");
    expect(template).toContain("ProtectProc=invisible");
    expect(template).toContain(`EnvironmentFile=${p.envDir}/%i.env`);
    expect(readFileSync(join(p.unitDir, "g3-edge-ext-apply.path"), "utf8")).toContain(
      `PathChanged=${p.agentDir}/wanted.json`,
    );
    expect(
      readFileSync(join(p.unitDir, "g3-edge-agent.service.d", "50-sandbox.conf"), "utf8"),
    ).toContain("RuntimeDirectoryMode=0711");
    expect(statSync(p.envDir).mode & 0o777).toBe(0o700);
    expect(calls).toEqual(["daemon-reload", "enable --now g3-edge-ext-apply.path"]);
  });
});

// ---- The supervisor with external services ----

const bundles = new Map<string, string>();
let wanted: WantedService[] = [];
const worker = Bun.serve({
  port: 0,
  fetch(req) {
    const path = new URL(req.url).pathname;
    if (path === "/agent/services") return Response.json({ services: wanted });
    const m = path.match(/^\/agent\/services\/([a-z0-9-]+)\/download$/);
    const want = m && wanted.find((s) => s.name === m[1]);
    const body = want && bundles.get(`${want.name}@${want.version}`);
    return body ? new Response(body) : new Response("no", { status: 404 });
  },
});
afterAll(() => worker.stop());

function external(version: string, permissions = ["usb"]): WantedService {
  const body = `// ${version}`;
  bundles.set(`${NAME}@${version}`, body);
  return {
    name: NAME,
    service: "external:stats:scale",
    version,
    sha256: createHash("sha256").update(body).digest("hex"),
    size: body.length,
    api: SERVICE_API,
    env: { EDGE_SCALE_PORT: "/dev/ttyUSB0", EDGE_AGENT_KEY: "stolen" },
    external: { app: "stats", permissions },
  };
}

/** A stand-in for systemd: records what it was asked to run, and says how each unit is doing. */
class FakeRunner implements ExternalRunner {
  applied: SandboxInstance[][] = [];
  units = new Map<string, UnitState>();
  constructor(private installed = true) {}
  ready() {
    return this.installed;
  }
  async apply(instances: SandboxInstance[]) {
    this.applied.push(instances);
  }
  async state(name: string) {
    return this.units.get(name) ?? null;
  }
  async fetch() {
    return new Response("from the sandbox");
  }
  problems() {
    return {};
  }
  async stop() {}
}

function supervisorWith(runner: FakeRunner) {
  const stateDir = tempDir();
  const config = {
    workerUrl: `http://127.0.0.1:${worker.port}`,
    agentKey: "k",
    stateDir,
    servicesFromSource: false,
  } as AgentConfig;
  return new Supervisor(config, openDb(join(stateDir, "agent.db")), () => ({}), 5, runner);
}

describe("the supervisor and the sandbox", () => {
  it("hands an external service to the sandbox, never running it itself", async () => {
    const runner = new FakeRunner();
    const sv = supervisorWith(runner);
    wanted = [external("1.0.0")];
    await sv.refresh();
    const last = runner.applied.at(-1) ?? [];
    expect(last).toHaveLength(1);
    expect(last[0]).toMatchObject({
      name: NAME,
      service: "external:stats:scale",
      version: "1.0.0",
      permissions: ["usb"],
      env: { EDGE_SCALE_PORT: "/dev/ttyUSB0" },
    });
    expect(last[0].serviceToken).toMatch(/^[0-9a-f]{32}$/);
    expect(await (await sv.get(NAME)?.fetch("/__status"))?.text()).toBe("from the sandbox");

    // Same list: the same sockets.
    await sv.refresh();
    expect(runner.applied.at(-1)?.[0].serviceToken).toBe(last[0].serviceToken);

    // Gone from the list: the sandbox is asked to run nothing.
    wanted = [];
    await sv.refresh();
    expect(runner.applied.at(-1)).toEqual([]);
    await sv.stop();
  });

  it("goes back to the version before when a new one keeps restarting", async () => {
    const runner = new FakeRunner();
    const sv = supervisorWith(runner);
    wanted = [external("1.0.0")];
    await sv.refresh();
    wanted = [external("1.1.0")];
    await sv.refresh();
    expect(runner.applied.at(-1)?.[0].version).toBe("1.1.0");
    runner.units.set(NAME, {
      active: false,
      state: "activating",
      pid: null,
      restarts: 3,
      exitStatus: 1,
    });
    await sv.watchExternal();
    expect(runner.applied.at(-1)?.[0].version).toBe("1.0.0");
    // It isn't tried again.
    runner.units.set(NAME, { active: true, state: "active", pid: 9, restarts: 0, exitStatus: 0 });
    await sv.refresh();
    expect(runner.applied.at(-1)?.[0].version).toBe("1.0.0");
    await sv.stop();
  });

  it("says a box without the sandbox can't run it", async () => {
    const runner = new FakeRunner(false);
    const sv = supervisorWith(runner);
    wanted = [external("1.0.0")];
    await sv.refresh();
    expect(runner.applied).toEqual([]);
    expect((await sv.status()).find((s) => s.name === NAME)?.error).toContain("can't run");
    await sv.stop();
  });

  it("never takes a built-in name as external, or the other way round", async () => {
    const runner = new FakeRunner();
    const sv = supervisorWith(runner);
    wanted = [{ ...external("1.0.0"), name: "print" }];
    await sv.refresh();
    expect(runner.applied.at(-1) ?? []).toEqual([]);
    expect(sv.get("print")).toBeNull();
    await sv.stop();
  });
});

describe("a service's call out", () => {
  it("hands the service an answer it can read when Gearbox compressed it", async () => {
    // Gearbox (Cloudflare) answers gzip; the agent's fetch unzips it and hands it on.
    const gearbox = Bun.serve({
      port: 0,
      fetch: () =>
        new Response(Bun.gzipSync(JSON.stringify({ ok: true })), {
          headers: { "Content-Type": "application/json", "Content-Encoding": "gzip" },
        }),
    });
    const agent = Bun.serve({
      port: 0,
      fetch: async () => passedOn(await fetch(`http://127.0.0.1:${gearbox.port}/`)),
    });
    try {
      const res = await fetch(`http://127.0.0.1:${agent.port}/`);
      expect(res.headers.get("Content-Type")).toBe("application/json");
      expect(await res.json()).toEqual({ ok: true });
    } finally {
      agent.stop(true);
      gearbox.stop(true);
    }
  });
});
