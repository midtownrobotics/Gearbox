// SPDX-License-Identifier: AGPL-3.0-only
import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import {
  constants,
  closeSync,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import {
  DEFAULT_PATHS,
  EXTERNAL_NAME,
  MAX_INSTANCES,
  type SandboxInstance,
  type SandboxPaths,
  applyPathUnit,
  applyServiceUnit,
  checkInstance,
  dropIn,
  envFile,
  templateUnit,
  unitName,
} from "./sandbox";

// `g3-edge-agent ext-apply`, run as root by g3-edge-ext-apply.service when the agent changes
// wanted.json (core/sandbox.ts). Everything in that file was written by the agent's user, so it is
// read as untrusted: a regular file (never a link), size-limited, every value checked by
// checkInstance. Paths are built here from checked names and versions, never taken from it, and a
// bundle is read without following links and copied where the agent can't change it before its
// unit runs it. Units get only fixed text (core/sandbox.ts' dropIn and envFile).

/** Runs systemctl; tests stand in for it. */
export type Systemctl = (args: string[]) => boolean;

const realSystemctl: Systemctl = (args) => {
  try {
    execFileSync("systemctl", args, { stdio: "ignore", timeout: 60_000 });
    return true;
  } catch {
    return false;
  }
};

const MAX_WANTED_BYTES = 256 * 1024;
const MAX_BUNDLE_BYTES = 20 * 1024 * 1024;

/** A file the agent wrote: only a regular file, not a link, up to `max` bytes; null otherwise. */
export function readOwnFile(path: string, max: number): Buffer | null {
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch {
    return null;
  }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > max) return null;
    const bytes = Buffer.alloc(stat.size);
    let read = 0;
    while (read < stat.size) {
      const n = readSync(fd, bytes, read, stat.size - read, read);
      if (n === 0) break;
      read += n;
    }
    return read === stat.size ? bytes : null;
  } finally {
    closeSync(fd);
  }
}

/** A bundle the agent downloaded, only from services/<name>/<version>.js, never through a link. */
function readBundle(paths: SandboxPaths, i: SandboxInstance): Buffer | null {
  const dir = join(paths.bundlesFrom, i.name);
  try {
    // Its folder must be a real folder in the bundles' folder, not a link to somewhere else.
    if (!lstatSync(dir).isDirectory()) return null;
    if (realpathSync(dir) !== join(realpathSync(paths.bundlesFrom), i.name)) return null;
  } catch {
    return null;
  }
  return readOwnFile(join(dir, `${i.version}.js`), MAX_BUNDLE_BYTES);
}

/** Writes a root-owned file whole (a new file, then renamed over the old one). */
export function writeRoot(path: string, data: string | Buffer, mode: number) {
  const temp = `${path}.${randomBytes(6).toString("hex")}.new`;
  writeFileSync(temp, data, { mode, flag: "wx" });
  renameSync(temp, path);
}

function groupsOf(paths: SandboxPaths): Set<string> {
  try {
    return new Set(
      readFileSync(paths.groupFile, "utf8")
        .split("\n")
        .map((line) => line.split(":")[0])
        .filter(Boolean),
    );
  } catch {
    return new Set();
  }
}

/** The external services this box has set up (their environment files). */
function installedNames(paths: SandboxPaths): string[] {
  if (!existsSync(paths.envDir)) return [];
  return readdirSync(paths.envDir)
    .filter((f) => f.endsWith(".env"))
    .map((f) => f.slice(0, -4))
    .filter((name) => EXTERNAL_NAME.test(name));
}

/** Everything of one service's: its unit's files, its bundle and its own data. */
function removeFiles(paths: SandboxPaths, name: string) {
  rmSync(join(paths.envDir, `${name}.env`), { force: true });
  rmSync(join(paths.unitDir, `${unitName(name)}.d`), { recursive: true, force: true });
  rmSync(join(paths.bundlesTo, `${name}.js`), { force: true });
  rmSync(join(paths.bundlesTo, `${name}.applied`), { force: true });
  for (const dir of paths.serviceState) rmSync(join(dir, name), { recursive: true, force: true });
}

/** What the helper did, for the agent (status.json in its folder, written without following links). */
function writeStatus(paths: SandboxPaths, errors: Record<string, string>) {
  try {
    writeRoot(
      join(paths.agentDir, "status.json"),
      JSON.stringify({ at: Math.floor(Date.now() / 1000), errors }),
      0o644,
    );
  } catch (err) {
    console.error(`[ext-apply] couldn't write its status: ${err}`);
  }
}

/** The instances in wanted.json that checked out, and errors for the rest. */
function readWanted(paths: SandboxPaths) {
  const errors: Record<string, string> = {};
  const bytes = readOwnFile(join(paths.agentDir, "wanted.json"), MAX_WANTED_BYTES);
  if (bytes === null) return { instances: [] as SandboxInstance[], errors, readable: false };
  let parsed: unknown;
  try {
    parsed = JSON.parse(bytes.toString("utf8"));
  } catch {
    return { instances: [], errors, readable: false };
  }
  const list = (parsed as { instances?: unknown })?.instances;
  const instances: SandboxInstance[] = [];
  if (!Array.isArray(list)) return { instances, errors, readable: false };
  for (const value of list.slice(0, MAX_INSTANCES)) {
    const checked = checkInstance(value);
    if ("error" in checked) {
      errors[checked.name] = checked.error;
      continue;
    }
    if (instances.some((i) => i.name === checked.ok.name)) continue;
    instances.push(checked.ok);
  }
  return { instances, errors, readable: true };
}

/**
 * Makes the box's external services match wanted.json once. Answers the exit code: 0, or 1 when
 * the file couldn't be read (nothing is changed then).
 */
