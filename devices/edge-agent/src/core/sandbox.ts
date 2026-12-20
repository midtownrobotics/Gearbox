// SPDX-License-Identifier: AGPL-3.0-only
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { SERVICE_API } from "./service-api";

// The sandbox for a team's external apps' services (docs/roadmap/connections.md, C.8b). Nobody at
// Gearbox reviewed their code, so they never run as the agent's user, with its key and files.
// Each runs as `g3-edge-ext@<name>.service`, a systemd unit with a user of its own (DynamicUser),
// a read-only system, no capabilities and only the permissions a team admin approved.
//
// The agent is unprivileged and can't start system units, so it only says what it wants: it
// writes `wanted.json` in its state folder (the names, versions, approved permission words and
// options of the external services this box runs). `g3-edge-ext-apply.path` sees the change and
// runs `g3-edge-agent ext-apply` as root (core/sandbox-apply.ts), which checks every value, copies
// each bundle where the agent can't change it, writes its unit's drop-in and environment from
// fixed text, and starts, restarts or stops the units. The helper takes words, never paths or
// unit text.
//
// A service serves on a socket in its own runtime folder, and sends its calls out to a socket the
// agent serves for it (EDGE_AGENT_SOCKET), which adds the box's key: the service never holds it.
// Each socket's file name is a random token: the folders can be entered but not listed (0711), so
// another service can't find, and call, a socket that isn't its own.

/** Where everything is. Tests point these at a temporary folder. */
export interface SandboxPaths {
  /** The agent's state folder (writable by the agent): wanted.json and status.json. */
  agentDir: string;
  /** Where the agent keeps downloaded bundles: services/<name>/<version>.js. */
  bundlesFrom: string;
  /** The agent's runtime folder (its unit's RuntimeDirectory, 0711): out/<token>.sock. */
  agentRun: string;
  /** Root-owned copies of the bundles the units run: <name>.js. */
  bundlesTo: string;
  /** Root-only environment files: <name>.env. */
  envDir: string;
  /** systemd's units: the template and each instance's drop-in folder. */
  unitDir: string;
  /** The units' runtime folders (RuntimeDirectory=g3-edge-ext/%i): <name>/<token>.sock. */
  serviceRun: string;
  /** The units' state folders, kept by systemd for DynamicUser (removed with the service). */
  serviceState: string[];
  /** The agent's binary, which runs bundles as Bun (BUN_BE_BUN). */
  binary: string;
  /** /etc/group, to leave out a permission's group the box doesn't have. */
  groupFile: string;
}

export const DEFAULT_PATHS: SandboxPaths = {
  agentDir: "/var/lib/g3-edge/ext",
  bundlesFrom: "/var/lib/g3-edge/services",
  agentRun: "/run/g3-edge-agent",
  bundlesTo: "/opt/g3-edge/ext",
  envDir: "/etc/g3-edge/ext",
  unitDir: "/etc/systemd/system",
  serviceRun: "/run/g3-edge-ext",
  serviceState: ["/var/lib/g3-edge-ext", "/var/lib/private/g3-edge-ext"],
  binary: "/opt/g3-edge/current/g3-edge-agent",
  groupFile: "/etc/group",
};

export const TEMPLATE_UNIT = "g3-edge-ext@.service";
export const APPLY_PATH_UNIT = "g3-edge-ext-apply.path";
export const unitName = (name: string) => `g3-edge-ext@${name}.service`;

/** An external service's box name, as Edge gives it: `x-` and 12 hex digits. */
export const EXTERNAL_NAME = /^x-[0-9a-f]{12}$/;
const VERSION = /^[0-9A-Za-z.+-]{1,40}$/;
const TOKEN = /^[0-9a-f]{32}$/;
const ENV_KEY = /^EDGE_[A-Z0-9_]{1,60}$/;
/** What options may never set: the box's key and address, and the sandbox's own variables. */
const PROTECTED_ENV =
  /^EDGE_(AGENT_KEY|WORKER_URL|DB_PATH|STATE_DIR|SERVICES_FROM_SOURCE|SERVICE_.*|AGENT_SOCKET)$/;
