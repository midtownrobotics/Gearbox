// SPDX-License-Identifier: AGPL-3.0-only
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { AgentConfig } from "./config";
import { getMeta, type openDb, setMeta } from "./db";
import { type DesktopReport, displayStatuses, parseDesktopReport } from "./display-status";
import { DISPLAY_USER, desktopRunning, displays as readOutputs } from "./hardware";
import { type UnitState, parseShow } from "./sandbox";

// Screens on the box's displays (docs/roadmap/edge.md, E.12). Every screen is a web page shown
// full screen by Cog (WPE WebKit); the agent owns the displays and services never draw.
//
// The agent is unprivileged, so it only says what it wants, as the sandbox does (core/sandbox.ts):
// it asks Edge what each display shows (GET /agent/displays), turns each into an address (a page
// on the team's address or any website as it is, the box's status at the agent's own
// /screen/status, a service's page through a local proxy that reaches only its /screen), and
// writes `wanted.json` in its display folder. `g3-edge-display-apply.path` sees the change and runs
// `g3-edge-agent display-apply` as root (core/display-apply.ts), which checks every value,
// installs Cog and Weston the first time, writes /etc/g3-edge/display.json and runs
// `g3-edge-display.service` on tty1 as its own user. That unit runs `g3-edge-agent display-run`
// (core/display-run.ts), which draws: Cog straight on the display when the box has one, Weston's
// kiosk shell with a Cog per display when it has several. A box with someone's desktop running is
// left alone (showing screens there is a later step).

/** One display as the helper takes it: only these, each checked (checkDisplay). */
export interface WantedDisplay {
  /** The output ("HDMI-A-1"). */
  output: string;
  /** The page, http or https. */
  url: string;
  /** Degrees clockwise. */
  rotation: 0 | 90 | 180 | 270;
  /** The touchscreen that works it (its kernel name), or null. */
  touchscreen: string | null;
}

export interface DisplayPaths {
  /** The agent's display folder (writable by the agent): wanted.json and status.json. */
  agentDir: string;
  /** What display-run reads (root's, readable only by the display user's group). */
  config: string;
  /** systemd's units. */
  unitDir: string;
  /** The udev rule that gives each touchscreen its display (Weston reads WL_OUTPUT). */
  udevRule: string;
  /** The display user's home: each screen's data and cache. */
  home: string;
  /** The agent's binary. */
  binary: string;
  /** /etc/group, for the display user's groups. */
  groupFile: string;
  /** The desktop's autostart entry: starts core/desktop-run.ts in each signed-in session. */
  autostart: string;
}

export const DEFAULT_DISPLAY_PATHS: DisplayPaths = {
  agentDir: "/var/lib/g3-edge/display",
  config: "/etc/g3-edge/display.json",
  unitDir: "/etc/systemd/system",
  udevRule: "/etc/udev/rules.d/90-g3-edge-touch.rules",
  home: "/var/lib/g3-edge-display",
  binary: "/opt/g3-edge/current/g3-edge-agent",
  groupFile: "/etc/group",
  autostart: "/etc/xdg/autostart/g3-edge-display.desktop",
};

export const DISPLAY_UNIT = "g3-edge-display.service";
export const DISPLAY_APPLY_PATH_UNIT = "g3-edge-display-apply.path";
export const DISPLAY_APPLY_UNIT = "g3-edge-display-apply.service";
export const MAX_DISPLAYS = 8;
export const ROTATIONS = [0, 90, 180, 270] as const;

const OUTPUT = /^[A-Za-z0-9][A-Za-z0-9-]{0,31}$/;
const MAX_URL = 2000;
const MAX_TOUCH_NAME = 120;

const hasControl = (text: string) =>
  [...text].some((ch) => ch.charCodeAt(0) < 0x20 || ch.charCodeAt(0) === 0x7f);

/**
 * Checks one display of wanted.json: every value, since the helper runs as root and the file is
 * the agent's. A touchscreen's name goes in a udev rule, so it can't have quotes, backslashes or
 * the characters udev matches with.
 */
