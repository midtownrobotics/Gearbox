// SPDX-License-Identifier: AGPL-3.0-only
import { loadConfig } from "./core/config";
import { getMeta, openDb, setMeta } from "./core/db";
import { runDesktop } from "./core/desktop-run";
import { DisplayManager } from "./core/display";
import { installDisplays, runDisplayApply } from "./core/display-apply";
import { runDisplays } from "./core/display-run";
import { hardwareReport } from "./core/hardware";
import { readAllInterfaces } from "./core/interfaces";
import { WorkerLink } from "./core/link";
import { PackageRequests, installPackagesHelper, runPackagesApply } from "./core/packages";
import { pair } from "./core/pair";
import { SystemdSandbox, sandboxInstalled } from "./core/sandbox";
import { installSandbox, runSandboxApply } from "./core/sandbox-apply";
import { createAgentApp, startServer } from "./core/server";
import { statusScreen, statusView } from "./core/status-screen";
import { Supervisor } from "./core/supervisor";
import { requestUpdate, runUpdate } from "./core/update";
import { AGENT_VERSION } from "./core/version";
import { agentHeaders } from "./core/worker-client";

// The agent: a supervisor that runs this box's services, each from its own bundle in its own
// process (core/supervisor.ts, docs/roadmap/edge.md E.4), and keeps the box's link to the worker.

// `g3-edge-agent pair <api-url> <code>` pairs the box and exits (core/pair.ts).
if (process.argv[2] === "pair") process.exit(await pair(process.argv.slice(3)));
// `g3-edge-agent update`, as root from g3-edge-update.service (core/update.ts).
if (process.argv[2] === "update") process.exit(await runUpdate());
// `g3-edge-agent ext-apply`, as root from g3-edge-ext-apply.service (core/sandbox-apply.ts).
if (process.argv[2] === "ext-apply") process.exit(runSandboxApply());
// `g3-edge-agent ext-install`, as root from the installers and the updater: the sandbox's units,
// the units that show screens on the box's displays, and the helper installing what services need.
if (process.argv[2] === "ext-install") {
  const sandboxCode = installSandbox();
  const packagesCode = installPackagesHelper();
  process.exit(installDisplays() || sandboxCode || packagesCode);
}
// `g3-edge-agent packages-apply`, as root from g3-edge-packages-apply.service (core/packages.ts).
if (process.argv[2] === "packages-apply") process.exit(runPackagesApply());
// `g3-edge-agent display-apply`, as root from g3-edge-display-apply.service (core/display-apply.ts).
if (process.argv[2] === "display-apply") process.exit(runDisplayApply());
// `g3-edge-agent display-run`, as the display user from g3-edge-display.service (core/display-run.ts).
if (process.argv[2] === "display-run") process.exit(await runDisplays());
// `g3-edge-agent desktop-run`, as the signed-in user on a desktop box (core/desktop-run.ts).
if (process.argv[2] === "desktop-run") process.exit(await runDesktop());

const config = loadConfig();
const startedAt = Math.floor(Date.now() / 1000);
const db = openDb(config.dbPath);
// The network service records the state version it applied in the shared database; the agent's
// own requests (its link, its service list) report it too.
const sync = {
  get applied() {
    return Number(getMeta(db, "applied_state_version") ?? 0);
  },
};
const headers = () => agentHeaders(config, startedAt, sync);

// External apps' services run in the sandbox (core/sandbox.ts), never in the agent's process.
const sandbox = config.mock ? null : new SystemdSandbox(config.workerUrl, headers);
// What built-in services need installed (CUPS for printing), by a root helper (core/packages.ts).
const packages = config.mock ? null : new PackageRequests();
const supervisor = new Supervisor(config, db, headers, 1000, sandbox, packages);
// Updated by an updater from before the sandbox, which didn't install it: ask the root updater
// (once per version), which installs it when there's nothing newer (core/update.ts).
if (sandbox && !sandboxInstalled() && getMeta(db, "sandbox_asked") !== AGENT_VERSION) {
  setMeta(db, "sandbox_asked", AGENT_VERSION);
  if (requestUpdate()) console.log("[agent] asked the updater to install the sandbox");
} else if (packages && !packages.installed() && getMeta(db, "packages_asked") !== AGENT_VERSION) {
  setMeta(db, "packages_asked", AGENT_VERSION);
  if (requestUpdate())
    console.log("[agent] asked the updater to set up installing what services need");
}
let link: WorkerLink | null = null;
// What the box's displays show (core/display.ts): a service's screen is reached through the
// supervisor.
const displays = new DisplayManager(config, db, headers, (bundle) => supervisor.get(bundle));
/** What the box's status screen shows (core/status-screen.ts). */
async function statusData() {
  const [interfaces, services] = await Promise.all([
    readAllInterfaces().catch(() => []),
    supervisor.status(),
  ]);
  return {
    workerUrl: config.workerUrl,
    boxName: displays.boxName,
    version: AGENT_VERSION,
    connected: link?.status().connected ?? false,
    addresses: interfaces.map((i) => ({
      name: i.name,
      addresses: i.addresses.filter((a) => a.family === "ipv4").map((a) => a.address),
    })),
    services: services.map((s) => ({ name: supervisor.labelOf(s.name), running: s.running })),
  };
}

const app = createAgentApp(
  supervisor,
  startedAt,
  config.agentKey,
  () => ({ link: link?.status() ?? null }),
  {
    status: () => displays.status(),
    refresh: () => displays.refresh(),
    reportDesktop: (value) => displays.reportDesktop(value),
    desktop: () => ({
      mode: displays.mode,
      displays: displays.mode === "desktop" ? displays.desktopDisplays : [],
    }),
    statusScreen: async () => statusScreen(await statusData()),
    statusView: async () => statusView(await statusData()),
  },
);
link = new WorkerLink(config.workerUrl, headers, app.fetch, config.agentKey);

/** Tells the worker what this box has (Boxes page), now and every 6 hours; retried until it works. */
async function reportHardware() {
  try {
    const res = await fetch(`${config.workerUrl}/agent/hardware`, {
      method: "POST",
      headers: { ...headers(), "Content-Type": "application/json" },
      body: JSON.stringify(hardwareReport()),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    setTimeout(reportHardware, 6 * 3600_000);
  } catch (err) {
    console.warn(`[agent] hardware report failed: ${err instanceof Error ? err.message : err}`);
    setTimeout(reportHardware, 5 * 60_000);
  }
}

const server = startServer(config.httpPort, app);
// How the worker reaches the box (print, lookup, sync pokes, updates, ...).
link.start();
await supervisor.start();
void displays.start();
void reportHardware();
console.log(
  `[agent] g3-edge-agent ${AGENT_VERSION} listening on 127.0.0.1:${server.port}${config.mock ? " (mock mode)" : ""}`,
);

async function shutdown(signal: string) {
  console.log(`[agent] ${signal}, shutting down`);
  link?.stop();
  server.stop();
  await supervisor.stop();
  displays.stop();
  db.close();
  process.exit(0);
}
process.on("SIGTERM", () => void shutdown("SIGTERM"));
process.on("SIGINT", () => void shutdown("SIGINT"));
