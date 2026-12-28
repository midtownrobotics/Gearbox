// SPDX-License-Identifier: AGPL-3.0-only
import { existsSync, readFileSync, statSync, statfsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { networkInterfaces } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { gzip as gzipCallback } from "node:zlib";
import { parseTeamId, teamOfHost } from "@g3/site-config";
import { Hono } from "hono";
import type { AgentConfig } from "../../core/config";
import type { EdgeModule, ModuleContext } from "../../core/module";
import { AGENT_VERSION } from "../../core/version";
import { type PitClient, PitUnreachable, UploadRefused, createPitClient } from "./pit";
import { type CopyResult, type RioAddress, copyFromRio } from "./rio";
import { type RouteFix, keepRobotRouteBehind } from "./route";
import { type LogRecord, LogStore } from "./store";
import { timeline, trim } from "./wpilog";

// Pit's match log downloader on an edge box (`pit:logs`, docs/roadmap/pit-log-service.md): while
// the box is on the robot's network (an address in 10.TE.AM.x), it copies the roboRIO's
// AdvantageKit logs, gzips each and uploads it to the team's Pit through Edge's calls out, and
// tells Pit what it's doing every 10 s. Nobody opens a page on the box: Pit's Logs page reads the
// logs here and trims or uploads one again through Edge (the routes below). A log stays on the
// box until Pit has it, then EDGE_KEEP_DAYS (14); copying stops while the disk has under 1 GB.
// While on the robot's network it keeps the robot's route behind the box's internet (route.ts).

/** The largest log Pit takes, gzipped: a bigger one waits until it's trimmed. */
export const MAX_UPLOAD_SIZE = 40 * 1024 * 1024;
/** Copying stops while the data folder's disk has less free than this. */
export const MIN_FREE_BYTES = 1024 ** 3;
const LOOP_MS = 3000;
/** While on the robot's network, its logs are listed again this often. */
const RIO_CHECK_MS = 30_000;
const STATUS_MS = 10_000;
const HOUSEKEEPING_MS = 60_000;
/** After Pit couldn't be reached, uploads wait this long. */
const OFFLINE_RETRY_MS = 30_000;
/** After Pit says it's full, uploads wait this long. */
const FULL_RETRY_MS = 5 * 60_000;
const DAY_MS = 24 * 60 * 60 * 1000;
const gzip = promisify(gzipCallback);

/** What Pit's Logs page lists of a log on the box (GET /logs). */
export type BoxLog = {
  id: string;
  name: string;
  event: string;
  matchType: "q" | "e" | "p";
  matchNumber: number;
  /** The box gave it to Pit (or Pit already had it). */
  uploaded: boolean;
  trimmed: boolean;
  /** What it comes to gzipped for Pit, once worked out. */
  uploadSize: number | null;
  /** Over Pit's limit gzipped: it waits until it's trimmed. */
  needsTrim: boolean;
  uploading: boolean;
  /** Pit has another copy of it (a different size), so the box doesn't upload it again. */
  alreadySaved: boolean;
  /** The .wpilog's own bytes on the box. */
  sizeBytes: number;
};

/** What's in a log over time, for choosing what to keep (GET /logs/:id/trim). */
export type TrimView = {
  duration: number;
  bytesPerSecond: number[];
  enabled: [number, number][];
  autonomous: [number, number][];
  suggested: [number, number] | null;
  /** What it's kept to now, in seconds, or null for all of it. */
  trim: [number, number] | null;
  rawSize: number;
  uploadSize: number | null;
  maxUploadSize: number;
};

/** The robot network's first three parts (10.TE.AM) for the box's team, or null for FTC. */
export function robotNetworkOf(workerUrl: string): string | null {
  let host: string;
  try {
    host = new URL(workerUrl).hostname;
  } catch {
    return null;
  }
  const team = parseTeamId(teamOfHost(host) ?? "");
  if (team?.program !== "frc") return null;
  return `10.${Math.floor(team.number / 100)}.${team.number % 100}`;
}

/** The box's interfaces with an address on `network` ("10.16.48"). */
export function robotInterfaces(network: string, interfaces = networkInterfaces()): string[] {
  return Object.entries(interfaces)
    .filter(([, addresses]) =>
      addresses?.some((a) => a.family === "IPv4" && a.address.startsWith(`${network}.`)),
    )
    .map(([name]) => name);
}

/** The interface holding the default route (/proc/net/route), or null. */
export function defaultRouteInterface(routes: string): string | null {
  for (const line of routes.split("\n").slice(1)) {
    const [name, destination, , , , , , mask] = line.trim().split(/\s+/);
    if (destination === "00000000" && mask === "00000000") return name;
  }
  return null;
}

/** EDGE_KEEP_DAYS: days a log stays on the box after Pit has it (default 14). */
export function keepDaysOf(raw: string | undefined): number {
  const n = Number(raw);
  return Number.isInteger(n) && n >= 1 && n <= 3650 ? n : 14;
}

/** EDGE_PIT_RIO ("host:port"): a stand-in roboRIO, always connected; only on a mock agent (local dev, tests). */
function rioOverride(raw: string | undefined): RioAddress | null {
  const match = raw?.trim().match(/^([\w.-]+):(\d{1,5})$/);
  return match ? { host: match[1], port: Number(match[2]) } : null;
}

export type PitLogsOptions = {
  /** The data folder (default <state>/services-data/pit-logs). */
  dataDir?: string;
  /** Pit, through Edge (tests pass their own). */
  pit?: PitClient;
  /** The box's interfaces' addresses (tests). */
  interfaces?: () => ReturnType<typeof networkInterfaces>;
  /** A copy that moves nothing for this long is stopped (tests). */
  stallMs?: number;
  /** Free bytes on the data folder's disk (tests). */
  freeBytes?: () => number;
  /** How often the loop runs (tests; default 3 s). */
  loopMs?: number;
  /** Moves the robot's route behind the box's internet (tests; default `ip`). */
  fixRoute?: (network: string, robotInterfaces: string[]) => RouteFix;
};

export function createPitLogsModule(ctx: ModuleContext, options: PitLogsOptions = {}): EdgeModule {
  const config: AgentConfig = ctx.config;
  const store = new LogStore(options.dataDir ?? join(config.stateDir, "services-data", "pit-logs"));
  const pit = options.pit ?? createPitClient(config, Math.floor(Date.now() / 1000), ctx.sync);
  const keepDays = keepDaysOf(process.env.EDGE_KEEP_DAYS);
  const override = config.mock ? rioOverride(process.env.EDGE_PIT_RIO) : null;
  const network = robotNetworkOf(config.workerUrl);
  const freeBytes =
    options.freeBytes ??
    (() => {
      const s = statfsSync(store.dataDir);
      return s.bavail * s.bsize;
    });

  let robot = false;
  let rioReachable: boolean | null = null;
  let rioCheck: Promise<CopyResult> | null = null;
  let lastRioCheck = 0;
  let copying: string[] = [];
  let uploadingId: string | null = null;
  let uploadsRunning = false;
  let waitUntil = 0;
  let lastStatus = 0;
  let lastHousekeeping = 0;
  let diskLow = false;
  let routeTaken = false;
  /** Why the robot's route couldn't be moved, the last time it was tried. */
  let routeError: string | null = null;
  let timer: Timer | null = null;
  let stopped = false;
  const activity: string[] = [];

  function log(message: string) {
    console.log(`[pit-logs] ${message}`);
    activity.unshift(`${new Date().toISOString()} ${message}`);
    activity.length = Math.min(activity.length, 50);
  }

  const needsTrim = (l: LogRecord) => (l.uploadSize ?? 0) > MAX_UPLOAD_SIZE;
  const pending = () =>
    store.logs.filter((l) => !l.removed && l.uploadedAt === null && !l.refused && !needsTrim(l));

  function onRobotNetwork() {
    if (override) return true;
    if (!network) return false;
    return robotInterfaces(network, options.interfaces?.()).length > 0;
  }

  function problem(): string | null {
    if (!override && !network) {
      return "This box's team isn't an FRC team, so there's no robot network to copy logs from.";
    }
    if (diskLow) {
      return "The box's disk is almost full: copying stops until it has 1 GB free.";
    }
    if (routeTaken || (routeError && robotHoldsRoute())) {
      return "The robot's network took the box's internet and the box couldn't take it back. Set the box's robot connection to never take the default route.";
    }
    return null;
  }

  /** The robot's network holds the default route, so the internet goes the wrong way. */
  function robotHoldsRoute() {
    if (override || !network) return false;
    try {
      const iface = defaultRouteInterface(readFileSync("/proc/net/route", "utf8"));
      return iface !== null && robotInterfaces(network, options.interfaces?.()).includes(iface);
    } catch {
      return false;
    }
  }

  /** The log as it goes to Pit: trimmed, if it is, and gzipped. Notes its size. */
  async function prepare(l: LogRecord) {
    const file = await readFile(store.pathOf(l));
    const source = l.trim ? trim(file, l.trim.fromUs, l.trim.toUs) : file;
    const gzipped = await gzip(source, { level: 9 });
    l.uploadSize = gzipped.length;
    return { gzipped, rawSize: source.length };
  }

  /** Uploads every log Pit doesn't have yet, one at a time; a log over the limit waits. */
  async function uploadLogs() {
    if (uploadsRunning || Date.now() < waitUntil) return;
    uploadsRunning = true;
    try {
      for (const l of store.logs) {
        if (stopped) return;
        if (l.removed || l.uploadedAt !== null || l.refused) continue;
        if (!existsSync(store.pathOf(l))) continue;
        if (l.uploadSize !== undefined && needsTrim(l)) continue;
        const prepared = await prepare(l);
        store.save();
        if (needsTrim(l)) {
          log(`${l.name} is over 40 MB compressed: trim it on Pit's Logs page.`);
          continue;
        }
        uploadingId = l.id;
        try {
          const done = await pit.upload({
            event: l.match.event,
            name: l.name,
            matchType: l.match.type,
            matchNumber: l.match.number,
            gzipped: prepared.gzipped,
            rawSize: prepared.rawSize,
            trimmed: Boolean(l.trim),
          });
          l.uploadedAt = Date.now();
          store.save();
          routeTaken = false;
          log(done === "uploaded" ? `Uploaded ${l.name}.` : `Pit already has ${l.name}.`);
        } catch (err) {
          if (err instanceof UploadRefused && err.reason === "already_saved") {
            // Pit keeps the copy it has: not tried again until someone asks.
            l.refused = "already_saved";
            store.save();
            log(`Pit already has another copy of ${l.name}.`);
            continue;
          }
          if (err instanceof UploadRefused && err.reason === "full") {
            waitUntil = Date.now() + FULL_RETRY_MS;
          } else if (err instanceof PitUnreachable) {
            waitUntil = Date.now() + OFFLINE_RETRY_MS;
            routeTaken = robotHoldsRoute();
          }
          log(`Couldn't upload ${l.name}: ${err instanceof Error ? err.message : err}`);
          return;
        } finally {
          uploadingId = null;
        }
      }
    } finally {
      uploadsRunning = false;
    }
  }

  /** Logs kept their days after Pit got them leave the box; the disk check. */
  function housekeeping() {
    const cutoff = Date.now() - keepDays * DAY_MS;
    let changed = false;
    for (const l of store.logs) {
      if (!l.removed && l.uploadedAt !== null && l.uploadedAt < cutoff && l.id !== uploadingId) {
        store.removeFile(l);
        changed = true;
      }
    }
    if (changed) store.save();
    try {
      const low = freeBytes() < MIN_FREE_BYTES;
      if (low && !diskLow) log("The disk is almost full: copying stops until it has 1 GB free.");
      diskLow = low;
    } catch {
      diskLow = false;
    }
  }

  /** The robot's route goes behind the box's internet, so uploads keep working. */
  function keepRouteBehind() {
    if (override || !network) return;
    const fix = (options.fixRoute ?? keepRobotRouteBehind)(
      network,
      robotInterfaces(network, options.interfaces?.()),
    );
    if (fix.result === "failed") {
      if (fix.error !== routeError) log(`Couldn't move the robot network's route: ${fix.error}`);
      routeError = fix.error;
      return;
    }
    routeError = null;
    if (fix.result === "moved") {
      routeTaken = false;
      waitUntil = 0;
      log(`Moved the robot network's route on ${fix.dev} behind the box's internet.`);
    }
  }

  function status() {
    return {
      robot,
      rioReachable,
      copying: copying.length,
      uploading: store.find(uploadingId ?? "")?.name ?? null,
      pendingUpload: pending().length,
      version: AGENT_VERSION,
      problem: problem(),
    };
  }

  async function tick() {
    const now = Date.now();
    if (now - lastHousekeeping > HOUSEKEEPING_MS) {
      lastHousekeeping = now;
      housekeeping();
    }
    const on = onRobotNetwork();
    if (on !== robot) {
      log(on ? "Robot network found." : "Robot network lost.");
      robot = on;
      rioReachable = null;
      lastRioCheck = 0;
    }
    const address = override ?? (network ? { host: `${network}.2`, port: 22 } : null);
    if (on && address && !rioCheck && now - lastRioCheck > RIO_CHECK_MS) {
      lastRioCheck = now;
      rioCheck = copyFromRio(
        address,
        store,
        {
          keepGoing: () => robot && !stopped,
          mayCopy: () => !diskLow,
          onCopying: (ids) => {
            copying = ids;
          },
          log,
        },
        options.stallMs,
      );
      rioCheck
        .then((result) => {
          if (robot) rioReachable = result.reached;
        })
        .catch((err) => log(`Couldn't check the robot: ${err}`))
        .finally(() => {
          rioCheck = null;
        });
    }
    if (on) keepRouteBehind();
    uploadLogs().catch((err) => log(`Couldn't upload logs: ${err}`));
    if (now - lastStatus > STATUS_MS) {
      lastStatus = now;
      void pit.reportStatus(status());
    }
  }

  function loop() {
    if (stopped) return;
    tick()
      .catch((err) => log(`Something went wrong: ${err}`))
      .finally(() => {
        if (!stopped) timer = setTimeout(loop, options.loopMs ?? LOOP_MS);
      });
  }

  function boxLog(l: LogRecord): BoxLog {
    let sizeBytes = 0;
    try {
      sizeBytes = statSync(store.pathOf(l)).size;
    } catch {
      // Gone from the box.
    }
    return {
      id: l.id,
      name: l.name,
      event: l.match.event,
      matchType: l.match.type,
      matchNumber: l.match.number,
      uploaded: l.uploadedAt !== null,
      trimmed: Boolean(l.trim),
      uploadSize: l.uploadSize ?? null,
      needsTrim: needsTrim(l),
      uploading: uploadingId === l.id,
      alreadySaved: l.refused === "already_saved",
      sizeBytes,
    };
  }

  async function trimView(l: LogRecord): Promise<TrimView> {
    const file = await readFile(store.pathOf(l));
    const view = timeline(file);
    const seconds = (us: number) => (us - view.startUs) / 1e6;
    return {
      duration: view.duration,
      bytesPerSecond: view.bytesPerSecond,
      enabled: view.enabled,
      autonomous: view.autonomous,
      suggested: view.suggested,
      trim: l.trim ? [seconds(l.trim.fromUs), seconds(l.trim.toUs)] : null,
      rawSize: file.length,
      uploadSize: l.uploadSize ?? null,
      maxUploadSize: MAX_UPLOAD_SIZE,
    };
  }

  const notOnBox = { error: "That log isn't on the box." };
  const routes = new Hono()
    // The logs on the box, newest first.
    .get("/logs", (c) =>
      c.json({
        logs: store.logs
          .filter((l) => store.onBox(l.id))
          .sort((a, b) => b.copiedAt - a.copiedAt)
          .map(boxLog),
        maxUploadSize: MAX_UPLOAD_SIZE,
      }),
    )
    .get("/logs/:id/trim", async (c) => {
      const l = store.onBox(c.req.param("id"));
      if (!l) return c.json(notOnBox, 404);
      return c.json(await trimView(l));
    })
    // { from, to } in seconds keeps that part; { from: null } keeps all of it. It's uploaded again.
    .post("/logs/:id/trim", async (c) => {
      const l = store.onBox(c.req.param("id"));
      if (!l) return c.json(notOnBox, 404);
      if (uploadingId === l.id)
        return c.json({ error: "It's uploading now. Try again soon." }, 409);
      const body = (await c.req.json().catch(() => null)) as {
        from?: unknown;
        to?: unknown;
      } | null;
      const from = body?.from;
      const to = body?.to;
      if (from === null) {
        l.trim = undefined;
      } else if (typeof from === "number" && typeof to === "number" && from >= 0 && to > from) {
        const { startUs } = timeline(await readFile(store.pathOf(l)));
        l.trim = { fromUs: startUs + Math.round(from * 1e6), toUs: startUs + Math.round(to * 1e6) };
      } else {
        return c.json({ error: "Choose where the log starts and ends." }, 400);
      }
      l.uploadedAt = null;
      l.refused = null;
      await prepare(l);
      store.save();
      log(l.trim ? `Trimmed ${l.name}.` : `${l.name} goes to Pit whole.`);
      return c.json(await trimView(l));
    })
    // A log deleted in Pit, or one Pit had another copy of, goes up again.
    .post("/logs/:id/upload", (c) => {
      const l = store.onBox(c.req.param("id"));
      if (!l) return c.json(notOnBox, 404);
      if (uploadingId === l.id) return c.json({ error: "It's uploading now." }, 409);
      l.uploadedAt = null;
      l.refused = null;
      waitUntil = 0;
      store.save();
      log(`${l.name} goes to Pit again.`);
      return c.json({ ok: true });
    });

  return {
    name: "pit-logs",
    routes,
    start() {
      stopped = false;
      loop();
    },
    async stop() {
      stopped = true;
      if (timer) clearTimeout(timer);
      await rioCheck?.catch(() => null);
    },
    status() {
      return {
        ...status(),
        robotNetwork: override ? `${override.host}:${override.port}` : network,
        logs: store.logs.filter((l) => !l.removed).length,
        keepDays,
        activity: activity.slice(0, 10),
      };
    },
  };
}
