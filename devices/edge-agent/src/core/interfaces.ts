// SPDX-License-Identifier: AGPL-3.0-only
import { existsSync, readdirSync } from "node:fs";
import type { BoxAddress, BoxInterface } from "@g3/worker-edge/interface-types";

type IpAddrEntry = {
  ifname?: unknown;
  operstate?: unknown;
  address?: unknown;
  addr_info?: { family?: unknown; local?: unknown; prefixlen?: unknown; scope?: unknown }[];
};

/**
 * Parses `ip -j addr show dev <name>` into one interface. Only global
 * addresses are kept: link-local ones (fe80::) mean nothing off the box.
 */
export function parseInterface(json: string, role: BoxInterface["role"], name: string) {
  const doc = JSON.parse(json || "[]") as unknown;
  const entry = (Array.isArray(doc) ? doc : []).find((e: IpAddrEntry) => e?.ifname === name) as
    | IpAddrEntry
    | undefined;
  return fromEntry(entry, role, name);
}

/**
 * Parses `ip -j addr` into every port named in `names` (the box's physical ones), in that order.
 */
export function parseInterfaces(json: string, names: string[]) {
  const doc = JSON.parse(json || "[]") as unknown;
  const entries = (Array.isArray(doc) ? doc : []) as IpAddrEntry[];
  return names.map((name) =>
    fromEntry(
      entries.find((e) => e?.ifname === name),
      null,
      name,
    ),
  );
}

function fromEntry(entry: IpAddrEntry | undefined, role: BoxInterface["role"], name: string) {
  const addresses: BoxAddress[] = [];
  for (const a of entry?.addr_info ?? []) {
    if (a?.scope !== "global" || typeof a.local !== "string") continue;
    if (a.family !== "inet" && a.family !== "inet6") continue;
    addresses.push({
      address: a.local,
      prefixLength: typeof a.prefixlen === "number" ? a.prefixlen : 0,
      family: a.family === "inet" ? "ipv4" : "ipv6",
    });
  }
  return {
    role,
    name,
    state: typeof entry?.operstate === "string" ? entry.operstate.toLowerCase() : null,
    mac: typeof entry?.address === "string" ? entry.address.toLowerCase() : null,
    addresses,
  } satisfies BoxInterface;
}

/** Reads one interface's addresses; a missing interface comes back with state null. */
export async function readInterface(role: BoxInterface["role"], name: string) {
  const proc = Bun.spawn(["ip", "-j", "addr", "show", "dev", name], {
    stdout: "pipe",
    stderr: "pipe",
  });
  const [out, code] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
  return parseInterface(code === 0 ? out : "[]", role, name);
}

/** The box's physical network ports (not loopback, bridges or virtual ones), by name. */
export function physicalPorts() {
  try {
    return readdirSync("/sys/class/net")
      .filter((n) => n !== "lo" && existsSync(`/sys/class/net/${n}/device`))
      .sort();
  } catch {
    return [];
  }
}

/** Every physical port's addresses: the agent's own GET /interfaces, whatever services run. */
export async function readAllInterfaces() {
  const proc = Bun.spawn(["ip", "-j", "addr"], { stdout: "pipe", stderr: "pipe" });
  const [out, code] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
  return parseInterfaces(code === 0 ? out : "[]", physicalPorts());
}
