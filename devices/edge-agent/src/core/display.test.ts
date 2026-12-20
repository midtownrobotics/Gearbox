// SPDX-License-Identifier: AGPL-3.0-only
import { afterAll, describe, expect, it } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { desktopCommand, findBrowser, parseAnswer, planWindows, windowKey } from "./desktop-run";
import {
  type DisplayPaths,
  type WantedDisplay,
  appIdFor,
  checkDisplay,
  isScreenPath,
  screenDir,
  screenPorts,
} from "./display";
import { applyDisplaysOnce, installDisplays, touchRule } from "./display-apply";
import { cogCommand, kioskShell, plan, westonIni } from "./display-run";
import { desktopRunning, displays, edidName, touchscreens } from "./hardware";

// Screens on a box's displays (core/display.ts, display-apply.ts, display-run.ts): what the root
// helper takes from the agent, what it writes and runs, and how the screens are drawn. systemd,
// apt and Cog are stand-ins here; drawing is tried on a real box.

const root = mkdtempSync(join(tmpdir(), "g3-display-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

function paths(): DisplayPaths {
  const dir = mkdtempSync(join(root, "box-"));
  const p = {
    agentDir: join(dir, "agent"),
    config: join(dir, "etc", "display.json"),
    unitDir: join(dir, "units"),
    udevRule: join(dir, "udev", "90-g3-edge-touch.rules"),
    home: join(dir, "home"),
    binary: "/opt/g3-edge/current/g3-edge-agent",
    groupFile: join(dir, "group"),
    autostart: join(dir, "xdg", "autostart", "g3-edge-display.desktop"),
  };
  mkdirSync(p.agentDir, { recursive: true });
  writeFileSync(p.groupFile, "video:x:44:\ninput:x:105:\n");
  return p;
}

/** A stand-in for commands: records them, and answers as `answer` says. */
function runner(answer: (command: string, args: string[]) => boolean = () => true) {
  const calls: string[] = [];
  return {
    calls,
    run: (command: string, args: string[]) => {
      calls.push([command, ...args].join(" "));
      return answer(command, args);
    },
  };
}

const want = (p: DisplayPaths, displays: unknown[]) =>
  writeFileSync(join(p.agentDir, "wanted.json"), JSON.stringify({ displays }));

const HDMI: WantedDisplay = {
  output: "HDMI-A-1",
  url: "https://example.com/",
  rotation: 0,
  touchscreen: null,
};

describe("checking what the agent asks for", () => {
  it("takes a display with a web address", () => {
    expect(checkDisplay(HDMI)).toEqual(HDMI);
    expect(checkDisplay({ ...HDMI, url: "http://127.0.0.1:8700/screen/status" })).toMatchObject({
      url: "http://127.0.0.1:8700/screen/status",
    });
  });

  it("refuses anything that would reach a file, a unit or a rule", () => {
    const bad = [
      { ...HDMI, output: "../etc" },
      { ...HDMI, output: "HDMI\nA" },
      { ...HDMI, url: "file:///etc/shadow" },
      { ...HDMI, url: "javascript:alert(1)" },
      { ...HDMI, url: "https://example.com/\nExecStart=/bin/sh" },
      { ...HDMI, rotation: 45 },
      { ...HDMI, touchscreen: 'x", RUN+="/bin/sh' },
      { ...HDMI, touchscreen: "Touch*" },
      { ...HDMI, touchscreen: "a\\b" },
    ];
    for (const value of bad) expect(checkDisplay(value)).toHaveProperty("error");
  });
});

describe("the root helper", () => {
  it("makes the user, installs Cog and Weston, writes the settings and starts the screens", () => {
    const p = paths();
    want(p, [
      { ...HDMI, rotation: 90, touchscreen: "ILITEK Multi-Touch" },
      { output: "HDMI-A-2", url: "http://192.168.50.20/", rotation: 0, touchscreen: null },
    ]);
    // No user and no Cog yet.
    const { calls, run } = runner((command) => command !== "id" && command !== "dpkg-query");
    expect(applyDisplaysOnce(p, run)).toBe(0);
    expect(calls).toContain(
      `useradd --system --home-dir ${p.home} --create-home --shell /usr/sbin/nologin --user-group --groups video,input g3-edge-display`,
    );
    // The settings hold a screen's sign-in token: root's, for the display user's group alone.
    expect(calls).toContain(`chown root:g3-edge-display ${p.config}`);
    expect(statSync(p.config).mode & 0o777).toBe(0o640);
    expect(calls).toContain("apt-get install -y --no-install-recommends cog weston");
    expect(calls).toContain("systemctl restart g3-edge-display.service");
    const config = JSON.parse(readFileSync(p.config, "utf8"));
    expect(config.displays).toHaveLength(2);
    expect(readFileSync(p.udevRule, "utf8")).toContain(
      'ATTRS{name}=="ILITEK Multi-Touch", ENV{WL_OUTPUT}="HDMI-A-1"',
    );
    expect(JSON.parse(readFileSync(join(p.agentDir, "status.json"), "utf8")).errors).toEqual([]);
  });

  it("only starts the screens when nothing changed", () => {
    const p = paths();
    want(p, [HDMI]);
    applyDisplaysOnce(p, runner().run);
    const { calls, run } = runner();
    applyDisplaysOnce(p, run);
    expect(calls).toContain("systemctl start g3-edge-display.service");
    expect(calls).not.toContain("systemctl restart g3-edge-display.service");
    expect(calls.some((c) => c.startsWith("apt-get"))).toBe(false);
  });

  it("gives the console back when nothing is to be shown", () => {
    const p = paths();
    want(p, [{ ...HDMI, touchscreen: "Touch" }]);
    applyDisplaysOnce(p, runner().run);
    want(p, []);
    const { calls, run } = runner();
    expect(applyDisplaysOnce(p, run)).toBe(0);
    expect(calls).toContain("systemctl disable --now g3-edge-display.service");
    expect(calls).toContain("systemctl start getty@tty1.service");
    expect(existsSync(p.config)).toBe(false);
    expect(existsSync(p.udevRule)).toBe(false);
  });

  it("leaves out what doesn't check out, and says why", () => {
    const p = paths();
    want(p, [HDMI, { ...HDMI, output: "DP-1", url: "file:///etc/shadow" }]);
    applyDisplaysOnce(p, runner().run);
    expect(JSON.parse(readFileSync(p.config, "utf8")).displays).toEqual([HDMI]);
    expect(JSON.parse(readFileSync(join(p.agentDir, "status.json"), "utf8")).errors).toHaveLength(
      1,
    );
  });

  it("says so when it can't install Cog", () => {
    const p = paths();
    want(p, [HDMI]);
    const { run } = runner((command) => command !== "dpkg-query" && command !== "apt-get");
    applyDisplaysOnce(p, run);
    expect(existsSync(p.config)).toBe(false);
    expect(JSON.parse(readFileSync(join(p.agentDir, "status.json"), "utf8")).errors[0]).toContain(
      "Couldn't install Cog",
    );
  });

  it("changes nothing when wanted.json isn't readable", () => {
    const p = paths();
    writeFileSync(join(p.agentDir, "wanted.json"), "{not json");
    const { calls, run } = runner();
    expect(applyDisplaysOnce(p, run)).toBe(1);
    expect(calls).toEqual([]);
  });

  it("installs its units", () => {
    const p = paths();
    const { calls, run } = runner();
    expect(installDisplays(p, run)).toBe(0);
    const unit = readFileSync(join(p.unitDir, "g3-edge-display.service"), "utf8");
    expect(unit).toContain("User=g3-edge-display");
    expect(unit).toContain("TTYPath=/dev/tty1");
    expect(unit).toContain("ExecStart=/opt/g3-edge/current/g3-edge-agent display-run");
    expect(calls).toContain("systemctl enable --now g3-edge-display-apply.path");
  });

  it("writes a touchscreen rule only for displays with one", () => {
    expect(touchRule([{ ...HDMI }])).toBeNull();
  });
});

describe("drawing", () => {
  it("draws with Cog alone on a box with one display", () => {
    expect(plan([HDMI], ["HDMI-A-1"]).backend).toBe("cog-drm");
    expect(plan([HDMI], []).backend).toBe("none");
    // Another display is connected: Cog alone can't choose, so Weston puts it on the right one.
    expect(plan([HDMI], ["DP-1", "HDMI-A-1"]).backend).toBe("weston");
  });

  it("puts each Cog on its display in Weston, turned", () => {
    const ini = westonIni([{ ...HDMI, rotation: 270 }]);
    expect(ini).toContain(
      "name=HDMI-A-1\ntransform=rotate-270\napp-ids=org.gearbox.screen.HDMI_A_1",
    );
    expect(ini).toContain("idle-time=0");
    const cmd = cogCommand(HDMI, "/home/d", "weston");
    expect(cmd.args).toContain("--gapplication-app-id=org.gearbox.screen.HDMI_A_1");
    expect(cmd.env.COG_PLATFORM_WL_VIEW_FULLSCREEN).toBe("1");
  });

  it("turns Cog alone with its own setting", () => {
    const cmd = cogCommand({ ...HDMI, rotation: 180 }, "/home/d", "cog-drm");
    expect(cmd.args).toEqual([
      "cog",
      "--platform=drm",
      "--platform-params=rotation=2",
      "https://example.com/",
    ]);
  });

  it("keeps each screen's cookies apart", () => {
    const a = screenDir("/h", HDMI);
    expect(screenDir("/h", { ...HDMI, url: "https://other.example/" })).not.toBe(a);
    expect(screenDir("/h", { ...HDMI, output: "DP-1" })).not.toBe(a);
    expect(cogCommand(HDMI, "/h", "cog-drm").env.XDG_DATA_HOME).toBe(join(a, "data"));
  });

  it("names Weston's kiosk shell for its version", () => {
    expect(kioskShell("weston 10.0.1")).toBe("kiosk-shell.so");
    expect(kioskShell("weston 13.0.0")).toBe("kiosk");
  });

  it("gives app ids Weston and GLib take", () => {
    expect(appIdFor("DP-1")).toBe("org.gearbox.screen.DP_1");
  });
});

describe("services' screens", () => {
  it("serves only a service's /screen", () => {
    expect(isScreenPath("/screen")).toBe(true);
    expect(isScreenPath("/screen/board?x=1")).toBe(true);
    expect(isScreenPath("/jobs")).toBe(false);
    expect(isScreenPath("/screen/../jobs")).toBe(false);
    expect(isScreenPath("/screens")).toBe(false);
  });

  it("gives each service the same port every time, and never two the same", () => {
    const a = screenPorts(["print", "drive", "x-0123456789ab"]);
    const b = screenPorts(["x-0123456789ab", "print", "drive"]);
    expect(a).toEqual(b);
    expect(new Set(a.values()).size).toBe(3);
  });
});

describe("the hardware report", () => {
  it("reads display outputs, their monitors and modes", () => {
    const drm = mkdtempSync(join(root, "drm-"));
    const edid = Buffer.alloc(128);
    edid.set([0, 0, 0, 0xfc, 0], 54);
    edid.write("Pit TV\n     ", 59, "latin1");
    for (const [name, status] of [
      ["card0-HDMI-A-1", "connected"],
      ["card0-DP-1", "disconnected"],
    ]) {
      mkdirSync(join(drm, name));
      writeFileSync(join(drm, name, "status"), `${status}\n`);
      writeFileSync(join(drm, name, "modes"), "1920x1080\n1280x720\n");
      writeFileSync(join(drm, name, "edid"), edid);
    }
    mkdirSync(join(drm, "card0"));
    expect(displays(drm)).toEqual([
      { output: "DP-1", connected: false, monitor: null, mode: null },
      { output: "HDMI-A-1", connected: true, monitor: "Pit TV", mode: "1920x1080" },
    ]);
    expect(edidName(Buffer.alloc(10))).toBeNull();
  });

  it("finds touchscreens, not touchpads", () => {
    const text = [
      'I: Bus=0018\nN: Name="ASUP1206:00 093A:300D Touchpad"\nB: PROP=5\nB: EV=1b',
      'I: Bus=0003\nN: Name="ILITEK Multi-Touch"\nB: PROP=2\nB: EV=1b',
      'I: Bus=0011\nN: Name="AT Translated Set 2 keyboard"\nB: PROP=0\nB: EV=120013',
    ].join("\n\n");
    expect(touchscreens(text)).toEqual(["ILITEK Multi-Touch"]);
  });

  it("sees someone's desktop, but not the box's own screens", () => {
    const dir = mkdtempSync(join(root, "sessions-"));
    const session = (user: string) =>
      `TYPE=wayland\nCLASS=user\nSEAT=seat0\nUSER=${user}\nACTIVE=1\n`;
    const noManager = join(dir, "no-display-manager");
    writeFileSync(join(dir, "3"), session("g3-edge-display"));
    expect(desktopRunning(dir, noManager)).toBe(false);
    writeFileSync(join(dir, "4"), session("pat"));
    expect(desktopRunning(dir, noManager)).toBe(true);
  });
});

describe("a desktop box", () => {
  it("counts a box with a login screen as a desktop, before anyone signs in", () => {
    const dir = mkdtempSync(join(root, "dm-"));
    const sessions = join(dir, "sessions");
    mkdirSync(sessions);
    const manager = join(dir, "display-manager.service");
    expect(desktopRunning(sessions, manager)).toBe(false);
    writeFileSync(join(sessions, "c1"), "TYPE=wayland\nCLASS=greeter\nSEAT=seat0\nUSER=gdm\n");
    expect(desktopRunning(sessions, manager)).toBe(true);
    rmSync(join(sessions, "c1"));
    writeFileSync(manager, "");
    expect(desktopRunning(sessions, manager)).toBe(true);
  });

  it("only installs Cog, and never takes the console", () => {
    const p = paths();
    writeFileSync(join(p.agentDir, "wanted.json"), JSON.stringify({ displays: [], desktop: true }));
    // Cog isn't there yet, and the screens never took the console.
    const { calls, run } = runner(
      (command, args) =>
        command !== "dpkg-query" && !(command === "systemctl" && args[0].startsWith("is-")),
    );
    expect(applyDisplaysOnce(p, run)).toBe(0);
    expect(calls).toContain("apt-get install -y --no-install-recommends cog");
    // A system without a Cog package: nothing to install, and no error (its browser is used).
    const none = runner(
      (command, args) =>
        command !== "apt-cache" && !(command === "systemctl" && args[0].startsWith("is-")),
    );
    applyDisplaysOnce(p, none.run);
    expect(none.calls.some((c) => c.startsWith("apt-get"))).toBe(false);
    expect(JSON.parse(readFileSync(join(p.agentDir, "status.json"), "utf8")).errors).toEqual([]);
    expect(calls.some((c) => c.includes("getty@tty1"))).toBe(false);
    expect(calls.some((c) => c.includes("useradd"))).toBe(false);
    expect(calls.some((c) => / (start|restart|enable) g3-edge-display\.service/.test(c))).toBe(
      false,
    );
    expect(existsSync(p.config)).toBe(false);
  });

  it("gives the console back only if the screens took it", () => {
    const p = paths();
    want(p, []);
    const { calls, run } = runner(
      (command, args) => !(command === "systemctl" && args[0].startsWith("is-")),
    );
    applyDisplaysOnce(p, run);
    expect(calls.some((c) => c.includes("getty@tty1"))).toBe(false);
  });

  it("starts the session's helper with the desktop", () => {
    const p = paths();
    installDisplays(p, runner().run);
    const entry = readFileSync(p.autostart, "utf8");
    expect(entry).toContain("Exec=/opt/g3-edge/current/g3-edge-agent desktop-run");
    expect(entry).toContain("NoDisplay=true");
  });

  it("opens only what the agent says for a desktop, checked", () => {
    expect(parseAnswer({ mode: "desktop", displays: [HDMI] })).toEqual([HDMI]);
    expect(parseAnswer({ mode: "console", displays: [HDMI] })).toEqual([]);
    expect(
      parseAnswer({ mode: "desktop", displays: [{ ...HDMI, url: "file:///etc/passwd" }] }),
    ).toEqual([]);
    expect(parseAnswer(null)).toEqual([]);
  });

  it("opens a window as an ordinary full-screen window, with its own data", () => {
    const home = "/home/pat/.local/share/g3-edge";
    const cog = desktopCommand(HDMI, home, { name: "cog", path: "/usr/bin/cog" });
    expect(cog.args).toEqual(["/usr/bin/cog", "--platform=wl", "https://example.com/"]);
    expect(cog.env.COG_PLATFORM_WL_VIEW_FULLSCREEN).toBe("1");
    expect(cog.env.XDG_DATA_HOME).toBe(join(screenDir(home, HDMI), "data"));
    const chrome = desktopCommand(HDMI, home, {
      name: "google-chrome",
      path: "/usr/bin/google-chrome",
    });
    expect(chrome.args).toContain("--app=https://example.com/");
    expect(chrome.args).toContain("--start-fullscreen");
    expect(chrome.args).toContain(`--user-data-dir=${join(screenDir(home, HDMI), "chrome")}`);
    const snap = desktopCommand(
      HDMI,
      home,
      { name: "firefox", path: "/usr/bin/firefox" },
      "/home/pat/snap/firefox/common/g3-edge",
    );
    expect(snap.args.slice(1, 4)).toEqual([
      "--new-instance",
      "--profile",
      join("/home/pat/snap/firefox/common/g3-edge", screenDir(home, HDMI).split("/").pop() ?? ""),
    ]);
  });

  it("uses Cog first, then Chrome or Chromium, then Firefox", () => {
    const has = (names: string[]) => (name: string) =>
      names.includes(name) ? `/usr/bin/${name}` : null;
    expect(findBrowser(has(["firefox", "cog"]))?.name).toBe("cog");
    expect(findBrowser(has(["firefox", "google-chrome"]))?.name).toBe("google-chrome");
    expect(findBrowser(has(["firefox"]))?.name).toBe("firefox");
    expect(findBrowser(has([]))).toBeNull();
  });

  it("keeps a window closed once closed, until its screen changes", () => {
    const other = { ...HDMI, url: "https://other.example/" };
    const key = windowKey(HDMI);
    // Closed by the person: not opened again.
    expect(planWindows([HDMI], new Set(), new Set([key])).start).toEqual([]);
    // The admin chose another screen: the new one opens, the old closing is forgotten.
    const next = planWindows([other], new Set(), new Set([key]));
    expect(next.start).toEqual([other]);
    expect(next.forget).toEqual([key]);
    // A screen no longer chosen closes.
    expect(planWindows([], new Set([key]), new Set()).stop).toEqual([key]);
  });
});