/** The most services a box runs for external apps, and options per service. */
export const MAX_INSTANCES = 20;
const MAX_ENV = 20;
const MAX_ENV_VALUE = 1000;

/**
 * What each permission becomes in the unit: a group (left out when the box doesn't have it) or,
 * for `network`, the one capability nft needs. Edge's PERMISSIONS (workers/edge
 * src/lib/external-services.ts) are the same words.
 */
export const PERMISSION_UNIT: Record<string, { group?: string; lines?: string[] }> = {
  gpio: { group: "gpio" },
  audio: { group: "audio" },
  usb: { group: "plugdev" },
  serial: { group: "dialout" },
  camera: { group: "video" },
  printers: { group: "lpadmin" },
  network: {
    lines: [
      "AmbientCapabilities=CAP_NET_ADMIN",
      "CapabilityBoundingSet=CAP_NET_ADMIN",
      "RestrictAddressFamilies=AF_NETLINK",
    ],
  },
};

/** One external service as the agent asks for it, and as the helper checks it. */
export interface SandboxInstance {
  /** Its box name, `x-…`. */
  name: string;
  /** Its service id (`external:<app>:<name>`): where its calls out go. Not given to the helper. */
  service?: string;
  /** The bundle to run, from services/<name>/<version>.js. */
  version: string;
  /** The permissions an admin approved for this version. */
  permissions: string[];
  /** Its options, EDGE_* variables. */
  env: Record<string, string>;
  /** The file names of its socket and of the agent's socket for it. */
  serviceToken: string;
  agentToken: string;
}

/** An instance that checked out, or why it didn't (the helper's status). */
export type Checked = { ok: SandboxInstance } | { name: string; error: string };

/** Whether text has a control character (a line break, a NUL, …). */
const hasControl = (text: string) =>
  [...text].some((ch) => ch.charCodeAt(0) < 0x20 || ch.charCodeAt(0) === 0x7f);

/** Checks one instance of wanted.json: every value, so nothing in it reaches a unit unchecked. */
export function checkInstance(value: unknown): Checked {
  const v = (value ?? {}) as Record<string, unknown>;
  const name = typeof v.name === "string" && EXTERNAL_NAME.test(v.name) ? v.name : null;
  if (!name) return { name: "?", error: "Not an external service's name." };
  const fail = (error: string): Checked => ({ name, error });
  if (typeof v.version !== "string" || !VERSION.test(v.version) || v.version.startsWith(".")) {
    return fail("Its version isn't one.");
  }
  if (
    !Array.isArray(v.permissions) ||
    !v.permissions.every((p) => typeof p === "string" && Object.hasOwn(PERMISSION_UNIT, p))
  ) {
    return fail("It asks for a permission the box doesn't know.");
  }
  if (typeof v.serviceToken !== "string" || !TOKEN.test(v.serviceToken)) return fail("Bad token.");
  if (typeof v.agentToken !== "string" || !TOKEN.test(v.agentToken)) return fail("Bad token.");
  const env = v.env ?? {};
  if (typeof env !== "object" || Array.isArray(env)) return fail("Its options aren't a list.");
  const entries = Object.entries(env as Record<string, unknown>);
  if (entries.length > MAX_ENV) return fail("It has too many options.");
  for (const [key, val] of entries) {
    if (!ENV_KEY.test(key) || PROTECTED_ENV.test(key)) return fail(`It can't set ${key}.`);
    if (typeof val !== "string" || val.length > MAX_ENV_VALUE || hasControl(val)) {
      return fail(`Its option ${key} isn't plain text.`);
    }
  }
  return {
    ok: {
      name,
      version: v.version,
      permissions: [...new Set(v.permissions as string[])].sort(),
      env: Object.fromEntries(entries) as Record<string, string>,
      serviceToken: v.serviceToken,
      agentToken: v.agentToken,
    },
  };
}

