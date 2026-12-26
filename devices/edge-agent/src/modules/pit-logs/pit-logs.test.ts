// SPDX-License-Identifier: AGPL-3.0-only
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import {
  type BoxLog,
  type TrimView,
  createPitLogsModule,
  defaultRouteInterface,
  keepDaysOf,
  robotInterfaces,
  robotNetworkOf,
} from ".";
import type { AgentConfig } from "../../core/config";
import type { EdgeModule, ModuleContext } from "../../core/module";
import { type MockRio, sampleLog, startMockRio } from "./mock-rio";
import { type LogUpload, type PitClient, type ReportedStatus, UploadRefused } from "./pit";
import { copyFromRio } from "./rio";
import { LogStore, recordFor } from "./store";
import { timeline, trim } from "./wpilog";

const LOGS = "home/lvuser/logs";
const FIRST = "akit_26-03-14_10-00-00_nyli_q12.wpilog";
const SECOND = "akit_26-03-14_11-00-00_nyli_e2.wpilog";

const temp = (name: string) => mkdtempSync(join(tmpdir(), `pit-logs-${name}-`));

/** A roboRIO's files: two logs and a file that isn't one. */
function rioFiles(big = false) {
  const dir = temp("rio");
  mkdirSync(join(dir, LOGS), { recursive: true });
  writeFileSync(join(dir, LOGS, FIRST), sampleLog(big ? 600 : 60, big ? 20_000 : 1000));
  writeFileSync(join(dir, LOGS, SECOND), sampleLog(30));
  writeFileSync(join(dir, LOGS, "notes.txt"), "not a log");
  return dir;
}

const hooks = (log: string[] = []) => ({
  keepGoing: () => true,
  mayCopy: () => true,
  onCopying: () => {},
  log: (m: string) => log.push(m),
});

const waitFor = async (check: () => boolean, ms = 10_000) => {
  const until = Date.now() + ms;
  while (!check()) {
    if (Date.now() > until) throw new Error("timed out");
    await Bun.sleep(50);
  }
};

describe("store", () => {
  test("names a roboRIO log as Pit does, and skips other files", () => {
    expect(recordFor(FIRST, "/u/logs", 5)).toEqual({
      id: "nyli-q-12",
      name: "Qual-12",
      match: { event: "nyli", type: "q", number: 12 },
      rioPath: `/u/logs/${FIRST}`,
      copiedAt: 5,
      uploadedAt: null,
    });
    expect(recordFor(SECOND, "/u/logs", 0)?.name).toBe("Elim-2");
    expect(recordFor("notes.txt", "/u/logs", 0)).toBeNull();
    expect(recordFor("akit_a_b_ev_q12345.wpilog", "/u/logs", 0)).toBeNull();
  });

  test("keeps its list across restarts and drops copies cut off midway", () => {
    const dir = temp("store");
    const store = new LogStore(dir);
    const log = recordFor(FIRST, "/u/logs", 1);
    if (!log) throw new Error("no record");
    store.logs.push(log);
    store.save();
    mkdirSync(join(store.logsDir, "nyli"), { recursive: true });
    writeFileSync(`${store.pathOf(log)}.part`, "half");
    const again = new LogStore(dir);
    expect(again.logs.map((l) => l.id)).toEqual(["nyli-q-12"]);
    expect(existsSync(`${again.pathOf(log)}.part`)).toBe(false);
    expect(existsSync(join(dir, "logs.json.tmp"))).toBe(false);
  });
});

