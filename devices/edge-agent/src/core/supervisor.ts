// SPDX-License-Identifier: AGPL-3.0-only
import type { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Subprocess } from "bun";
import type { AgentConfig } from "./config";
import { getMeta, setMeta } from "./db";
import { EXIT_WRONG_API } from "./service";
import { SERVICE_API } from "./service-api";

// The supervisor (docs/roadmap/edge.md, E.4): the agent runs no features itself. It asks the
// worker which services this box runs (GET /agent/services: the ones the team's admins chose it
// for, with their options as environment variables), downloads each one's bundle
// through the worker with the box's key, checks its SHA-256, and runs it as its own process
// (core/service.ts), restarting it if it stops. A new bundle that keeps failing is marked bad and
// the previous one runs again. The list is kept, so the box runs its services after a reboot
// without internet. With EDGE_SERVICES_FROM_SOURCE=1 (local dev) services run from src/services.

/** What the worker says a service is (GET /agent/services). */
export interface WantedService {
  name: string;
  version: string;
  sha256: string;
  size: number;
  /** The service API its bundle speaks (core/service.ts' SERVICE_API). */
  api: number;
  /** Its options on this box, as environment variables (EDGE_SWITCH_AUDIO_DEVICE, …). */
  env?: Record<string, string>;
}

/** Kept per service in meta: the version running, the one before, and versions that failed. */
interface Installed {
  current: string | null;
  previous: string | null;
  bad: string[];
}

export interface ServiceStatus {
  name: string;
  version: string | null;
  running: boolean;
  pid: number | null;
  startedAt: number | null;
  restarts: number;
  error: string | null;
  /** The service's own GET /__status, while it's running. */
  details?: unknown;
}

/** Restart within this long after a start counts as failing to start. */
const QUICK_EXIT_MS = 60_000;
/** Quick exits of a new bundle before going back to the previous one. */
const MAX_QUICK_EXITS = 3;
const MAX_BACKOFF_MS = 60_000;
const STOP_WAIT_MS = 10_000;
const REFRESH_MS = 10 * 60_000;
const NAME = /^[a-z][a-z0-9-]{0,30}$/;
const VERSION = /^[0-9A-Za-z.+-]{1,40}$/;

const now = () => Math.floor(Date.now() / 1000);

/** What options may never set: the box's key and address, and where its files are. */
const PROTECTED_ENV = new Set([
  "EDGE_AGENT_KEY",
  "EDGE_WORKER_URL",
  "EDGE_DB_PATH",
  "EDGE_STATE_DIR",
  "EDGE_SERVICES_FROM_SOURCE",
]);

/** Only EDGE_* variables of one line: options can't reach anything else in a service's environment. */
function safeEnv(env: Record<string, string> | undefined) {
  return Object.fromEntries(
    Object.entries(env ?? {}).filter(
      ([k, v]) =>
        /^EDGE_[A-Z0-9_]+$/.test(k) &&
        !PROTECTED_ENV.has(k) &&
        typeof v === "string" &&
        !/[\0\r\n]/.test(v),
    ),
  );
}

const sameEnv = (a: Record<string, string>, b: Record<string, string>) =>
  JSON.stringify(Object.entries(a).sort()) === JSON.stringify(Object.entries(b).sort());

/** One service's process. */
class ServiceProcess {
  proc: Subprocess | null = null;
  startedAt: number | null = null;
  restarts = 0;
  quickExits = 0;
  error: string | null = null;
  private stopping = false;
  private timer: Timer | null = null;

  constructor(
    readonly name: string,
    public version: string,
    /** Its options' environment, as started (a change restarts it). */
    readonly env: Record<string, string>,
    private command: () => string[],
    readonly socket: string,
    /** Called when it stops by itself: the supervisor decides what happens next. */
    private onExit: (svc: ServiceProcess, code: number | null, quick: boolean) => void,
  ) {}

  start() {
    this.stopping = false;
    rmSync(this.socket, { force: true });
    const started = Date.now();
    this.startedAt = now();
    this.proc = Bun.spawn(this.command(), {
      env: {
        ...process.env,
        ...this.env,
        BUN_BE_BUN: "1",
        EDGE_SERVICE_NAME: this.name,
        EDGE_SERVICE_SOCKET: this.socket,
        EDGE_SERVICE_API: String(SERVICE_API),
      },
      stdout: "inherit",
      stderr: "inherit",
      onExit: (_p, code) => {
        this.proc = null;
        if (this.stopping) return;
        this.onExit(this, code, Date.now() - started < QUICK_EXIT_MS);
      },
    });
  }

  /** Starts it again after `delayMs`. */
  restartLater(delayMs: number) {
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = null;
      this.restarts++;
      this.start();
    }, delayMs);
  }

  async stop() {
    this.stopping = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    const proc = this.proc;
    if (!proc) return;
    proc.kill("SIGTERM");
    const exited = await Promise.race([
      proc.exited.then(() => true),
      new Promise<boolean>((r) => setTimeout(() => r(false), STOP_WAIT_MS)),
    ]);
    if (!exited) proc.kill("SIGKILL");
    this.proc = null;
  }

  fetch(path: string, init: RequestInit = {}) {
    return fetch(`http://service${path}`, { ...init, unix: this.socket } as RequestInit);
  }
}