export const serviceSocket = (
  paths: SandboxPaths,
  i: Pick<SandboxInstance, "name" | "serviceToken">,
) => join(paths.serviceRun, i.name, `${i.serviceToken}.sock`);
export const agentSocket = (paths: SandboxPaths, i: Pick<SandboxInstance, "agentToken">) =>
  join(paths.agentRun, "out", `${i.agentToken}.sock`);

/** A value in a systemd environment file: always quoted, `\` and `"` escaped. */
const quoted = (value: string) => `"${value.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;

/** The instance's environment file: its options and the sandbox's own variables, nothing else. */
export function envFile(paths: SandboxPaths, i: SandboxInstance): string {
  const env: Record<string, string> = {
    ...i.env,
    EDGE_SERVICE_NAME: i.name,
    EDGE_SERVICE_SOCKET: serviceSocket(paths, i),
    EDGE_SERVICE_API: String(SERVICE_API),
    EDGE_AGENT_SOCKET: agentSocket(paths, i),
  };
  return `${Object.entries(env)
    .map(([k, v]) => `${k}=${quoted(v)}`)
    .join("\n")}\n`;
}

/** The instance's drop-in: its approved permissions, from fixed text. Groups the box lacks are left out. */
export function dropIn(i: SandboxInstance, hasGroup: (group: string) => boolean) {
  const lines: string[] = [];
  const missing: string[] = [];
  for (const permission of i.permissions) {
    const unit = PERMISSION_UNIT[permission];
    if (unit.group) {
      if (hasGroup(unit.group)) lines.push(`SupplementaryGroups=${unit.group}`);
      else missing.push(permission);
    }
    lines.push(...(unit.lines ?? []));
  }
  return {
    text: `# Written by g3-edge-agent ext-apply: the permissions a team admin approved.\n[Service]\n${lines.join("\n")}\n`,
    missing,
  };
}

/** The template unit every external service runs under (installed with the agent). */
export function templateUnit(paths: SandboxPaths = DEFAULT_PATHS) {
  return `[Unit]
Description=Gearbox edge: an external app's service (%i)
After=g3-edge-agent.service
StartLimitIntervalSec=0

[Service]
Type=simple
# A user of its own each time, with no home: never the agent's user, key or files.
DynamicUser=yes
EnvironmentFile=${paths.envDir}/%i.env
Environment=BUN_BE_BUN=1
ExecStart=${paths.binary} ${paths.bundlesTo}/%i.js
Restart=on-failure
RestartSec=5
# Exit code 3: it needs a newer agent; starting it again won't help.
RestartPreventExitStatus=3
RuntimeDirectory=g3-edge-ext/%i
RuntimeDirectoryMode=0711
StateDirectory=g3-edge-ext/%i
# Its socket can be called by whoever knows its name (a random token, in a folder that can't be listed).
UMask=0011
ProtectSystem=strict
ProtectHome=yes
PrivateTmp=yes
NoNewPrivileges=yes
CapabilityBoundingSet=
AmbientCapabilities=
RestrictAddressFamilies=AF_UNIX AF_INET AF_INET6
# Nothing of the box's own: not the agent's API on 127.0.0.1 (its /health, the screens' addresses)
# nor other processes' command lines (a screen's browser has its address, sign-in token and all).
# It talks to the agent and is called over its Unix sockets.
IPAddressDeny=localhost
ProtectProc=invisible
ProcSubset=pid
ProtectKernelModules=yes
ProtectKernelLogs=yes
ProtectControlGroups=yes
ProtectClock=yes
ProtectHostname=yes
RestrictNamespaces=yes
RestrictRealtime=yes
LockPersonality=yes
SystemCallArchitectures=native
MemoryMax=512M
TasksMax=128
`;
}

/** The path unit that runs the helper when the agent changes wanted.json. */
export function applyPathUnit(paths: SandboxPaths = DEFAULT_PATHS) {
  return `[Unit]
Description=Watch for the g3-edge agent changing which external services run

[Path]
PathChanged=${paths.agentDir}/wanted.json
Unit=g3-edge-ext-apply.service

[Install]
WantedBy=multi-user.target
`;
}

