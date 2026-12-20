// SPDX-License-Identifier: AGPL-3.0-only
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  DEFAULT_DISPLAY_PATHS,
  DISPLAY_APPLY_PATH_UNIT,
  DISPLAY_APPLY_UNIT,
  DISPLAY_UNIT,
  type DisplayPaths,
  type WantedDisplay,
  autostartEntry,
  checkDisplays,
  displayApplyPathUnit,
  displayApplyUnit,
  displayUnit,
} from "./display";
import { DISPLAY_USER } from "./hardware";
import { readOwnFile, writeRoot } from "./sandbox-apply";

// `g3-edge-agent display-apply`, run as root by g3-edge-display-apply.service when the agent
// changes its wanted.json (core/display.ts). The file is the agent's, so it's read as untrusted
// and every value is checked (checkDisplays); only checked values reach display.json and the udev
// rule. The first time a box shows a screen, it makes the display user and installs Cog and
// Weston from the system's own packages.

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

const MAX_WANTED_BYTES = 64 * 1024;
/** The packages that draw: Cog (WPE WebKit) and Weston, for boxes with several displays. */
export const DISPLAY_PACKAGES = ["cog", "weston"];
/** How the packages are named for people. */
const PACKAGE_NAMES: Record<string, string> = { cog: "Cog", weston: "Weston" };
/** The display user's groups, where the box has them: the screens, the GPU and input. */
const DISPLAY_GROUPS = ["video", "render", "input"];

function groupsOf(paths: DisplayPaths) {
  try {
    return new Set(
      readFileSync(paths.groupFile, "utf8")
        .split("\n")
        .map((l) => l.split(":")[0])
        .filter(Boolean),
    );
  } catch {
    return new Set<string>();
  }
}

/** The udev rule: each display's touchscreen, for Weston (it reads WL_OUTPUT on input devices). */
export function touchRule(displays: WantedDisplay[]): string | null {
  const lines = displays
    .filter((d) => d.touchscreen)
    .map(
      (d) => `SUBSYSTEM=="input", ATTRS{name}=="${d.touchscreen}", ENV{WL_OUTPUT}="${d.output}"`,
    );
  if (lines.length === 0) return null;
  return `# Written by g3-edge-agent display-apply: which display each touchscreen works.\n${lines.join("\n")}\n`;
}

/**
 * What it did, for the agent (status.json): `done` with any errors, or `installing` while apt runs
 * (a few minutes the first time), so the box's page can say so.
 */
function writeStatus(paths: DisplayPaths, errors: string[], state: "done" | "installing" = "done") {
  try {
    mkdirSync(paths.agentDir, { recursive: true });
    writeRoot(
      join(paths.agentDir, "status.json"),
      JSON.stringify({ at: Math.floor(Date.now() / 1000), state, errors }),
      0o644,
    );
  } catch (err) {
    console.error(`[display-apply] couldn't write its status: ${err}`);
  }
}

/** Makes the display user, with its groups, when it isn't there. */
function ensureUser(paths: DisplayPaths, run: Run): boolean {
  if (run("id", ["-u", DISPLAY_USER])) return true;
  const groups = DISPLAY_GROUPS.filter((g) => groupsOf(paths).has(g));
  return run("useradd", [
    "--system",
    "--home-dir",
    paths.home,
    "--create-home",
    "--shell",
    "/usr/sbin/nologin",
    // A group of its own: display.json is readable by it alone (protectConfig).
    "--user-group",
    ...(groups.length ? ["--groups", groups.join(",")] : []),
    DISPLAY_USER,
  ]);
}

