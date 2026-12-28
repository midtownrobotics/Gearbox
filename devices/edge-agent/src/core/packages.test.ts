// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  PACKAGES_APPLY_PATH_UNIT,
  PackageRequests,
  type PackagesPaths,
  RETRY_MS,
  inGroup,
  parseWanted,
  runPackagesApply,
} from "./packages";

function paths(group = "lpadmin:x:120:\n"): PackagesPaths {
  const dir = mkdtempSync(join(tmpdir(), "packages-"));
  mkdirSync(join(dir, "agent"));
  mkdirSync(join(dir, "units"));
  writeFileSync(join(dir, "group"), group);
  return {
    agentDir: join(dir, "agent"),
    unitDir: join(dir, "units"),
    binary: "/opt/g3-edge/current/g3-edge-agent",
    groupFile: join(dir, "group"),
  };
}

/** A stand-in for running commands: what was run, and which commands fail. */
function fakeRun(fail: (line: string) => boolean = () => false) {
  const calls: string[] = [];
  const run = (command: string, args: string[]) => {
    const line = [command, ...args].join(" ");
    calls.push(line);
    return !fail(line);
  };
  return { run, calls };
}

const status = (p: PackagesPaths) =>
  JSON.parse(readFileSync(join(p.agentDir, "status.json"), "utf8")).needs;

describe("the root helper", () => {
  test("only takes needs it knows", () => {
    expect(parseWanted(Buffer.from('{"needs":["cups","rm -rf /","cups",3]}'))).toEqual(["cups"]);
    expect(parseWanted(Buffer.from("not json"))).toEqual([]);
    expect(parseWanted(null)).toEqual([]);
  });

  test("reads the group file", () => {
    const p = paths("lpadmin:x:120:alice,g3-edge\nlp:x:7:\n");
    expect(inGroup(p.groupFile, "lpadmin", "g3-edge")).toBe(true);
    expect(inGroup(p.groupFile, "lp", "g3-edge")).toBe(false);
    expect(inGroup(p.groupFile, "nope", "g3-edge")).toBeNull();
  });

  test("installs CUPS, starts it, adds the agent to lpadmin and restarts it", () => {
    const p = paths();
    writeFileSync(join(p.agentDir, "wanted.json"), '{"needs":["cups"]}');
    const { run, calls } = fakeRun((line) => line === "sh -c command -v lpstat");
    expect(runPackagesApply(p, run)).toBe(0);
    expect(calls).toEqual([
      "sh -c command -v lpstat",
      "sh -c command -v apt-get",
      "apt-get install -y --no-install-recommends cups",
      "systemctl enable --now cups",
      "usermod -aG lpadmin g3-edge",
      "systemctl restart --no-block g3-edge-agent.service",
    ]);
    expect(status(p)).toEqual({ cups: { state: "ready" } });
  });

  test("with CUPS there and the agent in lpadmin, changes nothing", () => {
    const p = paths("lpadmin:x:120:g3-edge\n");
    writeFileSync(join(p.agentDir, "wanted.json"), '{"needs":["cups"]}');
    const { run, calls } = fakeRun();
    expect(runPackagesApply(p, run)).toBe(0);
    expect(calls).toEqual(["sh -c command -v lpstat", "systemctl enable --now cups"]);
  });

  test("says why when it can't install", () => {
    const p = paths();
    writeFileSync(join(p.agentDir, "wanted.json"), '{"needs":["cups"]}');
    const noApt = fakeRun((line) => line.startsWith("sh -c"));
    expect(runPackagesApply(p, noApt.run)).toBe(1);
    expect(status(p).cups.error).toContain("no apt-get");
    const offline = fakeRun(
      (line) => line === "sh -c command -v lpstat" || line.startsWith("apt-get"),
    );
    expect(runPackagesApply(p, offline.run)).toBe(1);
    expect(status(p).cups.error).toContain("check the box's internet");
    expect(offline.calls).not.toContain("usermod -aG lpadmin g3-edge");
  });
});

describe("the agent's side", () => {
  const unitsFor = (p: PackagesPaths) =>
    writeFileSync(join(p.unitDir, PACKAGES_APPLY_PATH_UNIT), "");

  test("asks for CUPS only while printing runs, once", () => {
    const p = paths();
    const requests = new PackageRequests(p, () => false);
    const file = join(p.agentDir, "wanted.json");
    requests.want(["lookup"]);
    expect(existsSync(file)).toBe(false);
    requests.want(["lookup", "print"]);
    expect(readFileSync(file, "utf8")).toBe('{"needs":["cups"]}');
    const old = Date.now() / 1000 - 60;
    utimesSync(file, old, old);
    requests.want(["print"]);
    expect(requests.askedAt()).toBe(Math.floor(old));
    requests.want([]);
    expect(readFileSync(file, "utf8")).toBe('{"needs":[]}');
  });

  test("asks again after a failed install, after a while", () => {
    const p = paths();
    const requests = new PackageRequests(p, () => false);
    const file = join(p.agentDir, "wanted.json");
    requests.want(["print"]);
    writeFileSync(
      join(p.agentDir, "status.json"),
      JSON.stringify({ at: 1, needs: { cups: { state: "failed", error: "offline" } } }),
    );
    const asked = requests.askedAt() ?? 0;
    const at = (t: number) => {
      utimesSync(file, t, t);
      return t;
    };
    at(asked - 60);
    requests.want(["print"], Date.now());
    expect(requests.askedAt()).toBe(asked - 60);
    at(asked - RETRY_MS / 1000 - 60);
    requests.want(["print"], Date.now());
    expect(requests.askedAt()).toBeGreaterThan(asked - 60);
  });

  test("says what's going on while CUPS isn't there", () => {
    const p = paths();
    let has = false;
    const requests = new PackageRequests(p, () => has);
    expect(requests.problem("print")).toContain("update the box, or install it by hand");
    unitsFor(p);
    expect(requests.problem("print")).toContain("Installing CUPS");
    writeFileSync(
      join(p.agentDir, "status.json"),
      JSON.stringify({ at: 1, needs: { cups: { state: "failed", error: "No internet." } } }),
    );
    expect(requests.problem("print")).toBe("No internet.");
    has = true;
    expect(requests.problem("print")).toBeNull();
    expect(requests.problem("lookup")).toBeNull();
  });
});