export function applyServiceUnit(paths: SandboxPaths = DEFAULT_PATHS) {
  return `[Unit]
Description=Start the external services the g3-edge agent asks for, each in its sandbox

[Service]
Type=oneshot
# Root: it writes their units' drop-ins and starts them. It takes only the names, versions,
# approved permission words and options it checks (devices/edge-agent/src/core/sandbox-apply.ts).
ExecStart=${paths.binary} ext-apply
TimeoutStartSec=5min
`;
}

// ---- The agent's side (unprivileged) ----

/** A unit's state, from `systemctl show`. */
export interface UnitState {
  active: boolean;
  /** "active", "activating", "failed", "inactive", … */
  state: string;
  pid: number | null;
  /** How many times systemd restarted it. */
  restarts: number;
  /** Its last exit code. */
  exitStatus: number | null;
}

/** What the supervisor needs to run external services (a stand-in in tests). */
export interface ExternalRunner {
  /** Whether this box has the sandbox installed. */
  ready(): boolean;
  /** Makes the box run exactly these (asks the helper), and serves their calls out. */
  apply(instances: SandboxInstance[]): Promise<void>;
  /** A running unit's state; null when it isn't known. */
  state(name: string): Promise<UnitState | null>;
  /** A call to the service, on its socket. */
  fetch(instance: SandboxInstance, path: string, init?: RequestInit): Promise<Response>;
  /** The helper's last result: per instance, an error it gave. */
  problems(): Record<string, string>;
  stop(): Promise<void>;
}

export const newToken = () => randomBytes(16).toString("hex");

function systemctlShow(unit: string): Promise<string | null> {
  return new Promise((resolve) => {
    execFile(
      "systemctl",
      [
        "show",
        unit,
        "--property=ActiveState,MainPID,NRestarts,ExecMainStatus,LoadState",
        "--no-pager",
      ],
      { timeout: 5000 },
      (err, stdout) => resolve(err ? null : stdout),
    );
  });
}

/** `systemctl show`'s output as a state. */
export function parseShow(text: string): UnitState | null {
  const props = Object.fromEntries(
    text
      .split("\n")
      .filter((l) => l.includes("="))
      .map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1).trim()]),
  );
  if (!props.ActiveState || props.LoadState === "not-found") return null;
  const n = (v: string | undefined) => (v && /^\d+$/.test(v) ? Number(v) : null);
  return {
    active: props.ActiveState === "active",
    state: props.ActiveState,
    pid: n(props.MainPID) || null,
    restarts: n(props.NRestarts) ?? 0,
    exitStatus: n(props.ExecMainStatus),
  };
}

/**
 * The agent's side on a real box: writes wanted.json for the helper, serves each service's calls
 * out on its agent socket (to Edge's `/agent/services/<id>/out/…`, with the box's key), and asks
 * systemd how each unit is doing.
 */
export class SystemdSandbox implements ExternalRunner {
  private servers = new Map<string, { token: string; server: ReturnType<typeof Bun.serve> }>();

  constructor(
    private workerUrl: string,
    private headers: () => Record<string, string>,
    private paths: SandboxPaths = DEFAULT_PATHS,
  ) {}

  ready() {
    return sandboxInstalled(this.paths);
  }

  async apply(instances: SandboxInstance[]) {
    mkdirSync(this.paths.agentDir, { recursive: true });
    this.serveOut(instances);
    const wanted = {
      instances: instances.map(({ service: _service, ...rest }) => rest),
    };
    const file = join(this.paths.agentDir, "wanted.json");
    const temp = `${file}.new`;
    writeFileSync(temp, JSON.stringify(wanted));
    renameSync(temp, file);
  }

