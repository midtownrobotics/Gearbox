// SPDX-License-Identifier: AGPL-3.0-only
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { readOwnFile, writeRoot } from "./sandbox-apply";

// What a built-in service needs from the box's own system, installed for it: today only CUPS, for
// Shop's printing. The agent (unprivileged) writes what it wants to `wanted.json` in its packages
// folder; `g3-edge-packages-apply.path` sees the change and runs `g3-edge-agent packages-apply`
// as root, which installs only what's in KNOWN below (nothing in the file names a package or a
// group) and writes `status.json` back. Nothing is ever removed.

export type PackagesPaths = {
  /** The agent's packages folder (writable by the agent): wanted.json and status.json. */
  agentDir: string;
  unitDir: string;
  binary: string;
  groupFile: string;
};

export const DEFAULT_PACKAGES_PATHS: PackagesPaths = {
  agentDir: "/var/lib/g3-edge/packages",
  unitDir: "/etc/systemd/system",
  binary: "/opt/g3-edge/current/g3-edge-agent",
  groupFile: "/etc/group",
};

export const PACKAGES_APPLY_PATH_UNIT = "g3-edge-packages-apply.path";
export const PACKAGES_APPLY_UNIT = "g3-edge-packages-apply.service";
const AGENT_UNIT = "g3-edge-agent.service";
const AGENT_USER = "g3-edge";
/** A failed install is tried again after this long. */
export const RETRY_MS = 10 * 60_000;

/** What the helper may install: each need's packages, its system service, the agent's group. */
export const KNOWN = {
  cups: {
    label: "CUPS",
    packages: ["cups"],
    service: "cups",
    /** Printing adds and removes printers, which needs this group (an agent restart to take). */
    group: "lpadmin",
    command: "lpstat",
  },
} as const;

export type Need = keyof typeof KNOWN;
export const isNeed = (v: unknown): v is Need => typeof v === "string" && Object.hasOwn(KNOWN, v);

/** The built-in services that need something installed. */
export const SERVICE_NEEDS: Record<string, Need[]> = { print: ["cups"] };

export type NeedState =
  | { state: "installing" }
  | { state: "ready" }
  | { state: "failed"; error: string };

type Status = { at: number; needs: Partial<Record<Need, NeedState>> };

/** Runs a command; true when it worked. Tests stand in for it. */
export type Run = (command: string, args: string[], env?: Record<string, string>) => boolean;

const realRun: Run = (command, args, env) => {
  try {
    execFileSync(command, args, {
      stdio: "ignore",
      timeout: 10 * 60_000,
      env: { ...process.env, ...env },
    });
    return true;
  } catch {
    return false;
  }
};

// ---- The root helper ----

/** The needs in wanted.json, checked: only names in KNOWN. */
export function parseWanted(bytes: Buffer | null): Need[] {
  if (!bytes) return [];
  try {
    const v = JSON.parse(bytes.toString("utf8")) as { needs?: unknown };
    return Array.isArray(v.needs) ? [...new Set(v.needs.filter(isNeed))] : [];
  } catch {
    return [];
  }
}

/** Whether `user` is in `group` in the group file. */
export function inGroup(groupFile: string, group: string, user: string): boolean | null {
  let text: string;
  try {
    text = readFileSync(groupFile, "utf8");
  } catch {
    return null;
  }
  const line = text.split("\n").find((l) => l.split(":")[0] === group);
  if (!line) return null;
  return (line.split(":")[3] ?? "").split(",").includes(user);
}

function writeStatus(paths: PackagesPaths, needs: Status["needs"]) {
  try {
    mkdirSync(paths.agentDir, { recursive: true });
    const status: Status = { at: Math.floor(Date.now() / 1000), needs };
    writeRoot(join(paths.agentDir, "status.json"), JSON.stringify(status), 0o644);
  } catch (err) {
    console.error(`[packages-apply] couldn't write its status: ${err}`);
  }
}

/** Installs one need's packages when its command isn't there; an error when it can't. */
function install(need: Need, run: Run): string | null {
  const k = KNOWN[need];
  if (run("sh", ["-c", `command -v ${k.command}`])) return null;
  if (!run("sh", ["-c", "command -v apt-get"])) {
    return `This box's system has no apt-get: install ${k.label} on it by hand.`;
  }
  const env = { DEBIAN_FRONTEND: "noninteractive" };
  const args = ["install", "-y", "--no-install-recommends", ...k.packages];
  if (run("apt-get", args, env)) return null;
  if (run("apt-get", ["update"], env) && run("apt-get", args, env)) return null;
  return `Couldn't install ${k.label}: check the box's internet.`;
}

/**
 * `g3-edge-agent packages-apply`, as root from g3-edge-packages-apply.service: installs what the
 * agent wants, starts its service, puts the agent's user in its group (restarting the agent so it
 * takes), and says how it went.
 */