describe("copying off the roboRIO", () => {
  let rio: MockRio;
  let files: string;
  beforeAll(async () => {
    files = rioFiles();
    rio = await startMockRio(files);
  });
  afterAll(() => rio.close());

  test("copies each log once, whole", async () => {
    const store = new LogStore(temp("copy"));
    const result = await copyFromRio({ host: "127.0.0.1", port: rio.port }, store, hooks());
    expect(result.reached).toBe(true);
    expect(result.copied.map((l) => l.name).sort()).toEqual(["Elim-2", "Qual-12"]);
    expect(result.onRio?.sort()).toEqual(["nyli-e-2", "nyli-q-12"]);
    const copied = store.find("nyli-q-12");
    if (!copied) throw new Error("not copied");
    expect(readFileSync(store.pathOf(copied)).equals(readFileSync(join(files, LOGS, FIRST)))).toBe(
      true,
    );
    const again = await copyFromRio({ host: "127.0.0.1", port: rio.port }, store, hooks());
    expect(again.copied).toEqual([]);
  });

  test("a roboRIO that doesn't answer isn't reached", async () => {
    const store = new LogStore(temp("none"));
    const result = await copyFromRio({ host: "127.0.0.1", port: 1 }, store, hooks());
    expect(result).toEqual({ reached: false, onRio: null, copied: [] });
  });

  test("copies nothing while the disk is nearly full", async () => {
    const store = new LogStore(temp("full"));
    const result = await copyFromRio({ host: "127.0.0.1", port: rio.port }, store, {
      ...hooks(),
      mayCopy: () => false,
    });
    expect(result.copied).toEqual([]);
    expect(store.logs).toEqual([]);
  });
});

describe("a copy that stops moving", () => {
  test("fails soon, leaves no .part, and the next try copies it whole", async () => {
    const files = rioFiles(true);
    const rio = await startMockRio(files, { freezeAfter: 2_000_000 });
    try {
      const store = new LogStore(temp("stall"));
      const messages: string[] = [];
      const started = Date.now();
      const first = await copyFromRio(
        { host: "127.0.0.1", port: rio.port },
        store,
        hooks(messages),
        1000,
      );
      expect(Date.now() - started).toBeLessThan(8000);
      expect(first.onRio).toBeNull();
      // The big log sorts first and froze: nothing was copied, and the rest wait.
      expect(store.logs).toEqual([]);
      expect(messages.some((m) => m.startsWith("Couldn't copy"))).toBe(true);
      const big = recordFor(FIRST, "/home/lvuser/logs", 0);
      if (!big) throw new Error("no record");
      expect(existsSync(`${store.pathOf(big)}.part`)).toBe(false);

      const second = await copyFromRio({ host: "127.0.0.1", port: rio.port }, store, hooks());
      expect(second.copied.map((l) => l.name).sort()).toEqual(["Elim-2", "Qual-12"]);
      expect(readFileSync(store.pathOf(big)).equals(readFileSync(join(files, LOGS, FIRST)))).toBe(
        true,
      );
    } finally {
      await rio.close();
    }
  }, 20_000);
});

describe("the robot's network", () => {
  test("is 10.TE.AM for the box's FRC team, and none for FTC", () => {
    expect(robotNetworkOf("https://1648.frcgearbox.com/edge/api")).toBe("10.16.48");
    expect(robotNetworkOf("https://254.frcgearbox.com/edge/api")).toBe("10.2.54");
    expect(robotNetworkOf("https://ftc12345.frcgearbox.com/edge/api")).toBeNull();
    expect(robotNetworkOf("not a url")).toBeNull();
  });

  test("finds the interfaces on it", () => {
    const iface = (address: string) => [
      { address, family: "IPv4" as const, netmask: "", mac: "", internal: false, cidr: null },
    ];
    expect(
      robotInterfaces("10.16.48", { eth0: iface("10.16.48.5"), wlan0: iface("192.168.1.4") }),
    ).toEqual(["eth0"]);
    expect(robotInterfaces("10.16.48", { eth0: iface("10.16.480.5") })).toEqual([]);
  });

  test("reads which interface holds the default route", () => {
    const routes = [
      "Iface\tDestination\tGateway\tFlags\tRefCnt\tUse\tMetric\tMask\tMTU\tWindow\tIRTT",
      "wlan0\t00000000\t0101A8C0\t0003\t0\t0\t600\t00000000\t0\t0\t0",
      "eth0\t0030100A\t00000000\t0001\t0\t0\t100\t00FFFFFF\t0\t0\t0",
    ].join("\n");
    expect(defaultRouteInterface(routes)).toBe("wlan0");
    expect(defaultRouteInterface(routes.split("\n").slice(0, 1).join("\n"))).toBeNull();
  });

  test("keeps logs 14 days unless an option says otherwise", () => {
    expect(keepDaysOf(undefined)).toBe(14);
    expect(keepDaysOf("3")).toBe(3);
    expect(keepDaysOf("0")).toBe(14);
    expect(keepDaysOf("many")).toBe(14);
  });
});

