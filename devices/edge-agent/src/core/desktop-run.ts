// SPDX-License-Identifier: AGPL-3.0-only
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { type WantedDisplay, checkDisplays, screenDir } from "./display";
import { type DesktopWindow, reportedUrl } from "./display-status";

// `g3-edge-agent desktop-run`: on a desktop box (docs/roadmap/edge.md, E.12), the screens open as
// windows in the signed-in person's session, never over it. The desktop starts this in each
// session (/etc/xdg/autostart/g3-edge-display.desktop, written by ext-install), as that person.
//
// It asks the agent what to show (GET /screen/displays on 127.0.0.1) every few seconds and opens
// each screen as an ordinary window, full screen, on Wayland: Alt+Tab, the Super key and other
// workspaces work as usual, and it never grabs the keyboard. It uses Cog when the box has it (the
// root helper installs it where apt has it), else the desktop's own Chrome or Chromium (an app
// window with a profile of its own per screen), else Firefox (decided 10 December 2026: some
// systems, such as Ubuntu 26.04, have no Cog package). A window the person closes stays
// closed until the screen chosen for it changes or they sign in again. Which display a window
// opens on, its rotation and touch are the desktop's own: Cog can't pick an output there.

const POLL_MS = 10_000;
/** Times in a row a window may fail to start before it's left closed. */
const MAX_FAILURES = 5;

export interface DesktopAnswer {
  mode: string;
  displays: WantedDisplay[];
}

/** What a window is: one per display and address (a change opens a new one). */
export const windowKey = (d: Pick<WantedDisplay, "output" | "url">) => `${d.output} ${d.url}`;

/** The agent's answer, checked like the root helper checks it; nothing when it isn't one. */
export function parseAnswer(value: unknown): WantedDisplay[] {
  const answer = (value ?? {}) as Partial<DesktopAnswer>;
  if (answer.mode !== "desktop") return [];
  return checkDisplays({ displays: answer.displays ?? [] }).displays;
}

/** The browsers a desktop can open screens with, best first. */
export const DESKTOP_BROWSERS = [
  "cog",
  "google-chrome-stable",
  "google-chrome",
  "chromium",
  "chromium-browser",
  "firefox",
] as const;

/** Each browser's name for people. */
const BROWSER_NAMES: Record<(typeof DESKTOP_BROWSERS)[number], string> = {
  cog: "Cog",
  "google-chrome-stable": "Chrome",
  "google-chrome": "Chrome",
  chromium: "Chromium",
  "chromium-browser": "Chromium",
  firefox: "Firefox",
};

export type DesktopBrowser = { name: (typeof DESKTOP_BROWSERS)[number]; path: string };

/** The first browser the desktop has, or null. */
export function findBrowser(
  which: (name: string) => string | null = (name) => Bun.which(name),
): DesktopBrowser | null {
  for (const name of DESKTOP_BROWSERS) {
    const path = which(name);
    if (path) return { name, path };
  }
  return null;
}

/**
 * The command and environment for one screen, as a window in a Wayland desktop: full screen,
 * with its own data folder so screens share no cookies with each other or with the person's own
 * browser.
 */
export function desktopCommand(
  d: WantedDisplay,
  home: string,
  browser: DesktopBrowser,
  snapHome: string | null = null,
) {
  const dir = screenDir(home, d);
  if (browser.name === "cog") {
    return {
      args: [browser.path, "--platform=wl", d.url],
      dir,
      env: {
        XDG_DATA_HOME: join(dir, "data"),
        XDG_CACHE_HOME: join(dir, "cache"),
        COG_PLATFORM_WL_VIEW_FULLSCREEN: "1",
      } as Record<string, string>,
    };
  }
  if (browser.name === "firefox") {
    // A snap's Firefox can't open a profile in a hidden folder (~/.local): its own folder then.
    const profile = snapHome ? join(snapHome, basename(dir)) : join(dir, "firefox");
    return {
      args: [browser.path, "--new-instance", "--profile", profile, "--kiosk", d.url],
      dir: profile,
      env: {} as Record<string, string>,
    };
  }
  return {
    args: [
      browser.path,
      `--app=${d.url}`,
      "--start-fullscreen",
      `--user-data-dir=${join(dir, "chrome")}`,
      "--no-first-run",
      "--no-default-browser-check",
    ],
    dir: join(dir, "chrome"),
    env: {} as Record<string, string>,
  };
}

/** Where a snap's Firefox may keep the screens' profiles, if Firefox is a snap. */
function snapFirefoxHome(browser: DesktopBrowser) {
  if (browser.name !== "firefox") return null;
  try {
    const real = realpathSync(browser.path);
    if (!real.startsWith("/snap/") && !real.includes("/snap/bin/")) return null;
  } catch {
    return null;
  }
  return join(homedir(), "snap", "firefox", "common", "g3-edge");
}

/**
 * What to do about each window, given what's wanted: open the new ones (unless closed by the
 * person or failing), close the ones no longer wanted, and forget closings of screens that are gone.
 */
export function planWindows(
  wanted: WantedDisplay[],
  open: Set<string>,
  dismissed: Set<string>,
): { start: WantedDisplay[]; stop: string[]; forget: string[] } {
  const keys = new Set(wanted.map(windowKey));
  return {
    start: wanted.filter((d) => !open.has(windowKey(d)) && !dismissed.has(windowKey(d))),
    stop: [...open].filter((key) => !keys.has(key)),
    forget: [...dismissed].filter((key) => !keys.has(key)),
  };
}