export function runPackagesApply(
  paths: PackagesPaths = DEFAULT_PACKAGES_PATHS,
  run: Run = realRun,
) {
  if (process.getuid?.() !== 0 && paths === DEFAULT_PACKAGES_PATHS) {
    console.error("packages-apply runs as root, from g3-edge-packages-apply.service.");
    return 1;
  }
  const wanted = parseWanted(readOwnFile(join(paths.agentDir, "wanted.json"), 4096));
  const needs: Status["needs"] = {};
  let restartAgent = false;
  let code = 0;
  for (const need of wanted) {
    const k = KNOWN[need];
    needs[need] = { state: "installing" };
    writeStatus(paths, needs);
    const error = install(need, run);
    if (error) {
      needs[need] = { state: "failed", error };
      code = 1;
      continue;
    }
    run("systemctl", ["enable", "--now", k.service]);
    if (inGroup(paths.groupFile, k.group, AGENT_USER) === false) {
      if (run("usermod", ["-aG", k.group, AGENT_USER])) restartAgent = true;
      else {
        needs[need] = { state: "failed", error: `Couldn't add the agent to ${k.group}.` };
        code = 1;
        continue;
      }
    }
    needs[need] = { state: "ready" };
  }
  writeStatus(paths, needs);
  // Its new group only reaches the agent when it starts again.
  if (restartAgent) run("systemctl", ["restart", "--no-block", AGENT_UNIT]);
  return code;
}

export function packagesApplyPathUnit(paths: PackagesPaths = DEFAULT_PACKAGES_PATHS) {
  return `[Unit]
Description=Watch for the g3-edge agent asking for what a service needs installed

[Path]
PathChanged=${paths.agentDir}/wanted.json
Unit=${PACKAGES_APPLY_UNIT}

[Install]
WantedBy=multi-user.target
`;
}

export function packagesApplyUnit(paths: PackagesPaths = DEFAULT_PACKAGES_PATHS) {
  return `[Unit]
Description=Install what the g3-edge agent's services need

[Service]
Type=oneshot
# Root: it installs only the packages it knows (CUPS for printing), from the system's own
# packages, and adds the agent to their group (devices/edge-agent/src/core/packages.ts).
ExecStart=${paths.binary} packages-apply
TimeoutStartSec=15min
`;
}

/** Part of `g3-edge-agent ext-install` (as root, from the installers and the updater). */
export function installPackagesHelper(
  paths: PackagesPaths = DEFAULT_PACKAGES_PATHS,
  run: Run = realRun,
) {
  if (process.getuid?.() !== 0 && paths === DEFAULT_PACKAGES_PATHS) {
    console.error("ext-install runs as root.");
    return 1;
  }
  mkdirSync(paths.unitDir, { recursive: true });
  writeRoot(join(paths.unitDir, PACKAGES_APPLY_PATH_UNIT), packagesApplyPathUnit(paths), 0o644);
  writeRoot(join(paths.unitDir, PACKAGES_APPLY_UNIT), packagesApplyUnit(paths), 0o644);
  run("systemctl", ["daemon-reload"]);
  if (!run("systemctl", ["enable", "--now", PACKAGES_APPLY_PATH_UNIT])) {
    console.error(`Couldn't start ${PACKAGES_APPLY_PATH_UNIT}.`);
    return 1;
  }
  console.log("Installing what services need: set up.");
  return 0;
}

// ---- The agent's side (unprivileged) ----

/** Asks the root helper for what the box's services need, and reads back how it went. */
export class PackageRequests {
  constructor(
    private paths: PackagesPaths = DEFAULT_PACKAGES_PATHS,
    /** Whether a need's command is on the box (tests stand in for it). */
    private has: (command: string) => boolean = (command) => Bun.which(command) !== null,
  ) {}

  /**
   * Writes what the services in `services` need, when it changed; the helper does the rest. A
   * failed install is asked for again after RETRY_MS (rewriting the file runs the helper again).
   */
  want(services: string[], now = Date.now()) {
    const needs = [...new Set(services.flatMap((s) => SERVICE_NEEDS[s] ?? []))].sort();
    const file = join(this.paths.agentDir, "wanted.json");
    const text = JSON.stringify({ needs });
    try {
      const same = existsSync(file) && readFileSync(file, "utf8") === text;
      if (!same && needs.length === 0 && !existsSync(file)) return;
      const asked = this.askedAt();
      const retry =
        same &&
        needs.some((n) => this.state(n)?.state === "failed") &&
        asked !== null &&
        now - asked * 1000 > RETRY_MS;
      if (same && !retry) return;
      mkdirSync(this.paths.agentDir, { recursive: true });
      writeFileSync(file, text);
    } catch (err) {
      console.error(`[packages] couldn't ask for ${needs.join(", ")}: ${err}`);
    }
  }

  /** How the helper's last run went for `need`, or null before it ran. */
  state(need: Need): NeedState | null {
    try {
      const status = JSON.parse(
        readFileSync(join(this.paths.agentDir, "status.json"), "utf8"),
      ) as Status;
      return status.needs?.[need] ?? null;
    } catch {
      return null;
    }
  }

  /** Whether the helper is set up on this box (ext-install writes its units). */
  installed() {
    return existsSync(join(this.paths.unitDir, PACKAGES_APPLY_PATH_UNIT));
  }

  /** What to say about a service while what it needs isn't there, or null when it is. */
  problem(service: string): string | null {
    for (const need of SERVICE_NEEDS[service] ?? []) {
      const k = KNOWN[need];
      if (this.has(k.command) && this.state(need)?.state !== "installing") continue;
      if (!this.installed()) {
        return `It needs ${k.label}: update the box, or install it by hand (sudo apt install ${k.packages.join(" ")}).`;
      }
      const s = this.state(need);
      if (s?.state === "failed") return s.error;
      return `Installing ${k.label}, which it needs. This takes a few minutes the first time.`;
    }
    return null;
  }

  /** When the agent last asked: wanted.json's time, or null. */
  askedAt(): number | null {
    try {
      return Math.floor(statSync(join(this.paths.agentDir, "wanted.json")).mtimeMs / 1000);
    } catch {
      return null;
    }
  }
}