/** Installs Cog and Weston when they aren't there; an error when it can't. */
function ensurePackages(
  run: Run,
  packages: string[] = DISPLAY_PACKAGES,
  installing: () => void = () => {},
): string | null {
  const names = packages.map((p) => PACKAGE_NAMES[p] ?? p).join(" and ");
  if (packages.every((p) => run("dpkg-query", ["-W", "-f=${Status}", p]))) {
    // dpkg-query answers for a removed package too: check the programs themselves.
    if (run("sh", ["-c", packages.map((p) => `command -v ${p}`).join(" && ")])) return null;
  }
  if (!run("sh", ["-c", "command -v apt-get"])) {
    return `This box's system has no apt-get: install ${names} on it by hand.`;
  }
  installing();
  const env = { DEBIAN_FRONTEND: "noninteractive" };
  const install = ["install", "-y", "--no-install-recommends", ...packages];
  if (run("apt-get", install, env)) return null;
  if (run("apt-get", ["update"], env) && run("apt-get", install, env)) return null;
  return `Couldn't install ${names}: check the box's internet and that its system has them.`;
}

/** Writes a file when its text changed; whether it did. */
function writeIfChanged(path: string, text: string, mode: number) {
  if (existsSync(path) && readFileSync(path, "utf8") === text) return false;
  mkdirSync(dirname(path), { recursive: true });
  writeRoot(path, text, mode);
  return true;
}

/**
 * display.json holds the screens' addresses, and a screen that signs in has its sign-in token in
 * its address: only root and the display user may read it (written 0600, then given to the display
 * user's group). If the group can't be set, it stays readable by all, so the screens still show.
 */
function protectConfig(paths: DisplayPaths, run: Run) {
  try {
    if (run("chown", [`root:${DISPLAY_USER}`, paths.config])) chmodSync(paths.config, 0o640);
    else {
      console.warn("[display-apply] couldn't give display.json to the display user's group");
      chmodSync(paths.config, 0o644);
    }
  } catch (err) {
    console.error(`[display-apply] couldn't set display.json's mode: ${err}`);
  }
}

/** Stops showing screens: the box's console comes back. */
function stopScreens(paths: DisplayPaths, run: Run) {
  // Only a console the screens took is given back: on a desktop box, the login screen may own it.
  const took =
    run("systemctl", ["is-active", "--quiet", DISPLAY_UNIT]) ||
    run("systemctl", ["is-enabled", "--quiet", DISPLAY_UNIT]);
  if (took) {
    run("systemctl", ["disable", "--now", DISPLAY_UNIT]);
    run("systemctl", ["start", "getty@tty1.service"]);
  }
  rmSync(paths.config, { force: true });
  if (existsSync(paths.udevRule)) {
    rmSync(paths.udevRule, { force: true });
    run("udevadm", ["control", "--reload"]);
  }
}