export class Supervisor {
  private services = new Map<string, ServiceProcess>();
  /** Errors for services that couldn't be started (a bad download, an API this agent lacks). */
  private problems = new Map<string, string>();
  private refreshTimer: Timer | null = null;
  private refreshing: Promise<void> | null = null;
  lastRefreshAt: number | null = null;
  lastRefreshError: string | null = null;

  constructor(
    private config: AgentConfig,
    private db: Database,
    private headers: () => Record<string, string>,
    /** The first restart's delay, doubling after each quick exit (tests make it short). */
    private baseBackoffMs = 1000,
  ) {}

  private get bundleDir() {
    return join(this.config.stateDir, "services");
  }

  private socketPath(name: string) {
    return join(this.config.stateDir, "sockets", `${name}.sock`);
  }

  private installed(name: string): Installed {
    const raw = getMeta(this.db, `service:${name}`);
    return raw ? (JSON.parse(raw) as Installed) : { current: null, previous: null, bad: [] };
  }

  private saveInstalled(name: string, value: Installed) {
    setMeta(this.db, `service:${name}`, JSON.stringify(value));
  }

  private bundlePath(name: string, version: string) {
    return join(this.bundleDir, name, `${version}.js`);
  }

  private command(name: string, version: string) {
    if (this.config.servicesFromSource) {
      return () => [process.execPath, join(import.meta.dir, "..", "services", `${name}.ts`)];
    }
    // The agent's own binary runs the bundle as Bun would (BUN_BE_BUN): a box needs no Bun.
    return () => [process.execPath, this.bundlePath(name, version)];
  }

  /** Starts with the last list it had (works offline), then asks the worker. */
  async start() {
    mkdirSync(join(this.config.stateDir, "sockets"), { recursive: true });
    const saved = getMeta(this.db, "services_wanted");
    if (saved) await this.apply(JSON.parse(saved) as WantedService[]);
    void this.refresh();
    this.refreshTimer = setInterval(() => void this.refresh(), REFRESH_MS);
  }

  async stop() {
    if (this.refreshTimer) clearInterval(this.refreshTimer);
    await Promise.all([...this.services.values()].map((s) => s.stop()));
  }

  /**
   * Asks the worker which services this box runs, and starts, updates or stops them to match.
   * Called on start, every 10 minutes, and on the worker's poke (POST /sync).
   */
  refresh() {
    this.refreshing ??= this.fetchWanted()
      .then(async (wanted) => {
        setMeta(this.db, "services_wanted", JSON.stringify(wanted));
        await this.apply(wanted);
        this.lastRefreshAt = now();
        this.lastRefreshError = null;
      })
      .catch((err) => {
        this.lastRefreshError = err instanceof Error ? err.message : String(err);
        console.warn(`[supervisor] couldn't ask which services to run: ${this.lastRefreshError}`);
      })
      .finally(() => {
        this.refreshing = null;
      });
    return this.refreshing;
  }

  private async fetchWanted(): Promise<WantedService[]> {
    const res = await fetch(`${this.config.workerUrl}/agent/services`, { headers: this.headers() });
    if (!res.ok) throw new Error(`the worker answered HTTP ${res.status}`);
    const body = (await res.json()) as { services?: WantedService[] };
    return (body.services ?? []).filter(
      (s) =>
        NAME.test(s.name) &&
        VERSION.test(s.version) &&
        /^[0-9a-f]{64}$/.test(s.sha256) &&
        typeof s.api === "number",
    );
  }

  /** Makes the running services match `wanted`. */
  async apply(wanted: WantedService[]) {
    const names = new Set(wanted.map((s) => s.name));
    for (const [name, svc] of this.services) {
      if (names.has(name)) continue;
      await svc.stop();
      this.services.delete(name);
      this.problems.delete(name);
      console.log(`[supervisor] stopped ${name}: this box doesn't run it any more`);
    }
    for (const want of wanted) {
      try {
        await this.ensure(want);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        this.problems.set(want.name, message);
        console.error(`[supervisor] ${want.name}: ${message}`);
      }
    }
  }

  private async ensure(want: WantedService): Promise<void> {
    const running = this.services.get(want.name);
    const env = safeEnv(want.env);
    // New options: start it again with them.
    if (running && !sameEnv(running.env, env)) {
      await running.stop();
      this.services.delete(want.name);
      return this.ensure(want);
    }
    if (this.config.servicesFromSource) {
      if (!running) this.launch(want.name, "source", env);
      return;
    }
    const installed = this.installed(want.name);
    // Not one this agent can run, or one that failed here: keep what runs.
    if (want.api !== SERVICE_API) {
      if (!running && installed.current) this.launch(want.name, installed.current, env);
      throw new Error(
        `${want.name} ${want.version} needs a newer agent (service API ${want.api}). Update the box.`,
      );
    }
    if (installed.bad.includes(want.version)) {
      if (!running && installed.current) this.launch(want.name, installed.current, env);
      return;
    }
    if (
      installed.current === want.version &&
      existsSync(this.bundlePath(want.name, want.version))
    ) {
      if (!running) this.launch(want.name, want.version, env);
      this.problems.delete(want.name);
      return;
    }
    await this.download(want);
    this.saveInstalled(want.name, {
      current: want.version,
      previous: installed.current,
      bad: installed.bad,
    });
    this.prune(want.name, [want.version, installed.current]);
    this.problems.delete(want.name);
    if (running) await running.stop();
    this.services.delete(want.name);
    this.launch(want.name, want.version, env);
    console.log(
      `[supervisor] ${want.name} ${installed.current ? `${installed.current} → ` : ""}${want.version}`,
    );
  }