describe("wpilog", () => {
  test("finds the enabled time and trims around it", () => {
    const log = sampleLog(60);
    const view = timeline(log);
    expect(view.duration).toBeCloseTo(59.0005, 2);
    expect(view.enabled).toEqual([[10, 40]]);
    expect(view.suggested).toEqual([0, 55]);
    const cut = trim(log, view.startUs + 20e6, view.startUs + 30e6);
    const kept = timeline(cut);
    expect(cut.length).toBeLessThan(log.length / 4);
    expect(kept.duration).toBeCloseTo(10, 0);
  });
});

/** A Pit that takes uploads, and refuses as told. */
function fakePit() {
  const uploads: LogUpload[] = [];
  const statuses: ReportedStatus[] = [];
  const pit = {
    refuse: null as UploadRefused | null,
    async reportStatus(status: ReportedStatus) {
      statuses.push(status);
      return true;
    },
    async upload(log: LogUpload) {
      if (pit.refuse) throw pit.refuse;
      uploads.push(log);
      return "uploaded" as const;
    },
  };
  return { pit, uploads, statuses };
}

describe("the service", () => {
  let rio: MockRio;
  let module: EdgeModule;
  let dataDir: string;
  const { pit, uploads, statuses } = fakePit();
  const config = {
    workerUrl: "https://1648.frcgearbox.com/edge/api",
    stateDir: temp("state"),
    mock: true,
  } as AgentConfig;

  beforeAll(async () => {
    rio = await startMockRio(rioFiles());
    process.env.EDGE_PIT_RIO = `127.0.0.1:${rio.port}`;
    process.env.EDGE_KEEP_DAYS = "2";
    dataDir = temp("service");
    module = createPitLogsModule({ config, sync: { applied: 0 } } as unknown as ModuleContext, {
      dataDir,
      pit: pit as unknown as PitClient,
      loopMs: 50,
    });
    await module.start();
  });
  afterAll(async () => {
    await module.stop();
    await rio.close();
    Reflect.deleteProperty(process.env, "EDGE_PIT_RIO");
    Reflect.deleteProperty(process.env, "EDGE_KEEP_DAYS");
  });

  const call = (path: string, init?: RequestInit) =>
    module.routes?.request(path, init) ?? Promise.reject(new Error("no routes"));

  test("copies the robot's logs and uploads each, gzipped", async () => {
    await waitFor(() => uploads.length === 2);
    const qual = uploads.find((u) => u.name === "Qual-12");
    expect(qual).toMatchObject({ event: "nyli", matchType: "q", matchNumber: 12, trimmed: false });
    expect(gunzipSync(qual?.gzipped ?? new Uint8Array()).length).toBe(qual?.rawSize ?? -1);
    await waitFor(() => statuses.length > 0);
    expect(statuses[0]).toMatchObject({ robot: true, problem: null });
    expect(module.status()).toMatchObject({ keepDays: 2, logs: 2 });
  });

  test("lists the logs on the box for Pit's Logs page", async () => {
    const res = await call("/logs");
    const body = (await res.json()) as { logs: BoxLog[]; maxUploadSize: number };
    expect(body.maxUploadSize).toBe(40 * 1024 * 1024);
    expect(body.logs.map((l) => l.name).sort()).toEqual(["Elim-2", "Qual-12"]);
    expect(body.logs.every((l) => l.uploaded && !l.needsTrim && l.sizeBytes > 0)).toBe(true);
  });

  test("trims a log and uploads the trimmed part again", async () => {
    const view = (await (await call("/logs/nyli-q-12/trim")).json()) as TrimView;
    expect(view.enabled).toEqual([[10, 40]]);
    expect(view.trim).toBeNull();
    const saved = await call("/logs/nyli-q-12/trim", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ from: 5, to: 45 }),
    });
    expect(((await saved.json()) as TrimView).trim).toEqual([5, 45]);
    await waitFor(() => uploads.length === 3);
    expect(uploads[2]).toMatchObject({ name: "Qual-12", trimmed: true });
    expect(uploads[2].rawSize).toBeLessThan(uploads[0].rawSize + uploads[1].rawSize);

    const bad = await call("/logs/nyli-q-12/trim", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ from: 9, to: 2 }),
    });
    expect(bad.status).toBe(400);
    expect((await call("/logs/nope-q-1/trim")).status).toBe(404);
  });

  test("uploads a log again when asked, and keeps the copy Pit refused alone", async () => {
    pit.refuse = new UploadRefused("Pit has another copy.", "already_saved");
    expect((await call("/logs/nyli-e-2/upload", { method: "POST" })).status).toBe(200);
    await waitFor(() =>
      Array.isArray(module.status().activity)
        ? (module.status().activity as string[]).some((m) => m.includes("another copy of Elim-2"))
        : false,
    );
    const listed = (await (await call("/logs")).json()) as { logs: BoxLog[] };
    expect(listed.logs.find((l) => l.name === "Elim-2")?.alreadySaved).toBe(true);
    pit.refuse = null;
    const before = uploads.length;
    await call("/logs/nyli-e-2/upload", { method: "POST" });
    await waitFor(() => uploads.length === before + 1);
    expect(uploads.at(-1)?.name).toBe("Elim-2");
  });

  test("a log leaves the box its days after Pit got it, and isn't copied again", async () => {
    const store = new LogStore(dataDir);
    for (const l of store.logs) l.uploadedAt = Date.now() - 3 * 24 * 60 * 60 * 1000;
    store.save();
    await module.stop();
    const again = createPitLogsModule(
      { config, sync: { applied: 0 } } as unknown as ModuleContext,
      { dataDir, pit: pit as unknown as PitClient, loopMs: 50 },
    );
    const before = uploads.length;
    const connections = rio.connections();
    await again.start();
    try {
      await waitFor(() => rio.connections() > connections);
      await Bun.sleep(500);
      const listed = (await (await again.routes?.request("/logs"))?.json()) as { logs: BoxLog[] };
      expect(listed.logs).toEqual([]);
      expect(uploads.length).toBe(before);
      expect(new LogStore(dataDir).logs.every((l) => l.removed)).toBe(true);
    } finally {
      await again.stop();
    }
  });
});

describe("a nearly full disk", () => {
  test("stops copying and says so", async () => {
    const rio = await startMockRio(rioFiles());
    process.env.EDGE_PIT_RIO = `127.0.0.1:${rio.port}`;
    const { pit, statuses } = fakePit();
    const module = createPitLogsModule(
      {
        config: {
          workerUrl: "https://1648.frcgearbox.com/edge/api",
          stateDir: temp("s"),
          mock: true,
        },
        sync: { applied: 0 },
      } as unknown as ModuleContext,
      { dataDir: temp("disk"), pit: pit as unknown as PitClient, loopMs: 50, freeBytes: () => 10 },
    );
    await module.start();
    try {
      await waitFor(() => statuses.length > 0 && rio.connections() > 0);
      await Bun.sleep(300);
      expect(statuses[0].problem).toContain("disk is almost full");
      expect(module.status().logs).toBe(0);
    } finally {
      await module.stop();
      await rio.close();
      Reflect.deleteProperty(process.env, "EDGE_PIT_RIO");
    }
  });
});