/** One helper per session: a pid file in the session's runtime folder. */
function claim(runtime: string): boolean {
  const file = join(runtime, "g3-edge-desktop.pid");
  try {
    const pid = Number(readFileSync(file, "utf8"));
    if (pid && pid !== process.pid && existsSync(`/proc/${pid}`)) return false;
  } catch {}
  writeFileSync(file, String(process.pid));
  return true;
}

export async function runDesktop(): Promise<number> {
  const runtime = process.env.XDG_RUNTIME_DIR;
  if (!runtime || !process.env.WAYLAND_DISPLAY) {
    console.error("[desktop-run] not in a Wayland desktop session: nothing to do.");
    return 0;
  }
  if (!claim(runtime)) return 0;
  const agent = `http://127.0.0.1:${Number(process.env.EDGE_HTTP_PORT) || 8700}`;
  const home = join(process.env.XDG_DATA_HOME ?? join(homedir(), ".local", "share"), "g3-edge");
  const windows = new Map<string, { proc: ReturnType<typeof Bun.spawn>; closing: boolean }>();
  const dismissed = new Set<string>();
  const failures = new Map<string, number>();
  /** What to tell the agent about each window, for the box's page. */
  const states = new Map<string, DesktopWindow>();
  let warnedNoBrowser = false;

  function open(d: WantedDisplay) {
    const key = windowKey(d);
    const browser = findBrowser();
    const about = { output: d.output, url: d.url };
    if (!browser) {
      if (!warnedNoBrowser)
        console.error("[desktop-run] no Cog, Chrome, Chromium or Firefox here.");
      warnedNoBrowser = true;
      states.set(key, { ...about, state: "no-browser" });
      return;
    }
    warnedNoBrowser = false;
    const cmd = desktopCommand(d, home, browser, snapFirefoxHome(browser));
    const startedAt = Date.now();
    let proc: ReturnType<typeof Bun.spawn>;
    try {
      mkdirSync(cmd.dir, { recursive: true });
      proc = Bun.spawn(cmd.args, {
        env: { ...process.env, ...cmd.env },
        stdout: "ignore",
        stderr: "inherit",
      });
    } catch (err) {
      states.set(key, { ...about, state: "failed", error: `${browser.name} didn't start: ${err}` });
      return;
    }
    const entry = { proc, closing: false };
    windows.set(key, entry);
    states.set(key, { ...about, state: "open", browser: BROWSER_NAMES[browser.name] });
    console.log(`[desktop-run] opened ${reportedUrl(d.url)} with ${browser.name}`);
    void proc.exited.then((code) => {
      windows.delete(key);
      if (entry.closing) return;
      if (code === 0) {
        // The person closed it: it stays closed until the screen changes or they sign in again.
        dismissed.add(key);
        states.set(key, { ...about, state: "closed" });
        console.log(`[desktop-run] closed by you: ${reportedUrl(d.url)}`);
        return;
      }
      const failed = Date.now() - startedAt < 30_000 ? (failures.get(key) ?? 0) + 1 : 1;
      failures.set(key, failed);
      console.warn(`[desktop-run] ${browser.name} stopped (${code}) for ${reportedUrl(d.url)}`);
      states.set(key, {
        ...about,
        state: "failed",
        error:
          failed >= MAX_FAILURES
            ? `${BROWSER_NAMES[browser.name]} stopped ${failed} times, so it was left closed`
            : `${BROWSER_NAMES[browser.name]} stopped (exit code ${code}), trying again`,
      });
      // Left closed after failing too often; the next poll opens it again otherwise.
      if (failed >= MAX_FAILURES) dismissed.add(key);
    });
  }

  async function poll() {
    let wanted: WantedDisplay[];
    try {
      const res = await fetch(`${agent}/screen/displays`, { signal: AbortSignal.timeout(5000) });
      wanted = res.ok ? parseAnswer(await res.json()) : [];
    } catch {
      // The agent isn't answering (restarting, updating): leave the windows as they are.
      return;
    }
    const plan = planWindows(wanted, new Set(windows.keys()), dismissed);
    for (const key of plan.forget) {
      dismissed.delete(key);
      failures.delete(key);
    }
    const wantedKeys = new Set(wanted.map(windowKey));
    for (const key of states.keys()) if (!wantedKeys.has(key)) states.delete(key);
    for (const key of plan.stop) {
      const entry = windows.get(key);
      if (!entry) continue;
      entry.closing = true;
      entry.proc.kill("SIGTERM");
    }
    for (const d of plan.start) open(d);
    // What happened, for the box's page.
    const report = wanted.flatMap((d) => states.get(windowKey(d)) ?? []);
    await fetch(`${agent}/screen/desktop`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ windows: report }),
      signal: AbortSignal.timeout(5000),
    }).catch(() => undefined);
  }

  await poll();
  const timer = setInterval(() => void poll(), POLL_MS);
  return await new Promise<number>((resolve) => {
    const shutdown = () => {
      clearInterval(timer);
      for (const entry of windows.values()) {
        entry.closing = true;
        entry.proc.kill("SIGTERM");
      }
      rmSync(join(runtime, "g3-edge-desktop.pid"), { force: true });
      resolve(0);
    };
    process.on("SIGTERM", shutdown);
    process.on("SIGINT", shutdown);
    process.on("SIGHUP", shutdown);
  });
}