  /** Starts an agent socket for each instance's calls out, and stops the others'. */
  private serveOut(instances: SandboxInstance[]) {
    const out = join(this.paths.agentRun, "out");
    mkdirSync(out, { recursive: true, mode: 0o711 });
    chmodSync(out, 0o711);
    const keep = new Set<string>();
    for (const instance of instances) {
      keep.add(instance.name);
      const had = this.servers.get(instance.name);
      if (had?.token === instance.agentToken) continue;
      had?.server.stop(true);
      const socket = agentSocket(this.paths, instance);
      rmSync(socket, { force: true });
      const service = instance.service ?? instance.name;
      const server = Bun.serve({
        unix: socket,
        maxRequestBodySize: 1024 * 1024,
        fetch: (request) => this.out(service, request),
      });
      // Its unit runs as another user: it must be able to connect (the name is the secret).
      chmodSync(socket, 0o666);
      this.servers.set(instance.name, { token: instance.agentToken, server });
    }
    for (const [name, { server }] of this.servers) {
      if (keep.has(name)) continue;
      server.stop(true);
      this.servers.delete(name);
    }
  }

  /** A service's call out: only /out/…, sent on to Edge with the box's key. */
  private async out(service: string, request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (!url.pathname.startsWith("/out/") && url.pathname !== "/out") {
      return Response.json({ error: "Calls out go to /out/<path>." }, { status: 404 });
    }
    const rest = url.pathname.slice(4) || "/";
    const headers = new Headers();
    for (const name of ["content-type", "accept"]) {
      const value = request.headers.get(name);
      if (value) headers.set(name, value);
    }
    for (const [name, value] of Object.entries(this.headers())) headers.set(name, value);
    const hasBody = !["GET", "HEAD"].includes(request.method);
    try {
      const res = await fetch(
        `${this.workerUrl}/agent/services/${encodeURIComponent(service)}/out${rest}${url.search}`,
        {
          method: request.method,
          headers,
          body: hasBody ? await request.arrayBuffer() : undefined,
          signal: AbortSignal.timeout(15_000),
        },
      );
      return passedOn(res);
    } catch {
      return Response.json({ error: "Gearbox didn't answer." }, { status: 502 });
    }
  }

  async state(name: string) {
    const text = await systemctlShow(unitName(name));
    return text === null ? null : parseShow(text);
  }

  fetch(instance: SandboxInstance, path: string, init: RequestInit = {}) {
    return fetch(`http://service${path}`, {
      ...init,
      unix: serviceSocket(this.paths, instance),
    } as RequestInit);
  }

  problems() {
    return readStatus(this.paths).errors;
  }

  async stop() {
    for (const { server } of this.servers.values()) server.stop(true);
    this.servers.clear();
  }
}

/**
 * An answer fetched for a service, to hand back to it. Fetch has already unzipped the body but
 * keeps Content-Encoding (Cloudflare compresses JSON), so the service's own fetch would try to
 * unzip it again and fail: the encoding and the old length go.
 */
export function passedOn(res: Response): Response {
  const headers = new Headers(res.headers);
  headers.delete("Content-Encoding");
  headers.delete("Content-Length");
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
}

/** Whether the box has the sandbox: its template, the helper's path unit and the agent's runtime folder. */
export function sandboxInstalled(paths: SandboxPaths = DEFAULT_PATHS) {
  return (
    existsSync(join(paths.unitDir, TEMPLATE_UNIT)) &&
    existsSync(join(paths.unitDir, APPLY_PATH_UNIT)) &&
    existsSync(paths.agentRun)
  );
}

/** What the helper last did: errors by instance name. */
export interface SandboxStatus {
  at: number;
  errors: Record<string, string>;
}

export function readStatus(paths: SandboxPaths = DEFAULT_PATHS): SandboxStatus {
  try {
    const text = readFileSync(join(paths.agentDir, "status.json"), "utf8");
    const status = JSON.parse(text) as SandboxStatus;
    return { at: Number(status.at) || 0, errors: status.errors ?? {} };
  } catch {
    return { at: 0, errors: {} };
  }
}
