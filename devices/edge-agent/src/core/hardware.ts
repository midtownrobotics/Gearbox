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
  };
}
