// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildArch, readUpdateStatus, requestUpdate, versionsToPrune } from "./update";
import { AGENT_VERSION } from "./version";

describe("requestUpdate", () => {
  it("writes the request the root updater watches, and says it's requested", () => {
    const dir = mkdtempSync(join(tmpdir(), "g3-update-"));
    try {
      expect(requestUpdate(dir)).toBe(true);
      expect(existsSync(join(dir, "request"))).toBe(true);
      expect(readUpdateStatus(dir)).toMatchObject({ state: "requested", from: AGENT_VERSION });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("says no on a box installed before updates (no update folder)", () => {
    expect(requestUpdate(join(tmpdir(), `g3-update-missing-${Date.now()}`))).toBe(false);
  });
});

describe("the updater's helpers", () => {
  it("names the build for this kind of box", () => {
    expect(buildArch("arm64")).toBe("arm64");
    expect(buildArch("x64")).toBe("x64");
    expect(buildArch("ia32")).toBeNull();
  });

  it("keeps only the new version and the one before", () => {
    expect(versionsToPrune(["0.6.0", "0.7.0", "0.8.0"], ["0.8.0", "0.7.0"])).toEqual(["0.6.0"]);
    expect(versionsToPrune(["0.7.0", "0.8.0"], ["0.8.0", "0.7.0"])).toEqual([]);
  });
});
