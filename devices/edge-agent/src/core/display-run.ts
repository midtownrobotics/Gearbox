// SPDX-License-Identifier: AGPL-3.0-only
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  DEFAULT_DISPLAY_PATHS,
  type DisplayPaths,
  type WantedDisplay,
  appIdFor,
  checkDisplays,
  screenDir,
} from "./display";
import { displays as readOutputs } from "./hardware";

// `g3-edge-agent display-run`: g3-edge-display.service, as the display user in its own session on
// tty1 (core/display.ts). It reads /etc/g3-edge/display.json (written by display-apply) and draws:
//
// - One display connected, and it's the one to show: Cog straight on it (its DRM platform). Cog
//   reads the touchscreen itself and turns touches with the picture.
// - Several: Weston's kiosk shell, with a Cog per display, each put on its output by its app id
//   (weston.ini's `app-ids`). Each touchscreen works the display its udev rule names (WL_OUTPUT).
//
// It restarts a Cog that stops, and starts over when a display is plugged in or out.

export type Backend = "none" | "cog-drm" | "weston";

/** What to draw with: the displays to show that are connected, and how. */
export function plan(wanted: WantedDisplay[], connected: string[]) {
  const shown = wanted.filter((d) => connected.includes(d.output));
  const backend: Backend =
    shown.length === 0
      ? "none"
      : shown.length === 1 && connected.length === 1
        ? "cog-drm"
        : "weston";
  return { backend, shown };
}

const TRANSFORMS: Record<number, string> = {
  0: "normal",
  90: "rotate-90",
  180: "rotate-180",
  270: "rotate-270",
};

/** weston.ini: no blanking, no need for a keyboard, and each display's Cog on its output. */
export function westonIni(shown: WantedDisplay[]) {
  const outputs = shown.map(
    (d) =>
      `[output]\nname=${d.output}\ntransform=${TRANSFORMS[d.rotation]}\napp-ids=${appIdFor(d.output)}\n`,
  );
  return `[core]\nidle-time=0\nrequire-input=false\n\n${outputs.join("\n")}`;
}

/** Weston's name for its kiosk shell: "kiosk" from Weston 12, "kiosk-shell.so" before. */
export function kioskShell(version: string) {
  const major = Number(version.match(/(\d+)\.\d+/)?.[1] ?? 0);
  return major >= 12 ? "kiosk" : "kiosk-shell.so";
}

/** Cog's command and environment for one display. */
export function cogCommand(d: WantedDisplay, home: string, backend: "cog-drm" | "weston") {
  const dir = screenDir(home, d);
  const env: Record<string, string> = {
    XDG_DATA_HOME: join(dir, "data"),
    XDG_CACHE_HOME: join(dir, "cache"),
  };
  if (backend === "cog-drm") {
    return {
      args: ["cog", "--platform=drm", `--platform-params=rotation=${d.rotation / 90}`, d.url],
      env,
    };
  }
  return {
    args: ["cog", "--platform=wl", `--gapplication-app-id=${appIdFor(d.output)}`, d.url],
    env: { ...env, WAYLAND_DISPLAY: WESTON_SOCKET, COG_PLATFORM_WL_VIEW_FULLSCREEN: "1" },
  };
}

const WESTON_SOCKET = "g3-edge";
const CHECK_MS = 10_000;

/** A program kept running: started again after it stops, waiting longer each time. */
class Kept {
  private proc: ReturnType<typeof Bun.spawn> | null = null;
  private stopped = false;
  private failures = 0;
  private timer: Timer | null = null;

  constructor(
    private name: string,
    private args: string[],
    private env: Record<string, string>,
    private onExit?: () => void,
  ) {}

  start() {
    if (this.stopped) return;
    const startedAt = Date.now();
    console.log(`[display-run] starting ${this.name}`);
    this.proc = Bun.spawn(this.args, {
      env: { ...process.env, ...this.env },
      stdout: "inherit",
      stderr: "inherit",
    });
    void this.proc.exited.then((code) => {
      this.proc = null;
      if (this.stopped) return;
      console.warn(`[display-run] ${this.name} stopped (${code})`);
      this.failures = Date.now() - startedAt > 60_000 ? 1 : this.failures + 1;
      this.onExit?.();
      const wait = Math.min(60_000, 2000 * 2 ** (this.failures - 1));
      this.timer = setTimeout(() => this.start(), wait);
    });
  }