export function checkDisplay(value: unknown): WantedDisplay | { error: string } {
  const v = (value ?? {}) as Record<string, unknown>;
  if (typeof v.output !== "string" || !OUTPUT.test(v.output)) {
    return { error: "Not a display's name." };
  }
  if (typeof v.url !== "string" || v.url.length > MAX_URL || hasControl(v.url)) {
    return { error: `${v.output}: its address isn't one.` };
  }
  let url: URL;
  try {
    url = new URL(v.url);
  } catch {
    return { error: `${v.output}: its address isn't one.` };
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    return { error: `${v.output}: only web addresses can be shown.` };
  }
  if (!ROTATIONS.includes(v.rotation as never)) return { error: `${v.output}: bad rotation.` };
  let touchscreen: string | null = null;
  if (v.touchscreen !== null && v.touchscreen !== undefined) {
    if (
      typeof v.touchscreen !== "string" ||
      !v.touchscreen ||
      v.touchscreen.length > MAX_TOUCH_NAME ||
      hasControl(v.touchscreen) ||
      /["\\*?[\]|]/.test(v.touchscreen)
    ) {
      return { error: `${v.output}: its touchscreen's name can't be used.` };
    }
    touchscreen = v.touchscreen;
  }
  return {
    output: v.output,
    url: url.href,
    rotation: v.rotation as WantedDisplay["rotation"],
    touchscreen,
  };
}

/** The displays in a wanted.json or display.json, checked: the good ones and the errors. */
export function checkDisplays(parsed: unknown) {
  const list = (parsed as { displays?: unknown })?.displays;
  const displays: WantedDisplay[] = [];
  const errors: string[] = [];
  if (!Array.isArray(list)) return { displays, errors: ["Not a list of displays."] };
  for (const value of list.slice(0, MAX_DISPLAYS)) {
    const checked = checkDisplay(value);
    if ("error" in checked) errors.push(checked.error);
    else if (!displays.some((d) => d.output === checked.output)) displays.push(checked);
  }
  return { displays, errors };
}

/** Cog's app id for a display (Weston's kiosk shell puts each on its output by it). */
export const appIdFor = (output: string) => `org.gearbox.screen.${output.replace(/-/g, "_")}`;

/** Where a screen keeps its cookies and cache: its own per display and address. */
export const screenDir = (home: string, d: Pick<WantedDisplay, "output" | "url">) =>
  join(
    home,
    "screens",
    `${d.output}-${createHash("sha256").update(d.url).digest("hex").slice(0, 12)}`,
  );

// ---- Units (written by `g3-edge-agent ext-install`, core/display-apply.ts) ----

export function displayUnit(paths: DisplayPaths = DEFAULT_DISPLAY_PATHS) {
  return `[Unit]
Description=Gearbox edge: screens on the box's displays
After=systemd-user-sessions.service g3-edge-agent.service getty@tty1.service
Conflicts=getty@tty1.service

[Service]
Type=simple
User=${DISPLAY_USER}
# A session of its own on the first console, as a desktop would have: its displays and input.
PAMName=login
TTYPath=/dev/tty1
TTYReset=yes
TTYVHangup=yes
TTYVTDisallocate=yes
StandardInput=tty-fail
StandardOutput=journal
StandardError=journal
UtmpIdentifier=tty1
UtmpMode=user
ExecStart=${paths.binary} display-run
Restart=always
RestartSec=5
NoNewPrivileges=yes
# Not strict: Weston makes its socket in the session's /run/user folder.
ProtectSystem=full
ProtectHome=yes
PrivateTmp=yes

[Install]
WantedBy=graphical.target
`;
}

export function displayApplyPathUnit(paths: DisplayPaths = DEFAULT_DISPLAY_PATHS) {
  return `[Unit]
Description=Watch for the g3-edge agent changing what the box's displays show

[Path]
PathChanged=${paths.agentDir}/wanted.json
Unit=${DISPLAY_APPLY_UNIT}

[Install]
WantedBy=multi-user.target
`;
}

export function displayApplyUnit(paths: DisplayPaths = DEFAULT_DISPLAY_PATHS) {
  return `[Unit]
Description=Show what the g3-edge agent asks for on the box's displays

[Service]
Type=oneshot
# Root: it installs Cog and Weston, writes the screens' settings and starts their unit. It takes
# only the displays, addresses, turns and touchscreen names it checks
# (devices/edge-agent/src/core/display-apply.ts).
ExecStart=${paths.binary} display-apply
TimeoutStartSec=15min
`;
}

/** The autostart entry: a desktop session starts the helper that opens the screens as windows. */
export function autostartEntry(paths: DisplayPaths = DEFAULT_DISPLAY_PATHS) {
  return `[Desktop Entry]
Type=Application
Name=Gearbox edge screens
Comment=Opens the screens your team chose for this box's displays
Exec=${paths.binary} desktop-run
NoDisplay=true
Terminal=false
X-GNOME-Autostart-enabled=true
`;
}

// ---- The agent's side (unprivileged) ----

/** What Edge says a display shows (workers/edge/src/lib/displays.ts, AgentDisplay). */
export type DisplayShow =
  | { kind: "url"; url: string }
  | { kind: "status" }
  | { kind: "service"; bundle: string; path: string };

export interface AssignedDisplay {
  output: string;
  screen: string;
  label: string;
  rotation: number;
  touchscreen: string | null;
  input: "touch" | "none";
  show: DisplayShow;
}

/** What the helper last did. */
export interface DisplayHelperStatus {
  at: number;
  /** "installing" while apt runs; "done" otherwise. */
  state: "done" | "installing";
  errors: string[];
}

export function readDisplayStatus(paths: DisplayPaths = DEFAULT_DISPLAY_PATHS) {
  try {
    const status = JSON.parse(
      readFileSync(join(paths.agentDir, "status.json"), "utf8"),
    ) as DisplayHelperStatus;
    return {
      at: Number(status.at) || 0,
      state: status.state === "installing" ? "installing" : "done",
      errors: Array.isArray(status.errors) ? status.errors.map(String) : [],
    } as DisplayHelperStatus;
  } catch {
    return { at: 0, state: "done", errors: [] } as DisplayHelperStatus;
  }
}

/** Whether this box has the display units (ext-install writes them). */
export function displaysInstalled(paths: DisplayPaths = DEFAULT_DISPLAY_PATHS) {
  return (
    existsSync(join(paths.unitDir, DISPLAY_UNIT)) &&
    existsSync(join(paths.unitDir, DISPLAY_APPLY_PATH_UNIT))
  );
}

/** A service that may serve a screen (the supervisor's). */
export interface ScreenService {
  fetch(path: string, init?: RequestInit): Promise<Response>;
}

/** The first port a service's screen is served on (127.0.0.1 only). */
const FIRST_SCREEN_PORT = 8710;
const SCREEN_PORTS = 80;

/** A port per service, the same each time (so its address doesn't change on a restart). */
export function screenPorts(bundles: string[]): Map<string, number> {
  const ports = new Map<string, number>();
  const used = new Set<number>();
  for (const bundle of [...new Set(bundles)].sort()) {
    let n = createHash("sha256").update(bundle).digest().readUInt16BE(0) % SCREEN_PORTS;
    while (used.has(n)) n = (n + 1) % SCREEN_PORTS;
    used.add(n);
    ports.set(bundle, FIRST_SCREEN_PORT + n);
  }
  return ports;
}

/** Whether a path is a service's screen: /screen or under it, never the rest of its API. */
export const isScreenPath = (path: string) =>
  (path === "/screen" || path.startsWith("/screen/")) && !path.split("/").includes("..");

const REFRESH_MS = 10 * 60_000;
/** How often it looks again at whether the box is a desktop (someone signed in, or out). */
const RECHECK_MS = 60_000;

/** How the box shows its screens: on its console, as windows on its desktop, or not at all. */
export type DisplayMode = "console" | "desktop" | "off";

/**
 * Keeps the box's displays showing what Edge says: asks on start, every 10 minutes and on the
 * worker's poke (POST /sync), keeps the last answer for a reboot offline, and writes wanted.json
 * when it changes.
 */
export class DisplayManager {
  private timer: Timer | null = null;
  private proxies = new Map<string, ReturnType<typeof Bun.serve>>();
  private recheckTimer: Timer | null = null;
  private assigned: AssignedDisplay[] = [];
  mode: DisplayMode = "off";
  /** What a desktop's session shows (core/desktop-run.ts asks for it at GET /screen/displays). */
  desktopDisplays: WantedDisplay[] = [];
  /** The box's name in Gearbox (its status screen), as Edge last said. */
  boxName: string | null = null;
  /** What the desktop's session helper last said about its windows. */
  private desktopReport: DesktopReport | null = null;
  /** Each display's address as last resolved (null: it couldn't be), and why not. */
  private resolved = new Map<string, string | null>();
  private resolveErrors: string[] = [];
  lastRefreshError: string | null = null;
  /** Why nothing is drawn, when that's so. */
  note: string | null = null;

  constructor(
    private config: AgentConfig,
    private db: ReturnType<typeof openDb>,
    private headers: () => Record<string, string>,
    private service: (bundle: string) => ScreenService | null,
    private paths: DisplayPaths = DEFAULT_DISPLAY_PATHS,
  ) {}

  async start() {
    this.boxName = getMeta(this.db, "box_name") ?? null;
    const saved = getMeta(this.db, "displays_wanted");
    if (saved) {
      try {
        this.apply(JSON.parse(saved) as AssignedDisplay[]);
      } catch {}
    }
    await this.refresh();
    this.timer = setInterval(() => void this.refresh(), REFRESH_MS);
    this.recheckTimer = setInterval(() => this.apply(this.assigned), RECHECK_MS);
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
    if (this.recheckTimer) clearInterval(this.recheckTimer);
    for (const server of this.proxies.values()) server.stop(true);
    this.proxies.clear();
  }

  async refresh() {
    try {
      const res = await fetch(`${this.config.workerUrl}/agent/displays`, {
        headers: this.headers(),
        signal: AbortSignal.timeout(15_000),
      });
      // A worker from before displays: nothing changes.
      if (res.status === 404) return;
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const body = (await res.json()) as {
        displays: AssignedDisplay[];
        box?: { name?: unknown };
      };
      setMeta(this.db, "displays_wanted", JSON.stringify(body.displays));
      const name = body.box?.name;
      if (typeof name === "string" && name.length <= 100) {
        this.boxName = name;
        setMeta(this.db, "box_name", name);
      }
      this.lastRefreshError = null;
      this.apply(body.displays);
    } catch (err) {
      this.lastRefreshError = err instanceof Error ? err.message : String(err);
    }
  }

  /** Each display's address, and the local proxies its services' screens need. */
  resolve(assigned: AssignedDisplay[]): { displays: WantedDisplay[]; errors: string[] } {
    const errors: string[] = [];
    const bundles = assigned.flatMap((d) => (d.show.kind === "service" ? [d.show.bundle] : []));
    const ports = screenPorts(bundles);
    const displays: WantedDisplay[] = [];
    for (const d of assigned) {
      let url: string;
      if (d.show.kind === "url") url = d.show.url;
      else if (d.show.kind === "status") {
        url = `http://127.0.0.1:${this.config.httpPort}/screen/status`;
      } else {
        if (!isScreenPath(d.show.path)) {
          errors.push(`${d.output}: ${d.label} isn't a screen of its service.`);
          continue;
        }
        url = `http://127.0.0.1:${ports.get(d.show.bundle)}${d.show.path}`;
      }
      const checked = checkDisplay({
        output: d.output,
        url,
        rotation: d.rotation,
        touchscreen: d.touchscreen,
      });
      if ("error" in checked) errors.push(checked.error);
      else displays.push(checked);
    }
    this.serveScreens(ports);
    return { displays, errors };
  }

  /** A local server per service with a screen, passing only its /screen to the service. */
  private serveScreens(ports: Map<string, number>) {
    for (const [bundle, server] of this.proxies) {
      if (ports.get(bundle) === server.port) continue;
      server.stop(true);
      this.proxies.delete(bundle);
    }
    if (this.config.mock) return;
    for (const [bundle, port] of ports) {
      if (this.proxies.has(bundle)) continue;
      try {
        const server = Bun.serve({
          hostname: "127.0.0.1",
          port,
          fetch: async (request) => {
            const url = new URL(request.url);
            if (!isScreenPath(url.pathname)) return new Response("Not found", { status: 404 });
            const svc = this.service(bundle);
            if (!svc) return new Response("This screen's service isn't running.", { status: 503 });
            try {
              return await svc.fetch(url.pathname + url.search, {
                method: request.method,
                headers: request.headers,
                body: ["GET", "HEAD"].includes(request.method) ? undefined : request.body,
                duplex: "half",
              } as RequestInit);
            } catch {
              return new Response("This screen's service didn't answer.", { status: 503 });
            }
          },
        });
        this.proxies.set(bundle, server);
      } catch (err) {
        console.warn(`[display] couldn't serve ${bundle}'s screen on port ${port}: ${err}`);
      }
    }
  }

  /** Writes wanted.json (when it changed) for the helper. */
  apply(assigned: AssignedDisplay[]) {
    this.assigned = assigned;
    const { displays, errors } = this.resolve(assigned);
    for (const error of errors) console.warn(`[display] ${error}`);
    this.resolveErrors = errors;
    this.resolved = new Map(
      assigned.map((d) => [d.output, displays.find((w) => w.output === d.output)?.url ?? null]),
    );
    this.note = null;
    this.desktopDisplays = [];
    if (displays.length === 0) {
      this.mode = "off";
      return this.write([], false);
    }
    if (!displaysInstalled(this.paths)) {
      this.mode = "off";
      this.note = "Update this box's agent to show screens on its displays.";
      return;
    }
    if (desktopRunning()) {
      // Never take over a desktop's displays: the session's own helper opens each screen as a
      // window in it. The root helper only installs Cog.
      this.mode = "desktop";
      this.desktopDisplays = displays;
      this.note =
        "This box has a desktop, so screens open as full-screen windows in it while someone is signed in.";
      return this.write([], true);
    }
    this.mode = "console";
    this.write(displays, false);
  }

  private write(displays: WantedDisplay[], desktop: boolean) {
    if (this.config.mock) return;
    const file = join(this.paths.agentDir, "wanted.json");
    const text = JSON.stringify(desktop ? { displays, desktop: true } : { displays });
    try {
      if (existsSync(file) && readFileSync(file, "utf8") === text) return;
      // Nothing to show and never shown anything: leave the box's console alone.
      if (!existsSync(file) && displays.length === 0 && !desktop) return;
      mkdirSync(this.paths.agentDir, { recursive: true });
      // Only the agent (and root) may read it: a screen that signs in has its sign-in code in its address.
      writeFileSync(`${file}.new`, text, { mode: 0o600 });
      renameSync(`${file}.new`, file);
    } catch (err) {
      console.warn(`[display] couldn't write what to show: ${err}`);
    }
  }

  /** The desktop's session helper's report (POST /screen/desktop). Whether it was one. */
  reportDesktop(value: unknown) {
    const report = parseDesktopReport(value, Math.floor(Date.now() / 1000));
    if (report) this.desktopReport = report;
    return report !== null;
  }

  /** When the agent last asked the root helper for something: wanted.json's time. */
  private askedAt(): number | null {
    try {
      return Math.floor(statSync(join(this.paths.agentDir, "wanted.json")).mtimeMs / 1000);
    } catch {
      return null;
    }
  }

  /** For /health and the box's page: each display's state, in words for the admin. */
  async status() {
    const helper = readDisplayStatus(this.paths);
    let unit: UnitState | null = null;
    if (!this.config.mock && this.mode === "console") {
      const proc = Bun.spawn(
        [
          "systemctl",
          "show",
          DISPLAY_UNIT,
          "--property=ActiveState,MainPID,NRestarts,ExecMainStatus,LoadState",
          "--no-pager",
        ],
        { stdout: "pipe", stderr: "ignore" },
      );
      const text = await new Response(proc.stdout).text();
      unit = (await proc.exited) === 0 ? parseShow(text) : null;
    }
    const outputs = displayStatuses({
      displays: this.assigned.map((d) => ({
        output: d.output,
        screen: d.screen,
        label: d.label,
        url: this.resolved.get(d.output) ?? null,
        ...(d.show.kind === "service" ? { bundle: d.show.bundle } : {}),
      })),
      resolveErrors: this.resolveErrors,
      mode: this.mode,
      note: this.note,
      helper,
      askedAt: this.askedAt(),
      now: Math.floor(Date.now() / 1000),
      connected: readOutputs()
        .filter((o) => o.connected)
        .map((o) => o.output),
      serviceRunning: (bundle) => this.config.mock || this.service(bundle) !== null,
      unit,
      desktop: this.desktopReport,
    });
    return {
      mode: this.mode,
      note: this.note,
      outputs,
      lastRefreshError: this.lastRefreshError,
    };
  }
}