/** Makes the displays show wanted.json once. 0, or 1 when the file couldn't be read. */
export function applyDisplaysOnce(
  paths: DisplayPaths = DEFAULT_DISPLAY_PATHS,
  run: Run = realRun,
): number {
  const bytes = readOwnFile(join(paths.agentDir, "wanted.json"), MAX_WANTED_BYTES);
  let parsed: unknown;
  try {
    parsed = bytes ? JSON.parse(bytes.toString("utf8")) : null;
  } catch {
    parsed = null;
  }
  if (parsed === null) {
    console.error("[display-apply] wanted.json isn't readable: nothing changed.");
    return 1;
  }
  const { displays, errors } = checkDisplays(parsed);
  // A desktop box (core/display.ts): its session's helper shows the screens as windows. Here,
  // only Cog is installed (where the system has it), and the console is never taken.
  if ((parsed as { desktop?: unknown }).desktop === true) {
    stopScreens(paths, run);
    // Cog where the system has it; otherwise the desktop's own browser is used (desktop-run.ts).
    const available = run("apt-cache", ["show", "cog"]);
    const missing = available
      ? ensurePackages(run, ["cog"], () => writeStatus(paths, errors, "installing"))
      : null;
    writeStatus(paths, missing ? [...errors, missing] : errors);
    console.log("[display-apply] a desktop box: screens open in its session");
    return 0;
  }
  if (displays.length === 0) {
    stopScreens(paths, run);
    writeStatus(paths, errors);
    console.log("[display-apply] nothing to show: the console is back");
    return 0;
  }
  if (!ensureUser(paths, run)) {
    writeStatus(paths, [...errors, "Couldn't make the user the screens run as."]);
    return 0;
  }
  const missing = ensurePackages(run, DISPLAY_PACKAGES, () =>
    writeStatus(paths, errors, "installing"),
  );
  if (missing) {
    writeStatus(paths, [...errors, missing]);
    return 0;
  }
  const configChanged = writeIfChanged(
    paths.config,
    `${JSON.stringify({ displays }, null, 2)}\n`,
    0o600,
  );
  protectConfig(paths, run);
  const rule = touchRule(displays);
  let ruleChanged = false;
  if (rule) ruleChanged = writeIfChanged(paths.udevRule, rule, 0o644);
  else if (existsSync(paths.udevRule)) {
    rmSync(paths.udevRule, { force: true });
    ruleChanged = true;
  }
  if (ruleChanged) {
    run("udevadm", ["control", "--reload"]);
    run("udevadm", ["trigger", "--subsystem-match=input", "--action=change"]);
  }
  run("systemctl", ["enable", DISPLAY_UNIT]);
  const started =
    configChanged || ruleChanged
      ? run("systemctl", ["restart", DISPLAY_UNIT])
      : run("systemctl", ["start", DISPLAY_UNIT]);
  if (!started) errors.push("The screens didn't start.");
  writeStatus(paths, errors);
  console.log(`[display-apply] showing ${displays.length} display(s)`);
  return 0;
}

/** The helper's entry: as root, and again if the agent changed wanted.json meanwhile. */
export function runDisplayApply(paths: DisplayPaths = DEFAULT_DISPLAY_PATHS, run: Run = realRun) {
  if (process.getuid?.() !== 0 && paths === DEFAULT_DISPLAY_PATHS) {
    console.error("display-apply runs as root, from g3-edge-display-apply.service.");
    return 1;
  }
  const file = join(paths.agentDir, "wanted.json");
  const text = () => (existsSync(file) ? readFileSync(file, "utf8") : "");
  let code = 0;
  for (let round = 0; round < 5; round++) {
    const seen = text();
    code = applyDisplaysOnce(paths, run);
    if (text() === seen) break;
  }
  return code;
}

/**
 * Part of `g3-edge-agent ext-install` (as root, from the installers and the updater): the display
 * units, and the agent's display folder, where it writes what to show. Nothing is shown, and Cog
 * isn't installed, until an admin chooses a screen.
 */
export function installDisplays(paths: DisplayPaths = DEFAULT_DISPLAY_PATHS, run: Run = realRun) {
  if (process.getuid?.() !== 0 && paths === DEFAULT_DISPLAY_PATHS) {
    console.error("ext-install runs as root.");
    return 1;
  }
  mkdirSync(paths.unitDir, { recursive: true });
  writeRoot(join(paths.unitDir, DISPLAY_UNIT), displayUnit(paths), 0o644);
  writeRoot(join(paths.unitDir, DISPLAY_APPLY_PATH_UNIT), displayApplyPathUnit(paths), 0o644);
  writeRoot(join(paths.unitDir, DISPLAY_APPLY_UNIT), displayApplyUnit(paths), 0o644);
  mkdirSync(dirname(paths.autostart), { recursive: true });
  writeRoot(paths.autostart, autostartEntry(paths), 0o644);
  run("systemctl", ["daemon-reload"]);
  if (!run("systemctl", ["enable", "--now", DISPLAY_APPLY_PATH_UNIT])) {
    console.error(`Couldn't start ${DISPLAY_APPLY_PATH_UNIT}.`);
    return 1;
  }
  console.log("Screens on displays: installed.");
  return 0;
}
