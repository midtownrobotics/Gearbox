// SPDX-License-Identifier: AGPL-3.0-only
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { arch, cpus, totalmem } from "node:os";

// What this box has (docs/roadmap/edge.md, E.4): sent to the worker when the agent starts and
// every few hours (POST /agent/hardware), shown on the Boxes page, and later used to gray out
// services a box can't run (E.5). Read from /proc, /sys and a few commands; anything that can't be
// read is left out, never guessed.

export interface HardwareReport {
  arch: string;
  /** The board or computer, from the device tree or DMI ("Orange Pi 5", "OptiPlex 3080"). */
  model: string | null;
  /** The OS's name ("Armbian 24.5.1 bookworm", "Ubuntu 24.04.1 LTS"). */
  os: string | null;
  kernel: string | null;
  cpus: number;
  memoryBytes: number;
  /** Network ports, without loopback and virtual ones. */
  network: { name: string; mac: string | null; up: boolean; wireless: boolean }[];
  /** GPIO chips (/dev/gpiochip*): a door switch can be wired. */
  gpioChips: number;
  /** ALSA sound cards. */
  audio: string[];
  /** CUPS is installed and running (printing). */
  cups: boolean;
  /** USB devices, by product name where the kernel knows it. */
  usb: string[];
  /** Display outputs (docs/roadmap/edge.md, E.12), connected or not. */
  displays: DisplayOutput[];
  /** Touchscreens, by the name the kernel gives them. */
  touchscreens: string[];
  /** Someone's desktop is running on it: its displays are the desktop's. */
  desktop: boolean;
}

export interface DisplayOutput {
  /** The output's name without its card ("HDMI-A-1"), as Weston and Cog name it. */
  output: string;
  connected: boolean;
  /** The monitor's name from its EDID, when it says one. */
  monitor: string | null;
  /** Its preferred mode ("1920x1080"). */
  mode: string | null;
}

const read = (path: string) => {
  try {
    return readFileSync(path, "utf8").replace(/\0/g, "").trim();
  } catch {
    return null;
  }
};

const list = (path: string) => {
  try {
    return readdirSync(path);
  } catch {
    return [];
  }
};

function osName() {
  const release = read("/etc/os-release");
  return release?.match(/^PRETTY_NAME="?([^"\n]*)"?$/m)?.[1] ?? null;
}

function model() {
  const tree = read("/proc/device-tree/model");
  if (tree) return tree;
  const vendor = read("/sys/class/dmi/id/sys_vendor");
  const product = read("/sys/class/dmi/id/product_name");
  return [vendor, product].filter(Boolean).join(" ") || null;
}

function network() {
  return list("/sys/class/net")
    .filter((name) => name !== "lo" && !existsSync(`/sys/class/net/${name}/bridge`))
    .filter((name) => existsSync(`/sys/class/net/${name}/device`))
    .map((name) => ({
      name,
      mac: read(`/sys/class/net/${name}/address`),
      up: read(`/sys/class/net/${name}/operstate`) === "up",
      wireless: existsSync(`/sys/class/net/${name}/wireless`),
    }));
}

function audio() {
  const cards = read("/proc/asound/cards") ?? "";
  return [...cards.matchAll(/^\s*\d+\s+\[[^\]]*\]:\s*(.+)$/gm)].map((m) => m[1].trim());
}

function usb() {
  return list("/sys/bus/usb/devices")
    .map((id) => read(`/sys/bus/usb/devices/${id}/product`))
    .filter((p): p is string => Boolean(p) && !/host controller/i.test(p as string))
    .slice(0, 30);
}

/** The monitor's name in an EDID (its 0xFC descriptor), or null. */
export function edidName(edid: Buffer): string | null {
  if (edid.length < 128) return null;
  for (const offset of [54, 72, 90, 108]) {
    const d = edid.subarray(offset, offset + 18);
    if (d[0] === 0 && d[1] === 0 && d[2] === 0 && d[3] === 0xfc) {
      const name = d.subarray(5).toString("latin1").split("\n")[0].trim();
      return name || null;
    }
  }
  return null;
}

function readBytes(path: string) {
  try {
    return readFileSync(path);
  } catch {
    return null;
  }
}

/** Every display output of every graphics card (/sys/class/drm/card<N>-<output>). */
export function displays(drm = "/sys/class/drm"): DisplayOutput[] {
  const seen = new Set<string>();
  const out: DisplayOutput[] = [];
  for (const entry of list(drm).sort()) {
    const match = entry.match(/^card\d+-(.+)$/);
    if (!match || seen.has(match[1]) || !existsSync(`${drm}/${entry}/status`)) continue;
    seen.add(match[1]);
    const connected = read(`${drm}/${entry}/status`) === "connected";
    const edid = connected ? readBytes(`${drm}/${entry}/edid`) : null;
    out.push({
      output: match[1],
      connected,
      monitor: edid ? edidName(edid) : null,
      mode: connected ? (read(`${drm}/${entry}/modes`)?.split("\n")[0] ?? null) : null,
    });
  }
  return out;
}

/**
 * Touchscreens in /proc/bus/input/devices: devices with INPUT_PROP_DIRECT (bit 1 of PROP), which
 * touchscreens have and touchpads don't.
 */
export function touchscreens(text = read("/proc/bus/input/devices") ?? ""): string[] {
  const names = new Set<string>();
  for (const block of text.split(/\n\s*\n/)) {
    const name = block.match(/^N: Name="(.*)"$/m)?.[1];
    const prop = block.match(/^B: PROP=([0-9a-f]+)$/m)?.[1];
    if (name && prop && (Number.parseInt(prop.slice(-1), 16) & 0x2) !== 0) names.add(name);
  }
  return [...names];
}

/** The user the box's own screens run as (core/display-apply.ts): its session isn't a desktop. */
export const DISPLAY_USER = "g3-edge-display";

/**
 * Whether the box is a desktop: a display manager is enabled (GDM, LightDM, SDDM: its login screen
 * owns a console even before anyone signs in), or a graphical session (Wayland or X11) of someone
 * other than the box's screens is on seat0. A desktop's displays are never taken over: screens
 * open as windows in it (core/desktop-run.ts).
 */
export function desktopRunning(
  dir = "/run/systemd/sessions",
  displayManager = "/etc/systemd/system/display-manager.service",
): boolean {
  if (existsSync(displayManager)) return true;
  return list(dir).some((file) => {
    const text = read(`${dir}/${file}`);
    if (!text) return false;
    const field = (key: string) => text.match(new RegExp(`^${key}=(.*)$`, "m"))?.[1];
    return (
      (field("TYPE") === "wayland" || field("TYPE") === "x11") &&
      field("SEAT") === "seat0" &&
      (field("CLASS") === "user" || field("CLASS") === "greeter") &&
      field("USER") !== DISPLAY_USER
    );
  });
}

export function hardwareReport(): HardwareReport {
  return {
    arch: arch(),
    model: model(),
    os: osName(),
    kernel: read("/proc/sys/kernel/osrelease"),
    cpus: cpus().length,
    memoryBytes: totalmem(),
    network: network(),
    gpioChips: list("/dev").filter((f) => /^gpiochip\d+$/.test(f)).length,
    audio: audio(),
    cups: existsSync("/run/cups/cups.sock") || existsSync("/var/run/cups/cups.sock"),
    usb: usb(),
    displays: displays(),
    touchscreens: touchscreens(),
    desktop: desktopRunning(),
  };
}