  private async download(want: WantedService) {
    const res = await fetch(`${this.config.workerUrl}/agent/services/${want.name}/download`, {
      headers: this.headers(),
    });
    if (!res.ok) throw new Error(`its download answered HTTP ${res.status}`);
    const bytes = new Uint8Array(await res.arrayBuffer());
    const sha = createHash("sha256").update(bytes).digest("hex");
    if (sha !== want.sha256) throw new Error("its download is damaged (the SHA-256 doesn't match)");
    const dir = join(this.bundleDir, want.name);
    mkdirSync(dir, { recursive: true });
    const temp = join(dir, `${want.version}.js.download`);
    writeFileSync(temp, bytes);
    renameSync(temp, this.bundlePath(want.name, want.version));
  }

  /** Keeps only the versions given (the running one and the one to go back to). */
  private prune(name: string, keep: (string | null)[]) {
    const dir = join(this.bundleDir, name);
    if (!existsSync(dir)) return;
    for (const file of readdirSync(dir)) {
      if (!keep.some((v) => v && file === `${v}.js`)) rmSync(join(dir, file), { force: true });
    }
  }

  private launch(name: string, version: string, env: Record<string, string> = {}) {
    const svc = new ServiceProcess(
      name,
      version,
      env,
      this.command(name, version),
      this.socketPath(name),
      (s, code, quick) => this.exited(s, code, quick),
    );
    this.services.set(name, svc);
    svc.start();
  }

  /** A service stopped by itself: restart it, or go back to the bundle before. */
  private exited(svc: ServiceProcess, code: number | null, quick: boolean) {
    if (code === EXIT_WRONG_API) {
      svc.error = "It needs a newer agent. Update the box.";
      return;
    }
    svc.quickExits = quick ? svc.quickExits + 1 : 0;
    svc.error = `It stopped (exit code ${code ?? "?"}).`;
    console.warn(`[supervisor] ${svc.name} ${svc.version} stopped (exit ${code})`);
    const installed = this.installed(svc.name);
    if (
      svc.quickExits >= MAX_QUICK_EXITS &&
      !this.config.servicesFromSource &&
      installed.previous &&
      installed.current === svc.version
    ) {
      const bad = svc.version;
      this.saveInstalled(svc.name, {
        current: installed.previous,
        previous: null,
        bad: [...installed.bad.filter((v) => v !== bad), bad],
      });
      console.error(`[supervisor] ${svc.name} ${bad} keeps failing: back to ${installed.previous}`);
      this.services.delete(svc.name);
      this.launch(svc.name, installed.previous, svc.env);
      const back = this.services.get(svc.name);
      if (back) back.error = `${bad} kept failing, so it went back to ${installed.previous}.`;
      return;
    }
    svc.restartLater(
      Math.min(MAX_BACKOFF_MS, this.baseBackoffMs * 2 ** Math.min(svc.quickExits, 6)),
    );
  }

  /** The service a request is for, if this box runs it (and it's up). */
  get(name: string) {
    const svc = this.services.get(name);
    return svc?.proc ? svc : null;
  }

  /** Passes the worker's poke on to every running service. */
  async syncServices() {
    await Promise.all(
      [...this.services.values()]
        .filter((s) => s.proc)
        .map((s) => s.fetch("/__sync", { method: "POST" }).catch(() => undefined)),
    );
  }

  async status(): Promise<ServiceStatus[]> {
    const rows = await Promise.all(
      [...this.services.values()].map(async (s): Promise<ServiceStatus> => {
        let details: unknown;
        if (s.proc) {
          details = await Promise.race([
            s
              .fetch("/__status")
              .then((r) => r.json())
              .catch(() => undefined),
            new Promise((r) => setTimeout(() => r(undefined), 2000)),
          ]);
        }
        return {
          name: s.name,
          version: s.version,
          running: Boolean(s.proc),
          pid: s.proc?.pid ?? null,
          startedAt: s.startedAt,
          restarts: s.restarts,
          error: this.problems.get(s.name) ?? s.error,
          details,
        };
      }),
    );
    for (const [name, error] of this.problems) {
      if (!this.services.has(name)) {
        rows.push({
          name,
          version: null,
          running: false,
          pid: null,
          startedAt: null,
          restarts: 0,
          error,
        });
      }
    }
    return rows.sort((a, b) => a.name.localeCompare(b.name));
  }
}