export function applyOnce(paths: SandboxPaths = DEFAULT_PATHS, systemctl = realSystemctl): number {
  const { instances, errors, readable } = readWanted(paths);
  if (!readable) {
    console.error("[ext-apply] wanted.json isn't readable: nothing changed.");
    return 1;
  }
  mkdirSync(paths.bundlesTo, { recursive: true, mode: 0o755 });
  mkdirSync(paths.envDir, { recursive: true, mode: 0o700 });
  const groups = groupsOf(paths);
  const changed: string[] = [];
  const same: string[] = [];

  for (const i of instances) {
    const bundle = readBundle(paths, i);
    if (!bundle) {
      errors[i.name] = "Its bundle isn't on the box.";
      continue;
    }
    const env = envFile(paths, i);
    const drop = dropIn(i, (g) => groups.has(g));
    if (drop.missing.length > 0) {
      errors[i.name] = `This box can't give it: ${drop.missing.join(", ")}.`;
    }
    const fingerprint = createHash("sha256")
      .update(bundle)
      .update("\0")
      .update(env)
      .update("\0")
      .update(drop.text)
      .digest("hex");
    const appliedFile = join(paths.bundlesTo, `${i.name}.applied`);
    const before = existsSync(appliedFile) ? readFileSync(appliedFile, "utf8") : null;
    if (before === fingerprint) {
      same.push(i.name);
      continue;
    }
    writeRoot(join(paths.bundlesTo, `${i.name}.js`), bundle, 0o644);
    writeRoot(join(paths.envDir, `${i.name}.env`), env, 0o600);
    const dropDir = join(paths.unitDir, `${unitName(i.name)}.d`);
    mkdirSync(dropDir, { recursive: true, mode: 0o755 });
    writeRoot(join(dropDir, "50-permissions.conf"), drop.text, 0o644);
    writeRoot(appliedFile, fingerprint, 0o644);
    changed.push(i.name);
  }

  const wanted = new Set(instances.map((i) => i.name));
  const removed = installedNames(paths).filter((name) => !wanted.has(name));
  for (const name of removed) {
    systemctl(["stop", unitName(name)]);
    systemctl(["reset-failed", unitName(name)]);
    removeFiles(paths, name);
  }
  if (changed.length > 0 || removed.length > 0) systemctl(["daemon-reload"]);
  for (const name of changed) {
    systemctl(["reset-failed", unitName(name)]);
    if (!systemctl(["restart", unitName(name)])) {
      errors[name] ??= "It didn't start.";
    }
  }
  // Running already: nothing happens. Stopped (a reboot, a crash systemd gave up on): started.
  for (const name of same) systemctl(["start", unitName(name)]);

  writeStatus(paths, errors);
  console.log(
    `[ext-apply] ${instances.length} wanted: ${changed.length} (re)started, ${removed.length} removed`,
  );
  return 0;
}

/** The agent's unit's drop-in: its runtime folder, where it serves services' calls out. */
export const AGENT_DROP_IN = `# Written by g3-edge-agent ext-install: where external services reach the agent.
[Service]
RuntimeDirectory=g3-edge-agent
RuntimeDirectoryMode=0711
`;

/**
 * `g3-edge-agent ext-install`, as root from the installers and the updater (with the new
 * version): writes the sandbox's units from this version's text, the agent's drop-in, and starts
 * watching for the agent's list. The agent's drop-in takes effect when it restarts next.
 */
export function installSandbox(paths: SandboxPaths = DEFAULT_PATHS, systemctl = realSystemctl) {
  if (process.getuid?.() !== 0 && paths === DEFAULT_PATHS) {
    console.error("ext-install runs as root.");
    return 1;
  }
  mkdirSync(paths.unitDir, { recursive: true });
  writeRoot(join(paths.unitDir, "g3-edge-ext@.service"), templateUnit(paths), 0o644);
  writeRoot(join(paths.unitDir, "g3-edge-ext-apply.path"), applyPathUnit(paths), 0o644);
  writeRoot(join(paths.unitDir, "g3-edge-ext-apply.service"), applyServiceUnit(paths), 0o644);
  const agentDropIns = join(paths.unitDir, "g3-edge-agent.service.d");
  mkdirSync(agentDropIns, { recursive: true, mode: 0o755 });
  writeRoot(join(agentDropIns, "50-sandbox.conf"), AGENT_DROP_IN, 0o644);
  mkdirSync(paths.bundlesTo, { recursive: true, mode: 0o755 });
  mkdirSync(paths.envDir, { recursive: true, mode: 0o700 });
  systemctl(["daemon-reload"]);
  if (!systemctl(["enable", "--now", "g3-edge-ext-apply.path"])) {
    console.error("Couldn't start g3-edge-ext-apply.path.");
    return 1;
  }
  console.log("External apps' services: the sandbox is installed.");
  return 0;
}

/**
 * The helper's entry: applies, and again if the agent changed wanted.json meanwhile (its path
 * unit doesn't fire while this runs).
 */
export function runSandboxApply(paths: SandboxPaths = DEFAULT_PATHS, systemctl = realSystemctl) {
  if (process.getuid?.() !== 0 && paths === DEFAULT_PATHS) {
    console.error("ext-apply runs as root, from g3-edge-ext-apply.service.");
    return 1;
  }
  const file = join(paths.agentDir, "wanted.json");
  const mtime = () => {
    try {
      return lstatSync(file).mtimeMs;
    } catch {
      return 0;
    }
  };
  let code = 0;
  for (let round = 0; round < 5; round++) {
    const seen = mtime();
    code = applyOnce(paths, systemctl);
    if (mtime() === seen) break;
  }
  return code;
}
