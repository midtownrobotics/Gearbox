// SPDX-License-Identifier: AGPL-3.0-only
import { createHash } from "node:crypto";
import {
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { basename, join } from "node:path";
import { workerUrlOf } from "./config";
import { sandboxInstalled } from "./sandbox";
import { installSandbox } from "./sandbox-apply";
import { AGENT_VERSION } from "./version";

// Updating the agent from the Edge app's Boxes page (docs/roadmap/edge.md, E.3):
//
// 1. The worker asks the agent over its link: POST /update. The agent runs unprivileged and can't
//    replace itself, so it only writes a request file in its state folder.
// 2. systemd's g3-edge-update.path sees the file and starts g3-edge-update.service, which runs
//    `g3-edge-agent update` as root (runUpdate below).
// 3. That asks the worker for the latest build for this box (with the box's key from agent.env),
//    downloads it, checks its SHA-256, installs it beside the current version, points `current`
//    at it, restarts the agent and waits for the new version's /health. If it doesn't come up,
//    `current` goes back to the old version and the agent is restarted on it.
//
// The updater writes how it's going to status.json, which the agent serves at GET /update. It
// trusts only what the worker sends over TLS, never anything the agent wrote.

export const UPDATE_DIR = process.env.EDGE_UPDATE_DIR ?? "/var/lib/g3-edge/update";
const REQUEST = "request";
const STATUS = "status.json";
const BASE = "/opt/g3-edge";
const HEALTH_URL = `http://127.0.0.1:${process.env.EDGE_HTTP_PORT ?? 8700}/health`;
const HEALTH_WAIT_MS = 90_000;

export type UpdateState =
  | "requested"
  | "downloading"
  | "installing"
  | "restarting"
  | "done"
  | "current"
  | "failed"
  | "rolled back";

export interface UpdateStatus {
  state: UpdateState;
  from: string;
  to: string | null;
  error: string | null;
  at: number;
}

const now = () => Math.floor(Date.now() / 1000);

/** The last update's status, if any (the agent's GET /update and /health). */
export function readUpdateStatus(dir = UPDATE_DIR): UpdateStatus | null {
  try {
    return JSON.parse(readFileSync(join(dir, STATUS), "utf8")) as UpdateStatus;
  } catch {
    return null;
  }
}

function writeStatus(status: Omit<UpdateStatus, "at">, dir = UPDATE_DIR) {
  mkdirSync(dir, { recursive: true });
  const temp = join(dir, `${STATUS}.new`);
  writeFileSync(temp, JSON.stringify({ ...status, at: now() }));
  renameSync(temp, join(dir, STATUS));
}

/**
 * The agent's part (unprivileged): asks for an update by writing the request file, which
 * g3-edge-update.path watches. False if the box isn't set up for updates yet (no path unit's
 * folder: it was installed before updates existed).
 */
export function requestUpdate(dir = UPDATE_DIR) {
  if (!existsSync(dir)) return false;
  writeStatus({ state: "requested", from: AGENT_VERSION, to: null, error: null }, dir);
  writeFileSync(join(dir, REQUEST), String(now()));
  return true;
}

/** What `uname -m` is, as the worker names its builds. */
export function buildArch(arch = process.arch) {
  if (arch === "arm64") return "arm64";
  if (arch === "x64") return "x64";
  return null;
}

/** Versions to delete after an update: all but the new one and the one before, to go back to. */
export const versionsToPrune = (versions: string[], keep: string[]) =>
  versions.filter((v) => !keep.includes(v));

async function waitForHealth(version: string) {
  const until = Date.now() + HEALTH_WAIT_MS;
  while (Date.now() < until) {
    await new Promise((r) => setTimeout(r, 2000));
    try {
      const res = await fetch(HEALTH_URL);
      if (res.ok && ((await res.json()) as { version?: string }).version === version) return true;
    } catch {}
  }
  return false;
}

/** Points `current` at a version (a new link renamed over the old, so it's never missing). */
function pointCurrentAt(version: string) {
  const temp = join(BASE, "current.new");
  rmSync(temp, { force: true });
  symlinkSync(join("versions", version), temp);
  renameSync(temp, join(BASE, "current"));
}

function restartAgent() {
  const result = Bun.spawnSync(["systemctl", "restart", "g3-edge-agent"]);
  if (result.exitCode !== 0) throw new Error(`systemctl restart failed: ${result.stderr}`);
}

/** `g3-edge-agent update`, as root, from g3-edge-update.service. Returns the exit code. */
export async function runUpdate(): Promise<number> {
  const from = AGENT_VERSION;
  const fail = (error: string, state: UpdateState = "failed") => {
    console.error(`Update ${state}: ${error}`);
    writeStatus({ state, from, to: null, error });
    return 1;
  };
  rmSync(join(UPDATE_DIR, REQUEST), { force: true });
  // At its current address, like the agent's own (config.ts): a box set up with the old
  // one-host-per-app address would be redirected to another host, which drops the key.
  const workerUrl = process.env.EDGE_WORKER_URL
    ? workerUrlOf(process.env.EDGE_WORKER_URL)
    : undefined;
  const key = process.env.EDGE_AGENT_KEY;
  if (!workerUrl || !key) return fail("agent.env has no EDGE_WORKER_URL or EDGE_AGENT_KEY.");
  const arch = buildArch();
  if (!arch) return fail(`There's no agent build for ${process.arch}.`);
  const headers = { Authorization: `Bearer ${key}` };

  let release: { version: string; sha256: string; size: number };
  try {
    const res = await fetch(`${workerUrl}/agent/release/${arch}`, { headers });
    if (!res.ok) return fail(`The worker answered HTTP ${res.status} for the latest release.`);
    release = (await res.json()) as typeof release;
  } catch (err) {
    return fail(`Couldn't reach the worker: ${err instanceof Error ? err.message : err}`);
  }
  const to = release.version;
  if (!/^[0-9A-Za-z.+-]{1,40}$/.test(to)) return fail("The worker sent a version that isn't one.");
  if (to === from) {
    // Updated to this version by an updater from before the sandbox (which didn't install it):
    // the agent asks once, and it's installed now, then the agent restarts to get its folder.
    if (!sandboxInstalled() && installSandbox() === 0) {
      try {
        restartAgent();
      } catch {}
    }
    writeStatus({ state: "current", from, to, error: null });
    return 0;
  }

  writeStatus({ state: "downloading", from, to, error: null });
  const dir = join(BASE, "versions", to);
  const file = join(dir, "g3-edge-agent");
  const temp = `${file}.download`;
  try {
    const res = await fetch(`${workerUrl}/agent/release/${arch}/download`, { headers });
    if (!res.ok || !res.body) return fail(`The download answered HTTP ${res.status}.`);
    mkdirSync(dir, { recursive: true, mode: 0o755 });
    const hash = createHash("sha256");
    const fd = openSync(temp, "w", 0o755);
    try {
      for await (const chunk of res.body) {
        hash.update(chunk);
        writeSync(fd, chunk);
      }
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    if (hash.digest("hex") !== release.sha256) {
      rmSync(temp, { force: true });
      return fail("The download is damaged (its SHA-256 doesn't match). Try again.");
    }
    renameSync(temp, file);
  } catch (err) {
    rmSync(temp, { force: true });
    return fail(`The download didn't finish: ${err instanceof Error ? err.message : err}`);
  }

  writeStatus({ state: "installing", from, to, error: null });
  const previous = basename(readlinkSync(join(BASE, "current")));
  pointCurrentAt(to);
  // The new version's units for external apps' services (core/sandbox-apply.ts), so boxes get
  // them with an update. Not fatal: without them the box just runs no external services.
  const sandbox = Bun.spawnSync([file, "ext-install"]);
  if (sandbox.exitCode !== 0) console.error(`ext-install failed: ${sandbox.stderr}`);
  Bun.spawnSync(["sync"]);

  writeStatus({ state: "restarting", from, to, error: null });
  try {
    restartAgent();
  } catch {}
  if (await waitForHealth(to)) {
    writeStatus({ state: "done", from, to, error: null });
    for (const old of versionsToPrune(readdirSync(join(BASE, "versions")), [to, previous])) {
      rmSync(join(BASE, "versions", old), { recursive: true, force: true });
    }
    return 0;
  }

  // The new version didn't come up: back to the one that worked.
  pointCurrentAt(previous);
  Bun.spawnSync(["sync"]);
  try {
    restartAgent();
  } catch {}
  writeStatus({
    state: "rolled back",
    from,
    to,
    error: `${to} didn't start within ${HEALTH_WAIT_MS / 1000} s, so the box went back to ${previous}.`,
  });
  return 1;
}