  async stop() {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    const proc = this.proc;
    if (!proc) return;
    proc.kill("SIGTERM");
    const done = await Promise.race([
      proc.exited.then(() => true),
      new Promise<boolean>((r) => setTimeout(() => r(false), 5000)),
    ]);
    if (!done) proc.kill("SIGKILL");
  }
}

function readConfig(paths: DisplayPaths): WantedDisplay[] {
  try {
    return checkDisplays(JSON.parse(readFileSync(paths.config, "utf8"))).displays;
  } catch {
    return [];
  }
}

const connectedOutputs = () =>
  readOutputs()
    .filter((o) => o.connected)
    .map((o) => o.output);

async function waitFor(path: string, ms: number) {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    if (existsSync(path)) return true;
    await Bun.sleep(200);
  }
  return false;
}

/** Draws until it's stopped; starts over when what's connected changes. */
export async function runDisplays(paths: DisplayPaths = DEFAULT_DISPLAY_PATHS): Promise<number> {
  const wanted = readConfig(paths);
  if (wanted.length === 0) {
    console.error("[display-run] nothing to show");
    return 0;
  }
  const runtime = process.env.XDG_RUNTIME_DIR;
  let running: Kept[] = [];
  let key = "";

  async function stopAll() {
    // Cogs first, then Weston.
    for (const kept of [...running].reverse()) await kept.stop();
    running = [];
  }

  async function startAll() {
    const connected = connectedOutputs();
    const { backend, shown } = plan(wanted, connected);
    key = JSON.stringify(connected);
    console.log(
      `[display-run] ${shown.length} of ${wanted.length} display(s) connected: ${backend}`,
    );
    for (const d of shown) mkdirSync(screenDir(paths.home, d), { recursive: true });
    if (backend === "none") return;
    if (backend === "cog-drm") {
      const cmd = cogCommand(shown[0], paths.home, backend);
      running = [new Kept(`Cog on ${shown[0].output}`, cmd.args, cmd.env)];
      running[0].start();
      return;
    }
    if (!runtime) {
      console.error("[display-run] no XDG_RUNTIME_DIR: is it running in its own session?");
      return;
    }
    const ini = join(runtime, "g3-edge-weston.ini");
    writeFileSync(ini, westonIni(shown));
    const version = spawnSync("weston", ["--version"], { encoding: "utf8" }).stdout ?? "";
    // Weston stopping takes its Cogs with it: start everything again.
    const weston = new Kept(
      "Weston",
      ["weston", `--shell=${kioskShell(version)}`, `--config=${ini}`, `--socket=${WESTON_SOCKET}`],
      {},
      () => void restart(),
    );
    running = [weston];
    weston.start();
    if (!(await waitFor(join(runtime, WESTON_SOCKET), 20_000))) {
      console.error("[display-run] Weston didn't start");
      return;
    }
    for (const d of shown) {
      const cmd = cogCommand(d, paths.home, backend);
      const cog = new Kept(`Cog on ${d.output}`, cmd.args, cmd.env);
      running.push(cog);
      cog.start();
    }
  }

  let restarting = false;
  async function restart() {
    if (restarting) return;
    restarting = true;
    await stopAll();
    await Bun.sleep(1000);
    restarting = false;
    await startAll();
  }

  await startAll();
  const timer = setInterval(() => {
    if (JSON.stringify(connectedOutputs()) !== key) void restart();
  }, CHECK_MS);

  return await new Promise<number>((resolve) => {
    const shutdown = async () => {
      clearInterval(timer);
      await stopAll();
      resolve(0);
    };
    process.on("SIGTERM", () => void shutdown());
    process.on("SIGINT", () => void shutdown());
  });
}
